import { plainNumber } from '../../lib/units';
import { tr } from '../../i18n';
/** Texts for the project listing checks, shared by the Pools page and the admin panel. */
export type CheckCode =
  | 'invalid_address'
  | 'unknown_token'
  | 'not_jetton'
  | 'blacklisted'
  | 'fake'
  | 'honeypot'
  | 'deprecated'
  | 'no_pool'
  | 'pool_mismatch'
  | 'already_listed'
  | 'already_applied'
  | 'lookup_failed'
  | 'taxable'
  | 'suspicious'
  | 'low_liquidity'
  | 'no_liquidity'
  | 'community';

const FA: Record<CheckCode, string> = {
  invalid_address: 'آدرس قرارداد توکن درست نیست.',
  unknown_token: 'STON.fi این توکن را نمی‌شناسد. آدرس جتون مستر را بررسی کنید.',
  not_jetton: 'این آدرس یک جتون (توکن TON) نیست.',
  blacklisted: 'STON.fi این توکن را در لیست سیاه گذاشته است.',
  fake: 'STON.fi این توکن را جعلی علامت زده است.',
  honeypot: 'STON.fi می‌گوید فروش این توکن ممکن نیست (Honeypot).',
  deprecated: 'این توکن یا استخر در STON.fi منسوخ شده است.',
  no_pool: 'استخری در STON.fi برای این توکن پیدا نشد. اول در STON.fi استخر بسازید تا قیمت زنده داشته باشد، یا آدرس استخر را وارد کنید.',
  pool_mismatch: 'این آدرس استخر STON.fi مال این توکن نیست.',
  already_listed: 'این توکن از قبل در صرافی لیست است.',
  already_applied: 'برای این توکن یک درخواست باز وجود دارد.',
  lookup_failed: 'الان بررسی با STON.fi ممکن نشد. چند دقیقه بعد دوباره امتحان کنید.',
  taxable: 'این توکن هنگام خرید یا فروش مالیات (Tax) کم می‌کند.',
  suspicious: 'STON.fi این توکن را مشکوک علامت زده است.',
  low_liquidity: 'نقدینگی استخر STON.fi کم است (زیر ۱٬۰۰۰ دلار)؛ قیمت ممکن است تند حرکت کند.',
  no_liquidity: 'استخر STON.fi هنوز نقدینگی ندارد.',
  community: 'توکن جامعه است و STON.fi آن را تأیید نکرده است.',
};

const EN: Record<CheckCode, string> = {
  invalid_address: 'Not a valid token contract address.',
  unknown_token: 'STON.fi does not know this token. Check the jetton master address.',
  not_jetton: 'This address is not a jetton (TON token).',
  blacklisted: 'STON.fi has blacklisted this token.',
  fake: 'STON.fi marks this token as fake.',
  honeypot: 'STON.fi says this token cannot be sold (honeypot).',
  deprecated: 'This token or pool is deprecated on STON.fi.',
  no_pool: 'No STON.fi pool found for this token. Create a pool on STON.fi first so it has a live price, or enter the pool address.',
  pool_mismatch: 'This STON.fi pool does not belong to this token.',
  already_listed: 'This token is already listed on the exchange.',
  already_applied: 'This token already has an open application.',
  lookup_failed: 'Could not check with STON.fi right now. Try again in a few minutes.',
  taxable: 'This token takes a tax on buys or sells.',
  suspicious: 'STON.fi marks this token as suspicious.',
  low_liquidity: 'The STON.fi pool has little liquidity (under $1,000); the price can move fast.',
  no_liquidity: 'The STON.fi pool has no liquidity yet.',
  community: 'Community token, not verified by STON.fi.',
};

/** `_fa` is still passed by the admin panel; the text follows the page language. */
export const checkText = (code: string, _fa?: boolean) => (code in EN ? tr(FA[code as CheckCode], EN[code as CheckCode]) : code);

export interface CheckResult {
  ok: boolean;
  blockers: string[];
  warnings: string[];
  token: { address: string; symbol: string; name: string; decimals: number; imageUrl: string | null } | null;
  pool: { address: string; dex: string; quoteSymbol: string | null; liquidityUsd: number | null } | null;
  usdPrice: number | null;
}

export const fmtUsd = (n: number | null | undefined) => {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  if (n >= 1000) return `$${Math.round(n).toLocaleString('en-US')}`;
  if (n >= 1) return `$${n.toFixed(2)}`;
  return `$${plainNumber(n, 3)}`;
};

export const shortAddr = (a: string) => (a.length > 16 ? `${a.slice(0, 6)}…${a.slice(-6)}` : a);
