/**
 * Staking pools: one per listed token, whatever its network (db/migrations/030_staking_pools.sql).
 *
 * Users stake from their exchange balance. A stake is a ledger move from 'available' to 'staked', so staked tokens
 * cannot be traded, sent or withdrawn. Once a day the pool's daily reward is split by power (amount x plan
 * multiplier) and paid from the token's rewards pool into exchange balances.
 */
import crypto from 'node:crypto';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { getBalance, LedgerError, postTransactionInClient, SYSTEM, toLedgerError, userAccount } from '../ledger/ledger.ts';
import { parseAmount } from '../payments/withdrawals.ts';
import { inTx } from '../security/controls.ts';

export class StakingError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const BPS = 10_000;
const DAY_SEC = 86_400;

const assetCode = (v: unknown) => {
  const s = String(v ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9]{2,16}$/.test(s)) throw new StakingError(400, 'Unknown token');
  return s;
};

async function decimalsOf(db: pg.Pool | pg.PoolClient, asset: string): Promise<number> {
  const r = await db.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1 AND is_active AND delisted_at IS NULL', [asset]);
  if (!r.rowCount) throw new StakingError(400, `${asset} is not listed on the exchange`);
  return r.rows[0].decimals;
}

/* ------------------------------------------------------------------ */
/* Stake / unstake                                                      */
/* ------------------------------------------------------------------ */

export interface StakeInput {
  uid: string;
  planId: unknown;
  amount: unknown;
  /** made by the browser once per form, so a repeated click or retry cannot stake twice */
  requestId: unknown;
  /** the terms the user saw; if an admin changed the plan since, the stake is refused instead of using other terms */
  lockDays?: unknown;
  multiplier?: unknown;
}

