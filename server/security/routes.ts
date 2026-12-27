import type { Express, Request, Response } from 'express';
import type pg from 'pg';
import { alertUser, type UserAlert } from '../auth/securityAlerts.ts';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import type { TgUpdate } from '../kyc/bot.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import { findUser } from '../profile/routes.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import { botStatus, telegram, type Tg } from '../telegram/api.ts';
import { limit } from '../transfers/routes.ts';
import { loadControls, SecurityError, setBlocked } from './controls.ts';
import {
  canConfirmByCode, confirmationStatus, createConfirmation, decideConfirmation, guardByCode, needOwner, readProof, readyAt, saveSendLimit, sendLimitUsd, setupNeeded,
  TelegramNeeded, type CanConfirm, type Proof,
} from './guard.ts';
import { changePin, createPin, loadPin, removePin, replacePin } from './pin.ts';
import { disableTotp, enableTotp, isTotpReady, renewBackupCodes, resetTotp, startTotp, totpEnabledAt } from './totp.ts';

/* ------------------------------------------------------------------ */
/* Telegram as the second step                                         */
/* ------------------------------------------------------------------ */

/** Telegram accounts that open this exchange account, and since when each may confirm a large send. */
export async function telegramFactors(uid: string, deps: SecureRouteDeps): Promise<Array<{ id: string; readyAt: Date }>> {
  const out = new Map<string, Date>();
  if (/^tg_\d{1,20}$/.test(uid)) out.set(uid.slice(3), new Date(0));
  const links = await deps.getAdminFirestoreDb().collection('telegram_links').where('uid', '==', uid).get();
  for (const d of links.docs) {
    const at = Number(d.get('linkedAt')?.toMillis?.() || 0);
    out.set(d.id, at ? readyAt(new Date(at)) : new Date(0)); // written by the server with every link
  }
  return [...out].map(([id, ready]) => ({ id, readyAt: ready }));
}

const BUTTONS = (id: string) => ({
  inline_keyboard: [[{ text: '✅ تأیید / Confirm', callback_data: `sf:y:${id}` }], [{ text: '❌ من نبودم / Not me', callback_data: `sf:n:${id}` }]],
});

/** The user's Telegram accounts that may confirm now, or why there is none. */
async function telegramNow(uid: string, codeReadyAt: Date | null, deps: SecureRouteDeps, tg: Tg, pool: pg.Pool) {
  const now = Date.now();
  const [factors, bot] = await Promise.all([telegramFactors(uid, deps), botStatus(false, tg).catch(() => null)]);
  const works = Boolean(bot?.connected);
  const ready = works ? factors.filter((f) => f.readyAt.getTime() <= now) : [];
  if (!ready.length) {
    const soon = [codeReadyAt, ...(works ? factors.map((f) => f.readyAt) : [])].filter((d): d is Date => Boolean(d)).sort((a, b) => +a - +b)[0];
    const refusal = soon
      ? new SecurityError(403, `Large sends open ${soon.toISOString().slice(0, 16).replace('T', ' ')} UTC, 24 hours after you added your authenticator or Telegram`, { need: 'wait', until: soon })
      : setupNeeded(await sendLimitUsd(pool));
    return { refusal };
  }
  return { ready, username: bot!.username };
}

/** Can this account confirm a large send now, by code or in Telegram? Asked before a P2P sale starts. */
export const canConfirm =
  (deps: SecureRouteDeps, tg: Tg = telegram, pool: pg.Pool = getPool()): CanConfirm =>
  async (uid) => {
    if (!(await canConfirmByCode(pool)(uid))) return null;
    const enabledAt = await totpEnabledAt(pool, uid);
    return (await telegramNow(uid, enabledAt && readyAt(enabledAt), deps, tg, pool)).refusal ?? null;
  };

