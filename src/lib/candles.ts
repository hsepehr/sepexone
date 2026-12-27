/**
 * Candle math shared by the browser chart (components/spot/chartData.ts) and the server's 24 h figures
 * (server/spot/oracle.ts), so both always draw the same market.
 *
 * A TON jetton trades against GRAM in its STON.fi pool, so its price in GRAM changes only when someone trades,
 * while its USD price also moves with GRAM. Its history is therefore kept in GRAM and turned into USD with
 * GRAM's own candles. A USD history of a token that last traded weeks ago would stay frozen at the GRAM price of
 * that day.
 */

export interface Candle {
  /** bucket start, unix seconds */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** volume in the base token */
  v?: number;
}

/** One side of a pair: its candles in USD or in GRAM. candles null = the unit itself (a stablecoin, or GRAM). */
export interface Leg {
  unit: 'usd' | 'gram';
  candles: Candle[] | null;
  /** DEX tokens: the last bucket with a real trade */
  lastTrade?: number;
}

/**
 * A continuous series: buckets with no trades get a flat candle at the previous close, up to `until`
 * (a DEX token that trades a few times a day would otherwise draw a handful of huge, far-apart bars).
 * Keeps at most `max` most recent buckets.
 */
export function fillGaps(c: Candle[], sec: number, until: number, max = Infinity): Candle[] {
  if (!c.length) return c;
  const sorted = [...c].sort((x, y) => x.t - y.t);
  const end = Math.max(Math.floor(until / sec) * sec, sorted[sorted.length - 1].t);
  const first = Math.max(sorted[0].t, end - (max - 1) * sec);
  const byT = new Map(sorted.map((x) => [x.t, x]));
  let prev = [...sorted].reverse().find((x) => x.t < first) ?? null;
  const out: Candle[] = [];
  for (let t = first; t <= end; t += sec) {
    const hit = byT.get(t);
    if (hit) {
      out.push({ ...hit });
      prev = hit;
    } else if (prev) {
      out.push({ t, o: prev.c, h: prev.c, l: prev.c, c: prev.c });
    }
  }
  return out;
}

/** Joins two series bucket by bucket; buckets missing on either side are left out. */
function join(a: Candle[], b: Candle[], f: (x: Candle, y: Candle) => Candle): Candle[] {
  const byT = new Map(b.map((c) => [c.t, c]));
  const out: Candle[] = [];
  for (const x of a) {
    const y = byT.get(x.t);
    if (y) out.push(f(x, y));
  }
  return out;
}

const candle = (x: Candle, o: number, c: number, others: number[]): Candle => ({
  ...x,
  o,
  c,
  h: Math.max(o, c, ...others),
  l: Math.min(o, c, ...others),
});

/** base/quote candles from two series in the same unit. */
export function divideCandles(base: Candle[], quote: Candle[] | null): Candle[] {
  if (!quote) return base;
  return join(base, quote, (b, q) => candle(b, b.o / q.o, b.c / q.c, [b.h / q.c, b.l / q.c]));
}

/** USD candles of a token from its GRAM candles and GRAM's USD candles. */
export function multiplyCandles(inGram: Candle[], gramUsd: Candle[]): Candle[] {
  return join(inGram, gramUsd, (b, g) => candle(b, b.o * g.o, b.c * g.c, [b.h * g.c, b.l * g.c, b.c * g.h, b.c * g.l]));
}

const invert = (q: Candle[]): Candle[] => q.map((x) => ({ t: x.t, o: 1 / x.o, c: 1 / x.c, h: 1 / x.l, l: 1 / x.h }));

/** Candles of base/quote. gramUsd is asked for only when the two sides are in different units. */
export async function pairCandles(base: Leg, quote: Leg, gramUsd: () => Promise<Candle[]>): Promise<Candle[]> {
  let b = base.candles;
  let q = quote.candles;
  if (base.unit !== quote.unit) {
    const g = await gramUsd();
    if (base.unit === 'gram') b = b ? multiplyCandles(b, g) : g;
    else q = q ? multiplyCandles(q, g) : g;
  }
  if (b) return divideCandles(b, q);
  return q ? invert(q) : [];
}

