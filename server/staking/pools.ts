/**
 * Staking pools: one per listed token, whatever its network (db/migrations/030_staking_pools.sql, 043_staking_rates.sql).
 *
 * Users stake from their exchange balance. A stake is a ledger move from 'available' to 'staked', so staked tokens
 * cannot be traded, sent or withdrawn. A plan pays a yearly rate (simple interest) that an admin can change, also for running
 * stakes. What a stake still earns until its lock ends is set aside from the token's rewards pool, and paid into the
 * exchange balance day by day.
 */
import crypto from 'node:crypto';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { getBalance, LedgerError, postTransactionInClient, SYSTEM, toLedgerError, userAccount } from '../ledger/ledger.ts';
import { parseAmount } from '../payments/withdrawals.ts';
import { inTx } from '../security/controls.ts';
import { formatUnits } from '../../src/lib/units.ts';

export class StakingError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const BPS = 10_000;
const DAY_SEC = 86_400;
const YEAR_DAYS = 365n;
const MAX_RATE = 1000; // percent a year

/** Everything a stake earns until its lock ends, at one rate. */
export const rewardFor = (amount: bigint, rateBps: number, lockDays: number) => (amount * BigInt(rateBps) * BigInt(lockDays)) / (BigInt(BPS) * YEAR_DAYS);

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
  lockDays: unknown;
  /** percent a year */
  rate: unknown;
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

  let wants: { asset: string; amount: bigint } | null = null;

  try {
    return await inTx(pool, async (c) => {
      // FOR SHARE: a daily distribution or an admin change of this pool waits for us, and the other way round.
      const r = await c.query<{ asset: string; label: string; lock_days: number; rate_bps: number; min_stake: string; open: boolean }>(
        `SELECT p.asset, p.label, p.lock_days, p.rate_bps, p.min_stake::text, (p.active AND s.active) AS open
           FROM staking_plans p JOIN staking_pools s ON s.asset = p.asset WHERE p.id = $1 AND p.deleted_at IS NULL FOR SHARE`,
        [planId],
      );
      const plan = r.rows[0];
      if (!plan) throw new StakingError(404, 'This staking plan does not exist');
      if (!plan.open) throw new StakingError(409, 'This staking plan is not open now');
      if (Number(input.lockDays) !== plan.lock_days || Number(input.rate) !== plan.rate_bps / 100) {
        throw new StakingError(409, 'This plan was just changed. Check its new terms and try again.');
      }
      const amount = parseAmount(String(input.amount ?? ''), await decimalsOf(c, plan.asset));
      if (amount <= 0n) throw new StakingError(400, 'Amount must be greater than 0');
      if (amount < BigInt(plan.min_stake)) throw new StakingError(400, 'Amount is below the minimum of this plan');
      wants = { asset: plan.asset, amount };
      const reward = rewardFor(amount, plan.rate_bps, plan.lock_days);

      const id = `S${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      const tx = await postTransactionInClient(c, {
        idempotencyKey: key,
        type: 'stake',
        createdBy: input.uid,
        reference: { stake: id },
        legs: [
          { account: userAccount(input.uid, plan.asset), amount: -amount },
          { account: userAccount(input.uid, plan.asset, 'staked'), amount },
          ...(reward > 0n
            ? [{ account: SYSTEM.stakingRewardsPool(plan.asset), amount: -reward }, { account: SYSTEM.stakingReserved(plan.asset), amount: reward }]
            : []),
        ],
      });
      await c.query(
        `INSERT INTO stakes (public_id, uid, asset, plan_id, plan_label, amount, rate_bps, reward_left, accrued_to, lock_days, unlock_at, stake_tx_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), $9, now() + make_interval(days => $9), $10)`,
        [id, input.uid, plan.asset, planId, plan.label, amount.toString(), plan.rate_bps, reward.toString(), plan.lock_days, tx],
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
    if (le.code === 'insufficient_funds') {
      const { asset, amount } = wants!;
      if ((await getBalance(userAccount(input.uid, asset), pool)) < amount) throw new StakingError(400, 'Insufficient balance');
      throw new StakingError(409, 'The rewards left for this plan do not cover this amount. Try a smaller one.');
    }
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

/**
 * Books what every stake earned since its last booking as owed: that part of what is set aside for it. Returns the sum
 * per token. Running it again for the same day changes nothing. A missed day is made up by the next run, and the last
 * one books exactly the rest, also when the owner took the stake out before that run.
 */
export async function accrueRewards(date: string, opts: { actor: string; now?: Date }, pool: pg.Pool = getPool()): Promise<Record<string, string>> {
  const now = opts.now ?? new Date();
  const pools = await pool.query<{ asset: string }>('SELECT asset FROM staking_pools ORDER BY asset');
  const secs = (to: string) => `floor(extract(epoch FROM ${to} - accrued_to))::numeric`;
  const due = `CASE WHEN unlock_at <= $2 THEN reward_left ELSE div(reward_left * ${secs('$2::timestamptz')}, ${secs('unlock_at')}) END`;
  const earning = 'asset = $1 AND reward_left > 0 AND accrued_to < $2';
  const out: Record<string, string> = {};
  for (const { asset } of pools.rows) {
    out[asset] = await inTx(pool, async (c) => {
      // new stakes and rate changes wait for us, and the other way round
      await c.query('SELECT 1 FROM staking_pools WHERE asset = $1 FOR UPDATE', [asset]);
      const made = await c.query<{ sum: string }>(
        `INSERT INTO staking_pool_epochs (asset, epoch_date, daily_reward, executed_by)
         SELECT $1, $3::date, coalesce(sum(${due}), 0), $4 FROM stakes WHERE ${earning}
         ON CONFLICT DO NOTHING RETURNING daily_reward::text AS sum`,
        [asset, now, date, opts.actor],
      );
      if (!made.rowCount) return '0'; // done before
      // At 0% there is nothing to book, but the time has passed: a later raise must not pay for it.
      await c.query(`UPDATE stakes SET accrued_to = $2 WHERE asset = $1 AND status = 'active' AND rate_bps = 0 AND accrued_to < $2`, [asset, now]);
      await c.query(
        `WITH booked AS (
           INSERT INTO stake_rewards (stake_id, uid, asset, epoch_date, amount)
           SELECT id, uid, $1, $3::date, ${due} FROM stakes WHERE ${earning} AND ${due} > 0
           RETURNING stake_id, amount
         )
         UPDATE stakes s SET earned = s.earned + b.amount, reward_left = s.reward_left - b.amount, accrued_to = $2 FROM booked b WHERE s.id = b.stake_id`,
        [asset, now, date],
      );
      return made.rows[0].sum;
    });
  }
  return out;
}

export interface PayReport {
  users: number;
  paid: Record<string, string>;
  errors: string[];
}

/** Pays owed rewards into exchange balances, one ledger transaction per user and token. Safe to run any time. */
export async function payRewards(pool: pg.Pool = getPool()): Promise<PayReport> {
  const owed = await pool.query<{ uid: string; asset: string }>(
    'SELECT uid, asset FROM stake_rewards WHERE ledger_tx_id IS NULL GROUP BY uid, asset ORDER BY asset, min(id)',
  );
  const report: PayReport = { users: 0, paid: {}, errors: [] };
  for (const { uid, asset } of owed.rows) {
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
            { account: SYSTEM.stakingReserved(asset), amount: -sum },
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
      report.errors.push(`${asset}: ${toLedgerError(err).message}`);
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
  rate_bps: number;
  min_stake: string;
  active: boolean;
}
const planView = (p: PlanRow) => ({
  id: p.id,
  label: p.label,
  lockDays: p.lock_days,
  rate: p.rate_bps / 100,
  minStake: p.min_stake,
  active: p.active,
});

const NETWORKS_SQL = `array(SELECT a.chain WHERE a.chain <> 'INTERNAL' UNION SELECT n.network FROM asset_networks n WHERE n.asset = a.code ORDER BY 1)`;

export async function listPools(pool: pg.Pool = getPool()) {
  const [pools, plans] = await Promise.all([
    pool.query<{ asset: string; name: string; decimals: number; networks: string[]; active: boolean; free: string; staked: string; stakers: number; last: string | null }>(
      `SELECT p.asset, a.name, a.decimals, ${NETWORKS_SQL} AS networks,
              (p.active AND a.is_active AND a.delisted_at IS NULL) AS active,
              coalesce((SELECT balance FROM accounts c WHERE c.owner_type = 'system' AND c.owner_id = 'staking_rewards_pool' AND c.asset = p.asset AND c.kind = 'system' AND c.sub = ''), 0)::text AS free,
              coalesce(s.staked, 0)::text AS staked, coalesce(s.stakers, 0)::int AS stakers,
              (SELECT to_char(max(epoch_date), 'YYYY-MM-DD') FROM staking_pool_epochs e WHERE e.asset = p.asset) AS last
         FROM staking_pools p JOIN assets a ON a.code = p.asset
         LEFT JOIN (SELECT asset, sum(amount) AS staked, count(DISTINCT uid) AS stakers
                      FROM stakes WHERE status = 'active' GROUP BY asset) s ON s.asset = p.asset
        ORDER BY p.created_at, p.asset`,
    ),
    pool.query<PlanRow>('SELECT id::text, asset, label, lock_days, rate_bps, min_stake::text, active FROM staking_plans WHERE deleted_at IS NULL ORDER BY lock_days, id'),
  ]);
  return pools.rows.map((p) => ({
    asset: p.asset,
    name: p.name,
    decimals: p.decimals,
    networks: p.networks,
    active: p.active,
    rewardsPool: p.free,
    staked: p.staked,
    stakers: p.stakers,
    lastEpoch: p.last,
    plans: plans.rows.filter((x) => x.asset === p.asset).map(planView),
  }));
}

export async function myStakes(uid: string, pool: pg.Pool = getPool()) {
  const [stakes, rewards, summary] = await Promise.all([
    pool.query<{ public_id: string; asset: string; plan_label: string; amount: string; rate_bps: number | null; lock_days: number; unlock_at: Date; earned: string; status: string; created_at: Date }>(
      `SELECT public_id, asset, plan_label, amount::text, rate_bps, lock_days, unlock_at, earned::text, status, created_at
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
      rate: s.rate_bps === null ? null : s.rate_bps / 100,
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
  const [pools, free, running] = await Promise.all([
    listPools(pool),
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
        /** set aside for running stakes, on top of rewardsPool */
        reserved: (await getBalance(SYSTEM.stakingReserved(p.asset), pool)).toString(),
        adminBalance: (await getBalance(userAccount(adminUid, p.asset), pool)).toString(),
      })),
    ),
    available: free.rows,
  };
}

