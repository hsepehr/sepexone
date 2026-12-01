/**
 * On-chain deposit scanner (TON + jettons) that credits the internal ledger.
 *
 * Users send funds to ONE deposit address with their personal memo as the comment.
 *  - TON:     incoming internal message to the deposit wallet, text comment = memo.
 *  - Jettons: incoming internal_transfer to OUR jetton wallet (address asked from the master
 *             contract), forward_payload comment = memo. Fake jettons can't reach that wallet.
 * Each chain tx is credited at most once (ledger idempotency key + UNIQUE row).
 */
import crypto from 'node:crypto';
import { Address } from '@ton/core';
import type pg from 'pg';
import { LedgerError, postTransaction, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { TonClient, txSucceeded, type V3Transaction } from '../chain/tonClient.ts';
import { bodyOpcode, parseInternalTransfer, parseTextComment } from './tonPayloads.ts';

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function newMemo(): string {
  const bytes = crypto.randomBytes(10);
  let out = 'SX';
  for (let i = 0; i < 10; i++) out += BASE32[bytes[i] & 31];
  return out;
}

export async function getOrCreateDepositMemo(pool: pg.Pool, uid: string): Promise<string> {
  for (let i = 0; i < 5; i++) {
    const found = await pool.query<{ memo: string }>('SELECT memo FROM deposit_memos WHERE uid = $1', [uid]);
    if (found.rowCount) return found.rows[0].memo;
    try {
      await pool.query('INSERT INTO deposit_memos (uid, memo) VALUES ($1, $2) ON CONFLICT (uid) DO NOTHING', [uid, newMemo()]);
    } catch (err) {
      if ((err as { code?: string }).code !== '23505') throw err; // memo collision: try again
    }
  }
  throw new Error('Could not allocate a deposit memo');
}

export interface AssetRow {
  code: string;
  decimals: number;
  contract_address: string | null;
  deposits_enabled: boolean;
  withdrawals_enabled: boolean;
  min_deposit: string;
  min_withdrawal: string;
  withdrawal_fee: string;
  daily_withdrawal_cap: string;
  auto_approve_max: string;
}

export async function loadAssets(pool: pg.Pool | pg.PoolClient): Promise<AssetRow[]> {
  const r = await pool.query<AssetRow>(
    `SELECT code, decimals, contract_address, deposits_enabled, withdrawals_enabled,
            min_deposit::text, min_withdrawal::text, withdrawal_fee::text,
            daily_withdrawal_cap::text, auto_approve_max::text
       FROM assets WHERE chain = 'TON' AND is_active ORDER BY code`,
  );
  return r.rows;
}

export interface DetectedDeposit {
  txHash: string;
  lt: bigint;
  asset: string;
  amount: bigint;
  from: string | null;
  memo: string | null;
}

export type DepositOutcome = 'credited' | 'unmatched' | 'below_minimum' | 'disabled_asset' | 'already_recorded';

/** Records one detected deposit and credits the ledger when it matches a user. Idempotent. */
export async function recordDeposit(pool: pg.Pool, d: DetectedDeposit, assets: AssetRow[]): Promise<DepositOutcome> {
  const seen = await pool.query('SELECT 1 FROM chain_deposits WHERE chain = $1 AND tx_hash = $2 AND asset = $3', [
    'TON',
    d.txHash,
    d.asset,
  ]);
  if (seen.rowCount) return 'already_recorded';

  const asset = assets.find((a) => a.code === d.asset);
  let uid: string | null = null;
  if (d.memo) {
    const m = await pool.query<{ uid: string }>('SELECT uid FROM deposit_memos WHERE memo = $1', [d.memo.toUpperCase()]);
    uid = m.rows[0]?.uid || null;
  }

  let status: Exclude<DepositOutcome, 'already_recorded'>;
  if (!asset || !asset.deposits_enabled) status = 'disabled_asset';
  else if (!uid) status = 'unmatched';
  else if (d.amount < BigInt(asset.min_deposit)) status = 'below_minimum';
  else status = 'credited';

  let ledgerTxId: string | null = null;
  if (status === 'credited' && uid) {
    const posted = await postTransaction(
      {
        idempotencyKey: `deposit:TON:${d.asset}:${d.txHash}`,
        type: 'deposit',
        createdBy: 'deposit-scanner',
        reference: { chain: 'TON', txHash: d.txHash, lt: d.lt.toString(), from: d.from, memo: d.memo },
        legs: [
          { account: SYSTEM.deposits(d.asset), amount: -d.amount },
          { account: userAccount(uid, d.asset), amount: d.amount },
        ],
      },
      pool,
    );
    ledgerTxId = posted.txId;
  }

  const ins = await pool.query(
    `INSERT INTO chain_deposits (chain, tx_hash, lt, asset, amount, from_address, memo, uid, status, ledger_tx_id)
     VALUES ('TON', $1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (chain, tx_hash, asset) DO NOTHING`,
    [d.txHash, d.lt.toString(), d.asset, d.amount.toString(), d.from, d.memo, uid, status, ledgerTxId],
  );
  return ins.rowCount ? status : 'already_recorded';
}

/* ------------------------------ detection ------------------------------ */

export function detectTonDeposit(tx: V3Transaction): DetectedDeposit | null {
  const m = tx.in_msg;
  if (!m || !m.source || m.bounced) return null; // external or bounced message
  if (!txSucceeded(tx)) return null;
  const value = BigInt(m.value || '0');
  if (value <= 0n) return null;
  const body = m.message_content?.body;
  // Messages with a non-zero op (jetton notifications, excesses, ...) are not TON deposits.
  if (body && bodyOpcode(body) !== null && bodyOpcode(body) !== 0) return null;
  const memo = parseTextComment(body);
  return { txHash: tx.hash, lt: BigInt(tx.lt), asset: 'TON', amount: value, from: m.source, memo };
}

export function detectJettonDeposit(tx: V3Transaction, asset: string): DetectedDeposit | null {
  const m = tx.in_msg;
  if (!m || !m.source || m.bounced) return null;
  if (!txSucceeded(tx)) return null;
  const it = parseInternalTransfer(m.message_content?.body);
  if (!it || it.amount <= 0n) return null;
  return {
    txHash: tx.hash,
    lt: BigInt(tx.lt),
    asset,
    amount: it.amount,
    from: it.from ? it.from.toRawString() : null,
    memo: it.comment,
  };
}

/* ------------------------------ scanning ------------------------------ */

async function getCursor(pool: pg.Pool, name: string): Promise<bigint> {
  const r = await pool.query<{ value: string }>('SELECT value FROM chain_cursors WHERE name = $1', [name]);
  return r.rowCount ? BigInt(r.rows[0].value) : 0n;
}

async function setCursor(pool: pg.Pool, name: string, lt: bigint): Promise<void> {
  await pool.query(
    `INSERT INTO chain_cursors (name, value) VALUES ($1, $2)
     ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [name, lt.toString()],
  );
}

const jettonWalletCache = new Map<string, Address>();

export interface ScanReport {
  scanned: number;
  outcomes: Record<string, number>;
}

/**
 * Scans the deposit wallet (TON) and its jetton wallets once. Call it every ~30-60 s.
 * Uses a Postgres advisory lock so two scanners never run at the same time.
 */
export async function scanDeposits(pool: pg.Pool, client: TonClient, depositAddress: Address): Promise<ScanReport> {
  const report: ScanReport = { scanned: 0, outcomes: {} };
  const lockClient = await pool.connect();
  const lock = await lockClient.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(727274002) AS ok');
  if (!lock.rows[0].ok) {
    lockClient.release();
    return report;
  }
  try {
    const assets = await loadAssets(pool);
    const sources: Array<{ cursor: string; account: Address; detect: (tx: V3Transaction) => DetectedDeposit | null }> = [
      { cursor: `ton:${depositAddress.toRawString()}`, account: depositAddress, detect: detectTonDeposit },
    ];
    for (const a of assets) {
      if (a.code === 'TON' || !a.contract_address) continue;
      const master = Address.parse(a.contract_address);
      const key = `${master.toRawString()}|${depositAddress.toRawString()}`;
      let jw = jettonWalletCache.get(key);
      if (!jw) {
        jw = await client.jettonWalletOf(master, depositAddress);
        jettonWalletCache.set(key, jw);
      }
      sources.push({ cursor: `jetton:${a.code}:${jw.toRawString()}`, account: jw, detect: (tx) => detectJettonDeposit(tx, a.code) });
    }

    for (const src of sources) {
      let after = await getCursor(pool, src.cursor);
      for (let page = 0; page < 10; page++) {
        const txs = await client.getTransactionsAfter(src.account, after, 100);
        if (!txs.length) break;
        for (const tx of txs) {
          report.scanned++;
          const d = src.detect(tx);
          if (d) {
            const outcome = await recordDeposit(pool, d, assets);
            report.outcomes[outcome] = (report.outcomes[outcome] || 0) + 1;
          }
          const lt = BigInt(tx.lt);
          if (lt > after) after = lt;
        }
        await setCursor(pool, src.cursor, after);
        if (txs.length < 100) break;
      }
    }
    return report;
  } finally {
    await lockClient.query('SELECT pg_advisory_unlock(727274002)').catch(() => {});
    lockClient.release();
  }
}

export function isLedgerError(err: unknown): err is LedgerError {
  return err instanceof LedgerError;
}
