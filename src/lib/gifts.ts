import { tr } from '../i18n';
import { telegramStartParam } from './telegram';

/**
 * Leema Gift in the browser: the code a gift link brought, and the id this browser keeps so that one person does not open
 * a gift with several accounts. Links look like
 *   https://<site>/?gift=CODE
 *   https://t.me/<bot>?startapp=gift_CODE     (opens the Mini App)
 */
/** A token gifts can be made of. Amounts in smallest units; dailyCap null = no limit. */
export interface GiftToken {
  code: string;
  name: string;
  decimals: number;
  minAmount: string;
  dailyCap: string | null;
}
/** How long a gift can stay open; the server has the same list. */
export const GIFT_HOURS = [1, 3, 6, 24, 72];
export function hoursText(hours: number): string {
  switch (hours) {
    case 1: return tr('۱ ساعت', '1 hour');
    case 3: return tr('۳ ساعت', '3 hours');
    case 6: return tr('۶ ساعت', '6 hours');
    case 72: return tr('۳ روز', '3 days');
    default: return tr('۲۴ ساعت', '24 hours');
  }
}
/** The feature's name; languages in Arabic letters write it in their own. */
export const giftName = () => tr('لیما گیفت', 'Leema Gift');
const CODE_KEY = 'sepex_gift';
const DEVICE_KEY = 'sepex_device';
const START_PREFIX = 'gift_';

const clean = (code: string | null | undefined) => (code && /^[a-z0-9]{8}$/i.test(code) ? code.toUpperCase() : null);

/** Keeps the code of the link this visit came from (signing in may reload the page). True when there was one. */
export function captureGiftCode(): boolean {
  try {
    const url = new URL(window.location.href);
    const start = telegramStartParam();
    const code = clean(url.searchParams.get('gift')) ?? (start?.startsWith(START_PREFIX) ? clean(start.slice(START_PREFIX.length)) : null);
    if (url.searchParams.has('gift')) {
      url.searchParams.delete('gift');
      window.history.replaceState(window.history.state, '', url);
    }
    if (!code) return false;
    sessionStorage.setItem(CODE_KEY, code);
    return true;
  } catch {
    return false;
  }
}
export function savedGiftCode(): string {
  try {
    return sessionStorage.getItem(CODE_KEY) ?? '';
  } catch {
    return '';
  }
}
export function forgetGiftCode() {
  try {
    sessionStorage.removeItem(CODE_KEY);
  } catch {
    /* storage blocked */
  }
}

let pageDevice = '';
export function deviceId(): string {
  try {
    const saved = localStorage.getItem(DEVICE_KEY);
    if (saved) return saved;
  } catch {
    /* storage blocked: one id for as long as the page is open */
  }
  pageDevice ||= newId();
  try {
    localStorage.setItem(DEVICE_KEY, pageDevice);
  } catch {
    /* storage blocked */
  }
  return pageDevice;
}
export const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

export const giftLink = (code: string) => `${window.location.origin}/?gift=${code}`;
export const telegramGiftLink = (bot: string, code: string) => `https://t.me/${bot}?startapp=${START_PREFIX}${code}`;
/** K7MP4QXR -> K7MP-4QXR */
export const showCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;
