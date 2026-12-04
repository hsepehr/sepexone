/**
 * Hot-wallet withdrawal signer. Runs as its OWN process (npm run worker:signer), never inside the
 * public web server, and is the only place the hot-wallet mnemonic is loaded.
 *
 * Payouts start only while the admin switch (hot_wallet_settings.paused) is off, and only when the
 * hot wallet holds enough; otherwise they stay `approved` and the admin gets a Telegram alert to refill.
 *
 * Safety model (one payout in flight at a time):
 *  1. Pick one `approved` withdrawal, read the wallet seqno, sign, and STORE the signed BOC with
 *     status `signing` before broadcasting. A crash after that point only ever re-broadcasts the
 *     same signed message, and a wallet seqno can be used once, so a payout cannot happen twice.
 *  2. Confirm by external-message hash. Success -> `completed` (ledger settles).
 *     Seqno moved but our message is not found, or the transaction failed -> `failed`, funds stay
 *     locked, and an admin decides. Nothing is refunded automatically.
 *  3. If the message expired (valid_until passed) and seqno did not move, it can never land:
 *     re-sign the same seqno with a new expiry.
 */
import { Address, beginCell, external, internal, SendMode, storeMessage, toNano, type MessageRelaxed } from '@ton/core';
import { mnemonicToPrivateKey, type KeyPair } from '@ton/crypto';
import { WalletContractV5R1 } from '@ton/ton';
import type pg from 'pg';
import { TonClient, txSucceeded } from '../chain/tonClient.ts';
import { isNativeTon } from './deposits.ts';
import { alertOnce, canAfford, isPaused, type Notify } from './hotWallet.ts';
import { buildJettonTransfer } from './tonPayloads.ts';
import { completeWithdrawal, failWithdrawal, type WithdrawalRow } from './withdrawals.ts';

const MESSAGE_TTL_SECONDS = 120;
const JETTON_TRANSFER_TON = toNano('0.05');

export interface HotWallet {
  wallet: WalletContractV5R1;
  keyPair: KeyPair;
  address: Address;
}

export async function loadHotWallet(mnemonic: string, expectedAddress?: string): Promise<HotWallet> {
  const words = mnemonic.trim().split(/\s+/);
  if (words.length !== 24) throw new Error('HOT_WALLET_MNEMONIC must be 24 words');
  const keyPair = await mnemonicToPrivateKey(words);
  const wallet = WalletContractV5R1.create({ workchain: 0, publicKey: keyPair.publicKey });
  if (expectedAddress && !Address.parse(expectedAddress).equals(wallet.address)) {
    throw new Error('HOT_WALLET_MNEMONIC does not match HOT_WALLET_ADDRESS (expected a V5R1 wallet)');
  }
  return { wallet, keyPair, address: wallet.address };
}

interface AssetInfo {
  code: string;
  contract_address: string | null;
}

export async function buildPayoutMessage(
  w: WithdrawalRow,
  asset: AssetInfo,
  hot: HotWallet,
  client: TonClient,
): Promise<MessageRelaxed> {
  const to = Address.parseRaw(w.to_address);
  // Plain transfers, no comment: commented transfers get flagged as spam by explorers/wallets.
  if (isNativeTon(asset)) {
    return internal({ to, value: BigInt(w.net_amount), bounce: false });
  }
  if (!asset.contract_address) throw new Error(`Asset ${asset.code} has no jetton master`);
  const hotJettonWallet = await client.jettonWalletOf(Address.parse(asset.contract_address), hot.address);
  return internal({
    to: hotJettonWallet,
    value: JETTON_TRANSFER_TON,
    bounce: true,
    body: buildJettonTransfer({
      queryId: BigInt(w.id),
      amount: BigInt(w.net_amount),
      destination: to,
      responseAddress: hot.address,
    }),
  });
}

export function signTransfer(hot: HotWallet, seqno: number, validUntil: number, message: MessageRelaxed) {
  const body = hot.wallet.createTransfer({
    seqno,
    secretKey: hot.keyPair.secretKey,
    messages: [message],
    sendMode: SendMode.PAY_GAS_SEPARATELY,
    timeout: validUntil,
  });
  const ext = beginCell()
    .store(storeMessage(external({ to: hot.address, init: seqno === 0 ? hot.wallet.init : undefined, body })))
    .endCell();
  return { boc: ext.toBoc().toString('base64'), hash: ext.hash().toString('hex') };
}

export interface SignerDeps {
  pool: pg.Pool;
  client: TonClient;
  hot: HotWallet;
  now?: () => number;
  log?: (msg: string) => void;
  /** Admin alert (Telegram). Optional so tests and local runs stay quiet. */
  notify?: Notify;
}

