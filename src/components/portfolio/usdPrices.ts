import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { startAutoRefresh } from '../../lib/autoRefresh';

type Prices = Record<string, number>;
const REFRESH_MS = 60_000;

/* One copy for the whole page: many small parts ask for a token's price or logo at the same time. */
let sepex: Prices = {};
let stop: (() => void) | null = null;
const watchers = new Set<() => void>();

const loadSepex = () =>
  fetch('/api/spot/prices')
    .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
    .then((d: { prices?: Prices }) => {
      if (!d.prices) return;
      sepex = d.prices;
      watchers.forEach((f) => f());
    })
    .catch(() => {}); // the last known prices stay

function watch(f: () => void) {
  watchers.add(f);
  if (!stop) {
    void loadSepex();
    stop = startAutoRefresh(loadSepex, REFRESH_MS);
  }
  return () => {
    watchers.delete(f);
    if (!watchers.size) {
      stop?.();
      stop = null;
    }
  };
}

/** USD per whole token by asset code, as the exchange prices it (server/spot/displayPrices.ts). */
export const useSepexPrices = (): Prices => useSyncExternalStore(watch, () => sepex);

/** USD per whole token held in the user's own EVM wallet, by chain and contract (never by name, which anyone can copy). */
export function useEvmPrices(balances: Array<{ chainId: number; address: string; symbol: string; balance: string }>) {
  const [prices, setPrices] = useState<Record<string, number>>({});
  const wanted = useMemo(() => {
    const byChain = new Map<number, string[]>();
    for (const b of balances) {
      if (!(Number(String(b.balance).replace(/,/g, '')) > 0) || /^USD[TC]$/.test(b.symbol)) continue;
      byChain.set(b.chainId, [...(byChain.get(b.chainId) || []), b.address.toLowerCase()]);
    }
    return [...byChain].map(([chain, list]) => `chainId=${chain}&addresses=${list.sort().join(',')}`).sort().join('|');
  }, [balances]);

  useEffect(() => {
    if (!wanted) return;
    let cancelled = false;
    const load = () =>
      Promise.all(
        wanted.split('|').map((q) =>
          fetch(`/api/swap/evm/prices?${q}`)
            .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
            .then((d: { chainId: number; prices?: Record<string, number | null> }) => {
              if (cancelled || !d.prices) return;
              const got: Record<string, number> = {};
              // a missed answer (null) never replaces a price already known
              for (const [a, v] of Object.entries(d.prices)) if (v) got[`${d.chainId}:${a}`] = v;
              setPrices((p) => ({ ...p, ...got }));
            })
            .catch(() => {}),
        ),
      );
    void load();
    const end = startAutoRefresh(load, REFRESH_MS);
    return () => {
      cancelled = true;
      end();
    };
  }, [wanted]);

  return useCallback((chainId: number, address: string) => prices[`${chainId}:${address.toLowerCase()}`] || 0, [prices]);
}
