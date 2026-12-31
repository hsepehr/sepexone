import { useMemo } from 'react';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { plainNumber } from '../../lib/units';
import { chainLogo, guessLogo } from '../swap/tokens';
import { useSepexPrices } from './usdPrices';

const STABLES = new Set(['USDT', 'USD₮', 'USDC', 'DAI', 'USDE', 'FDUSD', 'BUSD']);
const norm = (s: string) => s.toUpperCase().replace('₮', 'T');

/** Logo and USD price for an asset code. Prices come from the exchange; the wallet scan only fills in what it does not know. */
export function useAssetMeta() {
  const { tonBalance, jettonBalances, listedTokens } = useAuthBridge();
  const sepex = useSepexPrices();
  return useMemo(() => {
    const logos = new Map<string, string>();
    const prices = new Map<string, number>();
    for (const t of listedTokens) {
      const k = norm(t.symbol);
      const logo =
        t.logoUrl ||
        (t.chain === 'TON' ? guessLogo('TON', t.contractAddress) : t.contractAddress ? guessLogo('EVM', t.contractAddress, t.chainId) : '');
      if (logo && !logos.has(k)) logos.set(k, logo);
    }
    for (const j of jettonBalances) {
      const k = norm(j.symbol);
      if (j.logoUrl) logos.set(k, j.logoUrl);
      if (j.usdPrice > 0) prices.set(k, j.usdPrice);
    }
    logos.set('GRAM', chainLogo('TON'));
    if (!logos.has('BNB')) logos.set('BNB', chainLogo(56));
    logos.set('TON', chainLogo('TON'));
    if (tonBalance?.usdPrice) {
      prices.set('GRAM', tonBalance.usdPrice);
      prices.set('TON', tonBalance.usdPrice);
    }
    return {
      logo: (code: string) => logos.get(norm(code)) || '',
      price: (code: string): number => {
        const k = norm(code);
        if (STABLES.has(k)) return 1;
        return sepex[code] || sepex[k] || prices.get(k) || 0;
      },
    };
  }, [tonBalance, jettonBalances, listedTokens, sepex]);
}

export function shortAddr(a: string, head = 6, tail = 6): string {
  if (!a) return '';
  return a.length <= head + tail + 1 ? a : `${a.slice(0, head)}…${a.slice(-tail)}`;
}

export function fmtUsd(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '$0.00';
  if (n < 0.00000001) return '<$0.00000001';
  // under a cent: the first digits that matter, e.g. $0.0034
  if (n < 0.01) return `$${plainNumber(n, 2)}`;
  return `$${n.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}
