import { useCallback, useEffect, useRef, useState } from 'react';
import { useAutoRefresh } from '../lib/autoRefresh';
import { futuresMarkets, type FuturesMarket } from '../lib/futuresMarkets';

const REFRESH_MS = 10_000;

// kept between uses, so the list is there at once and then refreshed
let lastMarkets: FuturesMarket[] | null = null;

/** Every futures market with live prices, refreshed while it is on screen. */
export function useFuturesMarkets() {
  const [markets, setMarkets] = useState(lastMarkets);
  const [failed, setFailed] = useState(false);
  const gone = useRef(false);
  const load = useCallback(
    () =>
      futuresMarkets().then(
        (list) => {
          lastMarkets = list;
          if (gone.current) return;
          setMarkets(list);
          setFailed(false);
        },
        () => !gone.current && setFailed(true),
      ),
    [],
  );
  useEffect(() => {
    gone.current = false;
    void load();
    return () => {
      gone.current = true;
    };
  }, [load]);
  useAutoRefresh(load, REFRESH_MS);
  return { markets, failed };
}