/** Asks the user in Telegram and returns what the website needs to wait for the answer, or why it can't be asked. */
export async function askInTelegram(uid: string, need: TelegramNeeded, deps: SecureRouteDeps, tg: Tg = telegram, pool: pg.Pool = getPool()): Promise<SecurityError> {
  const { ready, username, refusal } = await telegramNow(uid, need.codeReadyAt, deps, tg, pool);
  if (!ready) return refusal;
  limit(`sf-ask:${uid}`, 10, 10 * 60 * 1000);
  const q = await createConfirmation(uid, need.send, ready.map((f) => f.id), pool);
  const text = `🔐 Sepex\n\n${need.send.message}\n\nاگر خودتان این را خواسته‌اید، تأیید کنید. اگر نه، «من نبودم» را بزنید.\nConfirm only if you asked for this yourself.`;
  const sent = await Promise.all(
    ready.map((f) =>
      tg
        .call('sendMessage', { chat_id: f.id, text, reply_markup: BUTTONS(q.id), link_preview_options: { is_disabled: true } })
        .then(() => true)
        .catch(() => false),
    ),
  );
  if (!sent.includes(true)) return new SecurityError(403, `Open @${username} in Telegram, press Start, then try again`, { need: 'open_bot', bot: username });
  return new SecurityError(428, 'Confirm this in Telegram', { need: 'telegram', confirmation: q.id, expiresAt: q.expiresAt, bot: username });
}

/** The user tapped a button under one of our questions. false = the update is something else. */
export async function handleConfirmTap(u: TgUpdate, tg: Tg = telegram, pool: pg.Pool = getPool()): Promise<boolean> {
  const cb = u.callback_query;
  const m = /^sf:([yn]):([0-9a-f]{32})$/.exec(cb?.data || '');
  if (!cb || !m) return false;
  const yes = m[1] === 'y';
  const message = await decideConfirmation(m[2], String(cb.from.id), yes, pool);
  const result = !message
    ? '⌛ این درخواست دیگر معتبر نیست.\nThis request is no longer valid.'
    : yes
      ? '✅ تأیید شد. به سایت برگردید.\nConfirmed. Go back to the site.'
      : '❌ رد شد و پولی نرفت. اگر کار شما نبود، کسی وارد حساب شما شده است: همین حالا به پشتیبانی پیام دهید.\nStopped, nothing was sent. If this was not you, someone is in your account: contact support now.';
  await tg.call('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
  if (cb.message) {
    await tg
      .call('editMessageText', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, text: message ? `🔐 Sepex\n\n${message}\n\n${result}` : result })
      .catch(() => {});
  }
  return true;
}

/** Runs a step that may need the user's second step: reads what the request brought, and asks in Telegram when that is missing. */
export async function confirmable<T>(uid: string, body: unknown, deps: SecureRouteDeps, run: (proof: Proof) => Promise<T>): Promise<T> {
  try {
    return await run(await readProof(uid, body));
  } catch (err) {
    if (err instanceof TelegramNeeded) throw await askInTelegram(uid, err, deps);
    throw err;
  }
}

/* ------------------------------------------------------------------ */
/* Messages to the user                                                */
/* ------------------------------------------------------------------ */

const TOTP_ON: UserAlert = {
  id: 'totp_on',
  text: `🔐 کد Google Authenticator برای حساب Sepex شما روشن شد.
اگر کار شما نبود، کسی وارد حساب شما شده است: همین حالا به پشتیبانی پیام دهید.

🔐 An authenticator app was turned on for your Sepex account.
If this was not you, someone is in your account: contact support now.`,
};
const TOTP_OFF: UserAlert = {
  id: 'totp_off',
  text: `🔓 کد Google Authenticator حساب Sepex شما خاموش شد.
اگر کار شما نبود، همین حالا به پشتیبانی پیام دهید.

🔓 The authenticator of your Sepex account was turned off.
If this was not you, contact support now.`,
};
const TOTP_RESET: UserAlert = {
  id: 'totp_reset',
  text: `🔓 پشتیبانی Google Authenticator حساب Sepex شما را برداشت. برداشت و ارسال تا ۲۴ ساعت بسته است.
اگر شما نخواسته بودید، همین حالا به پشتیبانی پیام دهید.

🔓 Support removed the authenticator of your Sepex account. Withdrawals and sends are closed for 24 hours.
If you did not ask for this, contact support now.`,
};