export async function stake(input: StakeInput, pool: pg.Pool = getPool()): Promise<{ id: string; created: boolean }> {
  const requestId = String(input.requestId ?? '');
  if (!/^[A-Za-z0-9-]{16,64}$/.test(requestId)) throw new StakingError(400, 'Invalid request');
  const planId = String(input.planId ?? '');
  if (!/^\d{1,18}$/.test(planId)) throw new StakingError(400, 'Choose a plan');
  const key = `stake:${crypto.createHash('sha256').update(`${input.uid}:${requestId}`).digest('hex')}`;
  const existing = async () =>
    (await pool.query<{ public_id: string }>(
      'SELECT s.public_id FROM stakes s JOIN ledger_transactions t ON t.id = s.stake_tx_id WHERE t.idempotency_key = $1',
      [key],
    )).rows[0]?.public_id;
  const before = await existing();
  if (before) return { id: before, created: false };

  try {
    return await inTx(pool, async (c) => {
      // FOR SHARE: a daily distribution or an admin change of this pool waits for us, and the other way round.
      const r = await c.query<{ asset: string; label: string; lock_days: number; multiplier_bps: number; min_stake: string; open: boolean }>(
        `SELECT p.asset, p.label, p.lock_days, p.multiplier_bps, p.min_stake::text, (p.active AND s.active) AS open
           FROM staking_plans p JOIN staking_pools s ON s.asset = p.asset WHERE p.id = $1 AND p.deleted_at IS NULL FOR SHARE`,
        [planId],
      );
      const plan = r.rows[0];
      if (!plan) throw new StakingError(404, 'This staking plan does not exist');
      if (!plan.open) throw new StakingError(409, 'This staking plan is not open now');
      const changed = (seen: unknown, now: number) => seen !== undefined && Number(seen) !== now;
      if (changed(input.lockDays, plan.lock_days) || changed(input.multiplier, plan.multiplier_bps / BPS)) {
        throw new StakingError(409, 'This plan was just changed. Check its new terms and try again.');
      }
      const amount = parseAmount(String(input.amount ?? ''), await decimalsOf(c, plan.asset));
      if (amount <= 0n) throw new StakingError(400, 'Amount must be greater than 0');
      if (amount < BigInt(plan.min_stake)) throw new StakingError(400, 'Amount is below the minimum of this plan');

      const id = `S${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      const tx = await postTransactionInClient(c, {
        idempotencyKey: key,
        type: 'stake',
        createdBy: input.uid,
        reference: { stake: id },
        legs: [
          { account: userAccount(input.uid, plan.asset), amount: -amount },
          { account: userAccount(input.uid, plan.asset, 'staked'), amount },
        ],
      });
      await c.query(
        `INSERT INTO stakes (public_id, uid, asset, plan_id, plan_label, amount, multiplier_bps, lock_days, unlock_at, stake_tx_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(days => $8), $9)`,
        [id, input.uid, plan.asset, planId, plan.label, amount.toString(), plan.multiplier_bps, plan.lock_days, tx],
      );
      return { id, created: true };
    });
  } catch (err) {
    if (err instanceof LedgerError && err.code === 'duplicate') {
      const again = await existing();
      if (again) return { id: again, created: false };
    }
    if ((err as { status?: number }).status) throw err;
    const le = toLedgerError(err);
    if (le.code === 'insufficient_funds') throw new StakingError(400, 'Insufficient balance');
    throw le;
  }
}

/** Gives a stake's tokens back to the user's available balance. `uid` null = the daily run releasing ended stakes. */
export async function unstake(uid: string | null, publicId: unknown, pool: pg.Pool = getPool(), now = new Date()): Promise<void> {
  await inTx(pool, async (c) => {
    const r = await c.query<{ id: string; uid: string; asset: string; amount: string; status: string; unlock_at: Date }>(
      'SELECT id, uid, asset, amount::text, status, unlock_at FROM stakes WHERE public_id = $1 FOR UPDATE',
      [String(publicId ?? '')],
    );
    const s = r.rows[0];
    if (!s || (uid !== null && s.uid !== uid)) throw new StakingError(404, 'Stake not found');
    if (s.status !== 'active') return; // already given back
    if (s.unlock_at > now) throw new StakingError(409, 'This stake is still locked');
    const amount = BigInt(s.amount);
    const tx = await postTransactionInClient(c, {
      idempotencyKey: `unstake:${s.id}:${publicId}`,
      type: 'unstake',
      createdBy: uid ?? 'cron:staking',
      reference: { stake: publicId },
      legs: [
        { account: userAccount(s.uid, s.asset, 'staked'), amount: -amount },
        { account: userAccount(s.uid, s.asset), amount },
      ],
    });
    await c.query(`UPDATE stakes SET status = 'closed', unstake_tx_id = $2, closed_at = now() WHERE id = $1`, [s.id, tx]);
  });
}

/** Stakes with a lock are given back by themselves when it ends. Flexible ones stay until the user takes them out. */
export async function releaseEnded(pool: pg.Pool = getPool(), now = new Date()): Promise<{ released: number; errors: string[] }> {
  const r = await pool.query<{ public_id: string }>(
    `SELECT public_id FROM stakes WHERE status = 'active' AND lock_days > 0 AND unlock_at <= $1 ORDER BY id`,
    [now],
  );
  const out = { released: 0, errors: [] as string[] };
  for (const s of r.rows) {
    try {
      await unstake(null, s.public_id, pool, now);
      out.released++;
    } catch (err) {
      out.errors.push(`${s.public_id}: ${err instanceof Error ? err.message : err}`);
    }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Daily rewards                                                        */
/* ------------------------------------------------------------------ */

export interface PoolEpoch {
  asset: string;
  decimals: number;
  dailyReward: bigint;
  totalPower: bigint;
  legacyPower: bigint;
  legacyReward: bigint;
}

const loadEpoch = async (c: pg.PoolClient, asset: string, date: string, decimals: number): Promise<PoolEpoch | null> => {
  const r = await c.query<{ d: string; t: string; lp: string; lr: string }>(
    `SELECT daily_reward::text AS d, total_power::text AS t, legacy_power::text AS lp, legacy_reward::text AS lr
       FROM staking_pool_epochs WHERE asset = $1 AND epoch_date = $2`,
    [asset, date],
  );
  const e = r.rows[0];
  return e ? { asset, decimals, dailyReward: BigInt(e.d), totalPower: BigInt(e.t), legacyPower: BigInt(e.lp), legacyReward: BigInt(e.lr) } : null;
};

/**
 * Books one day's reward of every pool as owed. Running it again for the same day changes nothing.
 * A stake younger than a day counts for the part of the day it was there; otherwise staking just before the run and
 * leaving just after it would collect a full day.
 * `legacyPower`: power of the old on-chain positions per token, which share the same daily reward.
 */
export async function accrueRewards(
  date: string,
  opts: { legacyPower?: Record<string, bigint>; skip?: string[]; actor: string; now?: Date },
  pool: pg.Pool = getPool(),
): Promise<PoolEpoch[]> {
  const now = opts.now ?? new Date();
  const pools = await pool.query<{ asset: string; decimals: number }>(
    'SELECT p.asset, a.decimals FROM staking_pools p JOIN assets a ON a.code = p.asset ORDER BY p.asset',
  );
  const out: PoolEpoch[] = [];
  for (const { asset, decimals } of pools.rows) {
    const epoch = await inTx(pool, async (c) => {
      const p = await c.query<{ daily_reward: string }>('SELECT daily_reward::text FROM staking_pools WHERE asset = $1 FOR UPDATE', [asset]);
      const done = await loadEpoch(c, asset, date, decimals);
      if (done) return done;
      const daily = BigInt(p.rows[0].daily_reward);
      if (daily <= 0n || opts.skip?.includes(asset)) return null;
      const legacy = opts.legacyPower?.[asset] ?? 0n;
      const power = `div(amount * multiplier_bps * least(${DAY_SEC}, floor(extract(epoch FROM $2::timestamptz - created_at))::bigint), ${BPS * DAY_SEC}::numeric)`;
      const active = `status = 'active' AND asset = $1 AND created_at < $2`;
      const own = BigInt((await c.query<{ t: string }>(`SELECT coalesce(sum(${power}), 0)::text AS t FROM stakes WHERE ${active}`, [asset, now])).rows[0].t);
      const total = own + legacy;
      if (total <= 0n) return null;
      await c.query(
        `INSERT INTO staking_pool_epochs (asset, epoch_date, daily_reward, total_power, legacy_power, legacy_reward, executed_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [asset, date, daily.toString(), total.toString(), legacy.toString(), ((daily * legacy) / total).toString(), opts.actor],
      );
      await c.query(
        `WITH share AS (
           SELECT id, uid, div($3::numeric * ${power}, $4::numeric) AS amount FROM stakes WHERE ${active}
         ), booked AS (
           INSERT INTO stake_rewards (stake_id, uid, asset, epoch_date, amount)
           SELECT id, uid, $1, $5::date, amount FROM share WHERE amount > 0
           RETURNING stake_id, amount
         )
         UPDATE stakes s SET earned = s.earned + b.amount FROM booked b WHERE s.id = b.stake_id`,
        [asset, now, daily.toString(), total.toString(), date],
      );
      return loadEpoch(c, asset, date, decimals);
    });
    if (epoch) out.push(epoch);
  }
  return out;
}

