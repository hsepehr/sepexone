import type { Express, NextFunction, Request, Response } from 'express';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import { confirmable } from '../security/routes.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import { confirmSecret, firebaseDirectory, limit } from '../transfers/routes.ts';
import { TransferError } from '../transfers/transfers.ts';
import {
  authenticateKey,
  createPartnerProject,
  createPartnerTransfer,
  deliverWebhooks,
  getPartnerTransfer,
  listPartnerProjects,
  lookupAccount,
  partnerHoldings,
  partnerInfo,
  rotatePartnerKey,
  testPartnerWebhook,
  updatePartnerProject,
  type PartnerProject,
} from './partners.ts';
import { siteUrl } from '../site.ts';
import { acceptReturn, createReturn, getReturn, listReturnUsers, listUserReturns, pickTelegramId, rejectReturn, returnOptions, setReturnLimit, setReturnUser } from './returns.ts';

/** Where a new user signs in with Telegram and receives what is held for them. */
const signupUrl = () => siteUrl() || null;

/** Errors of the partner API always look like {error: {code, message}}. */
function apiFail(res: Response, err: unknown) {
  if (err instanceof TransferError) {
    res.status(err.status).json({ error: { code: err.code || (err.status === 429 ? 'rate_limited' : 'invalid_request'), message: err.message } });
    return;
  }
  console.error('[partners] api', err);
  // The outcome is unknown to the caller: it must retry with the same externalId.
  res.status(500).json({ error: { code: 'internal', message: 'Temporary error. Retry with the same externalId.' } });
}

/** The Telegram id Telegram itself proved for this account: its own sign-in, or a link made on this server. */
async function telegramIdOf(uid: string, deps: SecureRouteDeps): Promise<string | null> {
  if (uid.startsWith('tg_')) return uid.slice(3);
  const links = await deps.getAdminFirestoreDb().collection('telegram_links').where('uid', '==', uid).get();
  const at = (d: (typeof links.docs)[number]) => Number(d.get('linkedAt')?.toMillis?.() || 0);
  return pickTelegramId(uid, [...links.docs].sort((a, b) => at(b) - at(a)).map((d) => d.id));
}