const PIN_ON: UserAlert = {
  id: 'pin_on',
  text: `🔐 برای حساب Sepex شما پین ساخته شد.
اگر کار شما نبود، کسی وارد حساب شما شده است: همین حالا به پشتیبانی پیام دهید.

🔐 A PIN was created for your Sepex account.
If this was not you, someone is in your account: contact support now.`,
};
const PIN_CHANGED: UserAlert = {
  id: 'pin_changed',
  text: `🔐 پین حساب Sepex شما عوض شد.
اگر کار شما نبود، همین حالا به پشتیبانی پیام دهید.

🔐 The PIN of your Sepex account was changed.
If this was not you, contact support now.`,
};
const PIN_RESET: UserAlert = {
  id: 'pin_reset',
  text: `🔐 پین حساب Sepex شما بعد از فراموشی از نو ساخته شد. برداشت و ارسال تا ۲۴ ساعت بسته است.
اگر کار شما نبود، کسی وارد حساب شما شده است: همین حالا به پشتیبانی پیام دهید.

🔐 A new PIN was set for your Sepex account in place of a forgotten one. Withdrawals and sends are closed for 24 hours.
If this was not you, someone is in your account: contact support now.`,
};
const PIN_REMOVED: UserAlert = {
  id: 'pin_removed',
  text: `🔓 پشتیبانی پین حساب Sepex شما را برداشت. برداشت و ارسال تا ۲۴ ساعت بسته است. بعد از آن پین تازه می‌سازید.
اگر شما نخواسته بودید، همین حالا به پشتیبانی پیام دهید.

🔓 Support removed the PIN of your Sepex account. Withdrawals and sends are closed for 24 hours, then you choose a new PIN.
If you did not ask for this, contact support now.`,
};

/** Forgotten PIN: the user must have signed in again this recently. */
export const FRESH_LOGIN_MINUTES = 10;
export function assertFreshLogin(authTime: number, now = Date.now()) {
  if (now / 1000 - authTime > FRESH_LOGIN_MINUTES * 60) throw new SecurityError(403, 'Sign in again to replace your PIN', { need: 'login' });
}

