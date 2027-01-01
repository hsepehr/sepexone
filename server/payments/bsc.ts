/**
 * BNB Smart Chain (BSC / BEP20): verified EVM wallets, deposits and the BSC hot-wallet signer.
 *
 * Same model as TON:
 *  - One ledger asset can live on several networks (USDT on TON and on BSC is one balance). The BSC
 *    listing of an asset is a row in `asset_networks` (contract, on-chain decimals, limits, switches),
 *    and the admin adds new tokens from the panel without code changes.
 *  - Deposits: plain transfers to the BSC deposit address, credited to the owner of the SENDER wallet
 *    (proven with a signed message). They are not scanned: the user's browser claims a deposit by its
 *    tx hash right after sending it (or pastes the hash), so nothing polls the chain or the database.
 *  - Withdrawals: auto-paid by the BSC hot wallet within its own per-withdrawal / 24h limits and its own
 *    emergency stop; one payout in flight; the signed tx is stored BEFORE it is broadcast, and a nonce
 *    can be used once, so a payout cannot happen twice. Nothing is refunded automatically.
 */
import { encodeFunctionData, erc20Abi, keccak256, type Hex, type PrivateKeyAccount } from 'viem';
import type pg from 'pg';
import { postTransaction, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { BSC_CHAIN_ID, ERC20_TRANSFER_TOPIC, normalizeEvmAddress, type BscClient } from '../chain/bscClient.ts';
import { alertOnce, human, type Notify } from './hotWallet.ts';
import { completeWithdrawal, failWithdrawal, WithdrawalError, type WithdrawalRow } from './withdrawals.ts';

export const BSC = 'BSC';
/** Blocks a deposit must be buried under before it is credited (~3 s blocks; BSC finality is ~2 epochs). */
export const BSC_DEPOSIT_CONFIRMATIONS = 15n;

/* ---------------- listings ---------------- */

export interface BscListing {
  asset: string;
  decimals: number; // ledger decimals (assets.decimals)
  contract_address: string | null; // lowercase; null = native BNB
  onchain_decimals: number;
  deposits_enabled: boolean;
  withdrawals_enabled: boolean;
  min_deposit: string;
  min_withdrawal: string;
  withdrawal_fee: string;
  auto_approve_max: string;
  hot_daily_cap: string;
  hot_low_balance: string;
  daily_withdrawal_cap: string; // per user, shared with the asset's other networks
}

export const loadBscListings = (db: pg.Pool | pg.PoolClient, opts: { includeInactive?: boolean } = {}): Promise<BscListing[]> => loadListings(db, BSC, opts);

/** The listings of any network in asset_networks (BSC, or FUTURES, where the contract is the token's name). */
export async function loadListings(db: pg.Pool | pg.PoolClient, network: string, opts: { includeInactive?: boolean } = {}): Promise<BscListing[]> {
  const r = await db.query<BscListing>(
    `SELECT n.asset, a.decimals, n.contract_address, n.onchain_decimals, n.deposits_enabled, n.withdrawals_enabled,
            n.min_deposit::text, n.min_withdrawal::text, n.withdrawal_fee::text, n.auto_approve_max::text,
            n.hot_daily_cap::text, n.hot_low_balance::text, a.daily_withdrawal_cap::text
       FROM asset_networks n JOIN assets a ON a.code = n.asset
      WHERE n.network = $1 ${opts.includeInactive ? '' : 'AND a.is_active'} ORDER BY n.asset`,
    [network],
  );
  return r.rows;
}

export const isNativeBnb = (l: { contract_address: string | null }) => !l.contract_address;

/** Ledger units -> on-chain units. Throws if the amount has more precision than the token. */
export function toOnchain(ledgerUnits: bigint, l: { decimals: number; onchain_decimals: number }): bigint {
  const d = l.onchain_decimals - l.decimals;
  if (d >= 0) return ledgerUnits * 10n ** BigInt(d);
  const f = 10n ** BigInt(-d);
  if (ledgerUnits % f !== 0n) throw new WithdrawalError(400, `Amount has more decimals than the token supports (${l.onchain_decimals})`);
  return ledgerUnits / f;
}

/** On-chain units -> ledger units, rounded down (dust below the ledger precision is not credited). */
export function toLedger(onchainUnits: bigint, l: { decimals: number; onchain_decimals: number }): bigint {
  const d = l.onchain_decimals - l.decimals;
  return d >= 0 ? onchainUnits / 10n ** BigInt(d) : onchainUnits * 10n ** BigInt(-d);
}

/* ---------------- settings: emergency stop + deposit address ---------------- */

export async function bscSettings(db: pg.Pool | pg.PoolClient): Promise<{ paused: boolean; depositAddress: string | null }> {
  const r = await db.query<{ bsc_paused: boolean; bsc_deposit_address: string | null }>(
    'SELECT bsc_paused, bsc_deposit_address FROM hot_wallet_settings WHERE id',
  );
  return { paused: r.rows[0]?.bsc_paused ?? true, depositAddress: r.rows[0]?.bsc_deposit_address || null };
}

export async function setBscPaused(db: pg.Pool, paused: boolean, adminUid: string): Promise<void> {
  await db.query(
    `INSERT INTO hot_wallet_settings (id, paused, bsc_paused, updated_by, updated_at) VALUES (true, true, $1, $2, now())
     ON CONFLICT (id) DO UPDATE SET bsc_paused = EXCLUDED.bsc_paused, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [paused, adminUid],
  );
}

export async function setBscDepositAddress(db: pg.Pool, address: string | null, adminUid: string): Promise<string | null> {
  let value: string | null = null;
  if (address && address.trim()) {
    value = normalizeEvmAddress(address);
    if (!value) throw new WithdrawalError(400, 'Invalid BSC address');
    const hot = normalizeEvmAddress(process.env.BSC_HOT_WALLET_ADDRESS || '');
    if (hot && hot === value) throw new WithdrawalError(400, 'Use a separate deposit address, not the hot wallet');
  }
  await db.query(
    `INSERT INTO hot_wallet_settings (id, paused, bsc_deposit_address, updated_by, updated_at) VALUES (true, true, $1, $2, now())
     ON CONFLICT (id) DO UPDATE SET bsc_deposit_address = EXCLUDED.bsc_deposit_address, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [value, adminUid],
  );
  return value;
}

/** Exchange-owned BSC addresses: users can't withdraw to them. */
export async function ownBscAddresses(db: pg.Pool | pg.PoolClient): Promise<string[]> {
  const out = [normalizeEvmAddress(process.env.BSC_HOT_WALLET_ADDRESS || '')];
  out.push((await bscSettings(db)).depositAddress);
  return out.filter((a): a is string => Boolean(a));
}

/* ---------------- EVM wallet verification (personal_sign) ---------------- */

export function evmVerifyMessage(address: string, payload: string): string {
  return [
    'Sepex: prove that you own this wallet.',
    'This signature costs nothing and does not allow any transaction.',
    '',
    `Wallet: ${address.toLowerCase()}`,
    `Code: ${payload}`,
  ].join('\n');
}

/* ---------------- deposits: claimed by tx hash ---------------- */

export interface BscDepositResult {
  status: 'pending' | 'done';
  confirmations?: number;
  deposits: Array<{ asset: string; amount: string; status: string; owner: 'you' | 'other' | 'unverified' }>;
}

interface Detected {
  key: string; // `${hash}:native` or `${hash}:${logIndex}`
  listing: BscListing;
  onchain: bigint;
  from: string;
}

export function detectBscDeposits(
  hash: string,
  tx: { from: string; to: string | null; value: bigint },
  receipt: { logs: Array<{ address: string; topics: string[]; data: string; logIndex: number }> },
  depositAddress: string,
  listings: BscListing[],
): Detected[] {
  const out: Detected[] = [];
  const native = listings.find(isNativeBnb);
  if (native && tx.to === depositAddress && tx.value > 0n) {
    out.push({ key: `${hash}:native`, listing: native, onchain: tx.value, from: tx.from });
  }
  const padded = '0x' + depositAddress.slice(2).padStart(64, '0');
  for (const log of receipt.logs) {
    if (log.topics.length !== 3 || log.topics[0]?.toLowerCase() !== ERC20_TRANSFER_TOPIC) continue;
    if (log.topics[2]?.toLowerCase() !== padded) continue;
    const listing = listings.find((l) => l.contract_address && l.contract_address === log.address.toLowerCase());
    if (!listing) continue;
    let onchain: bigint;
    try {
      onchain = BigInt(log.data);
    } catch {
      continue;
    }
    if (onchain <= 0n) continue;
    out.push({ key: `${hash}:${log.logIndex}`, listing, onchain, from: '0x' + log.topics[1].slice(-40).toLowerCase() });
  }
  return out;
}

async function recordDeposit(pool: pg.Pool, d: Detected, uid: string | null): Promise<{ status: string; isNew: boolean }> {
  const amount = toLedger(d.onchain, d.listing);
  let status: string;
  if (!d.listing.deposits_enabled) status = 'disabled_asset';
  else if (!uid) status = 'unmatched';
  else if (amount <= 0n || amount < BigInt(d.listing.min_deposit)) status = 'below_minimum';
  else status = 'credited';

  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const ins = await c.query<{ id: string }>(
      `INSERT INTO chain_deposits (chain, tx_hash, asset, amount, from_address, uid, status)
       VALUES ('BSC', $1, $2, $3, $4, $5, $6) ON CONFLICT (chain, tx_hash, asset) DO NOTHING RETURNING id`,
      [d.key, d.listing.asset, amount.toString(), d.from, uid, status],
    );
    await c.query('COMMIT');
    if (!ins.rowCount) {
      const prev = await pool.query<{ status: string }>(`SELECT status FROM chain_deposits WHERE chain = 'BSC' AND tx_hash = $1 AND asset = $2`, [
        d.key,
        d.listing.asset,
      ]);
      return { status: prev.rows[0]?.status || 'credited', isNew: false };
    }
    if (status === 'credited' && uid) await creditRow(pool, ins.rows[0].id, d.key, d.listing.asset, amount, uid, d.from, 'bsc-deposit');
    return { status, isNew: true };
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

async function creditRow(pool: pg.Pool, id: string, key: string, asset: string, amount: bigint, uid: string, from: string, by: string) {
  const posted = await postTransaction(
    {
      idempotencyKey: `deposit:BSC:${asset}:${key}`,
      type: 'deposit',
      createdBy: by,
      reference: { chain: 'BSC', txHash: key.split(':')[0], from },
      legs: [
        { account: SYSTEM.deposits(asset), amount: -amount },
        { account: userAccount(uid, asset), amount },
      ],
    },
    pool,
  );
  await pool.query(
    `UPDATE chain_deposits SET status = 'credited', uid = $2, ledger_tx_id = $3 WHERE id = $1 AND status IN ('credited', 'unmatched')`,
    [id, uid, posted.txId],
  );
}

/**
 * "I sent a deposit, here is the tx hash." Anyone may call it: the deposit is always credited to the
 * owner of the SENDING wallet (wallet_links), never to the caller. A sender nobody verified yet is kept
 * `unmatched` and is credited when its owner verifies that wallet.
 */
export async function claimBscDeposit(pool: pg.Pool, client: BscClient, callerUid: string, txHashInput: string): Promise<BscDepositResult> {
  const hash = String(txHashInput || '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(hash)) throw new WithdrawalError(400, 'Invalid transaction hash');
  const { depositAddress } = await bscSettings(pool);
  if (!depositAddress) throw new WithdrawalError(503, 'BSC deposits are not configured yet');

  const receipt = await client.getTransactionReceipt(hash);
  if (!receipt) return { status: 'pending', confirmations: 0, deposits: [] };
  if (receipt.status !== 'success') throw new WithdrawalError(400, 'This transaction failed on the network');
  const head = await client.getBlockNumber();
  const confirmations = head - receipt.blockNumber + 1n;
  if (confirmations < BSC_DEPOSIT_CONFIRMATIONS) return { status: 'pending', confirmations: Number(confirmations), deposits: [] };
  const tx = await client.getTransaction(hash);
  if (!tx) return { status: 'pending', confirmations: Number(confirmations), deposits: [] };

  const found = detectBscDeposits(hash, tx, receipt, depositAddress, await loadBscListings(pool));
  if (!found.length) throw new WithdrawalError(400, 'This transaction is not a deposit of a listed token to the Sepex BSC deposit address');
  const deposits: BscDepositResult['deposits'] = [];
  for (const d of found) {
    const owner = await pool.query<{ uid: string }>(`SELECT uid FROM wallet_links WHERE chain = 'BSC' AND address = $1`, [d.from]);
    const uid = owner.rows[0]?.uid || null;
    const r = await recordDeposit(pool, d, uid);
    deposits.push({
      asset: d.listing.asset,
      amount: toLedger(d.onchain, d.listing).toString(),
      status: r.status,
      owner: !uid ? 'unverified' : uid === callerUid ? 'you' : 'other',
    });
  }
  return { status: 'done', confirmations: Number(confirmations), deposits };
}

/** Credits BSC deposits that arrived from `address` before its owner verified it. */
export async function claimUnmatchedBscDeposits(pool: pg.Pool, uid: string, address: string): Promise<number> {
  const rows = await pool.query<{ id: string; tx_hash: string; asset: string; amount: string }>(
    `SELECT d.id, d.tx_hash, d.asset, d.amount::text FROM chain_deposits d
       JOIN asset_networks n ON n.asset = d.asset AND n.network = 'BSC'
      WHERE d.chain = 'BSC' AND d.status = 'unmatched' AND d.from_address = $1
        AND n.deposits_enabled AND d.amount >= n.min_deposit AND d.amount > 0
      ORDER BY d.id`,
    [address],
  );
  for (const r of rows.rows) await creditRow(pool, r.id, r.tx_hash, r.asset, BigInt(r.amount), uid, address, 'wallet-verification');
  return rows.rowCount || 0;
}

/* ---------------- hot wallet balances ---------------- */

/** BNB kept for gas: a payout starts only if gas for it at today's price is covered; this is the floor. */
export const BNB_GAS_FLOOR = 300_000_000_000_000n; // 0.0003 BNB

export async function bscHotBalance(client: BscClient, hot: string, l: { asset: string; contract_address: string | null }, cache: Map<string, bigint>) {
  const key = l.contract_address || '#native';
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const v = l.contract_address ? await client.getTokenBalance(l.contract_address, hot) : await client.getBalance(hot);
  cache.set(key, v);
  return v;
}

export async function checkBscLowBalances(pool: pg.Pool, client: BscClient, hot: string, notify: Notify, nowSec: number): Promise<string[]> {
  const low: string[] = [];
  const cache = new Map<string, bigint>();
  for (const l of await loadBscListings(pool)) {
    if (!l.withdrawals_enabled || BigInt(l.hot_low_balance) <= 0n) continue;
    const bal = toLedger(await bscHotBalance(client, hot, l, cache), l);
    if (bal >= BigInt(l.hot_low_balance)) continue;
    low.push(l.asset);
    await alertOnce(
      pool,
      notify,
      `bsc-low:${l.asset}`,
      `⚠️ Sepex BSC hot wallet: ${l.asset} (BEP20) balance is low (${human(bal, l.decimals)}, alert below ${human(l.hot_low_balance, l.decimals)}). ` +
        `Please refill from the cold wallet: ${hot}`,
      nowSec,
    );
  }
  return low;
}

/* ---------------- signer ---------------- */

export interface BscSignerDeps {
  pool: pg.Pool;
  client: BscClient;
  account: Pick<PrivateKeyAccount, 'address' | 'signTransaction'>;
  now?: () => number;
  log?: (msg: string) => void;
  notify?: Notify;
}

/** A consumed nonce without our receipt is given this long before a human is asked. */
const NONCE_GONE_GRACE_SECONDS = 600;
const STUCK_ALERT_SECONDS = 1800;

interface Payout {
  to: string;
  value: bigint;
  data?: Hex;
}

export function payoutCall(w: Pick<WithdrawalRow, 'to_address' | 'net_amount'>, l: BscListing): Payout {
  const amount = toOnchain(BigInt(w.net_amount), l);
  if (isNativeBnb(l)) return { to: w.to_address, value: amount };
  return {
    to: l.contract_address!,
    value: 0n,
    data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [w.to_address as Hex, amount] }),
  };
}

/** One step of the BSC signer. Returns what it did, like the TON signerTick. */
export async function bscSignerTick(deps: BscSignerDeps): Promise<string> {
  const { pool, client, account } = deps;
  const hot = account.address.toLowerCase();
  const now = deps.now || (() => Math.floor(Date.now() / 1000));
  const log = deps.log || ((m: string) => console.log(`[signer:bsc] ${m}`));

  // 1) Follow the payout in flight, if any.
  const inflight = await pool.query<WithdrawalRow>(`SELECT * FROM withdrawals WHERE status = 'signing' AND network = 'BSC' LIMIT 1`);
  if (inflight.rowCount) {
    const w = inflight.rows[0];
    const receipt = w.ext_msg_hash ? await client.getTransactionReceipt(w.ext_msg_hash) : null;
    if (receipt) {
      if (receipt.status === 'success') {
        await completeWithdrawal(w.id, w.ext_msg_hash!, pool);
        log(`completed ${w.public_id} tx ${w.ext_msg_hash}`);
        return 'completed';
      }
      await failWithdrawal(w.id, `BSC transaction ${w.ext_msg_hash} reverted`, pool);
      log(`FAILED ${w.public_id}: tx reverted`);
      return 'failed';
    }
    const nonce = await client.getTransactionCount(hot);
    const signedAt = Number(w.valid_until || 0);
    if (nonce > Number(w.seqno)) {
      // Our nonce was used but our receipt is not visible: give the RPC time, then ask a human. Never re-send.
      if (now() > signedAt + NONCE_GONE_GRACE_SECONDS) {
        await failWithdrawal(w.id, `Nonce ${w.seqno} used but tx ${w.ext_msg_hash} not found; check the BSC hot wallet manually`, pool);
        log(`FAILED ${w.public_id}: nonce used, tx not found`);
        return 'failed';
      }
      return 'waiting_index';
    }
    // Not mined yet and the nonce is still free: broadcast the SAME signed tx again (idempotent).
    await client.sendRawTransaction(w.signed_boc!).catch(() => {});
    if (deps.notify && now() > signedAt + STUCK_ALERT_SECONDS) {
      await alertOnce(pool, deps.notify, `bsc-stuck:${w.public_id}`,
        `⚠️ Sepex BSC hot wallet: payout ${w.public_id} (nonce ${w.seqno}) is not mined after 30 minutes. Hot wallet: ${hot}`, now());
    }
    return 'waiting';
  }

  // 2) Start the next approved BSC payout, unless the BSC emergency stop is on.
  if ((await bscSettings(pool)).paused) return 'paused';
  const listings = await loadBscListings(pool, { includeInactive: true });
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const queue = await c.query<WithdrawalRow>(
      `SELECT * FROM withdrawals WHERE status = 'approved' AND network = 'BSC' ORDER BY id LIMIT 25 FOR UPDATE SKIP LOCKED`,
    );
    if (!queue.rowCount) {
      await c.query('ROLLBACK');
      return 'idle';
    }
    const gasPrice = ((await client.getGasPrice()) * 12n) / 10n;
    const balances = new Map<string, bigint>();
    const bnb = await bscHotBalance(client, hot, { asset: 'BNB', contract_address: null }, balances);
    let picked: { w: WithdrawalRow; call: Payout; gas: bigint } | undefined;
    const short = new Set<string>();
    for (const w of queue.rows) {
      if (short.has(w.asset)) continue;
      const l = listings.find((x) => x.asset === w.asset);
      if (!l) {
        short.add(w.asset);
        log(`${w.public_id}: ${w.asset} has no BSC listing; leaving it for an admin`);
        continue;
      }
      const call = payoutCall(w, l);
      if (!isNativeBnb(l) && (await bscHotBalance(client, hot, l, balances)) < toOnchain(BigInt(w.net_amount), l)) {
        short.add(w.asset);
        continue;
      }
      let gas: bigint;
      try {
        const est = await client.estimateGas({ from: hot, to: call.to, value: call.value, data: call.data });
        gas = est <= 21_000n ? est : (est * 125n) / 100n;
      } catch {
        // Estimation fails when the hot wallet can't cover it; a plain transfer is 21000 gas.
        gas = isNativeBnb(l) ? 21_000n : 100_000n;
      }
      const need = call.value + gas * gasPrice;
      if (bnb < need || bnb < BNB_GAS_FLOOR) {
        short.add(isNativeBnb(l) ? w.asset : `BNB (gas for ${w.asset})`);
        continue;
      }
      picked = { w, call, gas };
      break;
    }
    if (!picked) {
      await c.query('ROLLBACK');
      const assets = [...short].sort().join(', ');
      log(`waiting for a refill: not enough ${assets} in the BSC hot wallet`);
      if (deps.notify) {
        await alertOnce(pool, deps.notify, `bsc-short:${assets}`,
          `⚠️ Sepex BSC hot wallet: ${queue.rowCount} approved BSC withdrawal(s) are waiting because the hot wallet has not enough ${assets}. ` +
            `Please refill from the cold wallet (BNB is needed for gas too): ${hot}`, now());
      }
      return 'insufficient_funds';
    }
    const { w, call, gas } = picked;
    const nonce = await client.getTransactionCount(hot);
    const raw = await account.signTransaction({
      type: 'legacy',
      chainId: BSC_CHAIN_ID,
      nonce,
      to: call.to as Hex,
      value: call.value,
      data: call.data,
      gas,
      gasPrice,
    });
    const hash = keccak256(raw);
    // Persist BEFORE broadcasting (the unique index allows one 'signing' row per network).
    await c.query(
      `UPDATE withdrawals SET status = 'signing', seqno = $2, valid_until = $3, signed_boc = $4, ext_msg_hash = $5 WHERE id = $1`,
      [w.id, nonce, now(), raw, hash],
    );
    await c.query(
      `INSERT INTO withdrawal_events (withdrawal_id, from_status, to_status, actor, note) VALUES ($1, 'approved', 'signing', 'signer', $2)`,
      [w.id, `BSC nonce ${nonce}`],
    );
    await c.query('COMMIT');
    await client.sendRawTransaction(raw).catch((err) => log(`broadcast error for ${w.public_id} (will retry): ${String(err)}`));
    log(`signed ${w.public_id} nonce ${nonce} tx ${hash}`);
    return 'signed';
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}
