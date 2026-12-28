import type { Express, Request, Response } from 'express';
import { FieldPath, type Firestore } from 'firebase-admin/firestore';
import { telegramIdsOf } from '../auth/securityAlerts.ts';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import { findUser } from '../profile/routes.ts';
import { getProfile } from '../profile/profile.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import { ensureCommands, telegram } from '../telegram/api.ts';
import { cleanMessage, createMessage, listMessages, markRead, MessageError, myMessages, sendBatch, withdrawMessage } from './messages.ts';
import { setSupportChat, supportChat } from './support.ts';

/** Every Telegram account that signed in to Sepex, is linked to an account, or used the bot's questions. */
async function everyTelegramId(db: Firestore): Promise<string[]> {
  const id = FieldPath.documentId();
  const [own, links, bot] = await Promise.all([
    db.collection('users').where(id, '>=', 'tg_').where(id, '<', 'tg`').select().get(), // '`' follows '_'
    db.collection('telegram_links').select().get(),
    getPool().query<{ tg_id: string }>('SELECT tg_id FROM kyc_bot_sessions'),
  ]);
  return [...new Set([...own.docs.map((d) => d.id.slice(3)), ...links.docs.map((d) => d.id), ...bot.rows.map((r) => r.tg_id)])].filter((x) => /^\d{1,20}$/.test(x));
}

export function registerMessageRoutes(app: Express, deps: SecureRouteDeps): void {
  const db = deps.getAdminFirestoreDb;
  const messageId = (v: unknown) => {
    const id = String(v ?? '');
    if (!/^\d{1,18}$/.test(id)) throw new MessageError(400, 'Unknown message');
    return id;
  };
  /** One wrapper for all routes here: the exchange database is needed, and errors get a plain answer. */
  const route = (error: string, run: (req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
    try {
      if (!isLedgerConfigured()) return void res.status(503).json({ error: 'Exchange is not configured yet' });
      const data = await run(req);
      res.setHeader('Cache-Control', 'private, no-store');
      res.json(data);
    } catch (err) {
      fail(res, err, error);
    }
  };
  /** Who a message would go to. No user = everyone. */
  const audience = async (who: string) => {
    if (!who) return { uid: null, name: '', tgIds: await everyTelegramId(db()) };
    const uid = await findUser(who, db);
    const [profile, tgIds, account] = await Promise.all([getProfile(db(), uid), telegramIdsOf(uid, deps), getPool().query('SELECT 1 FROM user_account_numbers WHERE uid = $1', [uid])]);
    if (!profile.name && !account.rowCount) throw new MessageError(404, 'No such user');
    return { uid, name: profile.name, tgIds };
  };

  /* ---------------- user ---------------- */
  app.get(
    '/api/messages',
    route('Could not load messages', async (req) => ({ messages: await myMessages((await requireUser(req, deps)).uid) })),
  );
  app.post(
    '/api/messages/read',
    route('Could not save', async (req) => {
      const user = await requireUser(req, deps);
      await markRead(user.uid, messageId(req.body?.id));
      return { ok: true };
    }),
  );

  /* ---------------- admin ---------------- */
  app.get(
    '/api/admin/messages',
    route('Could not load messages', async (req) => {
      await requireAdmin(req, deps);
      return listMessages({ before: req.query.before ? messageId(req.query.before) : undefined });
    }),
  );
  // shown before sending: the user's name, and how many Telegram accounts the message reaches
  app.get(
    '/api/admin/messages/audience',
    route('Could not find the user', async (req) => {
      await requireAdmin(req, deps);
      const a = await audience(String(req.query.user || '').trim());
      return { uid: a.uid, name: a.name, telegram: a.tgIds.length };
    }),
  );
  app.post(
    '/api/admin/messages',
    route('Could not send the message', async (req) => {
      const admin = await requireAdmin(req, deps);
      const b = (req.body || {}) as Record<string, unknown>;
      const m = cleanMessage(b);
      const who = String(b.user ?? '').trim();
      // "everyone" is said out loud, so an empty user field can never reach all users
      if (b.audience !== 'all' && b.audience !== 'one') throw new MessageError(400, 'Choose who gets the message');
      if (b.audience === 'one' && !who) throw new MessageError(400, 'Choose a user');
      const a = await audience(b.audience === 'all' ? '' : who);
      const id = await createMessage({ ...m, uid: a.uid }, a.tgIds, admin.uid);
      return { message: (await listMessages({ only: id })).messages[0] };
    }),
  );
  app.post(
    '/api/admin/messages/:id/send',
    route('Could not send to Telegram', async (req) => {
      await requireAdmin(req, deps);
      const id = messageId(req.params.id);
      const { waitSeconds } = await sendBatch(id, telegram);
      return { waitSeconds, message: (await listMessages({ only: id })).messages[0] ?? null };
    }),
  );
  app.post(
    '/api/admin/messages/:id/withdraw',
    route('Could not remove the message', async (req) => {
      const admin = await requireAdmin(req, deps);
      const id = messageId(req.params.id);
      await withdrawMessage(id, admin.uid);
      return { message: (await listMessages({ only: id })).messages[0] };
    }),
  );

  app.get(
    '/api/admin/support',
    route('Could not load the support settings', async (req) => {
      await requireAdmin(req, deps);
      return { chatId: await supportChat() };
    }),
  );
  app.post(
    '/api/admin/support',
    route('Could not save the support settings', async (req) => {
      const admin = await requireAdmin(req, deps);
      const chatId = String(req.body?.chatId ?? '').trim();
      if (!/^\d{5,20}$/.test(chatId)) throw new MessageError(400, 'Enter the numeric Telegram ID');
      // saved only when the bot can really write there
      await telegram.call('sendMessage', { chat_id: chatId, text: '✅ Sepex support messages now come to this chat. To answer someone, reply to their message (Reply).' }).catch((e: Error) => {
        throw new MessageError(409, `Telegram could not write to this ID. Open the bot with that account, press Start, and try again. (${e.message})`);
      });
      await setSupportChat(chatId, admin.uid);
      await ensureCommands().catch((e: Error) => console.warn('[support] bot menu not updated:', e.message));
      return { chatId };
    }),
  );
}
