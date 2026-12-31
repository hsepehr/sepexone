/**
 * Double-entry ledger service.
 *
 * The only way money moves inside Sepex is postTransaction(): a set of legs whose amounts
 * sum to zero per asset. The database enforces the same rules again (see 001_ledger.sql),
 * so a bug here cannot create or destroy money; the commit is rejected instead.
 */
import type pg from 'pg';
import { getPool } from './db.ts';

export type OwnerType = 'user' | 'system';
export type AccountKind = 'available' | 'locked' | 'staked' | 'system';
export type LedgerTxType =
  | 'deposit'
  | 'withdrawal_request'
  | 'withdrawal_complete'
  | 'withdrawal_cancel'
  | 'order_lock'
  | 'order_unlock'
  | 'trade'
  | 'fee'
  | 'stake'
  | 'unstake'
  | 'staking_reward'
  | 'admin_adjustment'
  | 'internal_transfer'
  | 'project_liquidity'
  | 'p2p_ad_lock'
  | 'p2p_ad_unlock'
  | 'p2p_escrow'
  | 'p2p_release'
  | 'p2p_refund'
  | 'gift_lock'
  | 'gift_claim'
  | 'gift_refund'
  | 'charity_donation'
  | 'charity_payout'
  | 'charity_return'
  | 'charity_undo'
  | 'test';

export interface AccountRef {
  ownerType: OwnerType;
  ownerId: string;
  asset: string;
  kind: AccountKind;
  sub?: string;
}

export interface Leg {
  account: AccountRef;
  /** Smallest units. Positive = credit to the account, negative = debit. */
  amount: bigint;
}

export interface PostTransactionInput {
  idempotencyKey: string;
  type: LedgerTxType;
  legs: Leg[];
  createdBy: string;
  reference?: Record<string, unknown>;
}

export interface PostedTransaction {
  txId: string;
  /** false when the idempotency key had already been used: nothing new was written. */
  created: boolean;
}

export class LedgerError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * System accounts that represent the outside world may go negative.
 * e.g. "deposits:TON" is -N when users have deposited N TON in total.
 */
const NEGATIVE_ALLOWED_SYSTEM_ACCOUNTS = new Set(['deposits', 'withdrawals', 'genesis']);

export const SYSTEM = {
  deposits: (asset: string): AccountRef => ({ ownerType: 'system', ownerId: 'deposits', asset, kind: 'system' }),
  withdrawals: (asset: string): AccountRef => ({ ownerType: 'system', ownerId: 'withdrawals', asset, kind: 'system' }),
  fees: (asset: string): AccountRef => ({ ownerType: 'system', ownerId: 'fees', asset, kind: 'system' }),
  stakingRewardsPool: (asset: string): AccountRef => ({
    ownerType: 'system',
    ownerId: 'staking_rewards_pool',
    asset,
    kind: 'system',
  }),
  /** rewards promised to running stakes, taken out of the rewards pool when they were made */
  stakingReserved: (asset: string): AccountRef => ({ ownerType: 'system', ownerId: 'staking_reserved', asset, kind: 'system' }),
  /** one charity fund's money */
  charity: (asset: string, fundId: string): AccountRef => ({ ownerType: 'system', ownerId: 'charity', asset, kind: 'system', sub: `fund:${fundId}` }),
  marketMaker: (asset: string, kind: 'available' | 'locked' = 'available'): AccountRef => ({
    ownerType: 'system',
    ownerId: 'market_maker',
    asset,
    kind,
  }),
};

export const userAccount = (uid: string, asset: string, kind: AccountKind = 'available', sub = ''): AccountRef => ({
  ownerType: 'user',
  ownerId: uid,
  asset,
  kind,
  sub,
});

function accountKey(a: AccountRef): string {
  return [a.ownerType, a.ownerId, a.asset, a.kind, a.sub || ''].join('|');
}

