/** The market Futures opens with. Kept apart from the Futures page, which loads the large futures SDK. */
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
  window.dispatchEvent(new CustomEvent(EVENT, { detail: symbol }));
}

export function onFuturesMarketPicked(listener: (symbol: string) => void): () => void {
  const handler = (e: Event) => listener((e as CustomEvent<string>).detail);
  window.addEventListener(EVENT, handler);
  return () => window.removeEventListener(EVENT, handler);
}
