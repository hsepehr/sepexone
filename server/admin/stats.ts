/**
 * Numbers for the admin console: what needs attention, activity by period, the treasury, and who holds what.
 *
 * The database is paid by the hour it is awake, so nothing here runs on a timer. A page asks once when it is opened,
 * and answers are kept for a minute (shared by every tab) unless the admin presses Refresh.
 */
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { marketUsd, type UsdOf } from '../payments/withdrawalRules.ts';
import { ConsoleError, loadDecimals, loadParties, type Party } from './transactions.ts';

const KEEP_MS = 60_000;
const kept = new Map<string, { at: number; value: Promise<unknown> }>();

export function remember<T>(key: string, fresh: boolean, load: () => Promise<T>): Promise<T> {
  const hit = kept.get(key);
  if (hit && !fresh && Date.now() - hit.at < KEEP_MS) return hit.value as Promise<T>;
  if (kept.size > 200) kept.clear();
  const entry = { at: Date.now(), value: load() };
  kept.set(key, entry);
  entry.value.catch(() => kept.get(key) === entry && kept.delete(key));
  return entry.value;
}

/* ------------------------------------------------------------------ */
/* overview                                                             */
/* ------------------------------------------------------------------ */

export const PERIODS = { day: 1, week: 7, month: 30 } as const;
export type Period = keyof typeof PERIODS;

export interface AssetSum {
  asset: string;
  decimals: number;
  count: number;
  amount: string;
}

/** Open work, each from a small index of open rows. */
export async function openWork(pool: pg.Pool = getPool()) {
  const r = await pool.query<Record<string, string>>(
    `SELECT (SELECT count(*) FROM withdrawals WHERE status = 'review') AS withdrawals_review,
            (SELECT count(*) FROM withdrawals WHERE status = 'failed') AS withdrawals_failed,
            (SELECT count(*) FROM withdrawals WHERE status IN ('pending_delay', 'approved', 'signing')) AS withdrawals_queued,
            (SELECT count(*) FROM chain_deposits WHERE status = 'unmatched') AS deposits_unmatched,
            (SELECT count(*) FROM user_kyc WHERE status = 'submitted') AS kyc_submitted,
            (SELECT count(*) FROM project_listings WHERE status = 'pending') AS listings_pending,
            (SELECT count(*) FROM user_security WHERE blocked) AS accounts_blocked,
            (SELECT count(*) FROM p2p_orders WHERE status = 'appeal') AS p2p_appeals,
            (SELECT count(*) FROM p2p_orders WHERE status IN ('pending_payment', 'paid')) AS p2p_open,
            (SELECT count(*) FROM partner_returns WHERE status = 'pending') AS returns_pending,
            (SELECT count(*) FROM card_orders WHERE status NOT IN ('completed', 'refunded')) AS card_orders_open,
            (SELECT count(*) FROM orders WHERE status IN ('open', 'partially_filled') AND owner_type = 'user') AS orders_open`,
  );
  return Object.fromEntries(Object.entries(r.rows[0]).map(([k, v]) => [k, Number(v)]));
}

export async function activity(period: Period, pool: pg.Pool = getPool()) {
  const since = `now() - make_interval(days => ${PERIODS[period]})`;
  const sums = async (sql: string) => (await pool.query<{ asset: string; count: string; amount: string }>(sql)).rows;
  const [decimals, users, deposits, withdrawals, transfers, trades, p2p, fees] = await Promise.all([
    loadDecimals(pool),
    pool.query<{ total: string; added: string }>(`SELECT count(*) AS total, count(*) FILTER (WHERE created_at > ${since}) AS added FROM user_account_numbers`),
    sums(`SELECT asset, count(*) AS count, sum(amount)::text AS amount FROM chain_deposits
           WHERE created_at > ${since} AND status IN ('credited', 'manual_credited') GROUP BY asset`),
    // paid ones; a withdrawal is asked for and paid within the same period in all but a few cases
    sums(`SELECT asset, count(*) AS count, sum(net_amount)::text AS amount FROM withdrawals
           WHERE created_at > ${since} AND status = 'completed' GROUP BY asset`),
    sums(`SELECT asset, count(*) AS count, sum(amount)::text AS amount FROM internal_transfers WHERE created_at > ${since} GROUP BY asset`),
    sums(`SELECT m.quote_asset AS asset, count(*) AS count, sum(t.quote_amount)::text AS amount
            FROM trades t JOIN markets m ON m.symbol = t.market WHERE t.created_at > ${since} GROUP BY m.quote_asset`),
    sums(`SELECT asset, count(*) AS count, sum(amount)::text AS amount FROM p2p_orders
           WHERE created_at > ${since} AND status = 'completed' GROUP BY asset`),
    sums(`SELECT e.asset, count(*) AS count, sum(e.amount)::text AS amount
            FROM accounts a JOIN ledger_entries e ON e.account_id = a.id
           WHERE a.owner_type = 'system' AND a.owner_id = 'fees' AND e.amount > 0 AND e.created_at > ${since} GROUP BY e.asset`),
  ]);
  const view = (rows: Array<{ asset: string; count: string; amount: string }>): AssetSum[] =>
    rows.map((r) => ({ asset: r.asset, decimals: decimals.get(r.asset) ?? 0, count: Number(r.count), amount: r.amount })).sort((a, b) => b.count - a.count);
  return {
    users: { total: Number(users.rows[0].total), added: Number(users.rows[0].added) },
    deposits: view(deposits), withdrawals: view(withdrawals), transfers: view(transfers), trades: view(trades), p2p: view(p2p), fees: view(fees),
  };
}

