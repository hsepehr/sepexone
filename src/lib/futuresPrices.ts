import { futuresMarkets, withMarks, type FuturesMarket } from './futuresMarkets';

/**
 * Live futures prices for the whole app, read by the browser straight from Orderly: our own server is not involved.
 * The list (names, 24h open, volume) comes over HTTP; the prices are pushed once a second over one shared public stream.
 * Everything stops while the tab is hidden or nobody is listening.
 */
// Orderly wants an account id in the address; this is the shared one its own SDK uses for public data
const STREAM = 'wss://ws-evm.orderly.org/ws/stream/OqdphuyCtYWxwzhxyLLjOWNdFP7sQt8RPWzmb5xY';
const CHECK_MS = 5_000;
/** the stream sends every second, so this much silence means that it is dead */
const SILENT_MS = 10_000;
const LIST_MS = 60_000;
/** how often the list is read while the stream can't be reached */
const LIST_WITHOUT_STREAM_MS = 10_000;

export interface FuturesPrices {
  /** most traded first; null until the first answer. Kept between uses, so the list is there at once. */
  markets: FuturesMarket[] | null;
  failed: boolean;
}

let state: FuturesPrices = { markets: null, failed: false };
const listeners = new Set<() => void>();
let socket: WebSocket | null = null;
let heardAt = 0;
let listAt = 0;
let loading = false;
let marks = new Map<string, number>();
let timer: ReturnType<typeof setInterval> | undefined;

function set(next: FuturesPrices) {
  if (next.markets === state.markets && next.failed === state.failed) return;
  state = next;
  listeners.forEach((l) => l());
}

async function loadList() {
  if (loading) return;
  loading = true;
  listAt = Date.now();
  try {
    const list = await futuresMarkets();
    set({ markets: socket ? withMarks(list, marks) : list, failed: false });
  } catch {
    set({ ...state, failed: true });
  } finally {
    loading = false;
  }
}

function disconnect() {
  const old = socket;
  socket = null;
  marks = new Map(); // never mix old prices into a newer list
  if (!old) return;
  old.onopen = old.onmessage = old.onclose = null;
  old.close();
}

function connect() {
  const ws = new WebSocket(STREAM);
  socket = ws;
  heardAt = Date.now();
  ws.onopen = () => ws.send(JSON.stringify({ id: 'markprices', event: 'subscribe', topic: 'markprices' }));
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data)) as { event?: string; topic?: string; data?: { symbol: string; price: number }[] };
    if (m.event === 'ping') ws.send(JSON.stringify({ event: 'pong', ts: Date.now() }));
    if (m.topic !== 'markprices' || !m.data) return;
    heardAt = Date.now();
    for (const r of m.data) marks.set(r.symbol, r.price);
    if (state.markets) set({ ...state, markets: withMarks(state.markets, marks) });
  };
  ws.onclose = disconnect; // the next check connects again
}

function check() {
  if (document.visibilityState !== 'visible') return disconnect();
  const now = Date.now();
  if (socket && now - heardAt > SILENT_MS) disconnect();
  if (!socket) connect();
  if (now - listAt >= (marks.size ? LIST_MS : LIST_WITHOUT_STREAM_MS)) void loadList();
}

export const futuresPrices = () => state;

/** Keeps the prices live until the returned function is called. */
export function watchFuturesPrices(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    timer = setInterval(check, CHECK_MS);
    document.addEventListener('visibilitychange', check);
    check();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    clearInterval(timer);
    document.removeEventListener('visibilitychange', check);
    disconnect();
  };
}