export interface PayReport {
  users: number;
  paid: Record<string, string>;
  /** tokens whose rewards pool is too small; what is owed waits until it is funded */
  short: string[];
  errors: string[];
}

/** Pays owed rewards into exchange balances, one ledger transaction per user and token. Safe to run any time. */
export async function payRewards(pool: pg.Pool = getPool()): Promise<PayReport> {
  const owed = await pool.query<{ uid: string; asset: string }>(
    'SELECT uid, asset FROM stake_rewards WHERE ledger_tx_id IS NULL GROUP BY uid, asset ORDER BY asset, min(id)',
  );
  const report: PayReport = { users: 0, paid: {}, short: [], errors: [] };
  for (const { uid, asset } of owed.rows) {
    if (report.short.includes(asset)) continue;
    try {
      const amount = await inTx(pool, async (c) => {
        const rows = await c.query<{ id: string; amount: string }>(
          'SELECT id, amount::text FROM stake_rewards WHERE uid = $1 AND asset = $2 AND ledger_tx_id IS NULL ORDER BY id FOR UPDATE',
          [uid, asset],
        );
        if (!rows.rowCount) return 0n; // another run paid them meanwhile
        const sum = rows.rows.reduce((s, r) => s + BigInt(r.amount), 0n);
        const ids = rows.rows.map((r) => r.id);
        const tx = await postTransactionInClient(c, {
          idempotencyKey: `stake_rewards:${ids[0]}-${ids[ids.length - 1]}:${ids.length}`,
          type: 'staking_reward',
          createdBy: 'cron:staking',
          reference: { rewards: ids.length, from: ids[0], to: ids[ids.length - 1] },
          legs: [
            { account: SYSTEM.stakingRewardsPool(asset), amount: -sum },
            { account: userAccount(uid, asset), amount: sum },
          ],
        });
        await c.query('UPDATE stake_rewards SET ledger_tx_id = $2 WHERE id = ANY($1::bigint[])', [ids, tx]);
        return sum;
      });
      if (amount > 0n) {
        report.users++;
        report.paid[asset] = (BigInt(report.paid[asset] ?? 0) + amount).toString();
      }
    } catch (err) {
      const le = toLedgerError(err);
      if (le.code === 'insufficient_funds') report.short.push(asset);
      else report.errors.push(`${asset}: ${le.message}`);
    }
  }
  return report;
}