/* ------------------------------------------------------------------ */
/* treasury                                                             */
/* ------------------------------------------------------------------ */

/** The other end of deposits and withdrawals: not money inside the exchange, but its mirror (always the opposite sum). */
const OUTSIDE = ['deposits', 'withdrawals', 'genesis', 'asset_migration'];

export interface TreasuryAsset {
  asset: string;
  name: string;
  decimals: number;
  usd: number | null;
  /** users: free to use, and locked by reason (spot, withdrawal, p2p_ad, p2p_order, partner_claim ...) */
  available: string;
  locked: Array<{ reason: string; amount: string }>;
  users: string;
  holders: number;
  /** accounts of the exchange itself */
  exchange: string;
  /** everything held inside = users + exchange */
  total: string;
  /** false would mean the books do not add up */
  balanced: boolean;
}
export interface SystemAccount {
  owner: string;
  asset: string;
  decimals: number;
  available: string;
  locked: string;
}

/** Account kinds a user cannot spend from. */
const LOCKED = ['locked', 'staked'];

export async function treasury(pool: pg.Pool = getPool(), usdOf: UsdOf = marketUsd): Promise<{ assets: TreasuryAsset[]; system: SystemAccount[]; at: string }> {
  const [assets, sums, holders] = await Promise.all([
    pool.query<{ code: string; name: string; chain: string; decimals: number; contract_address: string | null }>('SELECT code, name, chain, decimals, contract_address FROM assets'),
    pool.query<{ asset: string; owner: string | null; kind: string; reason: string; total: string }>(
      `SELECT asset, CASE WHEN owner_type = 'system' THEN owner_id END AS owner, kind, CASE WHEN kind = 'staked' THEN 'staked' ELSE split_part(sub, ':', 1) END AS reason, sum(balance)::text AS total
         FROM accounts WHERE balance <> 0 GROUP BY 1, 2, 3, 4`,
    ),
    pool.query<{ asset: string; n: string }>(`SELECT asset, count(DISTINCT owner_id) AS n FROM accounts WHERE owner_type = 'user' AND balance > 0 GROUP BY asset`),
  ]);
  const rowsOf = new Map<string, typeof sums.rows>();
  for (const r of sums.rows) rowsOf.set(r.asset, [...(rowsOf.get(r.asset) ?? []), r]);
  const add = (rows: typeof sums.rows) => rows.reduce((s, r) => s + BigInt(r.total), 0n);

  const system: SystemAccount[] = [];
  const list = await Promise.all(
    assets.rows
      .filter((a) => rowsOf.has(a.code))
      .map(async (a): Promise<TreasuryAsset> => {
        const rows = rowsOf.get(a.code)!;
        const users = rows.filter((r) => r.owner === null);
        const own = rows.filter((r) => r.owner !== null && !OUTSIDE.includes(r.owner));
        for (const owner of new Set(own.map((r) => r.owner!))) {
          const mine = own.filter((r) => r.owner === owner);
          system.push({ owner, asset: a.code, decimals: a.decimals, available: add(mine.filter((r) => r.kind !== 'locked')).toString(), locked: add(mine.filter((r) => r.kind === 'locked')).toString() });
        }
        const usd = await usdOf(a).catch(() => null);
        return {
          asset: a.code, name: a.name, decimals: a.decimals, usd,
          available: add(users.filter((r) => !LOCKED.includes(r.kind))).toString(),
          locked: users.filter((r) => LOCKED.includes(r.kind)).map((r) => ({ reason: r.reason, amount: r.total })),
          users: add(users).toString(),
          holders: Number(holders.rows.find((h) => h.asset === a.code)?.n ?? 0),
          exchange: add(own).toString(),
          total: (add(users) + add(own)).toString(),
          balanced: add(rows) === 0n,
        };
      }),
  );
  const value = (a: TreasuryAsset) => (a.usd ?? 0) * (Number(a.total) / 10 ** a.decimals);
  list.sort((a, b) => value(b) - value(a) || a.asset.localeCompare(b.asset));
  system.sort((a, b) => a.owner.localeCompare(b.owner) || a.asset.localeCompare(b.asset));
  return { assets: list, system, at: new Date().toISOString() };
}

