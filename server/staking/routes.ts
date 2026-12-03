import crypto from 'node:crypto';
import type { Express } from 'express';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { getBalance, postTransaction, SYSTEM, toLedgerError, userAccount } from '../ledger/ledger.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import type { SecureRouteDeps } from '../secureRoutes.ts';
import { assetDecimals, firestoreRewardStore, REWARD_ASSET, settleStakingRewards, totalOwedPaisa, type SettleReport } from './rewards.ts';

function parseUnits(human: string, decimals: number): bigint | null {
  const v = human.trim().replace(/,/g, '');
  if (!/^\d{1,30}(\.\d{0,18})?$/.test(v)) return null;
  const [int, frac = ''] = v.split('.');
  if (frac.length > decimals) return null;
  return BigInt(int) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');
}

function formatUnits(v: bigint, decimals: number, maxFrac: number): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const frac = (a % base).toString().padStart(decimals, '0').slice(0, maxFrac).replace(/0+$/, '');
  return `${neg ? '-' : ''}${(a / base).toString()}${frac ? `.${frac}` : ''}`;
}

/** Pays owed staking rewards into exchange balances. Called by the daily epoch cron and by admins. */
export async function runStakingSettlement(deps: SecureRouteDeps): Promise<SettleReport | { skipped: string }> {
  if (!isLedgerConfigured()) return { skipped: 'Ledger is not configured' };
  const report = await settleStakingRewards(firestoreRewardStore(deps.getAdminFirestoreDb()), getPool());
  if (report.failed) console.warn(`[staking] rewards pool short by ${report.shortPaisa} ${report.asset}; ${report.failed} credit(s) postponed`);
  if (report.errors.length) console.error('[staking] settlement errors', report.errors);
  return report;
}

export function registerStakingRewardRoutes(app: Express, deps: SecureRouteDeps): void {
  const needLedger = () => {
    if (!isLedgerConfigured()) throw Object.assign(new Error('Ledger is not configured yet'), { status: 503 });
  };

  app.get('/api/admin/staking/rewards-pool', async (req, res) => {
    try {
      needLedger();
      const admin = await requireAdmin(req, deps);
      const pool = getPool();
      const decimals = await assetDecimals(pool, REWARD_ASSET);
      const [poolBal, adminBal, owed] = await Promise.all([
        getBalance(SYSTEM.stakingRewardsPool(REWARD_ASSET), pool),
        getBalance(userAccount(admin.uid, REWARD_ASSET), pool),
        totalOwedPaisa(deps.getAdminFirestoreDb()),
      ]);
      res.json({
        asset: REWARD_ASSET,
        decimals,
        poolBalance: formatUnits(poolBal, decimals, 6),
        adminBalance: formatUnits(adminBal, decimals, 6),
        owedPaisa: owed,
      });
    } catch (err) {
      fail(res, err, 'Could not load the rewards pool');
    }
  });

  // Move PAISA between the admin's own exchange balance and the rewards pool.
  app.post('/api/admin/staking/rewards-pool', async (req, res) => {
    try {
      needLedger();
      const admin = await requireAdmin(req, deps);
      const body = (req.body || {}) as { amount?: unknown; direction?: unknown };
      const direction = body.direction === 'withdraw' ? 'withdraw' : body.direction === 'fund' ? 'fund' : null;
      if (!direction) throw Object.assign(new Error('direction must be fund or withdraw'), { status: 400 });
      const pool = getPool();
      const decimals = await assetDecimals(pool, REWARD_ASSET);
      const units = parseUnits(String(body.amount ?? ''), decimals);
      if (units === null || units <= 0n) throw Object.assign(new Error('Invalid amount'), { status: 400 });
      const sign = direction === 'fund' ? 1n : -1n;
      try {
        await postTransaction(
          {
            idempotencyKey: `staking_pool:${direction}:${crypto.randomUUID()}`,
            type: 'admin_adjustment',
            createdBy: `admin:${admin.uid}`,
            reference: { stakingRewardsPool: direction, admin: admin.uid },
            legs: [
              { account: userAccount(admin.uid, REWARD_ASSET), amount: -sign * units },
              { account: SYSTEM.stakingRewardsPool(REWARD_ASSET), amount: sign * units },
            ],
          },
          pool,
        );
      } catch (err) {
        if (toLedgerError(err).code === 'insufficient_funds') {
          throw Object.assign(
            new Error(direction === 'fund' ? 'Your exchange balance is too low' : 'The pool does not hold that much'),
            { status: 400 },
          );
        }
        throw err;
      }
      const poolBal = await getBalance(SYSTEM.stakingRewardsPool(REWARD_ASSET), pool);
      res.json({ ok: true, poolBalance: formatUnits(poolBal, decimals, 6) });
    } catch (err) {
      fail(res, err, 'Could not move funds');
    }
  });

  app.post('/api/admin/staking/settle', async (req, res) => {
    try {
      needLedger();
      await requireAdmin(req, deps);
      res.json(await runStakingSettlement(deps));
    } catch (err) {
      fail(res, err, 'Could not settle staking rewards');
    }
  });
}