/* ------------------------------------------------------------------ */
/* What the pages show                                                  */
/* ------------------------------------------------------------------ */

interface PlanRow {
  id: string;
  asset: string;
  label: string;
  lock_days: number;
  multiplier_bps: number;
  min_stake: string;
  active: boolean;
}
const planView = (p: PlanRow) => ({
  id: p.id,
  label: p.label,
  lockDays: p.lock_days,
  multiplier: p.multiplier_bps / BPS,
  minStake: p.min_stake,
  active: p.active,
});

const NETWORKS_SQL = `array(SELECT a.chain WHERE a.chain <> 'INTERNAL' UNION SELECT n.network FROM asset_networks n WHERE n.asset = a.code ORDER BY 1)`;

export async function listPools(pool: pg.Pool = getPool()) {
  const [pools, plans] = await Promise.all([
    pool.query<{ asset: string; name: string; decimals: number; networks: string[]; active: boolean; daily: string; staked: string; power: string; stakers: number; last: string | null }>(
      `SELECT p.asset, a.name, a.decimals, ${NETWORKS_SQL} AS networks,
              (p.active AND a.is_active AND a.delisted_at IS NULL) AS active, p.daily_reward::text AS daily,
              coalesce(s.staked, 0)::text AS staked, coalesce(s.power, 0)::text AS power, coalesce(s.stakers, 0)::int AS stakers,
              (SELECT to_char(max(epoch_date), 'YYYY-MM-DD') FROM staking_pool_epochs e WHERE e.asset = p.asset) AS last
         FROM staking_pools p JOIN assets a ON a.code = p.asset
         LEFT JOIN (SELECT asset, sum(amount) AS staked, sum(div(amount * multiplier_bps, ${BPS})) AS power, count(DISTINCT uid) AS stakers
                      FROM stakes WHERE status = 'active' GROUP BY asset) s ON s.asset = p.asset
        ORDER BY p.created_at, p.asset`,
    ),
    pool.query<PlanRow>('SELECT id::text, asset, label, lock_days, multiplier_bps, min_stake::text, active FROM staking_plans WHERE deleted_at IS NULL ORDER BY lock_days, id'),
  ]);
  return pools.rows.map((p) => ({
    asset: p.asset,
    name: p.name,
    decimals: p.decimals,
    networks: p.networks,
    active: p.active,
    dailyReward: p.daily,
    staked: p.staked,
    power: p.power,
    stakers: p.stakers,
    lastEpoch: p.last,
    plans: plans.rows.filter((x) => x.asset === p.asset).map(planView),
  }));
}

