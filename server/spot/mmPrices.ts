/**
 * Reference prices for the market-maker bot, from outside the exchange.
 *
 * price(base/quote) = USD price of base / USD price of quote, both from STON.fi (the DEX where PAISA
 * trades). The native coin (TON / GRAM) falls back to CoinGecko, a jetton STON.fi has no USD price for
 * falls back to its STON.fi pool price in TON x TON/USD, and USDT/USDC fall back to 1.
 * Returned as quote smallest-units per 1 whole base token (the engine's price unit).
 */
const STONFI = 'https://api.ston.fi/v1';
export const TON_NATIVE = 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c';
const STABLES = new Set(['USDT', 'USDC']);
const CACHE_MS = 20_000;

export interface PriceAsset {
  code: string;
  decimals: number;
  contract_address: string | null;
}

async function getJson(url: string, timeoutMs = 8000): Promise<unknown> {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
  return r.json();
}

const isNative = (a: PriceAsset) =>
  a.code === 'TON' || a.code === 'GRAM' || !a.contract_address?.trim() || a.contract_address.trim() === TON_NATIVE;

const cache = new Map<string, { at: number; usd: number }>();

async function stonfiUsd(address: string): Promise<number | null> {
  const d = (await getJson(`${STONFI}/assets/${encodeURIComponent(address)}`)) as {
    asset?: { dex_usd_price?: string; dex_price_usd?: string };
  };
  const p = Number(d.asset?.dex_usd_price || d.asset?.dex_price_usd || 0);
  return Number.isFinite(p) && p > 0 ? p : null;
}

async function tonUsd(): Promise<number> {
  const s = await stonfiUsd(TON_NATIVE).catch(() => null);
  if (s) return s;
  const cg = (await getJson('https://api.coingecko.com/api/v3/simple/price?ids=the-open-network&vs_currencies=usd')) as Record<
    string,
    { usd?: number }
  >;
  const p = Number(cg['the-open-network']?.usd || 0);
  if (!(p > 0)) throw new Error('No TON/USD price from STON.fi or CoinGecko');
  return p;
}

/** USD price of one whole token. Throws when no source has one. */
export async function usdPrice(a: PriceAsset): Promise<number> {
  const key = isNative(a) ? 'native' : a.contract_address!.trim();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.usd;
  let usd: number | null = null;
  if (isNative(a)) {
    usd = await tonUsd();
  } else {
    usd = await stonfiUsd(key).catch(() => null);
    if (!usd) {
      const { spotPriceInTon } = await import('../swap/tonStonfi.ts');
      const inTon = await spotPriceInTon(key, a.decimals);
      if (inTon) usd = inTon * (await tonUsd());
    }
    if (!usd && STABLES.has(a.code)) usd = 1;
  }
  if (!usd || !Number.isFinite(usd) || usd <= 0) throw new Error(`No USD price for ${a.code}`);
  cache.set(key, { at: Date.now(), usd });
  return usd;
}

/** Decimal number -> integer smallest units, without float rounding surprises for normal prices. */
export function toUnits(value: number, decimals: number): bigint {
  if (!Number.isFinite(value) || value <= 0) return 0n;
  // 18 significant digits is more than any feed gives; toFixed caps at 100 fraction digits
  const s = value.toFixed(Math.min(decimals, 100));
  const [int, frac = ''] = s.split('.');
  return BigInt(int) * 10n ** BigInt(decimals) + BigInt((frac + '0'.repeat(decimals)).slice(0, decimals) || '0');
}

/** base/quote price from STON.fi, in 10^-priceDecimals quote per whole base (default: quote decimals). */
export async function stonfiPrice(base: PriceAsset, quote: PriceAsset, priceDecimals = quote.decimals): Promise<bigint> {
  const [b, q] = await Promise.all([usdPrice(base), usdPrice(quote)]);
  const p = toUnits(b / q, priceDecimals);
  if (p <= 0n) throw new Error('Reference price rounds to 0');
  return p;
}

export function clearPriceCache() {
  cache.clear();
}
