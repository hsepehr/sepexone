/** HTTP routes for free transfers between the Sepex balance and the user's Futures account. No key is ever here. */
import type { Express, Response } from 'express';
import { futuresAccountId, hasFuturesAccount } from '../chain/orderlyClient.ts';
import { normalizeEvmAddress } from '../chain/bscClient.ts';
import { getPool } from '../ledger/db.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import { patchListing } from './bscRoutes.ts';
import { addMissingFuturesListings, futuresPaused, futuresStatus, loadFuturesListings, setFuturesPaused, wantFuturesScan } from './futures.ts';
import { fail, requireAdmin } from './routes.ts';
import { wakeSigner } from './signerWake.ts';
import { WithdrawalError } from './withdrawals.ts';
import { toLedger } from './bsc.ts';

let accountCheck = hasFuturesAccount;
/** Tests replace the exchange with a fake. */
export function setFuturesAccountCheckForTests(f: typeof hasFuturesAccount | null) {
  accountCheck = f ?? hasFuturesAccount;
}

/** A transfer to a wallet without a Futures account would be refused after the money was already locked. */
export async function assertFuturesAccount(address: string): Promise<void> {
  const wallet = normalizeEvmAddress(address);
  if (!wallet) throw new WithdrawalError(400, 'Invalid wallet address');
  let exists: boolean;
  try {
    exists = await accountCheck(wallet);
  } catch {
    throw new WithdrawalError(503, 'Futures did not answer. Please try again in a moment');
  }
  if (!exists) throw new WithdrawalError(400, 'This wallet has no Futures account yet. Open Futures and enable trading first');
}

export function registerFuturesRoutes(app: Express, deps: SecureRouteDeps, needLedger: (res: Response) => boolean): void {
  /** What can be moved, the account to send to, and the user's latest arrivals from Futures. */
  app.get('/api/futures/info', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const pool = getPool();
      const [status, listings, recent] = await Promise.all([
        futuresStatus(pool),
        loadFuturesListings(pool),
        pool.query<{ id: string; asset: string; amount: string; status: string; at: Date }>(
          `SELECT tx_hash AS id, asset, amount::text, status, created_at AS at FROM chain_deposits WHERE uid = $1 AND chain = 'FUTURES' ORDER BY id DESC LIMIT 5`,
          [user.uid],
        ),
      ]);
      res.json({
        // the account every user sends to; credited by the sending wallet
        accountId: status ? status.accountId : null,
        assets: listings
          .filter((l) => status && (l.deposits_enabled || l.withdrawals_enabled))
          .map((l) => ({
            code: l.asset,
            decimals: l.decimals,
            token: l.contract_address,
            toFutures: l.withdrawals_enabled,
            fromFutures: l.deposits_enabled,
            minTo: l.min_withdrawal,
            minFrom: l.min_deposit,
            fee: l.withdrawal_fee,
          })),
        recent: recent.rows,
      });
    } catch (err) {
      fail(res, err, 'Could not load the Futures transfer settings');
    }
  });

  /** The user is sending money from Futures: the signer looks for it now, or the cron does if this page is closed. */
  const lastCheck = new Map<string, number>();
  app.post('/api/futures/check', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const t = lastCheck.get(user.uid) || 0;
      if (Date.now() - t >= 5000) {
        if (lastCheck.size > 5000) lastCheck.clear();
        lastCheck.set(user.uid, Date.now());
        await wantFuturesScan(getPool());
        wakeSigner('transfer from Futures');
      }
      res.json({ ok: true });
    } catch (err) {
      fail(res, err, 'Could not check for the transfer');
    }
  });

  /* ---------- admin ---------- */
  app.get('/api/admin/futures', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      await requireAdmin(req, deps);
      const pool = getPool();
      await addMissingFuturesListings(pool);
      const [status, paused, listings, usage, waiting] = await Promise.all([
        futuresStatus(pool),
        futuresPaused(pool),
        loadFuturesListings(pool, { includeInactive: true }),
        pool.query<{ asset: string; used: string }>(
          `SELECT asset, coalesce(sum(net_amount), 0)::text AS used FROM withdrawals
            WHERE network = 'FUTURES' AND auto_approved_at > now() - interval '24 hours' AND status NOT IN ('cancelled', 'rejected') GROUP BY asset`,
        ),
        pool.query<{ asset: string; n: string }>(
          `SELECT asset, count(*)::text AS n FROM withdrawals WHERE network = 'FUTURES' AND status IN ('approved', 'signing') GROUP BY asset`,
        ),
      ]);
      const wallet = normalizeEvmAddress(process.env.BSC_HOT_WALLET_ADDRESS || '');
      res.json({
        paused,
        accountId: status?.accountId ?? (wallet ? futuresAccountId(wallet) : null),
        status: status && { secondsAgo: Math.max(0, Math.round((Date.now() - new Date(status.at).getTime()) / 1000)), result: status.result, error: status.error },
        assets: listings.map((l) => ({
          code: l.asset,
          decimals: l.decimals,
          depositsEnabled: l.deposits_enabled,
          withdrawalsEnabled: l.withdrawals_enabled,
          minDeposit: l.min_deposit,
          minWithdrawal: l.min_withdrawal,
          withdrawalFee: l.withdrawal_fee,
          autoApproveMax: l.auto_approve_max,
          hotDailyCap: l.hot_daily_cap,
          lowBalance: l.hot_low_balance,
          balance: status ? toLedger(BigInt(status.balances[l.contract_address!] ?? 0), l).toString() : null,
          refill: status?.refill[l.contract_address!] ?? null,
          usedToday: usage.rows.find((r) => r.asset === l.asset)?.used || '0',
          queued: Number(waiting.rows.find((r) => r.asset === l.asset)?.n || 0),
        })),
      });
    } catch (err) {
      fail(res, err, 'Could not load the Futures account');
    }
  });

  app.post('/api/admin/futures/pause', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const paused = (req.body as { paused?: unknown }).paused;
      if (typeof paused !== 'boolean') throw new WithdrawalError(400, 'paused must be true or false');
      await setFuturesPaused(getPool(), paused, admin.uid);
      if (!paused) wakeSigner('Futures transfers switched on');
      res.json({ paused });
    } catch (err) {
      fail(res, err, 'Could not change the Futures switch');
    }
  });

  app.patch('/api/admin/futures/networks/:asset', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const patch = (req.body || {}) as Record<string, unknown>;
      if ((patch.deposits_enabled === true || patch.withdrawals_enabled === true) && !(await futuresStatus(getPool()))) {
        throw new WithdrawalError(409, 'Turn the Futures account on first and wait until the signer has opened it');
      }
      await patchListing('FUTURES', String(req.params.asset || '').toUpperCase(), patch, admin.uid);
      res.json({ ok: true });
    } catch (err) {
      fail(res, err, 'Could not update the Futures token');
    }
  });
}