export async function myStakes(uid: string, pool: pg.Pool = getPool()) {
  const [stakes, rewards, summary] = await Promise.all([
    pool.query<{ public_id: string; asset: string; plan_label: string; amount: string; multiplier_bps: number; lock_days: number; unlock_at: Date; earned: string; status: string; created_at: Date }>(
      `SELECT public_id, asset, plan_label, amount::text, multiplier_bps, lock_days, unlock_at, earned::text, status, created_at
         FROM stakes WHERE uid = $1 ORDER BY (status = 'active') DESC, id DESC LIMIT 200`,
      [uid],
    ),
    pool.query<{ asset: string; date: string; amount: string; staked: string; paid: boolean }>(
      `SELECT r.asset, to_char(r.epoch_date, 'YYYY-MM-DD') AS date, sum(r.amount)::text AS amount, sum(s.amount)::text AS staked,
              bool_and(r.ledger_tx_id IS NOT NULL) AS paid
         FROM stake_rewards r JOIN stakes s ON s.id = r.stake_id
        WHERE r.uid = $1 GROUP BY r.asset, r.epoch_date ORDER BY r.epoch_date DESC, r.asset LIMIT 100`,
      [uid],
    ),
    pool.query<{ asset: string; decimals: number; staked: string; earned: string; paid: string }>(
      `SELECT s.asset, a.decimals, coalesce(sum(s.amount) FILTER (WHERE s.status = 'active'), 0)::text AS staked, sum(s.earned)::text AS earned,
              (SELECT coalesce(sum(r.amount), 0) FROM stake_rewards r WHERE r.uid = $1 AND r.asset = s.asset AND r.ledger_tx_id IS NOT NULL)::text AS paid
         FROM stakes s JOIN assets a ON a.code = s.asset WHERE s.uid = $1 GROUP BY s.asset, a.decimals ORDER BY min(s.id)`,
      [uid],
    ),
  ]);
  return {
    stakes: stakes.rows.map((s) => ({
      id: s.public_id,
      asset: s.asset,
      planLabel: s.plan_label,
      amount: s.amount,
      multiplier: s.multiplier_bps / BPS,
      lockDays: s.lock_days,
      unlockAt: s.unlock_at.toISOString(),
      earned: s.earned,
      status: s.status,
      createdAt: s.created_at.toISOString(),
    })),
    rewards: rewards.rows,
    summary: summary.rows,
  };
}

/* ------------------------------------------------------------------ */
/* Admin                                                                */
/* ------------------------------------------------------------------ */

export async function adminPools(adminUid: string, pool: pg.Pool = getPool()) {
  const [pools, owed, free, running] = await Promise.all([
    listPools(pool),
    pool.query<{ asset: string; owed: string }>('SELECT asset, sum(amount)::text AS owed FROM stake_rewards WHERE ledger_tx_id IS NULL GROUP BY asset'),
    pool.query<{ code: string; name: string; networks: string[] }>(
      `SELECT a.code, a.name, ${NETWORKS_SQL} AS networks FROM assets a
        WHERE a.is_active AND a.delisted_at IS NULL AND NOT EXISTS (SELECT 1 FROM staking_pools p WHERE p.asset = a.code) ORDER BY a.code`,
    ),
    pool.query<{ plan: string; n: number }>(`SELECT plan_id::text AS plan, count(*)::int AS n FROM stakes WHERE status = 'active' GROUP BY plan_id`),
  ]);
  return {
    pools: await Promise.all(
      pools.map(async (p) => ({
        ...p,
        plans: p.plans.map((x) => ({ ...x, running: running.rows.find((q) => q.plan === x.id)?.n ?? 0 })),
        rewardsPool: (await getBalance(SYSTEM.stakingRewardsPool(p.asset), pool)).toString(),
        adminBalance: (await getBalance(userAccount(adminUid, p.asset), pool)).toString(),
        owed: owed.rows.find((o) => o.asset === p.asset)?.owed ?? '0',
      })),
    ),
    available: free.rows,
  };
}

