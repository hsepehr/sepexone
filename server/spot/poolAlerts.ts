// Alerts about a pool whose guard is set to 'warn': the pool trades on, and the admin hears about it on
// Telegram (at most once per market and kind per hour, per server instance). Nothing is written to the database.
import { telegramNotifier, type Notify } from '../payments/hotWallet.ts';

const last = new Map<string, number>();
const EVERY_MS = 60 * 60_000;
let notify: Notify | null = null;
let sink: ((market: string, kind: string, text: string) => void) | null = null;

/** Tests: capture alerts instead of sending them. */
export function setPoolAlertSink(f: ((market: string, kind: string, text: string) => void) | null) {
  sink = f;
  last.clear();
}

export function poolAlert(market: string, kind: string, text: string): void {
  if (sink) return sink(market, kind, text);
  const key = `${market}:${kind}`;
  const now = Date.now();
  if (now - (last.get(key) || 0) < EVERY_MS) return;
  last.set(key, now);
  notify ??= telegramNotifier();
  void notify(`Pool ${market}: ${text}`).catch(() => undefined);
}