/** A new PIN for a forgotten one: proven by the authenticator or in Telegram, like a large send. */
export async function resetForgottenPin(uid: string, body: { pin?: unknown }, deps: SecureRouteDeps, tg: Tg = telegram, pool: pg.Pool = getPool()): Promise<Date> {
  const ask = { asset: '', amount: 0n, action: 'pin-reset', message: 'ساختن پین تازه به جای پین فراموش‌شده\nA new PIN in place of the forgotten one' };
  try {
    const { code, confirmation } = await readProof(uid, { ...body, sfPin: undefined }, pool);
    return await replacePin(uid, body.pin, async (c) => needOwner(c, uid, ask, { code, confirmation }, await totpEnabledAt(c, uid)), pool);
  } catch (err) {
    if (!(err instanceof TelegramNeeded)) throw err;
    const e = await askInTelegram(uid, err, deps, tg, pool);
    if (e.info?.need !== 'setup' && e.info?.need !== 'wait') throw e;
    throw new SecurityError(403, 'Replacing a PIN needs an authenticator or Telegram that you added more than 24 hours ago. Contact support if you have neither.', {
      need: 'pin_owner',
      until: e.info.until,
    });
  }
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

export function registerSecurityRoutes(app: Express, deps: SecureRouteDeps): void {
  type Handler = (req: Request, res: Response, uid: string) => Promise<unknown>;
  const route = (who: 'user' | 'admin', method: 'get' | 'post', path: string, fallback: string, fn: Handler) =>
    app[method](path, async (req: Request, res: Response) => {
      try {
        if (!isLedgerConfigured()) throw new SecurityError(503, 'Exchange is not configured yet');
        const u = await (who === 'admin' ? requireAdmin(req, deps) : requireUser(req, deps));
        res.setHeader('Cache-Control', 'private, no-store');
        res.json(await fn(req, res, u.uid));
      } catch (err) {
        fail(res, err, fallback);
      }
    });
  const tries = (uid: string) => limit(`totp:${uid}`, 20, 10 * 60 * 1000);

  const myView = async (uid: string) => {
    const pool = getPool();
    const [pin, enabledAt, left, controls, limitUsd, factors, bot] = await Promise.all([
      loadPin(pool, uid),
      totpEnabledAt(pool, uid),
      pool.query<{ n: string }>('SELECT count(*)::text AS n FROM user_backup_codes WHERE uid = $1 AND used_at IS NULL', [uid]),
      loadControls(pool, uid),
      sendLimitUsd(pool),
      telegramFactors(uid, deps).catch(() => []),
      Promise.race([botStatus().catch(() => null), new Promise<null>((r) => setTimeout(r, 2500, null))]),
    ]);
    const first = factors.map((f) => f.readyAt).sort((a, b) => +a - +b)[0];
    return {
      available: isTotpReady(),
      pin: pin ? { setAt: pin.setAt } : null,
      totp: enabledAt ? { readyAt: readyAt(enabledAt), backupCodesLeft: Number(left.rows[0].n) } : null,
      telegram: first && bot?.connected ? { readyAt: first } : null,
      limitUsd,
      blocked: controls.blocked ? { reason: controls.reason } : null,
      holdUntil: controls.holdUntil,
    };
  };

  route('user', 'get', '/api/security', 'Could not load the security settings', (_req, _res, uid) => myView(uid));

  route('user', 'post', '/api/security/totp/setup', 'Could not start', async (req, _res, uid) => {
    tries(uid);
    const u = await requireUser(req, deps);
    return startTotp(uid, u.email || u.name || (typeof u.tgName === 'string' && u.tgName) || uid);
  });
  route('user', 'post', '/api/security/totp/enable', 'Could not turn on the authenticator', async (req, _res, uid) => {
    tries(uid);
    const backupCodes = await enableTotp(uid, req.body?.code);
    await alertUser(uid, TOTP_ON, deps);
    return { backupCodes };
  });
  route('user', 'post', '/api/security/totp/disable', 'Could not turn off the authenticator', async (req, _res, uid) => {
    tries(uid);
    await disableTotp(uid, req.body?.code);
    await alertUser(uid, TOTP_OFF, deps);
    return { ok: true };
  });
  route('user', 'post', '/api/security/totp/backup-codes', 'Could not make new backup codes', async (req, _res, uid) => {
    tries(uid);
    return { backupCodes: await renewBackupCodes(uid, req.body?.code) };
  });
  route('user', 'post', '/api/security/pin', 'Could not save the PIN', async (req, _res, uid) => {
    tries(uid);
    const proof = await readProof(uid, { sfCode: req.body?.sfCode });
    await createPin(uid, req.body?.pin, (c) => guardByCode(c, uid, proof));
    await alertUser(uid, PIN_ON, deps);
    return { ok: true };
  });
  route('user', 'post', '/api/security/pin/change', 'Could not change the PIN', async (req, _res, uid) => {
    tries(uid);
    await changePin(uid, req.body?.current, req.body?.pin);
    await alertUser(uid, PIN_CHANGED, deps);
    return { ok: true };
  });
  route('user', 'post', '/api/security/pin/reset', 'Could not replace the PIN', async (req, _res, uid) => {
    tries(uid);
    assertFreshLogin((await requireUser(req, deps)).auth_time);
    const holdUntil = await resetForgottenPin(uid, req.body || {}, deps);
    await alertUser(uid, PIN_RESET, deps);
    return { holdUntil };
  });
  // asked every few seconds while the website waits for the tap in Telegram
  route('user', 'get', '/api/security/confirmations/:id', 'Could not check the confirmation', async (req, _res, uid) => ({
    status: await confirmationStatus(uid, String(req.params.id)),
  }));

  /* ---------------- admin ---------------- */
  const adminView = async (uid: string) => {
    const pool = getPool();
    const [pin, controls, enabledAt, factors, queued, events, no] = await Promise.all([
      loadPin(pool, uid),
      loadControls(pool, uid),
      totpEnabledAt(pool, uid),
      telegramFactors(uid, deps).catch(() => []),
      pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM withdrawals WHERE uid = $1 AND status IN ('pending_delay', 'review', 'approved')`, [uid]),
      pool.query<{ action: string; actor: string; note: string | null; at: Date }>(
        'SELECT action, actor, note, created_at AS at FROM user_security_events WHERE uid = $1 ORDER BY id DESC LIMIT 10',
        [uid],
      ),
      pool.query<{ account_no: string }>('SELECT account_no FROM user_account_numbers WHERE uid = $1', [uid]),
    ]);
    return {
      uid,
      accountNo: no.rows[0]?.account_no ?? null,
      ...controls,
      totpSince: enabledAt,
      pinSince: pin?.setAt ?? null,
      telegram: factors.length > 0,
      openWithdrawals: Number(queued.rows[0].n),
      events: events.rows.map((e) => ({ ...e, actor: e.actor === uid ? 'user' : e.actor })),
    };
  };
  const targetUid = (req: Request) => {
    const uid = String(req.body?.uid || '');
    if (!/^[\w-]{1,128}$/.test(uid)) throw new SecurityError(400, 'Unknown user');
    return uid;
  };

  route('admin', 'get', '/api/admin/security', 'Could not load the account', async (req) => {
    if (req.query.user) return { account: await adminView(await findUser(String(req.query.user).trim(), deps.getAdminFirestoreDb)) };
    const [r, limitUsd] = await Promise.all([
      getPool().query(
        `SELECT s.uid, n.account_no AS "accountNo", s.block_reason AS reason, s.updated_at AS at FROM user_security s
           LEFT JOIN user_account_numbers n ON n.uid = s.uid WHERE s.blocked ORDER BY s.updated_at DESC LIMIT 100`,
      ),
      sendLimitUsd(getPool()),
    ]);
    return { blocked: r.rows, limitUsd };
  });
  route('admin', 'post', '/api/admin/security/limit', 'Could not save the limit', async (req, _res, admin) => ({ limitUsd: await saveSendLimit(req.body?.limitUsd, admin) }));
  route('admin', 'post', '/api/admin/security/block', 'Could not change the account', async (req, _res, admin) => {
    if (typeof req.body?.blocked !== 'boolean') throw new SecurityError(400, 'blocked must be true or false');
    const uid = targetUid(req);
    const recalled = await setBlocked(uid, req.body.blocked, req.body.reason, admin);
    return { account: await adminView(uid), recalled };
  });
  route('admin', 'post', '/api/admin/security/reset-totp', 'Could not remove the authenticator', async (req, _res, admin) => {
    const uid = targetUid(req);
    await resetTotp(uid, req.body?.reason, admin);
    await alertUser(uid, TOTP_RESET, deps);
    return { account: await adminView(uid) };
  });
  route('admin', 'post', '/api/admin/security/reset-pin', 'Could not remove the PIN', async (req, _res, admin) => {
    const uid = targetUid(req);
    await removePin(uid, req.body?.reason, admin);
    await alertUser(uid, PIN_REMOVED, deps);
    return { account: await adminView(uid) };
  });
}