/** Creates a token's pool, or changes its daily reward or whether it takes new stakes. */
export async function savePool(input: { asset?: unknown; dailyReward?: unknown; active?: unknown }, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  const asset = assetCode(input.asset);
  const decimals = await decimalsOf(pool, asset);
  const daily = input.dailyReward === undefined ? null : parseAmount(String(input.dailyReward), decimals).toString();
  const active = typeof input.active === 'boolean' ? input.active : null;
  await pool.query(
    `INSERT INTO staking_pools (asset, daily_reward, active, updated_by) VALUES ($1, coalesce($2::numeric, 0), coalesce($3::boolean, false), $4)
     ON CONFLICT (asset) DO UPDATE SET daily_reward = coalesce($2::numeric, staking_pools.daily_reward),
       active = coalesce($3::boolean, staking_pools.active), updated_by = $4, updated_at = now()`,
    [asset, daily, active, adminUid],
  );
}

export interface PlanInput {
  asset?: unknown;
  label?: unknown;
  lockDays?: unknown;
  multiplier?: unknown;
  minStake?: unknown;
}

async function planTerms(asset: string, input: PlanInput, pool: pg.Pool): Promise<[string, number, number, string]> {
  const label = String(input.label ?? '').trim();
  const text = (v: unknown) => String(v ?? '').trim();
  const days = text(input.lockDays) === '' ? NaN : Number(input.lockDays);
  const bps = Math.round(Number(input.multiplier) * BPS);
  if (!label || label.length > 64) throw new StakingError(400, 'Give the plan a name of up to 64 characters');
  if (!Number.isInteger(days) || days < 0 || days > 3650) throw new StakingError(400, 'Lock days must be a whole number from 0 to 3650');
  if (!(bps >= 1000 && bps <= 100_000)) throw new StakingError(400, 'The multiplier must be between 0.1 and 10');
  return [label, days, bps, parseAmount(text(input.minStake) || '0', await decimalsOf(pool, asset)).toString()];
}

export async function addPlan(input: PlanInput, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  const asset = assetCode(input.asset);
  const terms = await planTerms(asset, input, pool);
  if (!(await pool.query('SELECT 1 FROM staking_pools WHERE asset = $1', [asset])).rowCount) throw new StakingError(404, `${asset} has no staking pool yet`);
  await pool.query(
    'INSERT INTO staking_plans (asset, label, lock_days, multiplier_bps, min_stake, updated_by) VALUES ($1, $2, $3, $4, $5, $6)',
    [asset, ...terms, adminUid],
  );
}

const planId = (v: unknown) => {
  if (!/^\d{1,18}$/.test(String(v))) throw new StakingError(400, 'Invalid request');
  return String(v);
};
const NO_PLAN = 'This staking plan does not exist';

/** Changes a plan for new stakes. Running stakes keep the terms they started with, which were copied to them. */
export async function editPlan(id: unknown, input: PlanInput, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  const plan = await pool.query<{ asset: string }>('SELECT asset FROM staking_plans WHERE id = $1 AND deleted_at IS NULL', [planId(id)]);
  if (!plan.rowCount) throw new StakingError(404, NO_PLAN);
  const terms = await planTerms(plan.rows[0].asset, input, pool);
  const r = await pool.query(
    `UPDATE staking_plans SET label = $2, lock_days = $3, multiplier_bps = $4, min_stake = $5, updated_by = $6, updated_at = now()
      WHERE id = $1 AND deleted_at IS NULL`,
    [id, ...terms, adminUid],
  );
  if (!r.rowCount) throw new StakingError(404, NO_PLAN);
}

export async function setPlanActive(id: unknown, active: unknown, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  if (typeof active !== 'boolean') throw new StakingError(400, 'Invalid request');
  const r = await pool.query(
    'UPDATE staking_plans SET active = $2, updated_by = $3, updated_at = now() WHERE id = $1 AND deleted_at IS NULL',
    [planId(id), active, adminUid],
  );
  if (!r.rowCount) throw new StakingError(404, NO_PLAN);
}