/** Creates a token's pool, or changes whether it takes new stakes. */
export async function savePool(input: { asset?: unknown; active?: unknown }, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  const asset = assetCode(input.asset);
  await decimalsOf(pool, asset); // must be listed
  await pool.query(
    `INSERT INTO staking_pools (asset, active, updated_by) VALUES ($1, coalesce($2::boolean, false), $3)
     ON CONFLICT (asset) DO UPDATE SET active = coalesce($2::boolean, staking_pools.active), updated_by = $3, updated_at = now()`,
    [asset, typeof input.active === 'boolean' ? input.active : null, adminUid],
  );
}

/** The rate, in percent a year, of a token's plan for each lock length; an open plan goes before a closed one. */
export async function ratesByLock(asset: string, pool: pg.Pool = getPool()): Promise<Map<number, number>> {
  const r = await pool.query<{ lock_days: number; rate_bps: number }>(
    'SELECT lock_days, rate_bps FROM staking_plans WHERE asset = $1 AND deleted_at IS NULL ORDER BY active, id',
    [asset],
  );
  return new Map(r.rows.map((x) => [x.lock_days, x.rate_bps / 100]));
}

export interface PlanInput {
  asset?: unknown;
  label?: unknown;
  lockDays?: unknown;
  /** percent a year, up to two decimals */
  rate?: unknown;
  minStake?: unknown;
}

