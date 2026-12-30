/**
 * Sepex points: seasons, points from fees, tasks and the ranking. The tables are explained in db/migrations/038_points.sql;
 * points for swaps are in swaps.ts.
 *
 * There is no background job (it would keep the database awake): new trades and P2P orders get their points right after
 * a Spot order and whenever someone opens the points page. Every event has a source_key, so running this twice, or on
 * two servers at once, never counts anything twice.
 */
import type pg from 'pg';
import { getKyc, userView } from '../kyc/kyc.ts';
import { getPool } from '../ledger/db.ts';
import { marketUsd, type UsdOf } from '../payments/withdrawalRules.ts';

type Db = pg.Pool | pg.PoolClient;

export class PointsError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const DAY = 86_400_000;
/** Smallest deposit, day of trading, P2P order or stake that counts for a task. */
export const TASK_MIN_USD = 10;
const WEEKLY_DAYS = 3;
const STAKE_DAYS = 30;
/** After a season ends, tasks finished in time can still be collected for this long. */
const GRACE_DAYS = 3;
/** A trade that commits late can still be older than the last run. */
const LOOK_BACK = "interval '7 days'";
export const TOP = 50;

let usdOf: UsdOf = marketUsd;
/** Tests replace the market prices. */
export function setPointsUsd(f: UsdOf | null) {
  usdOf = f ?? marketUsd;
}

export const assetUsd: UsdOf = (a) => usdOf(a);

/** Prices for one run; each token is asked once. */
function priceBook(db: Db) {
  const known = new Map<string, Promise<{ usd: number | null; decimals: number }>>();
  return (code: string) => {
    let p = known.get(code);
    if (!p) {
      p = db
        .query<{ code: string; chain: string; decimals: number; contract_address: string | null }>('SELECT code, chain, decimals, contract_address FROM assets WHERE code = $1', [code])
        .then(async (r) => ({ usd: r.rowCount ? await usdOf(r.rows[0]) : null, decimals: r.rows[0]?.decimals ?? 0 }));
      known.set(code, p);
    }
    return p;
  };
}
type Prices = ReturnType<typeof priceBook>;

/** Dollars of an amount in smallest units; null while the token has no price. */
async function usdValue(prices: Prices, asset: string, units: string): Promise<number | null> {
  const p = await prices(asset);
  return p.usd === null ? null : (Number(units) / 10 ** p.decimals) * p.usd;
}

/* ------------------------------------------------------------------ */
/* seasons and settings                                                 */
/* ------------------------------------------------------------------ */

export interface Season {
  id: number;
  starts_at: Date;
  ends_at: Date;
  synced_at: Date | null;
}
export const isRunning = (s: Season | null, now = Date.now()) => Boolean(s && s.ends_at.getTime() > now);

/** The running season, or the last one. */
export async function currentSeason(db: Db = getPool()): Promise<Season | null> {
  return (await db.query<Season>('SELECT id, starts_at, ends_at, synced_at FROM points_seasons ORDER BY id DESC LIMIT 1')).rows[0] ?? null;
}

const wholeNumber = (v: unknown, min: number, max: number, name: string): number => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new PointsError(400, `${name} must be a whole number from ${min} to ${max}`);
  return v;
};

