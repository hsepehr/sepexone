/**
 * The daily staking run: every token's pool (Postgres, pools.ts) and the older PAISA positions.
 *
 * Old positions were paid in on-chain, live in Firestore and are paid back from the staking treasury. They earn the
 * current yearly rate of the PAISA plan with the same lock, from the free part of the rewards pool, until their owner
 * takes them out.
 */
import { FieldValue, type Firestore, type QueryDocumentSnapshot, type Transaction } from 'firebase-admin/firestore';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import type { SecureRouteDeps } from '../secureRoutes.ts';
import { accrueRewards, adoptOldPool, payRewards, ratesByLock, releaseEnded, StakingError } from './pools.ts';
import { firestoreRewardStore, REWARD_ASSET, settleStakingRewards } from './rewards.ts';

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
  if (!config.exists || !listed.rowCount) return false;
  await adoptOldPool(REWARD_ASSET, {
    plans: plans.docs.map((d: QueryDocumentSnapshot) => {
      const p = d.data();
      return { label: p.label, lockDays: p.lockDays, minStake: p.minStake };
    }),
  }, pool);
  return (adopted = true);
}

const activePositions = (db: Firestore) => db.collection('staking_positions').where('status', '==', 'active');
const round6 = (n: number) => Number(n.toFixed(6));

/** Books one day's reward of the old positions, once per day. `rates`: percent a year by lock days. */
async function distributeOld(db: Firestore, date: string, rates: Map<number, number>, actor: string) {
  const key = date.replace(/-/g, '_');
  const epochRef = db.doc(`staking_epochs/ep_${key}`);
  return db.runTransaction(async (tx: Transaction) => {
    const [done, snap] = await Promise.all([tx.get(epochRef), tx.get(activePositions(db))]);
    if (done.exists) return { alreadyDistributed: true, positionsCredited: 0 };
    const due = snap.docs
      .map((d: QueryDocumentSnapshot) => {
        const daily = (rates.get(Number(d.data().lockDays)) ?? 0) / 365; // percent
        return { d, daily, share: Math.floor(Math.max(0, Number(d.data().amountPaisa || 0)) * daily * 1e4) / 1e6 };
      })
      .filter((x) => x.share > 0);
    // Nothing to pay: the day stays open, so it can still be run after an admin sets the rate.
    if (!due.length) return { alreadyDistributed: false, positionsCredited: 0 };
    for (const { d, daily, share } of due) {
      const p = d.data();
      tx.update(d.ref, {
        accruedRewardPaisa: round6(Number(p.accruedRewardPaisa || 0) + share),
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
        effectivePower: Number(p.effectivePower || 0),
        dailyRatePercent: round6(daily),
        source: 'cron',
        createdAt: FieldValue.serverTimestamp(),
      });
    }
    const sum = (f: (x: (typeof due)[number]) => number) => round6(due.reduce((s, x) => s + f(x), 0));
    tx.create(epochRef, {
      id: epochRef.id,
      epochDate: date,
      dailyEmissionPaisa: sum((x) => x.share),
      networkEffectivePower: sum((x) => Number(x.d.data().effectivePower || 0)),
      dailyRatePercent: round6((sum((x) => x.share) / sum((x) => Number(x.d.data().amountPaisa))) * 100),
      positionsCredited: due.length,
      executedBy: actor,
      createdAt: FieldValue.serverTimestamp(),
    });
    return { alreadyDistributed: false, positionsCredited: due.length };
  });
}

/** Pays everything owed now, from old positions and new stakes. */
export async function settleAll(deps: SecureRouteDeps) {
  const pool = getPool();
  const old = await settleStakingRewards(firestoreRewardStore(deps.getAdminFirestoreDb()), pool).catch((err: unknown) => ({
    error: err instanceof Error ? err.message : String(err),
  }));
  const rewards = await payRewards(pool);
  if (rewards.errors.length || 'error' in old || old.failed || old.errors.length) {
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

  const booked = await accrueRewards(date, { actor }, pool);
  const old = await distributeOld(db, date, await ratesByLock(REWARD_ASSET, pool), actor);
  const release = await releaseEnded(pool);
  if (release.errors.length) console.error('[staking] could not release', release.errors);
  return {
    ok: true,
    epochDate: date,
    booked,
    oldPositions: old,
    released: release.released,
    ...(await settleAll(deps)),
  };
}
