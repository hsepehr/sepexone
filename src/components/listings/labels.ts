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
  | 'low_dex_liquidity'
  | 'no_initial_price'
  | 'price_far_from_dex'
  | 'high_tax'
  | 'cannot_sell'
  | 'mintable'
  | 'blacklist_function'
  | 'pausable'
  | 'not_open_source'
  | 'proxy_contract'
  | 'owner_can_change_balance'
  | 'security_unavailable'
  | 'symbol_taken'
  | 'taxable'
  | 'suspicious'
  | 'low_liquidity'
  | 'no_liquidity'
  | 'community';

const FA: Record<CheckCode, string> = {
  invalid_address: 'آدرس قرارداد توکن درست نیست.',
  unknown_token: 'این توکن در این شبکه پیدا نشد. آدرس قرارداد و شبکه را بررسی کنید.',
  not_jetton: 'این آدرس یک جتون (توکن TON) نیست.',
  blacklisted: 'STON.fi این توکن را در لیست سیاه گذاشته است.',
  fake: 'STON.fi این توکن را جعلی علامت زده است.',
  honeypot: 'STON.fi می‌گوید فروش این توکن ممکن نیست (Honeypot).',
  deprecated: 'این توکن یا استخر در STON.fi منسوخ شده است.',
  no_pool: 'استخری در DEX برای این توکن پیدا نشد. آدرس استخر را وارد کنید یا راه «نه، قیمت را خودم می‌گذارم» را انتخاب کنید.',
  pool_mismatch: 'این آدرس استخر مال این توکن نیست.',
  already_listed: 'این توکن از قبل در صرافی لیست است.',
  already_applied: 'برای این توکن یک درخواست باز وجود دارد.',
  lookup_failed: 'الان بررسی توکن ممکن نشد. چند دقیقه بعد دوباره امتحان کنید.',
  taxable: 'این توکن هنگام خرید یا فروش مالیات (Tax) کم می‌کند.',
  suspicious: 'STON.fi این توکن را مشکوک علامت زده است.',
  low_liquidity: 'نقدینگی استخر DEX کم است (زیر ۱٬۰۰۰ دلار)؛ قیمت DEX ممکن است تند حرکت کند.',
  no_liquidity: 'استخر DEX هنوز نقدینگی ندارد.',
  community: 'توکن جامعه است و STON.fi آن را تأیید نکرده است.',
  low_dex_liquidity: 'نقدینگی استخر DEX کمتر از حداقلی است که Sepex برای دنبال کردن قیمت DEX می‌خواهد. راه «نه، قیمت را خودم می‌گذارم» را انتخاب کنید.',
  no_initial_price: 'قیمت شروع را بنویسید (چند واحد از ارز جفت برای هر ۱ توکن).',
  price_far_from_dex: 'قیمت شروع شما از قیمت فعلی DEX خیلی فاصله دارد. آن را نزدیک قیمت DEX بگذارید.',
  high_tax: 'مالیات خرید یا فروش این توکن بیشتر از حدی است که Sepex قبول می‌کند.',
  cannot_sell: 'قرارداد این توکن نمی‌گذارد همهٔ موجودی فروخته شود.',
  mintable: 'مالک قرارداد هنوز می‌تواند توکن نو بسازد.',
  blacklist_function: 'قرارداد می‌تواند والت‌ها را مسدود کند (لیست سیاه).',
  pausable: 'قرارداد می‌تواند انتقال توکن را متوقف کند.',
  not_open_source: 'کد قرارداد عمومی (verify) نیست.',
  proxy_contract: 'قرارداد قابل تغییر (proxy) است.',
  owner_can_change_balance: 'مالک قرارداد می‌تواند موجودی والت‌ها را تغییر دهد.',
  security_unavailable: 'بررسی امنیتی GoPlus الان جواب نداد. ادمین آن را دستی بررسی می‌کند.',
  symbol_taken: 'توکن دیگری با همین نماد در Sepex لیست است. این توکن هنگام تأیید کد دیگری می‌گیرد و به آن توکن کاری ندارد.',
};

const EN: Record<CheckCode, string> = {
  invalid_address: 'Not a valid token contract address.',
  unknown_token: 'This token was not found on this network. Check the contract address and the network.',
  not_jetton: 'This address is not a jetton (TON token).',
  blacklisted: 'STON.fi has blacklisted this token.',
  fake: 'STON.fi marks this token as fake.',
  honeypot: 'STON.fi says this token cannot be sold (honeypot).',
  deprecated: 'This token or pool is deprecated on STON.fi.',
  no_pool: 'No DEX pool found for this token. Enter the pool address, or choose “No, I set the price”.',
  pool_mismatch: 'This pool does not belong to this token.',
  already_listed: 'This token is already listed on the exchange.',
  already_applied: 'This token already has an open application.',
  lookup_failed: 'Could not check the token right now. Try again in a few minutes.',
  taxable: 'This token takes a tax on buys or sells.',
  suspicious: 'STON.fi marks this token as suspicious.',
  low_liquidity: 'The DEX pool has little liquidity (under $1,000); its price can move fast.',
  no_liquidity: 'The DEX pool has no liquidity yet.',
  community: 'Community token, not verified by STON.fi.',
  low_dex_liquidity: 'The DEX pool has less liquidity than Sepex needs to follow its price. Choose “No, I set the price”.',
  no_initial_price: 'Enter the start price (units of the pair coin for 1 token).',
  price_far_from_dex: 'Your start price is too far from the current DEX price. Set it close to the DEX price.',
  high_tax: 'The buy or sell tax of this token is above what Sepex accepts.',
  cannot_sell: 'The token contract does not let holders sell all of their balance.',
  mintable: 'The contract owner can still mint new tokens.',
  blacklist_function: 'The contract can block wallets (blacklist).',
  pausable: 'The contract can pause transfers.',
  not_open_source: 'The contract source is not verified.',
  proxy_contract: 'The contract can be upgraded (proxy).',
  owner_can_change_balance: 'The contract owner can change wallet balances.',
  security_unavailable: 'The GoPlus security check did not answer. The admin checks it by hand.',
  symbol_taken: 'Another token with this symbol is already listed on Sepex. This token gets another code at approval and does not touch that one.',
};

/** `_fa` is still passed by the admin panel; the text follows the page language. */
export const checkText = (code: string, _fa?: boolean) => (code in EN ? tr(FA[code as CheckCode], EN[code as CheckCode]) : code);

export interface CheckResult {
  ok: boolean;
  chain?: 'TON' | 'BSC';
  mode?: 'dex' | 'sepex';
  suggestedMode?: 'dex' | 'sepex';
  minDexLiquidityUsd?: number;
  dexPriceUsd?: number | null;
  initialPrice?: string | null;
  quote?: string | null;
  taxBps?: { buy: number; sell: number } | null;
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