/** One step of the signer loop. Returns what it did (for logs and tests). */
export async function signerTick(deps: SignerDeps): Promise<string> {
  const { pool, client, hot } = deps;
  const now = deps.now || (() => Math.floor(Date.now() / 1000));
  const log = deps.log || ((m: string) => console.log(`[signer] ${m}`));

  // 1) Finish the payout that is in flight, if any.
  const inflight = await pool.query<WithdrawalRow>(`SELECT * FROM withdrawals WHERE status = 'signing' AND network = 'TON' LIMIT 1`);
  if (inflight.rowCount) {
    const w = inflight.rows[0];
    const tx = w.ext_msg_hash ? await client.findTransactionByMessageHash(w.ext_msg_hash) : null;
    if (tx) {
      if (txSucceeded(tx) && (tx.out_msgs?.length || 0) > 0) {
        await completeWithdrawal(w.id, tx.hash, pool);
        log(`completed ${w.public_id} tx ${tx.hash}`);
        return 'completed';
      }
      await failWithdrawal(w.id, `Wallet transaction ${tx.hash} did not send the payout`, pool);
      log(`FAILED ${w.public_id}: tx ${tx.hash} unsuccessful`);
      return 'failed';
    }
    const seqno = await client.getSeqno(hot.address);
    if (seqno > Number(w.seqno)) {
      // Our seqno was consumed but our message is not (yet) indexed. Give the indexer time,
      // then stop and ask a human: never guess and never re-send.
      if (now() > Number(w.valid_until) + 600) {
        await failWithdrawal(w.id, `Seqno ${w.seqno} consumed but message ${w.ext_msg_hash} not found; check the hot wallet manually`, pool);
        log(`FAILED ${w.public_id}: seqno consumed, message not found`);
        return 'failed';
      }
      return 'waiting_index';
    }
    if (now() > Number(w.valid_until) + 30) {
      // Expired and seqno unchanged: the old message can never be accepted. Re-sign same seqno.
      const asset = await pool.query<AssetInfo>('SELECT code, contract_address FROM assets WHERE code = $1', [w.asset]);
      const msg = await buildPayoutMessage(w, asset.rows[0], hot, client);
      const validUntil = now() + MESSAGE_TTL_SECONDS;
      const signed = signTransfer(hot, Number(w.seqno), validUntil, msg);
      await pool.query(
        `UPDATE withdrawals SET signed_boc = $2, ext_msg_hash = $3, valid_until = $4 WHERE id = $1 AND status = 'signing'`,
        [w.id, signed.boc, signed.hash, validUntil],
      );
      await client.sendBoc(signed.boc);
      log(`re-signed expired ${w.public_id} seqno ${w.seqno}`);
      return 'resigned';
    }
    await client.sendBoc(w.signed_boc!).catch(() => {}); // idempotent re-broadcast
    return 'waiting';
  }

  // 2) Start the next approved payout, unless the admin pressed the emergency stop.
  if (await isPaused(pool)) return 'paused';
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const queue = await c.query<WithdrawalRow & AssetInfo>(
      `SELECT w.*, a.code, a.contract_address FROM withdrawals w JOIN assets a ON a.code = w.asset
        WHERE w.status = 'approved' AND w.network = 'TON' ORDER BY w.id LIMIT 25 FOR UPDATE OF w SKIP LOCKED`,
    );
    if (!queue.rowCount) {
      await c.query('ROLLBACK');
      return 'idle';
    }
    // Oldest payout the hot wallet can cover now. The rest stay 'approved' (never failed) until a refill.
    const balances = new Map<string, bigint>();
    let picked: (WithdrawalRow & AssetInfo) | undefined;
    const short = new Set<string>();
    for (const row of queue.rows) {
      if (short.has(row.asset)) continue;
      if (await canAfford(client, hot.address, row, BigInt(row.net_amount), balances)) {
        picked = row;
        break;
      }
      short.add(row.asset);
    }
    if (!picked) {
      await c.query('ROLLBACK');
      const assets = [...short].sort().join(', ');
      log(`waiting for a refill: not enough ${assets} in the hot wallet`);
      if (deps.notify) {
        await alertOnce(
          pool,
          deps.notify,
          `short:${assets}`,
          `⚠️ Sepex hot wallet: ${queue.rowCount} approved withdrawal(s) are waiting because the hot wallet has not enough ${assets} ` +
            `(or TON for fees). Please refill from the cold wallet: ${hot.address.toString({ bounceable: false })}`,
          now(),
        );
      }
      return 'insufficient_funds';
    }
    const w = picked;
    const seqno = await client.getSeqno(hot.address);
    const msg = await buildPayoutMessage(w, w, hot, client);
    const validUntil = now() + MESSAGE_TTL_SECONDS;
    const signed = signTransfer(hot, seqno, validUntil, msg);
    // Persist BEFORE broadcasting (the unique index allows one 'signing' row at a time).
    await c.query(
      `UPDATE withdrawals SET status = 'signing', seqno = $2, valid_until = $3, signed_boc = $4, ext_msg_hash = $5 WHERE id = $1`,
      [w.id, seqno, validUntil, signed.boc, signed.hash],
    );
    await c.query(
      `INSERT INTO withdrawal_events (withdrawal_id, from_status, to_status, actor, note) VALUES ($1, 'approved', 'signing', 'signer', $2)`,
      [w.id, `seqno ${seqno}`],
    );
    await c.query('COMMIT');
    await client.sendBoc(signed.boc).catch((err) => log(`broadcast error for ${w.public_id} (will retry): ${String(err)}`));
    log(`signed ${w.public_id} seqno ${seqno}`);
    return 'signed';
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}
