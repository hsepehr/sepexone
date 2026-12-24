import type { Express, NextFunction, Request, Response } from 'express';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import type { SecureRouteDeps } from '../secureRoutes.ts';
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
  partnerInfo,
  rotatePartnerKey,
  testPartnerWebhook,
  updatePartnerProject,
  type PartnerProject,
} from './partners.ts';

/** Where a new user signs in with Telegram and receives what is held for them. */
const signupUrl = () => (process.env.APP_URL || '').replace(/\/+$/, '') || null;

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
  app.post('/api/admin/partners/key', admin(async (uid, req, res) => void res.json(await rotatePartnerKey(req.body?.id, uid, confirmSecret()))));
  app.post('/api/admin/partners/test-webhook', admin(async (_uid, req, res) => void res.json(await testPartnerWebhook(req.body?.id, confirmSecret(), getPool()))));
}
