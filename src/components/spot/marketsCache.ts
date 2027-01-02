/**
 * The pair list of the last visit, so the Spot page and its chart can start before the server answers.
 * Prices are never kept: they stay empty until the real answer, a second or so later.
 */
import type { Market } from '../SpotView';

const KEY = 'sepex_spot_markets';
const MAX_AGE_MS = 7 * 86400_000;

export function savedMarkets(): Market[] {
  try {
    const d = JSON.parse(localStorage.getItem(KEY) || 'null') as { at: number; markets: Market[] } | null;
    return d && Array.isArray(d.markets) && Date.now() - d.at < MAX_AGE_MS ? d.markets : [];
  } catch {
    return [];
  }
}

export function saveMarkets(markets: Market[]) {
  try {
    const plain = markets.map((m) => ({ ...m, price: null, live: null, market24h: null, ticker: null }));
    localStorage.setItem(KEY, JSON.stringify({ at: Date.now(), markets: plain }));
  } catch {
    /* storage unavailable */
  }
}
