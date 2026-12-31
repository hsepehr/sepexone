import type { Express, Request, Response } from 'express';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import { confirmable } from '../security/routes.ts';
import { firebaseDirectory, limit } from '../transfers/routes.ts';
import {
  addPhoto, addReport, adminCharity, charityAssets, charityEnabled, CharityError, donate, loadFunds, loadMoves, payOut, photoFile, removeCharityAsset, removePhoto, removeReport, returnMoney,
  saveCharityAsset, saveFund, setCharityEnabled, setFundStatus,
} from './charity.ts';

export function registerCharityRoutes(app: Express, deps: SecureRouteDeps): void {
  const dir = firebaseDirectory(deps);
  const route = (method: 'get' | 'post', path: string, fallback: string, run: (req: Request) => Promise<unknown>, cache = 'private, no-store') =>
    app[method](path, async (req: Request, res: Response) => {
      try {
        if (!isLedgerConfigured()) throw new CharityError(503, 'Ledger is not configured yet');
        const out = await run(req);
        res.setHeader('Cache-Control', cache);
        res.json(out);
      } catch (err) {
        fail(res, err, fallback);
      }
    });

  /* ---------- everyone, without signing in ---------- */

  // the same for all readers, so a full page of visitors costs one reading every few seconds
  let page: { at: number; data: Promise<unknown> } | null = null;
  const load = async () => {
    const [enabled, assets, funds] = await Promise.all([charityEnabled(), charityAssets(), loadFunds()]);
    return { enabled, assets, funds };
  };
  route('get', '/api/charity', 'Could not load charity', () => {
    if (!page || Date.now() - page.at > 5_000) {
      const data = load();
      const mine = { at: Date.now(), data };
      page = mine;
      data.catch(() => { if (page === mine) page = null; });
    }
    return page.data;
  });
  route('get', '/api/charity/moves', 'Could not load the list', (req) => loadMoves({ fund: req.query.fund, what: req.query.what, before: req.query.before }));
  app.get('/api/charity/photos/:id', async (req, res) => {
    try {
      const f = isLedgerConfigured() ? await photoFile(req.params.id) : null;
      if (!f) return void res.status(404).end();
      // short, so that a picture that is taken down is gone soon
      res.setHeader('Cache-Control', 'public, max-age=300');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.type(f.mime).send(f.image);
    } catch (err) {
      fail(res, err, 'Could not load the picture');
    }
  });

  /* ---------- givers ---------- */

  route('get', '/api/charity/mine', 'Could not load your donations', async (req) => {
    const { uid } = await requireUser(req, deps);
    return loadMoves({ mine: uid, before: req.query.before });
  });
  route('post', '/api/charity/donate', 'The donation could not be made', async (req) => {
    const { uid } = await requireUser(req, deps);
    limit(`charity:${uid}`, 30, 10 * 60_000);
    const donation = await confirmable(uid, req.body, deps, (proof) => donate(uid, req.body || {}, dir, getPool(), proof));
    page = null;
    return { donation };
  });

  /* ---------- admin ---------- */

  const admin = (path: string, fallback: string, run: (body: Record<string, unknown>, uid: string) => Promise<unknown>) =>
    route('post', `/api/admin/charity/${path}`, fallback, async (req) => {
      const { uid } = await requireAdmin(req, deps);
      const out = await run(req.body || {}, uid);
      page = null;
      return { ...(await adminCharity(uid)), ...(typeof out === 'string' && { id: out }) };
    });
  route('get', '/api/admin/charity', 'Could not load charity', async (req) => adminCharity((await requireAdmin(req, deps)).uid));
  admin('settings', 'Could not save the settings', (b, uid) => setCharityEnabled(b.enabled, uid));
  admin('asset', 'Could not save the token', (b, uid) => saveCharityAsset(b, uid));
  admin('asset/remove', 'Could not remove the token', (b) => removeCharityAsset(b.asset));
  admin('fund', 'Could not save the fund', (b, uid) => saveFund(b, uid));
  admin('fund/status', 'Could not change the fund', (b, uid) => setFundStatus(b.id, b.status, uid));
  admin('payout', 'The payout failed', (b, uid) => confirmable(uid, b, deps, (proof) => payOut(uid, b, dir, getPool(), proof)));
  admin('return', 'The money could not be returned', (b, uid) => confirmable(uid, b, deps, (proof) => returnMoney(uid, b, getPool(), proof)));
  admin('report', 'Could not save the report', (b, uid) => addReport(b, uid));
  admin('report/remove', 'Could not take the report down', (b, uid) => removeReport(b.id, b.reason, uid));
  admin('photo', 'Could not save the picture', (b, uid) => addPhoto(b.report, b.image, uid));
  admin('photo/remove', 'Could not delete the picture', (b) => removePhoto(b.id));
}
