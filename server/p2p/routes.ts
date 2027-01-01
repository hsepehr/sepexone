import type { Express, Request, Response } from 'express';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import { canConfirm, confirmable } from '../security/routes.ts';
import * as p2p from './p2p.ts';

/** Per-instance limiter (no external store, no cost). */
const hits = new Map<string, number[]>();
function limit(key: string, max: number, windowMs: number) {
  const now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (list.length >= max) throw new p2p.P2PError(429, 'Too many requests. Please wait a moment.');
  list.push(now);
  hits.set(key, list);
  if (hits.size > 50_000) for (const [k, v] of hits) if (v.every((t) => now - t >= windowMs)) hits.delete(k);
}

const body = (req: Request) => (req.body || {}) as Record<string, unknown>;
const q = (req: Request, k: string) => (req.query[k] === undefined ? null : String(req.query[k]));

export function registerP2PRoutes(app: Express, deps: SecureRouteDeps): void {
  // Telegram alerts go to the Telegram account a user signed in with, or linked to their Google account.
  const tgCache = new Map<string, { at: number; id: string | null }>();
  p2p.setTelegramLookup(async (uid) => {
    if (uid.startsWith('tg_')) return uid.slice(3);
    const hit = tgCache.get(uid);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.id;
    const snap = await deps.getAdminFirestoreDb().doc(`users/${uid}`).get();
    const id = snap.exists ? String(snap.get('telegramId') || '') || null : null;
    tgCache.set(uid, { at: Date.now(), id });
    return id;
  });
  let status: { at: number; enabled: boolean } | null = null;
  const flush = () => void p2p.flushTelegram().catch((e) => console.error('[p2p] telegram alerts', e));
  const needLedger = (res: Response) => {
    if (isLedgerConfigured()) return true;
    res.status(503).json({ error: 'Exchange is not configured yet' });
    return false;
  };
  type Handler = (req: Request, res: Response, uid: string) => Promise<unknown>;
  /** Signed-in user route: JSON result, shared error handling, "last seen" for the online dot. */
  const user = (method: 'get' | 'post', path: string, fallback: string, fn: Handler) =>
    app[method](path, async (req: Request, res: Response) => {
      try {
        if (!needLedger(res)) return;
        const u = await requireUser(req, deps);
        if (method === 'post') limit(`p2p:${u.uid}`, 60, 60_000);
        void p2p.touch(u.uid).catch(() => {});
        const out = await fn(req, res, u.uid);
        if (!res.headersSent) res.json(out ?? { ok: true });
        flush();
      } catch (err) {
        fail(res, err, fallback);
      }
    });
  const admin = (method: 'get' | 'post', path: string, fallback: string, fn: Handler) =>
    app[method](path, async (req: Request, res: Response) => {
      try {
        if (!needLedger(res)) return;
        const a = await requireAdmin(req, deps);
        const out = await fn(req, res, a.uid);
        if (!res.headersSent) res.json(out ?? { ok: true });
        if (method === 'post') flush();
      } catch (err) {
        fail(res, err, fallback);
      }
    });

  /* ---------------- public ---------------- */
  // Asked on every page of the exchange (is P2P in the menu?), so it is kept in memory: one database read per hour,
  // and again right after an admin saves the P2P settings.
  app.get('/api/p2p/status', async (_req, res) => {
    try {
      if (!needLedger(res)) return;
      if (!status || Date.now() - status.at > 3600_000) status = { at: Date.now(), enabled: (await p2p.loadSettings()).global.enabled };
      res.setHeader('Cache-Control', 'public, max-age=60');
      res.json({ enabled: status.enabled });
    } catch (err) {
      fail(res, err, 'Could not load P2P status');
    }
  });
  /** Who is looking at a public page; null for visitors. */
  const viewerOf = async (req: Request) => (req.headers.authorization ? ((await requireUser(req, deps).catch(() => null))?.uid ?? null) : null);
  // one ad by its link, for ads shared outside the site
  app.get('/api/p2p/ads/:id', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const viewer = await viewerOf(req);
      res.setHeader('Cache-Control', viewer ? 'private, no-store' : 'public, max-age=10');
      res.json({ ad: await p2p.publicAd(String(req.params.id), viewer) });
    } catch (err) {
      fail(res, err, 'Could not load the ad');
    }
  });
  app.get('/api/p2p/market', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const settings = await p2p.loadSettings();
      if (!settings.global.enabled) return void res.json({ enabled: false, total: 0, ads: [] });
      const viewer = await viewerOf(req);
      const out = await p2p.listMarket(
        {
          side: req.query.side === 'sell' ? 'sell' : 'buy',
          asset: String(req.query.asset || 'USDT'),
          fiat: String(req.query.fiat || p2p.BASE_FIAT),
          methodId: q(req, 'method'),
          fiatAmount: q(req, 'amount'),
          merchantOnly: req.query.merchant === '1',
          page: Number(req.query.page) || 0,
        },
        viewer,
      );
      res.setHeader('Cache-Control', viewer ? 'private, no-store' : 'public, max-age=10');
      const rate = (await p2p.ratesFor([String(req.query.fiat || p2p.BASE_FIAT).toUpperCase()]))[String(req.query.fiat || p2p.BASE_FIAT).toUpperCase()] ?? null;
      res.json({ enabled: true, ...out, rate });
    } catch (err) {
      fail(res, err, 'Could not load ads');
    }
  });
  app.get('/api/p2p/methods', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const c = q(req, 'country');
      res.setHeader('Cache-Control', 'public, max-age=60');
      res.json({ methods: await p2p.listMethods(c && /^[A-Z]{2}$/.test(c) ? c : null) });
    } catch (err) {
      fail(res, err, 'Could not load payment methods');
    }
  });
  app.get('/api/p2p/advertiser/:nickname', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      res.json({ advertiser: await p2p.publicProfile(String(req.params.nickname)) });
    } catch (err) {
      fail(res, err, 'Could not load advertiser');
    }
  });

  app.get('/api/p2p/rate', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const fiat = String(req.query.fiat || '').toUpperCase();
      void p2p.refreshRates().catch(() => {});
      res.setHeader('Cache-Control', 'public, max-age=60');
      res.json({ rate: (await p2p.ratesFor([fiat]))[fiat] ?? null });
    } catch (err) {
      fail(res, err, 'Could not load the rate');
    }
  });

  /* ---------------- user ---------------- */
  // alerts: polled every 20 s by the P2P app (and every 60 s by the exchange header); doubles as the online check-in
  user('get', '/api/p2p/alerts', 'Could not load alerts', (_req, _res, uid) => p2p.myAlerts(uid));
  user('post', '/api/p2p/alerts/read', 'Could not update alerts', (req, _res, uid) => p2p.readAlerts(uid, body(req).order ? String(body(req).order) : null));
  user('get', '/api/p2p/me', 'Could not load P2P', (req, _res, uid) => p2p.getMe(uid, p2p.countryFromHeaders(req.headers)));
  user('post', '/api/p2p/profile', 'Could not save profile', async (req, _res, uid) => {
    await p2p.setupProfile(uid, body(req));
    return p2p.getMe(uid, p2p.countryFromHeaders(req.headers));
  });
  user('post', '/api/p2p/advertiser-request', 'Could not send request', (_req, _res, uid) => p2p.requestAdvertiser(uid));
  user('post', '/api/p2p/country-request', 'Could not send request', (req, _res, uid) =>
    p2p.requestCountry(uid, String(body(req).country || '').toUpperCase(), body(req).message),
  );

  user('get', '/api/p2p/my/methods', 'Could not load payment accounts', async (_req, _res, uid) => ({ methods: await p2p.myMethods(uid) }));
  user('post', '/api/p2p/my/methods', 'Could not save payment account', (req, _res, uid) => p2p.addMyMethod(uid, body(req)));
  user('post', '/api/p2p/my/methods/:id/delete', 'Could not remove payment account', (req, _res, uid) => p2p.deleteMyMethod(uid, String(req.params.id)));
  user('post', '/api/p2p/methods/propose', 'Could not send suggestion', async (req, _res, uid) => ({ method: await p2p.proposeMethod(uid, body(req)) }));

  user('get', '/api/p2p/my/ads', 'Could not load your ads', async (_req, _res, uid) => ({ ads: await p2p.myAds(uid) }));
  user('post', '/api/p2p/ads', 'Could not publish the ad', async (req, _res, uid) => ({ ad: (await p2p.createAd(uid, body(req), getPool(), canConfirm(deps))).id }));
  user('post', '/api/p2p/ads/:id', 'Could not save the ad', async (req, _res, uid) => ({ ad: (await p2p.updateAd(uid, String(req.params.id), body(req), getPool(), canConfirm(deps))).id }));
  user('post', '/api/p2p/ads/:id/close', 'Could not close the ad', (req, _res, uid) => p2p.closeAd(uid, String(req.params.id)));

  user('get', '/api/p2p/orders', 'Could not load orders', async (req, _res, uid) => ({ orders: await p2p.myOrders(uid, String(req.query.filter || 'all')) }));
  user('post', '/api/p2p/orders', 'Could not create the order', async (req, _res, uid) => {
    limit(`p2p-order:${uid}`, 10, 10 * 60_000);
    return { order: (await p2p.createOrder(uid, body(req), getPool(), canConfirm(deps))).public_id };
  });
  user('get', '/api/p2p/orders/:id', 'Could not load the order', async (req, _res, uid) => ({ order: await p2p.getOrder(uid, String(req.params.id)) }));
  user('post', '/api/p2p/orders/:id/paid', 'Could not update the order', (req, _res, uid) => p2p.markPaid(uid, String(req.params.id), body(req)));
  user('post', '/api/p2p/orders/:id/cancel', 'Could not cancel the order', (req, _res, uid) => p2p.cancelOrder(uid, String(req.params.id)));
  user('post', '/api/p2p/orders/:id/release', 'Could not release', (req, _res, uid) =>
    confirmable(uid, req.body, deps, (proof) => p2p.releaseOrder(uid, String(req.params.id), body(req), getPool(), proof)),
  );
  user('post', '/api/p2p/orders/:id/appeal', 'Could not open the appeal', (req, _res, uid) => p2p.appealOrder(uid, String(req.params.id), body(req).reason));
  user('post', '/api/p2p/orders/:id/feedback', 'Could not save feedback', (req, _res, uid) => p2p.leaveFeedback(uid, String(req.params.id), body(req)));
  user('get', '/api/p2p/orders/:id/messages', 'Could not load messages', async (req, _res, uid) => ({
    messages: await p2p.listMessages(uid, String(req.params.id), String(req.query.after || '0')),
  }));
  user('post', '/api/p2p/orders/:id/messages', 'Could not send', (req, _res, uid) => p2p.sendMessage(uid, String(req.params.id), body(req)));
  user('get', '/api/p2p/orders/:id/messages/:mid/image', 'Could not load image', async (req, res, uid) => {
    const img = await p2p.getImage(uid, String(req.params.id), String(req.params.mid));
    res.setHeader('Content-Type', img.mime);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(img.data);
  });

  /* ---------------- admin (separate P2P console) ---------------- */
  admin('get', '/api/p2p/admin/overview', 'Could not load overview', () => p2p.adminOverview());
  admin('get', '/api/p2p/admin/settings', 'Could not load settings', async () => {
    const settings = await p2p.loadSettings();
    const fiats = [...new Set(settings.countries.map((c) => p2p.countryInfo(c.code)?.currency).filter((x): x is string => Boolean(x)))];
    return { ...settings, allAssets: await p2p.allAssets(), rates: await p2p.ratesFor(fiats), telegramReady: Boolean((process.env.TELEGRAM_BOT_TOKEN || '').trim()) };
  });
  admin('post', '/api/p2p/admin/rates/refresh', 'Could not refresh rates', async () => {
    await p2p.refreshRates(undefined, undefined, true);
    return { ok: true };
  });
  admin('post', '/api/p2p/admin/settings', 'Could not save settings', async (req, _res, a) => {
    const saved = await p2p.updateGlobal(body(req), a);
    status = { at: Date.now(), enabled: saved.global.enabled };
    return saved;
  });
  admin('post', '/api/p2p/admin/assets/:asset', 'Could not save asset', (req, _res, a) => p2p.setAsset(String(req.params.asset).toUpperCase(), body(req), a));
  admin('post', '/api/p2p/admin/countries/:code', 'Could not save country', (req, _res, a) => p2p.setCountry(String(req.params.code).toUpperCase(), body(req), a));
  admin('get', '/api/p2p/admin/country-requests', 'Could not load requests', async () => ({ requests: await p2p.adminCountryRequests() }));
  admin('post', '/api/p2p/admin/country-requests/:id', 'Could not review request', (req, _res, a) =>
    p2p.adminReviewCountryRequest(a, String(req.params.id), body(req).approve === true, body(req).note),
  );
  admin('get', '/api/p2p/admin/methods', 'Could not load payment methods', async (req) => ({ methods: await p2p.adminMethods(q(req, 'status')) }));
  admin('post', '/api/p2p/admin/methods', 'Could not save payment method', async (req, _res, a) => ({ method: await p2p.adminSaveMethod(a, body(req)) }));
  admin('get', '/api/p2p/admin/profiles', 'Could not load users', async (req) => ({ profiles: await p2p.adminProfiles({ which: q(req, 'which') || undefined, q: q(req, 'q') || undefined }) }));
  admin('post', '/api/p2p/admin/profiles/:uid', 'Could not save user', (req, _res, a) => p2p.adminSetProfile(a, String(req.params.uid), body(req)));
  admin('get', '/api/p2p/admin/orders', 'Could not load orders', async (req) => ({ orders: await p2p.adminOrders({ status: q(req, 'status') || undefined, q: q(req, 'q') || undefined }) }));
  admin('get', '/api/p2p/admin/orders/:id', 'Could not load order', async (req) => ({
    order: await p2p.getOrder(null, String(req.params.id)),
    messages: await p2p.listMessages(null, String(req.params.id), '0'),
  }));
  admin('post', '/api/p2p/admin/orders/:id/resolve', 'Could not resolve', (req, _res, a) => p2p.adminResolve(a, String(req.params.id), body(req).decision, body(req).note));
  admin('post', '/api/p2p/admin/orders/:id/messages', 'Could not send', (req, _res, a) => p2p.sendMessage(a, String(req.params.id), body(req), true));
  admin('get', '/api/p2p/admin/orders/:id/messages/:mid/image', 'Could not load image', async (req, res) => {
    const img = await p2p.getImage(null, String(req.params.id), String(req.params.mid));
    res.setHeader('Content-Type', img.mime);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(img.data);
  });
  admin('get', '/api/p2p/admin/ads', 'Could not load ads', async (req) => ({ ads: await p2p.adminAds(q(req, 'q')) }));
  admin('post', '/api/p2p/admin/ads/:id', 'Could not change ad', (req, _res, a) => p2p.adminAd(a, String(req.params.id), body(req).action));
}