export function registerPartnerRoutes(app: Express, deps: SecureRouteDeps): void {
  const dir = firebaseDirectory(deps);

  /* ---------- for the project's server (API key) ---------- */
  const api = (perMinute: number, handler: (project: PartnerProject, req: Request, res: Response) => Promise<void>) => async (req: Request, res: Response) => {
    try {
      res.set('Cache-Control', 'no-store');
      if (!isLedgerConfigured()) throw new TransferError(503, 'Not available yet', 'unavailable');
      const key = /^Bearer (\S+)$/.exec(String(req.headers.authorization || ''))?.[1] || '';
      const project = await authenticateKey(key, confirmSecret());
      limit(`partner:${project.id}:${req.method}:${req.route.path}`, perMinute, 60 * 1000);
      await handler(project, req, res);
    } catch (err) {
      apiFail(res, err);
    }
  };

  app.get('/api/partner/v1/me', api(30, async (p, _req, res) => void res.json(await partnerInfo(p))));

  app.get(
    '/api/partner/v1/accounts',
    api(120, async (_p, req, res) => {
      const found = await lookupAccount({ type: req.query.type, value: req.query.value }, dir);
      res.json({ ...found, signupUrl: signupUrl() });
    }),
  );

  app.post(
    '/api/partner/v1/transfers',
    api(120, async (p, req, res) => {
      const { transfer, created } = await createPartnerTransfer(p, (req.body || {}) as Record<string, unknown>, dir);
      res.status(!created ? 200 : transfer.status === 'pending' ? 202 : 201).json({ transfer, claimUrl: transfer.status === 'pending' ? signupUrl() : null });
      if (created && p.webhook_url) void deliverWebhooks().catch((err) => console.error('[partners] webhooks', err));
    }),
  );

  app.get('/api/partner/v1/transfers/:externalId', api(120, async (p, req, res) => void res.json({ transfer: await getPartnerTransfer(p, req.params.externalId) })));

  app.post('/api/partner/v1/holdings', api(60, async (p, req, res) => void res.json(await partnerHoldings(p, (req.body || {}) as Record<string, unknown>, dir, confirmSecret()))));

  app.get('/api/partner/v1/returns/:id', api(120, async (p, req, res) => void res.json({ return: await getReturn(p, req.params.id) })));
  app.post('/api/partner/v1/returns/:id/accept', api(120, async (p, req, res) => void res.json({ return: await acceptReturn(p, req.params.id) })));
  app.post('/api/partner/v1/returns/:id/reject', api(120, async (p, req, res) => void res.json({ return: await rejectReturn(p, req.params.id, req.body?.reason) })));

  /* ---------- for the signed-in user: send back to a project ---------- */
  const user = (message: string, handler: (uid: string, req: Request, res: Response) => Promise<void>) => async (req: Request, res: Response) => {
    try {
      if (!isLedgerConfigured()) throw new TransferError(503, 'Ledger is not configured yet');
      res.set('Cache-Control', 'no-store');
      await handler((await requireUser(req, deps)).uid, req, res);
    } catch (err) {
      fail(res, err, message);
    }
  };

  app.get(
    '/api/returns',
    user('Could not load transfers', async (uid, _req, res) => {
      const [projects, recent] = await Promise.all([returnOptions(uid), listUserReturns(uid, 5)]);
      res.json({ telegramId: projects.length ? await telegramIdOf(uid, deps) : null, projects, recent });
      // The project may have missed the first call; do not wait for the hourly run while the user is looking.
      if (recent.some((r) => r.status === 'pending')) void deliverWebhooks().catch((err) => console.error('[partners] webhooks', err));
    }),
  );

  app.post(
    '/api/returns',
    user('Transfer failed', async (uid, req, res) => {
      limit(`return:${uid}`, 20, 10 * 60 * 1000);
      const b = (req.body || {}) as Record<string, unknown>;
      const telegramId = await telegramIdOf(uid, deps);
      const out = await confirmable(uid, b, deps, (proof) =>
        createReturn({ uid, telegramId, projectId: b.project, asset: b.asset, amount: b.amount, requestKey: b.requestKey, proof }, dir),
      );
      res.status(out.created ? 201 : 200).json(out);
      if (out.created) void deliverWebhooks().catch((err) => console.error('[partners] webhooks', err));
    }),
  );

  /* ---------- admin ---------- */
  const admin = (handler: (adminUid: string, req: Request, res: Response) => Promise<void>) => async (req: Request, res: Response, _next: NextFunction) => {
    try {
      if (!isLedgerConfigured()) throw new TransferError(503, 'Ledger is not configured yet');
      res.set('Cache-Control', 'no-store');
      await handler((await requireAdmin(req, deps)).uid, req, res);
    } catch (err) {
      fail(res, err, 'Partner API request failed');
    }
  };
  app.get('/api/admin/partners', admin(async (_uid, _req, res) => void res.json({ projects: await listPartnerProjects() })));
  app.post('/api/admin/partners', admin(async (uid, req, res) => void res.json(await createPartnerProject(req.body || {}, uid, confirmSecret()))));
  app.post('/api/admin/partners/update', admin(async (uid, req, res) => void res.json({ projects: await updatePartnerProject(req.body || {}, uid) })));
  app.get('/api/admin/partners/return-users', admin(async (_uid, req, res) => {
    res.json(await listReturnUsers(String(req.query.id ?? '')));
  }));
  app.post(
    '/api/admin/partners/return-users',
    admin(async (uid, req, res) => {
      await setReturnUser(String(req.body?.id ?? ''), req.body || {}, uid);
      res.json(await listReturnUsers(String(req.body?.id ?? '')));
    }),
  );
  app.post(
    '/api/admin/partners/return-limit',
    admin(async (uid, req, res) => {
      await setReturnLimit(String(req.body?.id ?? ''), req.body || {}, uid);
      res.json({ projects: await listPartnerProjects() });
    }),
  );
  app.post('/api/admin/partners/key', admin(async (uid, req, res) => void res.json(await rotatePartnerKey(req.body?.id, uid, confirmSecret()))));
  app.post('/api/admin/partners/test-webhook', admin(async (_uid, req, res) => void res.json(await testPartnerWebhook(req.body?.id, confirmSecret(), getPool()))));
}
