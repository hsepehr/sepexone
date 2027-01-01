import { useCallback, useEffect, useState } from 'react';
import { authedGet } from '../../firebase';

export interface FuturesAsset {
  code: string;
  decimals: number;
  /** the token's name in Futures */
  token: string;
  toFutures: boolean;
  fromFutures: boolean;
  minTo: string;
  minFrom: string;
  fee: string;
}
export interface FuturesArrival {
  id: string;
  asset: string;
  amount: string;
  status: string;
  at: string;
}
export interface FuturesInfo {
  /** Sepex's own account in Futures; null while it is not set up */
  accountId: string | null;
  assets: FuturesAsset[];
  recent: FuturesArrival[];
}

/** What can be moved between the Sepex balance and Futures. null while loading. */
export function useFuturesInfo(on: boolean) {
  const [info, setInfo] = useState<FuturesInfo | null>(null);
  const load = useCallback(async (): Promise<FuturesInfo | null> => {
    const r = await authedGet<FuturesInfo>('/api/futures/info').catch(() => null);
    if (!r?.ok) return null;
    setInfo(r.data);
    return r.data;
  }, []);
  useEffect(() => {
    if (on) void load();
  }, [on, load]);
  return { info, load };
}
