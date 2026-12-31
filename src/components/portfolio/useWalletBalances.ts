import { useEffect, useState } from 'react';
import { authedGet } from '../../firebase';

/** What the user's own wallet holds of each token that can be deposited (ledger units): null while loading, empty when the chain did not answer. */
export function useWalletBalances(network: 'TON' | 'BSC', address: string, on: boolean): Record<string, bigint> | null {
  const [got, setGot] = useState<{ key: string; balances: Record<string, bigint> } | null>(null);
  const key = `${network}:${address}`;
  useEffect(() => {
    setGot(null); // an old balance must not decide what may be sent
    if (!on || !address) return;
    let live = true;
    authedGet<{ balances?: Record<string, string> }>(`/api/deposit/wallet-balances?${new URLSearchParams({ network, address })}`)
      .then((r) => {
        if (!live) return;
        setGot({ key, balances: Object.fromEntries(Object.entries((r.ok && r.data.balances) || {}).map(([c, v]) => [c, BigInt(v)])) });
      })
      .catch(() => live && setGot({ key, balances: {} }));
    return () => {
      live = false;
    };
  }, [network, address, on, key]);
  return got?.key === key ? got.balances : null;
}

/** Native coins pay the network fee of their own transfer, so MAX leaves a little behind (in whole coins × 10⁻⁴). */
const KEEP_FOR_FEE: Record<string, bigint> = { GRAM: 500n, TON: 500n, BNB: 5n };
export function maxDeposit(code: string, balance: bigint, decimals: number): bigint {
  const keep = ((KEEP_FOR_FEE[code] ?? 0n) * 10n ** BigInt(decimals)) / 10_000n;
  return balance > keep ? balance - keep : 0n;
}
