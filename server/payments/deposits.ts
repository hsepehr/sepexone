/**
 * On-chain deposit scanner (TON + jettons) that credits the internal ledger.
 *
 * Deposits are plain, normal transfers: NO memo / comment (explorers and wallets flag commented
 * transfers to unknown addresses as spam). The user is identified by the SENDER wallet, which
 * must be one of the wallets they proved with TON Connect ton_proof (wallet_links).
 *  - GRAM (native coin): incoming internal message to the deposit wallet; sender = message source.
 *  - Jettons: incoming internal_transfer to OUR jetton wallet (address asked from the master
 *             contract); sender = the `from` owner field. Fake jettons can't reach that wallet.
 * A deposit from a wallet that is not verified yet is kept as `unmatched` and is credited
 * automatically when its owner verifies that wallet (proving ownership of the sender).
 * Each chain tx is credited at most once (ledger idempotency key + UNIQUE row).
 */
import { Address } from '@ton/core';
import type pg from 'pg';
import { LedgerError, postTransaction, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { TonClient, txSucceeded, type V3Transaction } from '../chain/tonClient.ts';
import { bodyOpcode, parseInternalTransfer } from './tonPayloads.ts';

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
  hot_daily_cap: string;
}

/** The "zero" jetton master some listings use for the native coin (0:000...0). */
const NATIVE_ZERO_ADDRESS = '0:' + '0'.repeat(64);

/**
 * The native coin of the TON network, GRAM (formerly called Toncoin / TON), as opposed to a jetton:
 * code GRAM (or the legacy TON), or no contract, or the zero-address "contract"
 * EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c.
 */
export function isNativeTon(a: { code: string; contract_address: string | null }): boolean {
  if (a.code === 'TON' || a.code === 'GRAM') return true;
  if (!a.contract_address || !a.contract_address.trim()) return true;
  try {
    return Address.parse(a.contract_address.trim()).toRawString() === NATIVE_ZERO_ADDRESS;
  } catch {
    return false;
  }
}

/** Ledger code of the network's native coin. */
export const NATIVE_ASSET = 'GRAM';

/** Ledger code that native-coin deposits are credited to: GRAM, unless only another native listing is enabled. */
export function nativeAssetCode(assets: Array<Pick<AssetRow, 'code' | 'contract_address' | 'deposits_enabled' | 'withdrawals_enabled'>>): string {
  const natives = assets.filter(isNativeTon).sort((a, b) => Number(b.code === NATIVE_ASSET) - Number(a.code === NATIVE_ASSET));
  return (
    natives.find((a) => a.deposits_enabled)?.code ||
    natives.find((a) => a.withdrawals_enabled)?.code ||
    natives[0]?.code ||
    NATIVE_ASSET
  );
}

export async function loadAssets(pool: pg.Pool | pg.PoolClient): Promise<AssetRow[]> {
  const r = await pool.query<AssetRow>(
    `SELECT code, decimals, contract_address, deposits_enabled, withdrawals_enabled,
            min_deposit::text, min_withdrawal::text, withdrawal_fee::text,
            daily_withdrawal_cap::text, auto_approve_max::text, hot_daily_cap::text
       FROM assets WHERE chain = 'TON' AND is_active ORDER BY code`,
  );
  return r.rows;
}

/** Balances of `owner` in the tokens open for deposit, by ledger code, in smallest units. */
export async function tonWalletBalances(
  client: Pick<TonClient, 'getTonBalance' | 'getJettonBalances'>,
  assets: AssetRow[],
  owner: Address,
): Promise<Record<string, string>> {
  const [ton, jettons] = await Promise.all([client.getTonBalance(owner), client.getJettonBalances(owner)]);
  return Object.fromEntries(
    assets
      .filter((a) => a.deposits_enabled)
      .map((a) => [a.code, (isNativeTon(a) ? ton : (jettons.get(Address.parse(a.contract_address!).toRawString()) ?? 0n)).toString()]),
  );
}

