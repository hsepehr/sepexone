import type { Express, Request, Response } from 'express';
import { accountActivity } from '../ledger/activity.ts';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import { findUser } from '../profile/routes.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import { firebaseDirectory, limit } from '../transfers/routes.ts';
import { accountBalances, activity, holders, openWork, PERIODS, remember, statement, treasury, type Period } from './stats.ts';
import { wallets } from './wallets.ts';
import { ConsoleError, findTransactions, forUser, KINDS, listTransactions, transactionDetail, type Kind, userTransaction, withFullNames } from './transactions.ts';

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** Read-only pages of the admin console, and the user's search in their own transactions. */
export function registerAdminConsoleRoutes(app: Express, deps: SecureRouteDeps): void {
  const route = (who: 'user' | 'admin', path: string, fallback: string, fn: (req: Request, uid: string) => Promise<unknown>) =>
    app.get(path, async (req: Request, res: Response) => {
      try {
        const u = await (who === 'admin' ? requireAdmin(req, deps) : requireUser(req, deps));
        if (!isLedgerConfigured()) throw new ConsoleError(503, 'Ledger is not configured yet');
        res.setHeader('Cache-Control', 'private, no-store');
        res.json(await fn(req, u.uid));
      } catch (err) {
        fail(res, err, fallback);
      }
    });
  const dir = firebaseDirectory(deps);
  const kindOf = (v: unknown): Kind => {
    const k = (text(v) || 'all') as Kind;
    if (!KINDS.includes(k)) throw new ConsoleError(400, 'Unknown list');
    return k;
  };
  /** A user by account number, email, Telegram id or uid; or an account of the exchange itself. */
  const owner = async (req: Request) => {
    const system = text(req.query.system);
    if (system) return { type: 'system' as const, id: system.slice(0, 128) };
    return { type: 'user' as const, id: await findUser(text(req.query.user), deps.getAdminFirestoreDb) };
  };

  route('admin', '/api/admin/console/overview', 'Could not load the overview', async (req) => {
    const period = (text(req.query.period) || 'day') as Period;
    if (!Object.hasOwn(PERIODS, period)) throw new ConsoleError(400, 'Unknown period');
    const fresh = req.query.fresh === '1';
    const [open, act] = await Promise.all([
      remember('open', fresh, () => openWork()),
      remember(`activity:${period}`, fresh, () => activity(period)),
    ]);
    return { open, activity: act };
  });
  route('admin', '/api/admin/console/treasury', 'Could not load the treasury', (req) => remember('treasury', req.query.fresh === '1', () => treasury()));
  route('admin', '/api/admin/console/wallets', 'Could not read the wallets', (req) => remember('wallets', req.query.fresh === '1', () => wallets()));
  route('admin', '/api/admin/console/holders', 'Could not load the accounts', (req) => holders(text(req.query.asset), Number(req.query.page) || 0));
  route('admin', '/api/admin/console/account', 'Could not load the account', async (req) => {
    const who = await owner(req);
    const [account, moves] = await Promise.all([accountBalances(who), statement(who)]);
    return { ...account, statement: moves };
  });
  route('admin', '/api/admin/console/statement', 'Could not load the statement', async (req) =>
    statement({ ...(await owner(req)), asset: text(req.query.asset) || undefined, before: text(req.query.before) || undefined }),
  );
  route('admin', '/api/admin/console/transactions', 'Could not load the transactions', async (req) => {
    const user = text(req.query.user);
    return listTransactions({
      kind: kindOf(req.query.kind),
      asset: text(req.query.asset) || undefined,
      status: text(req.query.status) || undefined,
      project: text(req.query.project) || undefined,
      before: text(req.query.before) || undefined,
      uid: user ? await findUser(user, deps.getAdminFirestoreDb) : undefined,
    });
  });
  route('admin', '/api/admin/console/transaction', 'Could not load the transaction', (req) => transactionDetail(kindOf(req.query.kind), text(req.query.row)));
  route('admin', '/api/admin/console/search', 'Search failed', async (req) => ({ rows: await findTransactions(req.query.q) }));

  // Only the signed-in user's own transactions; a stranger's number looks like one that does not exist.
  route('user', '/api/transactions/search', 'Search failed', async (req, uid) => {
    limit(`tx-search:${uid}`, 30, 60 * 1000);
    return { rows: (await withFullNames(await findTransactions(req.query.q, { onlyUid: uid }, getPool()), uid, dir)).map((t) => forUser(t, uid)) };
  });
  route('user', '/api/transactions/activity', 'Could not load your activity', async (_req, uid) => {
    limit(`tx-activity:${uid}`, 60, 60 * 1000);
    return { rows: await accountActivity(uid) };
  });
  route('user', '/api/transactions/detail', 'Could not load the transaction', async (req, uid) => {
    limit(`tx-detail:${uid}`, 60, 60 * 1000);
    const found = await userTransaction(uid, { id: text(req.query.id), kind: text(req.query.kind) || undefined, at: text(req.query.at) || undefined }, getPool(), dir);
    if (!found) throw new ConsoleError(404, 'Transaction not found');
    return found;
  });
}