function validate(input: PostTransactionInput): Map<string, { ref: AccountRef; amount: bigint }> {
  if (!/^[\x21-\x7e]{8,200}$/.test(input.idempotencyKey)) {
    throw new LedgerError('bad_key', 'idempotencyKey must be 8-200 printable ASCII characters');
  }
  if (!input.createdBy) throw new LedgerError('bad_input', 'createdBy is required');
  if (input.legs.length < 2) throw new LedgerError('unbalanced', 'A transaction needs at least 2 legs');

  // Merge legs that hit the same account so each account gets one entry.
  const merged = new Map<string, { ref: AccountRef; amount: bigint }>();
  const perAsset = new Map<string, bigint>();
  for (const leg of input.legs) {
    if (typeof leg.amount !== 'bigint') throw new LedgerError('bad_amount', 'Leg amounts must be bigint');
    if (leg.amount === 0n) throw new LedgerError('bad_amount', 'Leg amount cannot be 0');
    const ref = { ...leg.account, sub: leg.account.sub || '' };
    if (!/^[A-Z0-9]{2,16}$/.test(ref.asset)) throw new LedgerError('bad_asset', `Invalid asset ${ref.asset}`);
    if (!ref.ownerId || ref.ownerId.length > 128) throw new LedgerError('bad_input', 'Invalid ownerId');
    const key = accountKey(ref);
    const prev = merged.get(key);
    merged.set(key, { ref, amount: (prev?.amount || 0n) + leg.amount });
    perAsset.set(ref.asset, (perAsset.get(ref.asset) || 0n) + leg.amount);
  }
  for (const [asset, total] of perAsset) {
    if (total !== 0n) throw new LedgerError('unbalanced', `Legs for ${asset} sum to ${total}, expected 0`);
  }
  for (const [key, v] of merged) {
    if (v.amount === 0n) merged.delete(key);
  }
  if (merged.size < 2) throw new LedgerError('unbalanced', 'Legs cancel out; nothing to post');
  return merged;
}

async function ensureAccountId(client: pg.PoolClient, ref: AccountRef): Promise<string> {
  const allowNegative = ref.ownerType === 'system' && NEGATIVE_ALLOWED_SYSTEM_ACCOUNTS.has(ref.ownerId);
  const params = [ref.ownerType, ref.ownerId, ref.asset, ref.kind, ref.sub || ''];
  const find = () =>
    client.query<{ id: string }>(
      'SELECT id FROM accounts WHERE owner_type = $1 AND owner_id = $2 AND asset = $3 AND kind = $4 AND sub = $5',
      params,
    );
  const found = await find();
  if (found.rowCount) return found.rows[0].id;
  const ins = await client.query<{ id: string }>(
    `INSERT INTO accounts (owner_type, owner_id, asset, kind, sub, allow_negative)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (owner_type, owner_id, asset, kind, sub) DO NOTHING
     RETURNING id`,
    [...params, allowNegative],
  );
  if (ins.rowCount) return ins.rows[0].id;
  const again = await find();
  return again.rows[0].id;
}

const RETRYABLE = new Set(['40001', '40P01']); // serialization_failure, deadlock_detected

/**
 * Posts inside a transaction the caller already opened (BEGIN ... COMMIT is the caller's job).
 * Use this when the ledger write must commit together with other rows (e.g. a withdrawal).
 * Throws LedgerError('duplicate') if the idempotency key was already used.
 */
