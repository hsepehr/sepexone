/**
 * Security alerts by email, for users without Telegram (and next to Telegram for the others).
 *
 * Any mailbox with SMTP works. Default: a free Gmail account with an app password (up to 500 emails a day).
 *   SMTP_USER, SMTP_PASS              set by scripts/email-setup.sh
 *   SMTP_HOST, SMTP_PORT, SMTP_FROM   only for another mail service
 * Without SMTP_USER and SMTP_PASS nothing is sent.
 */
import { getApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import nodemailer from 'nodemailer';
import type { SecureRouteDeps } from '../secureRoutes.ts';

const HOUR_MS = 60 * 60 * 1000;
/** One account can't use up the mailbox's daily limit and so silence everybody else's alerts. */
const MAX_PER_HOUR = 10;
const TIMEOUT_MS = 5000;

const env = (name: string) => (process.env[name] || '').trim();
export const isMailReady = () => Boolean(env('SMTP_USER') && env('SMTP_PASS'));

const sent = new Map<string, number[]>();
function mayEmail(uid: string): boolean {
  const now = Date.now();
  const recent = (sent.get(uid) || []).filter((t) => now - t < HOUR_MS);
  if (recent.length >= MAX_PER_HOUR) return false;
  sent.set(uid, [...recent, now]);
  if (sent.size > 10_000) for (const [k, v] of sent) if (v.every((t) => now - t >= HOUR_MS)) sent.delete(k);
  return true;
}

/** The address the user signs in with. An unconfirmed one may belong to someone else, so it gets nothing. */
export async function verifiedEmailOf(uid: string, deps: SecureRouteDeps): Promise<string | null> {
  deps.getAdminFirestoreDb(); // makes sure the admin app is initialised
  const u = await getAuth(getApp())
    .getUser(uid)
    .catch((err: { code?: string }) => {
      if (err.code === 'auth/user-not-found') return null;
      throw err;
    });
  return u?.email && u.emailVerified ? u.email : null;
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The alert texts are a Persian part, an empty line, then an English part. */
export function alertHtml(text: string, site: string): string {
  const parts = text.split('\n\n').map((part) => {
    const rtl = /[\u0600-\u06FF]/.test(part);
    return `<p dir="${rtl ? 'rtl' : 'ltr'}" style="margin:0 0 20px;text-align:${rtl ? 'right' : 'left'}">${escapeHtml(part).replace(/\n/g, '<br>')}</p>`;
  });
  const link = site ? `<p dir="ltr" style="margin:0"><a href="${escapeHtml(site)}">${escapeHtml(site)}</a></p>` : '';
  return `<div style="font-family:Tahoma,Arial,sans-serif;font-size:15px;line-height:1.8;color:#1e293b;max-width:560px">${parts.join('')}${link}</div>`;
}

export async function sendMail(to: string, text: string): Promise<void> {
  const site = env('APP_URL').replace(/\/+$/, '');
  const port = Number(env('SMTP_PORT')) || 465;
  const transport = nodemailer.createTransport({
    host: env('SMTP_HOST') || 'smtp.gmail.com',
    port,
    secure: port === 465,
    requireTLS: port !== 465, // the password never travels unencrypted
    auth: { user: env('SMTP_USER'), pass: env('SMTP_PASS') },
    connectionTimeout: TIMEOUT_MS,
    greetingTimeout: TIMEOUT_MS,
    socketTimeout: TIMEOUT_MS,
  });
  try {
    await transport.sendMail({
      from: { name: 'Sepex One', address: env('SMTP_FROM') || env('SMTP_USER') },
      to: { name: '', address: to },
      subject: 'هشدار امنیتی Sepex One | Security alert',
      text: site ? `${text}\n\n${site}` : text,
      html: alertHtml(text, site),
    });
  } finally {
    transport.close();
  }
}

/** Emails one alert to the user's own address. false = not sent, because there is no mailbox, no address, or too many already. */
export async function emailAlert(uid: string, text: string, deps: SecureRouteDeps, addressOf = verifiedEmailOf, send = sendMail): Promise<boolean> {
  if (!isMailReady()) return false;
  const to = await addressOf(uid, deps);
  if (!to || !mayEmail(uid)) return false;
  await send(to, text);
  return true;
}
