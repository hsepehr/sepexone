import type { Express, Request, Response } from 'express';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import { confirmable } from '../security/routes.ts';
import { firebaseDirectory, limit } from '../transfers/routes.ts';
import { adminGifts, claimGift, createGift, giftAssets, GiftError, giftReceivers, giftSettings, givenToday, myGifts, removeGiftAsset, saveGiftAsset, saveGiftSettings, stopGift } from './gifts.ts';

export function registerGiftRoutes(app: Express, deps: SecureRouteDeps): void {
  const dir = firebaseDirectory(deps);
  const route = (method: 'get' | 'post', path: string, fallback: string, run: (req: Request) => Promise<unknown>) =>
    app[method](path, async (req: Request, res: Response) => {
      try {
        if (!isLedgerConfigured()) throw new GiftError(503, 'Ledger is not configured yet');
        const out = await run(req);
        res.setHeader('Cache-Control', 'private, no-store');
        res.json(out);
      } catch (err) {
        fail(res, err, fallback);
      }
    });

  route('get', '/api/gifts/status', 'Could not load Leema Gift', async () => {
    const [settings, assets] = await Promise.all([giftSettings(), giftAssets()]);
    return { ...settings, assets };
  });

  route('get', '/api/gifts/mine', 'Could not load your gifts', async (req) => {
    const { uid } = await requireUser(req, deps);
    const gifts = await myGifts(uid);
    return { gifts, givenToday: await givenToday(uid) };
  });
  route('get', '/api/gifts/receivers', 'Could not load the list', async (req) => {
    const { uid } = await requireUser(req, deps);
    return { receivers: await giftReceivers(uid, String(req.query.id ?? '')) };
  });
  route('post', '/api/gifts/create', 'The gift could not be made', async (req) => {
    const { uid } = await requireUser(req, deps);
    limit(`gift-create:${uid}`, 30, 10 * 60_000);
    return { gift: await confirmable(uid, req.body, deps, (proof) => createGift(uid, req.body || {}, dir, getPool(), proof)) };
  });
  route('post', '/api/gifts/claim', 'The gift could not be opened', async (req) => {
    const { uid } = await requireUser(req, deps);
    limit(`gift-claim:${uid}`, 30, 10 * 60_000);
    return { received: await claimGift(uid, req.body || {}, dir) };
  });

  route('get', '/api/admin/gifts', 'Could not load the gifts', async (req) => {
    await requireAdmin(req, deps);
    return adminGifts();
  });
  route('post', '/api/admin/gifts/settings', 'Could not save the settings', async (req) => {
    const admin = await requireAdmin(req, deps);
    await saveGiftSettings(req.body || {}, admin.uid);
    return adminGifts();
  });
  route('post', '/api/admin/gifts/asset', 'Could not save the token', async (req) => {
    const admin = await requireAdmin(req, deps);
    await saveGiftAsset(req.body || {}, admin.uid);
    return adminGifts();
  });
  route('post', '/api/admin/gifts/asset/remove', 'Could not remove the token', async (req) => {
    await requireAdmin(req, deps);
    await removeGiftAsset((req.body || {}).asset);
    return adminGifts();
  });
  route('post', '/api/admin/gifts/stop', 'Could not stop the gift', async (req) => {
    const admin = await requireAdmin(req, deps);
    await stopGift((req.body || {}).id, admin.uid);
    return adminGifts();
  });
}