async function planTerms(asset: string, input: PlanInput, pool: pg.Pool): Promise<[string, number, number, string]> {
  const label = String(input.label ?? '').trim();
  const text = (v: unknown) => String(v ?? '').trim();
  const days = text(input.lockDays) === '' ? NaN : Number(input.lockDays);
  const rate = text(input.rate) === '' ? NaN : Number(input.rate);
  if (!label || label.length > 64) throw new StakingError(400, 'Give the plan a name of up to 64 characters');
  if (!Number.isInteger(days) || days < 0 || days > 3650) throw new StakingError(400, 'Lock days must be a whole number from 0 to 3650');
  if (!(rate >= 0 && rate <= MAX_RATE)) throw new StakingError(400, `The yearly rate must be between 0 and ${MAX_RATE} percent`);
  if (rate > 0 && days === 0) throw new StakingError(400, 'A plan with a reward needs a lock of at least 1 day');
  return [label, days, Math.round(rate * 100), parseAmount(text(input.minStake) || '0', await decimalsOf(pool, asset)).toString()];
}

export async function addPlan(input: PlanInput, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  const asset = assetCode(input.asset);
  const terms = await planTerms(asset, input, pool);
  if (!(await pool.query('SELECT 1 FROM staking_pools WHERE asset = $1', [asset])).rowCount) throw new StakingError(404, `${asset} has no staking pool yet`);
  await pool.query(
    'INSERT INTO staking_plans (asset, label, lock_days, rate_bps, min_stake, updated_by) VALUES ($1, $2, $3, $4, $5, $6)',
    [asset, ...terms, adminUid],
  );
}