/** Removes a plan. One that was ever used only disappears from the lists; its stakes run on to their end. */
export async function deletePlan(id: unknown, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  await inTx(pool, async (c) => {
    // FOR UPDATE: a stake being made on this plan finishes first
    const p = await c.query('SELECT 1 FROM staking_plans WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [planId(id)]);
    if (!p.rowCount) throw new StakingError(404, NO_PLAN);
    if ((await c.query('SELECT 1 FROM stakes WHERE plan_id = $1 LIMIT 1', [id])).rowCount) {
      await c.query('UPDATE staking_plans SET active = false, deleted_at = now(), updated_by = $2, updated_at = now() WHERE id = $1', [id, adminUid]);
    } else {
      await c.query('DELETE FROM staking_plans WHERE id = $1', [id]);
    }
  });
}

/** Moves tokens between the admin's own exchange balance and a token's rewards pool. */
export async function moveRewardsPool(
  input: { asset?: unknown; amount?: unknown; direction?: unknown }, adminUid: string, pool: pg.Pool = getPool(),
): Promise<void> {
  const asset = assetCode(input.asset);
  if (input.direction !== 'fund' && input.direction !== 'withdraw') throw new StakingError(400, 'direction must be fund or withdraw');
  const fund = input.direction === 'fund';
  const amount = parseAmount(String(input.amount ?? ''), await decimalsOf(pool, asset));
  if (amount <= 0n) throw new StakingError(400, 'Amount must be greater than 0');
  try {
    await inTx(pool, (c) =>
      postTransactionInClient(c, {
        idempotencyKey: `staking_pool:${input.direction}:${crypto.randomUUID()}`,
        type: 'admin_adjustment',
        createdBy: `admin:${adminUid}`,
        reference: { stakingRewardsPool: input.direction, admin: adminUid },
        legs: [
          { account: userAccount(adminUid, asset), amount: fund ? -amount : amount },
          { account: SYSTEM.stakingRewardsPool(asset), amount: fund ? amount : -amount },
        ],
      }),
    );
  } catch (err) {
    if (toLedgerError(err).code !== 'insufficient_funds') throw err;
    throw new StakingError(400, fund ? 'Your exchange balance is too low' : 'The rewards pool does not hold that much');
  }
}

/* ------------------------------------------------------------------ */
/* Taking over the old PAISA settings                                   */
/* ------------------------------------------------------------------ */

export interface OldSettings {
  dailyReward: number;
  plans: Array<{ label: string; lockDays: number; multiplier: number; minStake: number; active: boolean }>;
}

/** Creates the pool from the old PAISA settings, once. Does nothing when the token already has a pool. */
export async function adoptOldPool(asset: string, old: OldSettings, pool: pg.Pool = getPool()): Promise<boolean> {
  const units = (n: number, dec: number) => parseAmount(Math.max(0, Number(n) || 0).toFixed(Math.min(dec, 6)), dec).toString();
  return inTx(pool, async (c) => {
    const decimals = await decimalsOf(c, asset);
    const made = await c.query(
      `INSERT INTO staking_pools (asset, daily_reward, active, updated_by) VALUES ($1, $2, true, 'migration') ON CONFLICT DO NOTHING`,
      [asset, units(old.dailyReward, decimals)],
    );
    if (!made.rowCount) return false;
    for (const p of old.plans) {
      await c.query(
        `INSERT INTO staking_plans (asset, label, lock_days, multiplier_bps, min_stake, active, updated_by) VALUES ($1, $2, $3, $4, $5, $6, 'migration')`,
        [asset, (String(p.label || '').trim() || `${p.lockDays} days`).slice(0, 64), Math.min(3650, Math.max(0, Math.round(Number(p.lockDays) || 0))),
          Math.round(Math.min(10, Math.max(0.1, Number(p.multiplier) || 1)) * BPS), units(p.minStake, decimals), p.active],
      );
    }
    return true;
  });
}
