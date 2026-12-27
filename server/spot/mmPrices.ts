/**
 * Reference prices for the market-maker bot, from outside the exchange.
 *
 * price(base/quote) = USD price of base / USD price of quote, both from STON.fi (the DEX where PAISA
 * trades). The native coin (TON / GRAM) falls back to CoinGecko, a jetton STON.fi has no USD price for
 * uses the reserves of its STON.fi GRAM pool x GRAM/USD, and USDT/USDC fall back to 1.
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

export interface TonPrice {
  usd: number;
  /** price in GRAM, when it was read from the token's STON.fi GRAM pool */
  inGram: number | null;
}
const cache = new Map<string, TonPrice & { at: number }>();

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

/**
 * Price of one whole token in GRAM: the reserves of its deepest STON.fi pool against GRAM (the middle price, before
 * any swap fee). Only plain x*y=k pools, where the reserves are the price; null when there is none.
 */
async function readGramPool(address: string, decimals: number): Promise<number | null> {
  const d = (await getJson(`${STONFI}/pools/by_market/${encodeURIComponent(address)}/${TON_NATIVE}`)) as {
    pool_list?: Array<{
      token0_address?: string;
      token1_address?: string;
      reserve0?: string;
      reserve1?: string;
      deprecated?: boolean;
      tags?: string[];
    }>;
  };
  let best: { token: number; gram: number } | null = null;
  for (const p of d.pool_list || []) {
    if (p.deprecated || !p.tags?.includes('pool:type:constant_product')) continue;
    const gramFirst = p.token0_address === TON_NATIVE;
    if (!gramFirst && p.token1_address !== TON_NATIVE) continue;
    const gram = Number(gramFirst ? p.reserve0 : p.reserve1) / 1e9;
    const token = Number(gramFirst ? p.reserve1 : p.reserve0) / 10 ** decimals;
    if (gram > 0 && token > 0 && gram > (best?.gram ?? 0)) best = { token, gram };
  }
  return best ? best.gram / best.token : null;
}

/** A pool price this recent is kept when STON.fi misses an answer: the fallback is net of the pool fee, so switching
 *  to it and back would move the price by that fee for no reason. */
const POOL_KEEP_MS = 60_000;
const lastPool = new Map<string, { at: number; inGram: number }>();

async function gramPoolPrice(address: string, decimals: number): Promise<number | null> {
  try {
    const inGram = await readGramPool(address, decimals);
    if (inGram) lastPool.set(address, { at: Date.now(), inGram });
    else lastPool.delete(address);
    return inGram;
  } catch {
    const last = lastPool.get(address);
    return last && Date.now() - last.at < POOL_KEEP_MS ? last.inGram : null;
  }
}

/** USD price of one whole token. Throws when no source has one. */
export async function usdPrice(a: PriceAsset): Promise<number> {
  return (await tonPrice(a)).usd;
}

/** Same, with the price in GRAM next to it when the token is priced from its GRAM pool. */
export async function tonPrice(a: PriceAsset): Promise<TonPrice> {
  const key = isNative(a) ? 'native' : a.contract_address!.trim();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit;
  let usd: number | null = null;
  let inGram: number | null = null;
  if (isNative(a)) {
    usd = await tonUsd();
  } else {
    usd = await stonfiUsd(key).catch(() => null);
    if (!usd) {
      inGram = await gramPoolPrice(key, a.decimals);
      if (!inGram) {
        const { spotPriceInTon } = await import('../swap/tonStonfi.ts');
        inGram = await spotPriceInTon(key, a.decimals);
      }
      if (inGram) usd = inGram * (await tonUsd());
    }
    if (!usd && STABLES.has(a.code)) usd = 1;
  }
  if (!usd || !Number.isFinite(usd) || usd <= 0) throw new Error(`No USD price for ${a.code}`);
  const price = { usd, inGram };
  cache.set(key, { ...price, at: Date.now() });
  return price;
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

export function clearPriceCache(keepPools = false) {
  cache.clear();
  if (!keepPools) lastPool.clear();
}