const planId = (v: unknown) => {
  if (!/^\d{1,18}$/.test(String(v))) throw new StakingError(400, 'Invalid request');
  return String(v);
};
const NO_PLAN = 'This staking plan does not exist';

/**
 * Changes a plan. Name, lock and minimum count for new stakes only. The yearly rate counts for running stakes too, from
 * the next daily run; rewards already booked stay as they are. A raise that the rewards pool cannot cover is refused.
 */
export async function editPlan(id: unknown, input: PlanInput, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  const found = await pool.query<{ asset: string }>('SELECT asset FROM staking_plans WHERE id = $1 AND deleted_at IS NULL', [planId(id)]);
  if (!found.rowCount) throw new StakingError(404, NO_PLAN);
  const { asset } = found.rows[0];
  const terms = await planTerms(asset, input, pool);
  const rate = terms[2];
  await inTx(pool, async (c) => {
    // FOR UPDATE on both: new stakes and the daily run wait for us, and the other way round
    const plan = await c.query<{ rate_bps: number }>(
      'SELECT p.rate_bps FROM staking_plans p JOIN staking_pools s ON s.asset = p.asset WHERE p.id = $1 AND p.deleted_at IS NULL FOR UPDATE',
      [id],
    );
    if (!plan.rowCount) throw new StakingError(404, NO_PLAN);
    await c.query(
      'UPDATE staking_plans SET label = $2, lock_days = $3, rate_bps = $4, min_stake = $5, updated_by = $6, updated_at = now() WHERE id = $1',
      [id, ...terms, adminUid],
    );
    const from = plan.rows[0].rate_bps;
    if (from === rate) return;
    const moved = await c.query<{ diff: string }>(
      `WITH old AS (
         SELECT id, reward_left, div(amount * $2 * floor(extract(epoch FROM unlock_at - accrued_to))::bigint, ${BigInt(BPS) * YEAR_DAYS * BigInt(DAY_SEC)}::numeric) AS want
           FROM stakes WHERE plan_id = $1 AND status = 'active' AND unlock_at > now()
       ), done AS (
         UPDATE stakes s SET rate_bps = $2, reward_left = old.want FROM old WHERE s.id = old.id RETURNING old.want - old.reward_left AS diff
       ) SELECT coalesce(sum(diff), 0)::text AS diff FROM done`,
      [id, rate],
    );
    const diff = BigInt(moved.rows[0].diff);
    if (diff === 0n) return;
    const free = await getBalance(SYSTEM.stakingRewardsPool(asset), c);
    if (diff > free) {
      const { decimals } = (await c.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [asset])).rows[0];
      throw new StakingError(409, `This raise needs ${formatUnits(diff - free, decimals)} more ${asset} in the rewards pool for the running stakes. Fund it first.`);
    }
    await postTransactionInClient(c, {
      idempotencyKey: `staking_rate:${id}:${crypto.randomUUID()}`,
      type: 'admin_adjustment',
      createdBy: `admin:${adminUid}`,
      reference: { stakingPlan: String(id), rateFrom: from / 100, rateTo: rate / 100 },
      legs: [
        { account: SYSTEM.stakingRewardsPool(asset), amount: -diff },
        { account: SYSTEM.stakingReserved(asset), amount: diff },
      ],
    });
  });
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
  plans: Array<{ label: string; lockDays: number; minStake: number }>;
}

/** Creates the pool from the old PAISA settings, once. Its plans wait, closed, for an admin to set a rate. Does nothing when the token already has a pool. */
export async function adoptOldPool(asset: string, old: OldSettings, pool: pg.Pool = getPool()): Promise<boolean> {
  const units = (n: number, dec: number) => parseAmount(Math.max(0, Number(n) || 0).toFixed(Math.min(dec, 6)), dec).toString();
  return inTx(pool, async (c) => {
    const decimals = await decimalsOf(c, asset);
    const made = await c.query(
      `INSERT INTO staking_pools (asset, active, updated_by) VALUES ($1, true, 'migration') ON CONFLICT DO NOTHING`,
      [asset],
    );
    if (!made.rowCount) return false;
    for (const p of old.plans) {
      await c.query(
        `INSERT INTO staking_plans (asset, label, lock_days, min_stake, active, updated_by) VALUES ($1, $2, $3, $4, false, 'migration')`,
        [asset, (String(p.label || '').trim() || `${p.lockDays} days`).slice(0, 64), Math.min(3650, Math.max(0, Math.round(Number(p.lockDays) || 0))),
          units(p.minStake, decimals)],
      );
    }
    return true;
  });
}