async function lockedTx<T>(pool: pg.Pool, run: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query("SELECT pg_advisory_xact_lock(hashtext('points_seasons'))");
    const out = await run(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export async function startSeason(days: unknown, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  const n = wholeNumber(days, 1, 365, 'The number of days');
  await lockedTx(pool, async (c) => {
    if (isRunning(await currentSeason(c))) throw new PointsError(409, 'A season is already running');
    await c.query('INSERT INTO points_seasons (starts_at, ends_at, created_by) VALUES (now(), now() + make_interval(days => $1), $2)', [n, adminUid]);
  });
}

/** A new length for the running season, counted from its start. */
export async function changeSeasonDays(days: unknown, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  const n = wholeNumber(days, 1, 365, 'The number of days');
  await lockedTx(pool, async (c) => {
    const s = await currentSeason(c);
    if (!isRunning(s)) throw new PointsError(409, 'No season is running');
    if (s!.starts_at.getTime() + n * DAY <= Date.now()) throw new PointsError(400, 'The season has already run longer than that');
    await c.query('UPDATE points_seasons SET ends_at = starts_at + make_interval(days => $2) WHERE id = $1', [s!.id, n]);
    console.log(`[points] season ${s!.id} now has ${n} days, set by ${adminUid}`);
  });
}

export async function getSettings(db: Db = getPool()): Promise<{ pointsPerUsd: number; telegramChannel: string | null }> {
  const r = await db.query<{ points_per_usd: number; telegram_channel: string | null }>('SELECT points_per_usd, telegram_channel FROM points_settings WHERE id');
  return { pointsPerUsd: r.rows[0].points_per_usd, telegramChannel: r.rows[0].telegram_channel };
}

export async function saveSettings(input: { pointsPerUsd?: unknown; telegramChannel?: unknown }, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  const rate = wholeNumber(input.pointsPerUsd, 1, 10_000, 'Points per dollar');
  const channel = String(input.telegramChannel ?? '').trim().replace(/^(https?:\/\/)?t\.me\//i, '').replace(/^@/, '');
  if (channel && !/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(channel)) throw new PointsError(400, 'Enter the channel as @name');
  await pool.query('UPDATE points_settings SET points_per_usd = $1, telegram_channel = $2, updated_by = $3, updated_at = now() WHERE id', [rate, channel ? `@${channel}` : null, adminUid]);
}

export interface Task {
  code: string;
  points: number;
  enabled: boolean;
}
export async function listTasks(db: Db = getPool()): Promise<Task[]> {
  return (await db.query<Task>('SELECT code, points, enabled FROM points_tasks ORDER BY position')).rows;
}

export async function saveTask(input: { code?: unknown; points?: unknown; enabled?: unknown }, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  const points = wholeNumber(input.points, 1, 10_000, 'Points');
  const r = await pool.query('UPDATE points_tasks SET points = $2, enabled = $3, updated_by = $4, updated_at = now() WHERE code = $1', [String(input.code ?? ''), points, input.enabled === true, adminUid]);
  if (!r.rowCount) throw new PointsError(404, 'This task does not exist');
}

/* ------------------------------------------------------------------ */
/* points from fees                                                     */
/* ------------------------------------------------------------------ */

interface EventInput {
  uid: string;
  kind: 'spot' | 'p2p' | 'swap' | 'task' | 'adjust';
  points: number;
  feeUsd?: number;
  volumeUsd?: number;
  key: string;
  task?: string;
  customTask?: number;
  note?: string;
  at: Date;
  by?: string;
}
export async function addEvent(db: Db, seasonId: number, e: EventInput): Promise<boolean> {
  const r = await db.query(
    `INSERT INTO points_events (season_id, uid, kind, points, fee_usd, volume_usd, source_key, task, custom_task, note, occurred_at, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ON CONFLICT (source_key) DO NOTHING`,
    [seasonId, e.uid, e.kind, e.points.toFixed(4), (e.feeUsd ?? 0).toFixed(8), (e.volumeUsd ?? 0).toFixed(8), e.key, e.task ?? null, e.customTask ?? null, e.note ?? null, e.at, e.by ?? 'system'],
  );
  return Boolean(r.rowCount);
}

const BATCH = 500;

/** Gives every new trade and finished P2P order of the season its points. Returns how many events were added. */
async function runSync(pool: pg.Pool): Promise<number> {
  const s = await currentSeason(pool);
  if (!s) return 0;
  const startedAt = new Date();
  const { pointsPerUsd } = await getSettings(pool);
  const prices = priceBook(pool);
  const span = `>= greatest($1::timestamptz, $3::timestamptz - ${LOOK_BACK}) AND`;
  let added = 0;
  let unpriced = 0;

  // Both sides of a trade pay their own fee. The house pool, the market maker and project liquidity are 'system' owners.
  for (let after = '0'; ; ) {
    const r = await pool.query<{ id: string; uid: string; side: 'buy' | 'sell'; fee: string; base_amount: string; quote_amount: string; quote_asset: string; created_at: Date }>(
      `SELECT t.id::text, o.owner_id AS uid, o.side, (CASE WHEN o.side = 'buy' THEN t.buyer_fee ELSE t.seller_fee END)::text AS fee,
              t.base_amount::text, t.quote_amount::text, m.quote_asset, t.created_at
         FROM (SELECT * FROM trades WHERE created_at ${span} created_at < $2 AND id > $4 ORDER BY id LIMIT ${BATCH}) t
         JOIN orders o ON o.id IN (t.maker_order_id, t.taker_order_id)
         JOIN markets m ON m.symbol = t.market
        WHERE o.owner_type = 'user' AND NOT EXISTS (SELECT 1 FROM points_events e WHERE e.source_key = 'trade:' || t.id || ':' || o.side)
        ORDER BY t.id`,
      [s.starts_at, s.ends_at, s.synced_at, after],
    );
    for (const t of r.rows) {
      // the buyer pays in the token bought, valued at the price of this very trade
      const feeQuote = t.side === 'buy' ? (Number(t.fee) * Number(t.quote_amount)) / Number(t.base_amount) : Number(t.fee);
      const [volumeUsd, feeUsd] = [await usdValue(prices, t.quote_asset, t.quote_amount), await usdValue(prices, t.quote_asset, String(feeQuote))];
      if (volumeUsd === null || feeUsd === null) unpriced++;
      else if (await addEvent(pool, s.id, { uid: t.uid, kind: 'spot', points: feeUsd * pointsPerUsd, feeUsd, volumeUsd, key: `trade:${t.id}:${t.side}`, at: t.created_at })) added++;
    }
    const next = await pool.query<{ last: string | null; n: number }>(
      `SELECT max(id)::text AS last, count(*)::int AS n FROM (SELECT id FROM trades WHERE created_at ${span} created_at < $2 AND id > $4 ORDER BY id LIMIT ${BATCH}) x`,
      [s.starts_at, s.ends_at, s.synced_at, after],
    );
    if (next.rows[0].n < BATCH) break;
    after = next.rows[0].last!;
  }

  // Only the advertiser pays a P2P fee, and none in a free country.
  const orders = await pool.query<{ id: string; maker_uid: string; asset: string; fee: string; amount: string; finished_at: Date }>(
    `SELECT id::text, maker_uid, asset, fee::text, amount::text, finished_at FROM p2p_orders p
      WHERE status = 'completed' AND fee > 0 AND finished_at ${span} finished_at < $2
        AND NOT EXISTS (SELECT 1 FROM points_events e WHERE e.source_key = 'p2p:' || p.id)`,
    [s.starts_at, s.ends_at, s.synced_at],
  );
  for (const o of orders.rows) {
    const [feeUsd, volumeUsd] = [await usdValue(prices, o.asset, o.fee), await usdValue(prices, o.asset, o.amount)];
    if (feeUsd === null || volumeUsd === null) unpriced++;
    else if (await addEvent(pool, s.id, { uid: o.maker_uid, kind: 'p2p', points: feeUsd * pointsPerUsd, feeUsd, volumeUsd, key: `p2p:${o.id}`, at: o.finished_at })) added++;
  }

  // while a price is missing the mark stays, so that trade is tried again however long it takes
  if (!unpriced) await pool.query('UPDATE points_seasons SET synced_at = $2 WHERE id = $1', [s.id, startedAt]);
  return added;
}

let running: Promise<number> | null = null;
export function syncPoints(pool: pg.Pool = getPool()): Promise<number> {
  running ??= runSync(pool).finally(() => (running = null));
  return running;
}

/** After a Spot order: never slows down or breaks the order itself. */
export function syncSoon(): void {
  syncPoints().catch((e: unknown) => console.error('[points] could not add points', e));
}

/* ------------------------------------------------------------------ */
/* tasks                                                                */
/* ------------------------------------------------------------------ */

/** claim = finished, the user can collect it now; ready = finished, waits for the identity check; soon = finished, waits for a season; done = collected. */
export interface TaskState {
  code: string;
  /** all that can be collected now, or what one time gives */
  points: number;
  state: 'done' | 'claim' | 'ready' | 'soon' | 'open';
  /** how far, for tasks that take several days */
  progress?: { done: number; of: number };
  /** times collected this season, for tasks that repeat */
  times?: number;
}

interface Finished {
  key: string;
  at: Date;
}

const utcDay = (d: Date) => Math.floor(d.getTime() / DAY);
/** Monday (UTC) of a day number; 1970-01-01 was a Thursday. */
const mondayOf = (day: number) => day - ((day + 3) % 7);
const dayText = (day: number) => new Date(day * DAY).toISOString().slice(0, 10);

/** The first day before the season with Spot trades worth enough that paid a fee. */
async function earlierSpotDay(uid: string, before: Date, prices: Prices, pool: pg.Pool): Promise<Finished[]> {
  const r = await pool.query<{ day: number; asset: string; amount: string; at: Date }>(
    `SELECT floor(extract(epoch FROM t.created_at) / 86400)::int AS day, m.quote_asset AS asset, sum(t.quote_amount)::text AS amount, max(t.created_at) AS at
       FROM (SELECT id, side, market FROM orders WHERE owner_type = 'user' AND owner_id = $1 ORDER BY id DESC LIMIT 500) o
       JOIN trades t ON (t.maker_order_id = o.id OR t.taker_order_id = o.id)
       JOIN markets m ON m.symbol = o.market
      WHERE t.created_at < $2 AND (CASE WHEN o.side = 'buy' THEN t.buyer_fee ELSE t.seller_fee END) > 0
      GROUP BY 1, 2 ORDER BY 1`,
    [uid, before],
  );
  const usd = new Map<number, number>();
  for (const x of r.rows) {
    const total = (usd.get(x.day) ?? 0) + ((await usdValue(prices, x.asset, x.amount)) ?? 0);
    usd.set(x.day, total);
    if (total >= TASK_MIN_USD - 1e-6) return [{ key: 'once', at: x.at }];
  }
  return [];
}

/**
 * Looks at what the user really did and returns the task list. `collect` is the code of a task whose finished times are
 * collected first (the user pressed Collect). First times (deposit, trade, P2P order) also count from before the season.
 */
export async function userTasks(uid: string, pool: pg.Pool = getPool(), collect?: string): Promise<TaskState[]> {
  const [s, all, settings] = await Promise.all([currentSeason(pool), listTasks(pool), getSettings(pool)]);
  const tasks = all.filter((t) => t.enabled && (t.code !== 'telegram' || settings.telegramChannel));

  const now = new Date();
  const [from, to] = s ? [s.starts_at, s.ends_at] : [now, now];
  const end = new Date(Math.min(now.getTime(), to.getTime()));
  // no season, or the last one can no longer be collected: what is finished waits for the next
  const between = !s || now.getTime() >= to.getTime() + GRACE_DAYS * DAY;
  const open = isRunning(s) || between;
  const until = between ? now : to;
  const prices = priceBook(pool);
  const worth = async (asset: string, units: string) => ((await usdValue(prices, asset, units)) ?? 0) >= TASK_MIN_USD - 1e-6;
  const [kyc, totp, deposits, balances, days, p2p, stakes, member, collected] = await Promise.all([
    getKyc(uid, pool),
    pool.query("SELECT 1 FROM user_totp WHERE uid = $1 AND enabled_at IS NOT NULL", [uid]),
    pool.query<{ asset: string; amount: string; created_at: Date }>(
      `SELECT asset, amount::text, created_at FROM chain_deposits
        WHERE uid = $1 AND status IN ('credited', 'manual_credited') AND asset IS NOT NULL AND created_at <= $2 ORDER BY id LIMIT 200`,
      [uid, until],
    ),
    // everything on the exchange, also what is staked or locked in an order
    pool.query<{ asset: string; amount: string }>("SELECT asset, sum(balance)::text AS amount FROM accounts WHERE owner_type = 'user' AND owner_id = $1 AND balance > 0 GROUP BY asset", [uid]),
    // only days with trades that paid a fee
    pool.query<{ day: number; at: Date }>(
      `SELECT floor(extract(epoch FROM occurred_at) / 86400)::int AS day, max(occurred_at) AS at FROM points_events
        WHERE season_id = $1 AND uid = $2 AND kind = 'spot' AND points > 0 GROUP BY 1 HAVING sum(volume_usd) >= $3 ORDER BY 1`,
      [s?.id ?? 0, uid, TASK_MIN_USD - 1e-6],
    ),
    pool.query<{ asset: string; amount: string; finished_at: Date }>(
      `SELECT asset, amount::text, finished_at FROM p2p_orders
        WHERE (buyer_uid = $1 OR seller_uid = $1) AND status = 'completed' AND finished_at <= $2 ORDER BY id LIMIT 200`,
      [uid, until],
    ),
    pool.query<{ asset: string; amount: string; from: Date; to: Date }>(
      `SELECT asset, amount::text, greatest(created_at, $2) AS from, least(coalesce(closed_at, $3), $3) AS to FROM stakes
        WHERE uid = $1 AND created_at < $3 AND (closed_at IS NULL OR closed_at > $2)`,
      [uid, from, end],
    ),
    pool.query<{ checked_at: Date }>('SELECT checked_at FROM points_telegram_members WHERE uid = $1', [uid]),
    pool.query<{ source_key: string; season_id: number }>("SELECT source_key, season_id FROM points_events WHERE uid = $1 AND task IS NOT NULL", [uid]),
  ]);
  const verified = userView(kyc).status === 'verified';

  const firstWorth = async (rows: Array<{ asset: string; amount: string }>, at: (i: number) => Date): Promise<Finished[]> => {
    for (let i = 0; i < rows.length; i++) if (await worth(rows[i].asset, rows[i].amount)) return [{ key: 'once', at: at(i) }];
    return [];
  };

  // one deposit that is large enough, or that much on the exchange now (wallets outside cannot be checked here)
  const deposited = await firstWorth(deposits.rows, (i) => deposits.rows[i].created_at);
  if (!deposited.length && open) {
    const usd = await Promise.all(balances.rows.map((b) => usdValue(prices, b.asset, b.amount)));
    if (usd.reduce<number>((sum, x) => sum + (x ?? 0), 0) >= TASK_MIN_USD - 1e-6) deposited.push({ key: 'once', at: now });
  }

  const weeks = new Map<number, Date[]>();
  for (const d of days.rows) weeks.set(mondayOf(d.day), [...(weeks.get(mondayOf(d.day)) ?? []), d.at]);
  const thisWeek = weeks.get(mondayOf(utcDay(now)))?.length ?? 0;

  let stakedFor = 0;
  for (const x of stakes.rows) if (await worth(x.asset, x.amount)) stakedFor = Math.max(stakedFor, (x.to.getTime() - x.from.getTime()) / DAY);
  const stakeMonths = Math.floor(stakedFor / STAKE_DAYS);

  const hasSpot = collected.rows.some((r) => r.source_key === `task:first_spot:${uid}:once`);
  const finished: Record<string, Finished[]> = {
    kyc: verified && open ? [{ key: 'once', at: now }] : [],
    authenticator: totp.rowCount && open ? [{ key: 'once', at: now }] : [],
    first_deposit: deposited,
    first_spot: days.rows.length ? [{ key: 'once', at: days.rows[0].at }] : hasSpot ? [] : await earlierSpotDay(uid, between ? now : from, prices, pool),
    first_p2p: await firstWorth(p2p.rows, (i) => p2p.rows[i].finished_at),
    telegram: member.rowCount && open ? [{ key: 'once', at: now }] : [],
    weekly_trader: [...weeks].filter(([, at]) => at.length >= WEEKLY_DAYS).map(([monday, at]) => ({ key: dayText(monday), at: at[WEEKLY_DAYS - 1] })),
    staking_30d: Array.from({ length: stakeMonths }, (_, i) => ({ key: `s${s?.id}-${i + 1}`, at: end })),
  };

  const have = new Map(collected.rows.map((r) => [r.source_key, r.season_id]));
  const out: TaskState[] = [];
  for (const t of tasks) {
    const prefix = `task:${t.code}:${uid}:`;
    let waiting = (finished[t.code] ?? []).filter((f) => !have.has(prefix + f.key) && (!between || f.key === 'once'));
    if (t.code === collect && s && !between && verified) {
      for (const f of waiting) {
        await addEvent(pool, s.id, { uid, kind: 'task', points: t.points, key: prefix + f.key, task: t.code, at: f.at < from ? now : f.at });
        have.set(prefix + f.key, s.id);
      }
      waiting = [];
    }
    const waits: TaskState['state'] | null = !waiting.length ? null : between ? 'soon' : verified ? 'claim' : 'ready';
    const mine = [...have].filter(([k]) => k.startsWith(prefix));
    const times = mine.filter(([, season]) => season === s?.id).length;
    const base = { code: t.code, points: t.points * Math.max(1, waiting.length) };
    if (t.code === 'weekly_trader') {
      const doneNow = have.has(prefix + dayText(mondayOf(utcDay(now))));
      out.push({ ...base, state: waits ?? (doneNow ? 'done' : 'open'), progress: { done: Math.min(thisWeek, WEEKLY_DAYS), of: WEEKLY_DAYS }, times });
    } else if (t.code === 'staking_30d') {
      out.push({ ...base, state: waits ?? 'open', progress: { done: Math.floor(stakedFor - stakeMonths * STAKE_DAYS), of: STAKE_DAYS }, times });
    } else out.push({ ...base, state: waits ?? (mine.length ? 'done' : 'open') });
  }
  return out;
}

/** The user is in the channel. A Telegram account that already counted for another account is refused. */
export async function saveTelegramMember(uid: string, telegramId: string, pool: pg.Pool = getPool()): Promise<void> {
  await pool.query('INSERT INTO points_telegram_members (uid, telegram_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [uid, telegramId]);
  const r = await pool.query('SELECT 1 FROM points_telegram_members WHERE uid = $1', [uid]);
  if (!r.rowCount) throw new PointsError(409, 'This Telegram account was already counted for another account');
}

/* ------------------------------------------------------------------ */
/* ranking and views                                                    */
/* ------------------------------------------------------------------ */

const TOTALS = `
  SELECT e.uid, sum(e.points) AS points, min(e.id) AS first_id, rank() OVER (ORDER BY sum(e.points) DESC)::int AS rank
    FROM points_events e WHERE e.season_id = $1
     AND NOT EXISTS (SELECT 1 FROM user_security u WHERE u.uid = e.uid AND u.blocked)
   GROUP BY e.uid HAVING sum(e.points) > 0`;

export interface Ranked {
  uid: string;
  rank: number;
  /** the public P2P nickname; the account name is often a real name, so it is never shown here */
  nickname: string | null;
  /** tells people without a nickname apart; says nothing about the account */
  number: string;
  points: string;
}
export async function leaderboard(seasonId: number, db: Db = getPool(), max = TOP): Promise<Ranked[]> {
  const r = await db.query<Ranked>(
    `SELECT t.uid, t.rank, p.nickname, t.first_id::text AS number, round(t.points, 2)::text AS points
       FROM (${TOTALS}) t LEFT JOIN p2p_profiles p ON p.uid = t.uid ORDER BY t.rank, t.first_id LIMIT $2`,
    [seasonId, max],
  );
  return r.rows;
}

export interface MyPoints {
  total: string;
  rank: number | null;
  spot: string;
  p2p: string;
  swap: string;
  tasks: string;
  recent: Array<{ id: string; kind: string; task: string | null; title: string | null; title_en: string | null; points: string; note: string | null; at: Date }>;
}
export async function myPoints(uid: string, seasonId: number, db: Db = getPool()): Promise<MyPoints> {
  const [sum, rank, recent] = await Promise.all([
    db.query<{ total: string; spot: string; p2p: string; swap: string; tasks: string }>(
      `SELECT round(coalesce(sum(points), 0), 2)::text AS total,
              round(coalesce(sum(points) FILTER (WHERE kind = 'spot'), 0), 2)::text AS spot,
              round(coalesce(sum(points) FILTER (WHERE kind = 'p2p'), 0), 2)::text AS p2p,
              round(coalesce(sum(points) FILTER (WHERE kind = 'swap'), 0), 2)::text AS swap,
              round(coalesce(sum(points) FILTER (WHERE kind IN ('task', 'adjust')), 0), 2)::text AS tasks
         FROM points_events WHERE season_id = $1 AND uid = $2`,
      [seasonId, uid],
    ),
    db.query<{ rank: number }>(`SELECT rank FROM (${TOTALS}) t WHERE uid = $2`, [seasonId, uid]),
    db.query<MyPoints['recent'][number]>(
      `SELECT e.id::text, e.kind, e.task, c.title, c.title_en, round(e.points, 2)::text AS points, e.note, e.occurred_at AS at
         FROM points_events e LEFT JOIN points_custom_tasks c ON c.id = e.custom_task
        WHERE e.season_id = $1 AND e.uid = $2 AND e.points <> 0 ORDER BY e.occurred_at DESC, e.id DESC LIMIT 10`,
      [seasonId, uid],
    ),
  ]);
  return { ...sum.rows[0], rank: rank.rows[0]?.rank ?? null, recent: recent.rows };
}

/** Points for each 100 dollars traded, from today's fees. */
export async function rates(db: Db = getPool()): Promise<{ taker: number; maker: number; p2pMax: number }> {
  const [{ pointsPerUsd }, spot, p2p] = await Promise.all([
    getSettings(db),
    db.query<{ taker: number | null; maker: number | null }>("SELECT max(taker_fee_bps) AS taker, max(maker_fee_bps) AS maker FROM markets WHERE status = 'active'"),
    db.query<{ max: number | null }>('SELECT max(fee_bps) AS max FROM p2p_countries WHERE enabled'),
  ]);
  const per100 = (bps: number | null) => ((bps ?? 0) * pointsPerUsd) / 100;
  return { taker: per100(spot.rows[0].taker), maker: per100(spot.rows[0].maker), p2pMax: per100(p2p.rows[0].max) };
}

/* ------------------------------------------------------------------ */
/* admin                                                                */
/* ------------------------------------------------------------------ */

export async function adjustPoints(input: { uid: string; points?: unknown; note?: unknown; requestId?: unknown }, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  const points = Number(input.points);
  const note = String(input.note ?? '').trim();
  if (!Number.isFinite(points) || points === 0 || Math.abs(points) > 1_000_000) throw new PointsError(400, 'Enter a number of points, for example 50 or -50');
  if (!note || note.length > 300) throw new PointsError(400, 'Write a reason (at most 300 characters)');
  if (!/^[\w-]{8,64}$/.test(String(input.requestId ?? ''))) throw new PointsError(400, 'requestId is missing');
  const s = await currentSeason(pool);
  if (!s) throw new PointsError(409, 'No season has started yet');
  await addEvent(pool, s.id, { uid: input.uid, kind: 'adjust', points, key: `adjust:${input.requestId}`, note, at: new Date(), by: adminUid });
}

export async function adminOverview(pool: pg.Pool = getPool()) {
  const [season, settings, tasks] = await Promise.all([currentSeason(pool), getSettings(pool), listTasks(pool)]);
  if (!season) return { season: null, settings, tasks, totals: null, counts: {}, top: [] };
  const [totals, counts, top] = await Promise.all([
    pool.query<{ users: number; points: string; task_points: string; fee_usd: string }>(
      `SELECT count(DISTINCT uid)::int AS users, round(coalesce(sum(points), 0), 2)::text AS points,
              round(coalesce(sum(points) FILTER (WHERE kind = 'task'), 0), 2)::text AS task_points,
              round(coalesce(sum(fee_usd), 0), 2)::text AS fee_usd FROM points_events WHERE season_id = $1`,
      [season.id],
    ),
    pool.query<{ task: string; n: number }>("SELECT task, count(*)::int AS n FROM points_events WHERE season_id = $1 AND task IS NOT NULL GROUP BY task", [season.id]),
    leaderboard(season.id, pool),
  ]);
  return { season, settings, tasks, totals: totals.rows[0], counts: Object.fromEntries(counts.rows.map((c) => [c.task, c.n])), top };
}
