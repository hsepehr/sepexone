/**
 * The daily staking run: every token's pool (Postgres, pools.ts) and the older PAISA positions.
 *
 * Old positions were paid in on-chain, live in Firestore and are paid back from the staking treasury. They keep their
 * terms and take their part of the PAISA pool's one daily reward. That part is fixed in staking_pool_epochs first and
 * then divided here, so a run that stops between the two databases can simply be repeated.
 */
import { FieldValue, type Firestore, type QueryDocumentSnapshot, type Transaction } from 'firebase-admin/firestore';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import type { SecureRouteDeps } from '../secureRoutes.ts';
import { accrueRewards, adoptOldPool, payRewards, releaseEnded, StakingError, type PoolEpoch } from './pools.ts';
import { firestoreRewardStore, paisaToUnits, REWARD_ASSET, settleStakingRewards } from './rewards.ts';

let adopted = false;

/** The first time, turns the old PAISA settings (staking_config/main, staking_plans) into the PAISA pool. */
export async function ensurePaisaPool(db: Firestore): Promise<boolean> {
  if (adopted) return true;
  const pool = getPool();
  if ((await pool.query('SELECT 1 FROM staking_pools WHERE asset = $1', [REWARD_ASSET])).rowCount) return (adopted = true);
  const [config, plans, listed] = await Promise.all([
    db.doc('staking_config/main').get(),
    db.collection('staking_plans').get(),
    pool.query('SELECT 1 FROM assets WHERE code = $1 AND is_active AND delisted_at IS NULL', [REWARD_ASSET]),
  ]);
  const daily = Number(config.data()?.dailyEmissionPaisa ?? 0);
  if (!(daily > 0) || !listed.rowCount) return false;
  await adoptOldPool(REWARD_ASSET, {
    dailyReward: daily,
    plans: plans.docs.map((d: QueryDocumentSnapshot) => {
      const p = d.data();
      return { label: p.label, lockDays: p.lockDays, multiplier: p.multiplier, minStake: p.minStake, active: p.isActive === true };
    }),
  }, pool);
  return (adopted = true);
}

const powerOf = (d: QueryDocumentSnapshot) => Math.max(0, Number(d.data().effectivePower || 0));
const activePositions = (db: Firestore) => db.collection('staking_positions').where('status', '==', 'active');
const toNumber = (units: bigint, decimals: number) => Number(units) / 10 ** decimals;

/** Divides the old positions' part of the day among them, once per day. */
async function distributeOld(db: Firestore, date: string, epoch: PoolEpoch, actor: string) {
  const key = date.replace(/-/g, '_');
  const epochRef = db.doc(`staking_epochs/ep_${key}`);
  return db.runTransaction(async (tx: Transaction) => {
    const [done, snap] = await Promise.all([tx.get(epochRef), tx.get(activePositions(db))]);
    if (done.exists) return { alreadyDistributed: true, positionsCredited: 0 };
    const docs = snap.docs.filter((d: QueryDocumentSnapshot) => powerOf(d) > 0);
    const power = docs.reduce((s: number, d: QueryDocumentSnapshot) => s + powerOf(d), 0);
    const reward = toNumber(epoch.legacyReward, epoch.decimals);
    if (!docs.length || !(reward > 0)) return { alreadyDistributed: false, positionsCredited: 0 };
    const rate = (reward / power) * 100;
    for (const d of docs) {
      const p = d.data();
      const share = Math.floor((powerOf(d) / power) * reward * 1e6) / 1e6;
      tx.update(d.ref, {
        accruedRewardPaisa: Number((Number(p.accruedRewardPaisa || 0) + share).toFixed(6)),
        lastEpochDate: date,
        updatedAt: FieldValue.serverTimestamp(),
      });
      const logId = `rl_${key}_${d.id}`.slice(0, 128);
      tx.create(db.doc(`staking_reward_logs/${logId}`), {
        id: logId,
        uid: p.uid,
        positionId: d.id,
        epochDate: date,
        amountPaisa: share,
        effectivePower: powerOf(d),
        dailyRatePercent: Number((rate * Number(p.multiplier ?? 1)).toFixed(6)),
        source: 'cron',
        createdAt: FieldValue.serverTimestamp(),
      });
    }
    tx.create(epochRef, {
      id: epochRef.id,
      epochDate: date,
      dailyEmissionPaisa: toNumber(epoch.dailyReward, epoch.decimals),
      networkEffectivePower: toNumber(epoch.totalPower, epoch.decimals),
      dailyRatePercent: Number(rate.toFixed(6)),
      positionsCredited: docs.length,
      executedBy: actor,
      createdAt: FieldValue.serverTimestamp(),
    });
    return { alreadyDistributed: false, positionsCredited: docs.length };
  });
}

/** Pays everything owed now, from old positions and new stakes. */
export async function settleAll(deps: SecureRouteDeps) {
  const pool = getPool();
  const old = await settleStakingRewards(firestoreRewardStore(deps.getAdminFirestoreDb()), pool).catch((err: unknown) => ({
    error: err instanceof Error ? err.message : String(err),
  }));
  const rewards = await payRewards(pool);
  if (rewards.short.length || rewards.errors.length || 'error' in old || old.failed || old.errors.length) {
    console.warn('[staking] some rewards were not paid', JSON.stringify({ rewards, old }));
  }
  return { rewards, old };
}

export async function runDailyStaking(deps: SecureRouteDeps, date: string, actor: string) {
  if (!isLedgerConfigured()) throw new StakingError(503, 'Ledger is not configured yet');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw new StakingError(400, 'Invalid date format; expected YYYY-MM-DD');
  if (Date.parse(date) > Date.now()) throw new StakingError(400, 'This day has not started yet');
  const db = deps.getAdminFirestoreDb();
  const pool = getPool();
  await ensurePaisaPool(db);

  const [positions, oldEpoch, listed] = await Promise.all([
    activePositions(db).get(),
    db.doc(`staking_epochs/ep_${date.replace(/-/g, '_')}`).get(),
    pool.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [REWARD_ASSET]),
  ]);
  const oldPower = positions.docs.reduce((s: number, d: QueryDocumentSnapshot) => s + powerOf(d), 0);
  const epochs = await accrueRewards(date, {
    actor,
    legacyPower: listed.rowCount ? { [REWARD_ASSET]: paisaToUnits(oldPower, listed.rows[0].decimals) } : {},
    // The whole day was already given to old positions, before the pool existed.
    skip: oldEpoch.exists ? [REWARD_ASSET] : [],
  }, pool);
  const paisa = epochs.find((e) => e.asset === REWARD_ASSET);
  const old = paisa && paisa.legacyReward > 0n ? await distributeOld(db, date, paisa, actor) : null;
  const release = await releaseEnded(pool);
  if (release.errors.length) console.error('[staking] could not release', release.errors);
  return {
    ok: true,
    epochDate: date,
    pools: epochs.map((e) => ({ asset: e.asset, dailyReward: e.dailyReward.toString(), oldPositionsReward: e.legacyReward.toString() })),
    oldPositions: old,
    released: release.released,
    ...(await settleAll(deps)),
  };
}
