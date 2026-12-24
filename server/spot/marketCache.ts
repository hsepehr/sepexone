/**
 * Public market data (markets, books, trades) kept in memory, so watching prices does not keep the database awake.
 *
 * The cache is emptied after every change made through this server: each market transaction (engine.ts) and each
 * admin / listing request (server.ts). The age limit is only a safety net for changes made elsewhere. It drops to a
 * few seconds while the market-maker bot is on, because the bot writes orders from another process.
 *
 * Only for display. Orders, previews and the house price always read the database.
 * More than one website instance would each have their own copy: see maxInstances in apphosting.yaml.
 */
const QUIET_MS = 60 * 60_000;
const BOT_MS = 5_000;
const MAX_KEYS = 500;

let version = 0;
let botOn = false;
const entries = new Map<string, { at: number; value: Promise<unknown> }>();

export const marketVersion = () => version;

/** Call after anything that can change a market, a pool, an order or a trade. */
export function marketsChanged() {
  version++;
  entries.clear();
}

export function setBotOn(on: boolean) {
  botOn = on;
}

export const displayMaxAge = () => (botOn ? BOT_MS : QUIET_MS);

/** The cached value of `key`, or load() (shared by everyone asking at the same time). Failures are not kept. */
export function cachedMarket<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = entries.get(key);
  if (hit && Date.now() - hit.at < displayMaxAge()) return hit.value as Promise<T>;
  if (entries.size >= MAX_KEYS) entries.clear();
  // a change while this loads empties the map, so a half-old answer is never kept
  const entry = { at: Date.now(), value: load() };
  entries.set(key, entry);
  entry.value.catch(() => {
    if (entries.get(key) === entry) entries.delete(key);
  });
  return entry.value;
}