export interface DetectedDeposit {
  txHash: string;
  lt: bigint;
  asset: string;
  amount: bigint;
  /** Raw sender wallet address ("0:..."). */
  from: string | null;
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
  if (d.from) {
    const m = await pool.query<{ uid: string }>(`SELECT uid FROM wallet_links WHERE chain = 'TON' AND address = $1`, [d.from]);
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
        reference: { chain: 'TON', txHash: d.txHash, lt: d.lt.toString(), from: d.from },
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
    `INSERT INTO chain_deposits (chain, tx_hash, lt, asset, amount, from_address, uid, status, ledger_tx_id)
     VALUES ('TON', $1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (chain, tx_hash, asset) DO NOTHING`,
    [d.txHash, d.lt.toString(), d.asset, d.amount.toString(), d.from, uid, status, ledgerTxId],
  );
  return ins.rowCount ? status : 'already_recorded';
}

/* ------------------------------ detection ------------------------------ */

export function detectTonDeposit(tx: V3Transaction, asset = NATIVE_ASSET): DetectedDeposit | null {
  const m = tx.in_msg;
  if (!m || !m.source || m.bounced) return null; // external or bounced message
  if (!txSucceeded(tx)) return null;
  const value = BigInt(m.value || '0');
  if (value <= 0n) return null;
  const body = m.message_content?.body;
  // Messages with a non-zero op (jetton notifications, excesses, ...) are not TON deposits.
  // A plain transfer has an empty body (or op 0 with an optional comment, which we ignore).
  if (body) {
    const op = bodyOpcode(body);
    if (op !== null && op !== 0) return null;
  }
  let from: string;
  try {
    from = Address.parse(m.source).toRawString();
  } catch {
    return null;
  }
  return { txHash: tx.hash, lt: BigInt(tx.lt), asset, amount: value, from };
}

export function detectJettonDeposit(tx: V3Transaction, asset: string): DetectedDeposit | null {
  const m = tx.in_msg;
  if (!m || !m.source || m.bounced) return null;
  if (!txSucceeded(tx)) return null;
  const it = parseInternalTransfer(m.message_content?.body);
  if (!it || it.amount <= 0n || !it.from) return null;
  return { txHash: tx.hash, lt: BigInt(tx.lt), asset, amount: it.amount, from: it.from.toRawString() };
}

/**
 * Credits deposits that arrived from `address` before the user verified it.
 * Safe because ton_proof has just proven the user controls the sending wallet.
 */
export async function claimUnmatchedDeposits(pool: pg.Pool, uid: string, addressRaw: string): Promise<number> {
  const rows = await pool.query<{ id: string; tx_hash: string; asset: string; amount: string }>(
    `SELECT d.id, d.tx_hash, d.asset, d.amount::text FROM chain_deposits d JOIN assets a ON a.code = d.asset
      WHERE d.status = 'unmatched' AND d.from_address = $1 AND a.deposits_enabled AND d.amount >= a.min_deposit
      ORDER BY d.id`,
    [addressRaw],
  );
  let credited = 0;
  for (const r of rows.rows) {
    const posted = await postTransaction(
      {
        idempotencyKey: `deposit:TON:${r.asset}:${r.tx_hash}`,
        type: 'deposit',
        createdBy: 'wallet-verification',
        reference: { chain: 'TON', txHash: r.tx_hash, from: addressRaw, claimedAfterVerification: true },
        legs: [
          { account: SYSTEM.deposits(r.asset), amount: -BigInt(r.amount) },
          { account: userAccount(uid, r.asset), amount: BigInt(r.amount) },
        ],
      },
      pool,
    );
    const upd = await pool.query(
      `UPDATE chain_deposits SET status = 'credited', uid = $2, ledger_tx_id = $3 WHERE id = $1 AND status = 'unmatched'`,
      [r.id, uid, posted.txId],
    );
    credited += upd.rowCount || 0;
  }
  return credited;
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
    const native = nativeAssetCode(assets);
    const sources: Array<{ cursor: string; account: Address; detect: (tx: V3Transaction) => DetectedDeposit | null }> = [
      { cursor: `ton:${depositAddress.toRawString()}`, account: depositAddress, detect: (tx) => detectTonDeposit(tx, native) },
    ];
    for (const a of assets) {
      if (isNativeTon(a) || !a.contract_address) continue;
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