/* ------------------------------------------------------------------ */
/* accounts                                                             */
/* ------------------------------------------------------------------ */

export interface Holder extends Party {
  available: string;
  locked: string;
  total: string;
}

/** Users holding one token, the largest first. */
export async function holders(asset: string, page: number, pool: pg.Pool = getPool(), limit = 25): Promise<{ rows: Holder[]; more: boolean }> {
  if (!/^[A-Z0-9]{2,16}$/.test(asset)) throw new ConsoleError(400, 'Unknown token');
  const offset = Math.min(Math.max(Math.trunc(page) || 0, 0), 10_000) * limit;
  const r = await pool.query<{ uid: string; available: string; locked: string; total: string }>(
    `SELECT owner_id AS uid, coalesce(sum(balance) FILTER (WHERE kind NOT IN ('locked', 'staked')), 0)::text AS available,
            coalesce(sum(balance) FILTER (WHERE kind IN ('locked', 'staked')), 0)::text AS locked, sum(balance)::text AS total
       FROM accounts WHERE owner_type = 'user' AND asset = $1 AND balance > 0
      GROUP BY owner_id ORDER BY sum(balance) DESC, owner_id LIMIT ${limit + 1} OFFSET ${offset}`,
    [asset],
  );
  const rows = r.rows.slice(0, limit);
  const people = await loadParties(rows.map((x) => x.uid), pool);
  return { rows: rows.map((x) => ({ accountNo: null, name: null, ...people.get(x.uid), ...x })), more: r.rows.length > limit };
}

/** One user's or one exchange account's balances. */
export async function accountBalances(owner: { type: 'user' | 'system'; id: string }, pool: pg.Pool = getPool()) {
  const [r, people] = await Promise.all([
    pool.query<{ asset: string; decimals: number; kind: string; sub: string; balance: string }>(
      `SELECT a.asset, s.decimals, a.kind, a.sub, a.balance::text FROM accounts a JOIN assets s ON s.code = a.asset
        WHERE a.owner_type = $1 AND a.owner_id = $2 AND a.balance <> 0 ORDER BY a.asset, a.kind, a.sub`,
      [owner.type, owner.id],
    ),
    owner.type === 'user' ? loadParties([owner.id], pool) : null,
  ]);
  return { owner: people?.get(owner.id) ?? { uid: owner.id, accountNo: null, name: null, system: owner.type === 'system' }, balances: r.rows };
}

/** Every change of an account's balances, newest first, like a bank statement. */
export async function statement(
  input: { type: 'user' | 'system'; id: string; asset?: string; before?: string }, pool: pg.Pool = getPool(), limit = 25,
) {
  if (input.before && !/^\d{1,18}$/.test(input.before)) throw new ConsoleError(400, 'Bad page');
  // per account, its newest rows by index; then the newest of those
  const r = await pool.query<{ id: string; tx: string; type: string; reference: Record<string, unknown>; asset: string; decimals: number; kind: string; sub: string; amount: string; after: string; at: Date }>(
    `SELECT e.id::text, e.tx_id::text AS tx, t.type, t.reference, a.asset, s.decimals, a.kind, a.sub, e.amount::text, e.balance_after::text AS after, e.created_at AS at
       FROM accounts a JOIN assets s ON s.code = a.asset
       CROSS JOIN LATERAL (SELECT * FROM ledger_entries x WHERE x.account_id = a.id AND ($4::bigint IS NULL OR x.id < $4::bigint)
                            ORDER BY x.id DESC LIMIT ${limit + 1}) e
       JOIN ledger_transactions t ON t.id = e.tx_id
      WHERE a.owner_type = $1 AND a.owner_id = $2 AND ($3::text IS NULL OR a.asset = $3)
      ORDER BY e.id DESC LIMIT ${limit + 1}`,
    [input.type, input.id, input.asset || null, input.before || null],
  );
  const rows = r.rows.slice(0, limit);
  return { rows, next: r.rows.length > limit ? rows[limit - 1].id : null };
}
