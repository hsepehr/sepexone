/**
 * Account security messages to the user's own Telegram (free Bot API, same bot as sign-in), to their email, and behind
 * the bell in the app.
 *
 * On Telegram they go to EVERY account that can sign in to the exchange account, not only the newest one, so
 * someone who got into the account cannot silence them by linking a Telegram of their own.
 * The email goes to the confirmed address of the Google sign-in, so a user without Telegram is told too (./mail.ts).
 * Best effort: if neither can be reached the security wait still applies.
 */
import { sendTelegram } from '../p2p/p2p.ts';
import { addAlertMessage } from '../messages/messages.ts';
import type { SecureRouteDeps } from '../secureRoutes.ts';
import { emailAlert } from './mail.ts';

const MAX_WAIT_MS = 5000; // the server may be paused once the request is answered, so a slow email needs this time

export async function telegramIdsOf(uid: string, deps: SecureRouteDeps): Promise<string[]> {
  const ids = new Set<string>();
  if (/^tg_\d{1,20}$/.test(uid)) ids.add(uid.slice(3));
  const links = await deps.getAdminFirestoreDb().collection('telegram_links').where('uid', '==', uid).get();
  for (const d of links.docs) ids.add(d.id);
  return [...ids];
}

const short = (a: string) => (a.length > 16 ? `${a.slice(0, 6)}…${a.slice(-6)}` : a);

export function newWalletText(network: string, address: string): string {
  return (
    `🔐 کیف پول تازه ${short(address)} (${network}) به حساب Sepex شما وصل شد. برداشت به آن تا ۲۴ ساعت انجام نمی‌شود.\n` +
    `اگر کار شما نبود: وارد سایت شوید و در «پروفایل» این کیف پول را حذف کنید.\n\n` +
    `🔐 A new ${network} wallet ${short(address)} was linked to your Sepex account. Withdrawals to it wait 24 hours.\n` +
    `If this was not you, open the site and unlink it in Profile.`
  );
}

export function heldWithdrawalText(amount: string, asset: string, address: string, availableAt: Date): string {
  const at = `${availableAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  return (
    `⏳ درخواست برداشت ${amount} ${asset} به ${short(address)} ثبت شد و پیش از ${at} پرداخت نمی‌شود.\n` +
    `اگر کار شما نبود: وارد سایت شوید و آن را در «کیف پول» لغو کنید.\n\n` +
    `⏳ A withdrawal of ${amount} ${asset} to ${short(address)} was requested. It is not paid before ${at}.\n` +
    `If this was not you, open the site and cancel it in Wallet.`
  );
}

/** `id` and `vars`: the site says it in the user's language (src/components/security/alertText.ts). `text`: Telegram and email. */
export interface UserAlert {
  id: string;
  vars?: string[];
  text: string;
}
export const newWalletAlert = (network: string, address: string): UserAlert => ({ id: 'wallet_new', vars: [network, short(address)], text: newWalletText(network, address) });
export const heldWithdrawalAlert = (amount: string, asset: string, address: string, availableAt: Date): UserAlert => ({
  id: 'withdrawal_held',
  vars: [amount, asset, short(address), availableAt.toISOString()],
  text: heldWithdrawalText(amount, asset, address, availableAt),
});

/** Sends to the bell, all of the user's Telegram accounts and their email. Never throws, and never holds the request up for long. */
export async function alertUser(
  uid: string,
  alert: UserAlert,
  deps: SecureRouteDeps,
  send: typeof sendTelegram = sendTelegram,
  email: (uid: string, text: string, deps: SecureRouteDeps) => Promise<unknown> = emailAlert,
  bell: (uid: string, alert: UserAlert) => Promise<unknown> = addAlertMessage,
): Promise<void> {
  const { text } = alert;
  // Separate ways: one failing never stops the others.
  const attempt = (way: string, run: () => Promise<unknown>) =>
    Promise.resolve()
      .then(run)
      .catch((err: unknown) => console.error(`[security] user alert by ${way} failed`, (err as Error).message));
  const work = Promise.all([
    attempt('Telegram', async () => Promise.all((await telegramIdsOf(uid, deps)).map((id) => send(id, text).catch(() => false)))),
    attempt('bell', () => bell(uid, alert)),
    attempt('email', () => email(uid, text, deps)),
  ]);
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work, new Promise((r) => (timer = setTimeout(r, MAX_WAIT_MS)))]);
  clearTimeout(timer);
}
