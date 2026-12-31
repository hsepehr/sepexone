import type { Express, Request, Response } from 'express';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import { ensurePaisaPool, runDailyStaking, settleAll } from './epoch.ts';
import { addPlan, adminPools, deletePlan, editPlan, listPools, moveRewardsPool, myStakes, savePool, setPlanActive, stake, StakingError, unstake } from './pools.ts';
import { paisaToUnits, REWARD_ASSET, totalOwedPaisa } from './rewards.ts';

export function registerStakingRoutes(app: Express, deps: SecureRouteDeps): void {
  const route = (method: 'get' | 'post', path: string, fallback: string, run: (req: Request) => Promise<unknown>) =>
    app[method](path, async (req: Request, res: Response) => {
      try {
        if (!isLedgerConfigured()) throw new StakingError(503, 'Ledger is not configured yet');
        res.json(await run(req));
      } catch (err) {
        fail(res, err, fallback);
      }
    });
  const admin = (method: 'get' | 'post', path: string, fallback: string, run: (req: Request, uid: string) => Promise<unknown>) =>
    route(method, `/api/admin/staking/${path}`, fallback, async (req) => run(req, (await requireAdmin(req, deps)).uid));
  const db = () => deps.getAdminFirestoreDb();

  /* ---------- users ---------- */
  route('get', '/api/staking/pools', 'Could not load staking', async () => {
    await ensurePaisaPool(db()).catch((err: unknown) => console.error('[staking] could not take over the PAISA settings', err));
    return { pools: await listPools(), oldPositionsAsset: REWARD_ASSET };
  });
  route('get', '/api/staking/me', 'Could not load your stakes', async (req) => myStakes((await requireUser(req, deps)).uid));
  route('post', '/api/staking/stake', 'Could not stake', async (req) => {
    const { uid } = await requireUser(req, deps);
    return stake({ uid, planId: req.body?.planId, amount: req.body?.amount, requestId: req.body?.requestId, lockDays: req.body?.lockDays, rate: req.body?.rate });
  });
  route('post', '/api/staking/unstake', 'Could not unstake', async (req) => {
    await unstake((await requireUser(req, deps)).uid, req.body?.id);
    return { ok: true };
  });

  /* ---------- admin ---------- */
  admin('get', 'pools', 'Could not load the staking pools', async (_req, uid) => {
    await ensurePaisaPool(db());
    const [out, oldOwed] = await Promise.all([adminPools(uid), totalOwedPaisa(db())]);
    // Old PAISA positions are paid from the free part of the rewards pool. All other rewards were set aside.
    return {
      ...out,
      pools: out.pools.map((p) => ({ ...p, owed: p.asset === REWARD_ASSET ? paisaToUnits(oldOwed, p.decimals).toString() : '0' })),
      oldPositionsAsset: REWARD_ASSET,
    };
  });
  admin('post', 'pools', 'Could not save the staking pool', async (req, uid) => {
    // PAISA's first pool must come from the old settings, or its plans would be lost.
    await ensurePaisaPool(db());
    await savePool(req.body ?? {}, uid, getPool());
    return { ok: true };
  });
  admin('post', 'plans', 'Could not save the plan', async (req, uid) => {
    const { id, active, ...terms } = req.body ?? {};
    if (id === undefined) await addPlan(terms, uid);
    else if (active !== undefined) await setPlanActive(id, active, uid);
    else await editPlan(id, terms, uid);
    return { ok: true };
  });
  admin('post', 'plans/delete', 'Could not delete the plan', async (req, uid) => {
    await deletePlan(req.body?.id, uid);
    return { ok: true };
  });
  admin('post', 'rewards-pool', 'Could not move funds', async (req, uid) => {
    await moveRewardsPool(req.body ?? {}, uid);
    return { ok: true };
  });
  admin('post', 'settle', 'Could not pay staking rewards', () => settleAll(deps));
  admin('post', 'run-day', 'Could not distribute rewards', (req, uid) => runDailyStaking(deps, String(req.body?.date ?? ''), `admin:${uid}`));
}