export async function postTransactionInClient(client: pg.PoolClient, input: PostTransactionInput): Promise<string> {
  const merged = validate(input);
  const rows: Array<{ id: string; ref: AccountRef; amount: bigint }> = [];
  for (const { ref, amount } of merged.values()) {
    rows.push({ id: await ensureAccountId(client, ref), ref, amount });
  }
  rows.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  // Lock accounts in id order so concurrent transfers never deadlock.
  await client.query('SELECT id FROM accounts WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE', [rows.map((r) => r.id)]);
  const tx = await client.query<{ id: string }>(
    `INSERT INTO ledger_transactions (idempotency_key, type, reference, created_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    [input.idempotencyKey, input.type, JSON.stringify(input.reference || {}), input.createdBy],
  );
  if (!tx.rowCount) throw new LedgerError('duplicate', 'Idempotency key already used');
  const txId = tx.rows[0].id;
  for (const r of rows) {
    await client.query('INSERT INTO ledger_entries (tx_id, account_id, asset, amount) VALUES ($1, $2, $3, $4)', [
      txId,
      r.id,
      r.ref.asset,
      r.amount.toString(),
    ]);
  }
  return txId;
}

/** Maps Postgres errors to LedgerError (check_violation = insufficient funds). */
export function toLedgerError(err: unknown): LedgerError {
  if (err instanceof LedgerError) return err;
  const code = (err as { code?: string }).code || '';
  if (code === '23514') return new LedgerError('insufficient_funds', 'Insufficient balance');
  return new LedgerError('db_error', err instanceof Error ? err.message : String(err));
}

export const isRetryablePgError = (err: unknown) => RETRYABLE.has((err as { code?: string }).code || '');

/**
 * Posts one balanced transaction atomically. Safe to retry with the same idempotencyKey:
 * the second call returns the first transaction and writes nothing.
 */
export async function postTransaction(input: PostTransactionInput, pool: pg.Pool = getPool()): Promise<PostedTransaction> {
  validate(input);
  for (let attempt = 0; ; attempt++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query<{ id: string }>('SELECT id FROM ledger_transactions WHERE idempotency_key = $1', [
        input.idempotencyKey,
      ]);
      if (existing.rowCount) {
        await client.query('ROLLBACK');
        return { txId: existing.rows[0].id, created: false };
      }
      const txId = await postTransactionInClient(client, input);
      await client.query('COMMIT');
      return { txId, created: true };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (err instanceof LedgerError && err.code === 'duplicate') {
        const again = await pool.query<{ id: string }>('SELECT id FROM ledger_transactions WHERE idempotency_key = $1', [
          input.idempotencyKey,
        ]);
        return { txId: again.rows[0].id, created: false };
      }
      if (isRetryablePgError(err) && attempt < 4) continue;
      throw toLedgerError(err);
    } finally {
      client.release();
    }
  }
}

export interface BalanceRow {
  asset: string;
  kind: AccountKind;
  sub: string;
  balance: bigint;
}

export async function getUserBalances(uid: string, pool: pg.Pool = getPool()): Promise<BalanceRow[]> {
  const res = await pool.query<{ asset: string; kind: AccountKind; sub: string; balance: string }>(
    `SELECT asset, kind, sub, balance::text AS balance FROM accounts
      WHERE owner_type = 'user' AND owner_id = $1 ORDER BY asset, kind, sub`,
    [uid],
  );
  return res.rows.map((r) => ({ ...r, balance: BigInt(r.balance) }));
}

export async function getBalance(ref: AccountRef, pool: pg.Pool | pg.PoolClient = getPool()): Promise<bigint> {
  const res = await pool.query<{ balance: string }>(
    `SELECT balance::text AS balance FROM accounts
      WHERE owner_type = $1 AND owner_id = $2 AND asset = $3 AND kind = $4 AND sub = $5`,
    [ref.ownerType, ref.ownerId, ref.asset, ref.kind, ref.sub || ''],
  );
  return res.rowCount ? BigInt(res.rows[0].balance) : 0n;
}

export interface ReconcileReport {
  ok: boolean;
  unbalancedAssets: Array<{ asset: string; total: string }>;
  driftedAccounts: Array<{ id: string; balance: string; entries_total: string }>;
}

/** Whole-ledger audit: every asset sums to 0 and every balance equals its entries. */
export async function reconcile(pool: pg.Pool = getPool()): Promise<ReconcileReport> {
  const [assets, drift] = await Promise.all([
    pool.query<{ asset: string; total: string }>('SELECT asset, total::text AS total FROM ledger_unbalanced_assets'),
    pool.query<{ id: string; balance: string; entries_total: string }>(
      'SELECT id::text, balance::text, entries_total::text FROM ledger_balance_drift',
    ),
  ]);
  return {
    ok: assets.rowCount === 0 && drift.rowCount === 0,
    unbalancedAssets: assets.rows,
    driftedAccounts: drift.rows,
  };
}
