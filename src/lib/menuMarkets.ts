/** The Spot pairs and TON tokens in the Trade menu: one shared copy each, read only while the menu is open, and kept for the next time. */
import type { Market } from '../components/SpotView';
import { startAutoRefresh } from './autoRefresh';
import type { TonToken } from './tonTokens';

export interface ListState<T> {
  /** null until the first answer */
  markets: T[] | null;
  failed: boolean;
}

function serverList<T>(url: string, field: string, everyMs: number) {
  let state: ListState<T> = { markets: null, failed: false };
  let stop: (() => void) | null = null;
  let at = 0;
  const watchers = new Set<() => void>();
  const load = async () => {
    at = Date.now();
    try {
      const r = await fetch(url);
      const list = r.ok ? ((await r.json()) as Record<string, T[]>)[field] : null;
      if (!Array.isArray(list)) throw new Error(String(r.status));
      state = { markets: list, failed: false };
    } catch {
      at = 0; // opening the menu again asks again
      state = { ...state, failed: true };
    }
    watchers.forEach((f) => f());
  };
  return {
    get: () => state,
    watch(f: () => void) {
      watchers.add(f);
      if (!stop) {
        if (Date.now() - at >= everyMs) void load();
        stop = startAutoRefresh(load, everyMs);
      }
      return () => {
        watchers.delete(f);
        if (watchers.size) return;
        stop?.();
        stop = null;
      };
    },
  };
}

export const spotList = serverList<Market>('/api/spot/markets', 'markets', 10_000);
export const tokenList = serverList<TonToken>('/api/tokens', 'tokens', 60_000);

/* ---------- a Spot pair chosen in the menu ---------- */

const EVENT = 'sepex:spot-market';
let picked = '';

/** A Spot page that is open switches to the pair, one that opens next starts with it. */
export function pickSpotMarket(symbol: string) {
  picked = symbol;
  window.dispatchEvent(new CustomEvent(EVENT, { detail: symbol }));
}
export const pickedSpotMarket = () => picked;
export function onSpotMarketPicked(listener: (symbol: string) => void): () => void {
  picked = ''; // the page that listens has started with it
  const handler = (e: Event) => {
    picked = '';
    listener((e as CustomEvent<string>).detail);
  };
  window.addEventListener(EVENT, handler);
  return () => window.removeEventListener(EVENT, handler);
}
