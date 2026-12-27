import type { Express, Request, Response } from 'express';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { alertUser, type UserAlert } from '../auth/securityAlerts.ts';
import { telegramNotifier } from '../payments/hotWallet.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import { confirmable } from '../security/routes.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import { limit } from '../transfers/routes.ts';
import {
  adminCards, cardDetails, CardError, checkCardOrder, createCardOrder, handleFerroEvent, myCards, rejectCardOrder, saveCardSettings, submitCardOrder, syncCard, type EventResult, type FerroEvent,
} from './cards.ts';
import { isFromFerro, keyMode } from './ferro.ts';

const money = (cents: number) => (cents / 100).toFixed(2);
const readyAlert = (cents: number): UserAlert => ({
  id: 'card_ready', vars: [money(cents)],
  text: `💳 کارت مجازی ${money(cents)} دلاری شما آماده است. آن را در «کیف پول» سایت Sepex ببینید.\n\n💳 Your $${money(cents)} virtual card is ready. See it in Wallet on Sepex.`,
});
const fundedAlert = (cents: number): UserAlert => ({
  id: 'card_funded', vars: [money(cents)],
  text: `💳 ${money(cents)} دلار به کارت مجازی شما اضافه شد.\n\n💳 $${money(cents)} was added to your virtual card.`,
});
const refusedAlert = (total: string, reason: string): UserAlert => ({
  id: 'card_refused', vars: [total, reason],
  text: `💳 سفارش کارت مجازی انجام نشد و ${total} تتر به موجودی شما برگشت. دلیل: ${reason}\n\n💳 Your virtual card order was not completed and ${total} USDT is back in your balance. Reason: ${reason}`,
});

export function registerCardRoutes(app: Express, deps: SecureRouteDeps): void {
  const ready = () => {
    if (!isLedgerConfigured()) throw new CardError(503, 'Ledger is not configured yet');
  };
  const user = (work: (uid: string, req: Request, res: Response) => Promise<unknown>, fallback: string) => async (req: Request, res: Response) => {
    try {
      ready();
      res.json((await work((await requireUser(req, deps)).uid, req, res)) ?? { ok: true });
    } catch (err) {
      fail(res, err, fallback);
    }
  };
  const admin = (work: (uid: string, req: Request) => Promise<unknown>, fallback: string) => async (req: Request, res: Response) => {
    try {
      ready();
      res.json((await work((await requireAdmin(req, deps)).uid, req)) ?? { ok: true });
    } catch (err) {
      fail(res, err, fallback);
    }
  };
  const tell = async (r: EventResult) => {
    if (r.done) await alertUser(r.done.uid, r.done.kind === 'issue' ? readyAlert(r.done.cents) : fundedAlert(r.done.cents), deps);
  };

  app.get('/api/cards', user((uid) => myCards(uid), 'Could not load your cards'));

  app.post(
    '/api/cards/orders',
    user(async (uid, req) => {
      limit(`card-order:${uid}`, 20, 10 * 60 * 1000);
      const b = (req.body || {}) as Record<string, unknown>;
      const out = await confirmable(uid, b, deps, (proof) => createCardOrder({ uid, kind: b.kind, card: b.card, amountUsd: b.amountUsd, requestKey: b.requestKey, proof }));
      if (out.created) {
        const o = out.order;
        await telegramNotifier()(`💳 Sepex: سفارش تازهٔ کارت مجازی\n${o.kind === 'issue' ? 'کارت نو' : 'شارژ کارت'}، ${money(o.cardCents)} دلار\n${o.id}\nپنل ادمین ← کارت‌های مجازی`);
      }
      return out;
    }, 'Could not place the order'),
  );
  app.post(
    '/api/cards/:id/sync',
    user((uid, req) => {
      limit(`card-sync:${uid}`, 20, 10 * 60 * 1000);
      return syncCard(uid, String(req.params.id));
    }, 'Could not refresh the card'),
  );
  app.post(
    '/api/cards/:id/details',
    user((uid, req, res) => {
      limit(`card-details:${uid}`, 20, 10 * 60 * 1000);
      res.setHeader('Cache-Control', 'no-store, private');
      return confirmable(uid, req.body, deps, (proof) => cardDetails(uid, String(req.params.id), proof));
    }, 'Could not show the card'),
  );

  /** Ferro's messages. Anything but 2xx makes Ferro send it again. */
  app.post('/api/cards/ferro/webhook', async (req: Request, res: Response) => {
    try {
      ready();
      if (!isFromFerro((req as { rawBody?: Buffer }).rawBody, req.headers['x-ferro-signature'])) return void res.status(401).json({ error: 'Invalid signature' });
      const order = String(req.query.order ?? '');
      const r = await handleFerroEvent((req.body || {}) as FerroEvent, /^C[0-9A-Z]{10,60}$/.test(order) ? order : '');
      await tell(r);
      res.json({ received: true });
    } catch (err) {
      fail(res, err, 'Try again later');
    }
  });

  app.get('/api/admin/cards', admin(async () => ({ ...(await adminCards()), key: keyMode() }), 'Could not load the cards'));
  app.post(
    '/api/admin/cards/settings',
    admin((uid, req) => {
      const b = (req.body || {}) as Record<string, unknown>;
      if (b.enabled === true && keyMode() === 'missing') throw new CardError(409, 'Add the Ferro key first (scripts/ferro-setup.sh)');
      return saveCardSettings(b, uid);
    }, 'Could not save'),
  );
  app.post('/api/admin/cards/orders/:id/submit', admin((uid, req) => submitCardOrder(String(req.params.id), uid), 'Could not send the order to Ferro'));
  app.post(
    '/api/admin/cards/orders/:id/reject',
    admin(async (uid, req) => {
      const id = String(req.params.id);
      const reason = String(req.body?.reason ?? '').trim();
      const owner = await rejectCardOrder(id, req.body || {}, uid);
      const o = (await getPool().query<{ cents: number }>('SELECT card_cents + fee_cents AS cents FROM card_orders WHERE public_id = $1', [id])).rows[0];
      await alertUser(owner, refusedAlert(money(o.cents), reason), deps);
    }, 'Could not refund the order'),
  );
  app.post(
    '/api/admin/cards/orders/:id/check',
    admin(async (uid, req) => {
      const r = await checkCardOrder(String(req.params.id), req.body?.arrived === true, uid);
      await tell(r);
    }, 'Could not check the order'),
  );
}