/** Further than this from the pool price, a trade has probably happened that the history does not have yet. */
const MAX_SETTLE = 0.1;

/**
 * A trade is recorded at its average price, but it leaves the pool at another one, and that is the price until the
 * next trade. So the candles since a token's last trade are moved to the pool's price now (`live`).
 * With any other pair, or a move too big for that, the candles are returned unchanged.
 */
export function settleSinceLastTrade(candles: Candle[], base: Leg, quote: Leg, live: number): Candle[] {
  const traded = [base, quote].filter((l) => l.lastTrade !== undefined);
  // a token kept in USD has other markets that move it between these trades
  if (traded.some((l) => l.unit !== 'gram')) return candles;
  const last = candles[candles.length - 1];
  if (traded.length !== 1 || !last || !(live > 0)) return candles;
  const k = live / last.c;
  if (Math.abs(k - 1) > MAX_SETTLE) return candles;
  const from = traded[0].lastTrade!;
  return candles.map((x) => {
    if (x.t < from) return x;
    if (x.t > from) return { ...x, o: x.o * k, h: x.h * k, l: x.l * k, c: x.c * k };
    const c = x.c * k;
    return { ...x, c, h: Math.max(x.h, c), l: Math.min(x.l, c) };
  });
}

/** Moves the candle of the bucket `now` is in to the live price, opening it when it is not there yet. */
export function withLivePrice(candles: Candle[], live: number, sec: number, now = Date.now() / 1000): Candle[] {
  const t = Math.floor(now / sec) * sec;
  const last = candles[candles.length - 1];
  if (!(live > 0) || (last && last.t > t)) return candles;
  if (last?.t === t) return [...candles.slice(0, -1), { ...last, c: live, h: Math.max(last.h, live), l: Math.min(last.l, live) }];
  const o = last?.c ?? live;
  return [...candles, { t, o, h: Math.max(o, live), l: Math.min(o, live), c: live, v: 0 }];
}

/* ---------------------------------------------------------------------------------------- */
/* which GeckoTerminal pool holds a token's history                                          */
/* ---------------------------------------------------------------------------------------- */

/** GRAM itself, and STON.fi's wrapped GRAM (pTON v1 and v2). */
const GRAM_ADDRESSES = new Set([
  'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c',
  'EQCM3B12QK1e4yZSf8GtBRT0aLMNyEsBc_DhVfRRtOEffLez',
  'EQBnGWMCf3-FZZq1W4IWcWiGAc3PHuZ0_H-7sad2oY00o83S',
]);

export interface GeckoPools {
  data?: Array<{
    attributes?: { address?: string; reserve_in_usd?: string };
    relationships?: Partial<Record<'dex' | 'base_token' | 'quote_token', { data?: { id?: string } }>>;
  }>;
}

/**
 * The pool to draw a token from: on TON its biggest STON.fi pool against GRAM (then any STON.fi pool), elsewhere the
 * first, most active one. inGram: the pool's other token is GRAM, so its candles can be read in GRAM.
 */
export function pickGeckoPool(d: GeckoPools, network: 'ton' | 'bsc'): { address: string; inGram: boolean } | null {
  const pools = (d.data || []).filter((p) => p.attributes?.address);
  type Pool = (typeof pools)[number];
  const isGram = (id?: string) => GRAM_ADDRESSES.has((id || '').replace(/^ton_/, ''));
  const inGram = (p: Pool) =>
    network === 'ton' && (isGram(p.relationships?.base_token?.data?.id) || isGram(p.relationships?.quote_token?.data?.id));
  const stonfi = network === 'ton' ? pools.filter((p) => /^stonfi/.test(p.relationships?.dex?.data?.id || '')) : [];
  const usd = (p: Pool) => Number(p.attributes?.reserve_in_usd) || 0;
  const best = stonfi.filter(inGram).sort((x, y) => usd(y) - usd(x))[0] ?? stonfi[0] ?? pools[0];
  return best ? { address: best.attributes!.address!, inGram: inGram(best) } : null;
}
