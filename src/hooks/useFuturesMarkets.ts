import { useSyncExternalStore } from 'react';
import { futuresPrices, watchFuturesPrices } from '../lib/futuresPrices';

/** Every futures market with live prices while it is on screen. */
export const useFuturesMarkets = () => useSyncExternalStore(watchFuturesPrices, futuresPrices);
