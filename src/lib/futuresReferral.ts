import { telegramStartParam } from './telegram';

/**
 * Futures referral codes belong to the futures provider: the SDK reads the code from this storage key
 * and binds it when the person creates the trading account. Links look like
 *   https://<site>/?ref=CODE                       (the SDK builds these)
 *   https://t.me/<bot>?startapp=ref_CODE           (opens the Mini App)
 * `ref` is only for Futures; a referral programme of the whole exchange needs another name.
 */
const STORAGE_KEY = 'referral_code';
const START_PREFIX = 'ref_';

const clean = (code: string | null | undefined) => (code && /^[a-z0-9]{4,15}$/i.test(code) ? code.toUpperCase() : null);

/** Saves the code of the invite link this visit came from. True when there was one. */
export function captureFuturesReferral(): boolean {
  try {
    const url = new URL(window.location.href);
    const start = telegramStartParam();
    const code = clean(url.searchParams.get('ref')) ?? (start?.startsWith(START_PREFIX) ? clean(start.slice(START_PREFIX.length)) : null);
    if (url.searchParams.has('ref')) {
      // the SDK saves the code again from the address each time its page opens, even after it was used
      url.searchParams.delete('ref');
      window.history.replaceState(window.history.state, '', url);
    }
    if (!code) return false;
    localStorage.setItem(STORAGE_KEY, code);
    return true;
  } catch {
    return false;
  }
}

/** The saved code that no account has used yet. */
export function pendingFuturesReferral(): string | null {
  try {
    return clean(localStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

export const telegramReferralLink = (bot: string, code: string) => `https://t.me/${bot}?startapp=${START_PREFIX}${code}`;
