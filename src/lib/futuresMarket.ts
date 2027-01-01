import { useSyncExternalStore } from 'react';
import { PATHS } from '../components/futures/futuresPaths';

/** Which view and market Futures shows. Kept apart from the Futures page, which loads the large futures SDK. */
const KEY = 'sepex_futures_symbol';
const EVENT = 'sepex:futures-market';
let current: string | null = null; // when storage is unavailable

export function readFuturesMarket(): string {
  try {
    return localStorage.getItem(KEY) || current || 'PERP_BTC_USDC';
  } catch {
    return current || 'PERP_BTC_USDC';
  }
}

export function saveFuturesMarket(symbol: string) {
  current = symbol;
  try {
    localStorage.setItem(KEY, symbol);
  } catch {
    /* storage unavailable */
  }
}

/** Picks a market from outside Futures: a Futures page that is open switches to it, one that opens later starts with it. */
export function pickFuturesMarket(symbol: string) {
  saveFuturesMarket(symbol);
  setFuturesPath(PATHS.trade);
  window.dispatchEvent(new CustomEvent(EVENT, { detail: symbol }));
}

export function onFuturesMarketPicked(listener: (symbol: string) => void): () => void {
  const handler = (e: Event) => listener((e as CustomEvent<string>).detail);
  window.addEventListener(EVENT, handler);
  return () => window.removeEventListener(EVENT, handler);
}

let path: string = PATHS.trade;
const pathListeners = new Set<() => void>();

/** Chooses the view inside Futures (see PATHS): the site's menu and the page itself both do this. */
export function setFuturesPath(next: string) {
  path = next;
  pathListeners.forEach((l) => l());
}

export function useFuturesPath(): string {
  return useSyncExternalStore(
    (l) => {
      pathListeners.add(l);
      return () => pathListeners.delete(l);
    },
    () => path,
  );
}
