/**
 * Account security messages to the user's own Telegram (free Bot API, same bot as sign-in).
 *
 * They go to EVERY Telegram account that can sign in to the exchange account, not only the newest one, so
 * someone who got into the account cannot silence them by linking a Telegram of their own.
 * Best effort: a user without Telegram, or who never started the bot, gets no message; the security wait still applies.
 */
import { sendTelegram } from '../p2p/p2p.ts';
import type { SecureRouteDeps } from '../secureRoutes.ts';

const MAX_WAIT_MS = 3000;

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
    `🔐 کیف پول تازه ${short(address)} (${network}) به حساب Sepex One شما وصل شد. برداشت به آن تا ۲۴ ساعت انجام نمی‌شود.\n` +
    `اگر کار شما نبود: وارد سایت شوید و در «پروفایل» این کیف پول را حذف کنید.\n\n` +
    `🔐 A new ${network} wallet ${short(address)} was linked to your Sepex One account. Withdrawals to it wait 24 hours.\n` +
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

/** Sends to all of the user's Telegram accounts. Never throws, and never holds the request up for long. */
export async function alertUser(uid: string, text: string, deps: SecureRouteDeps, send: typeof sendTelegram = sendTelegram): Promise<void> {
  const work = Promise.resolve()
    .then(() => telegramIdsOf(uid, deps))
    .then((ids) => Promise.all(ids.map((id) => send(id, text).catch(() => false))))
    .catch((err: unknown) => console.error('[security] user alert failed', (err as Error).message));
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work, new Promise((r) => (timer = setTimeout(r, MAX_WAIT_MS)))]);
  clearTimeout(timer);
}
