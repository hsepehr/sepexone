/** Opens the "Sepex ⇄ Futures" sheet from anywhere, also from a page outside Futures (App.tsx switches to Futures first). */
export type FuturesTransferDirection = 'to' | 'from';

const EVENT = 'sepex:futures-transfer';
/** Asked for before the Futures page (and its large SDK) was loaded. */
let waiting: FuturesTransferDirection | null = null;

export function openFuturesTransfer(direction: FuturesTransferDirection) {
  waiting = direction;
  window.dispatchEvent(new Event(EVENT));
}

export function takeFuturesTransfer(): FuturesTransferDirection | null {
  const d = waiting;
  waiting = null;
  return d;
}

export function onFuturesTransfer(listener: () => void): () => void {
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}
