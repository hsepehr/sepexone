/** TON tokens: what the server sends (server/tokens/tokens.ts), and the small helpers the list and the token page share. */
import { useEffect, useState } from 'react';
import type { SwapAsset } from '../components/swap/tokens';
import { tr } from '../i18n';
import { useAutoRefresh } from './autoRefresh';

export type RiskLevel = 'low' | 'medium' | 'high' | 'unknown';
export interface TokenPool {
  address: string;
  dex: string;
  quote: string;
  priceUsd: number | null;
  volume24h: number | null;
  liquidityUsd: number | null;
}
export interface TonToken {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  imageUrl: string;
  /** its Sepex Spot market, when it has one */
  spotMarket: string | null;
  /** GRAM, the coin of the network: no contract, so no holders, owner or risk */
  native: boolean;
  holders: number | null;
  verified: boolean | null;
  market:
    | (TokenPool & {
        priceGram: number | null;
        change: Record<'m5' | 'h1' | 'h6' | 'h24', number | null>;
        marketCap: number | null;
        fdv: number | null;
        supply?: number | null;
        buys24h: number | null;
        sells24h: number | null;
        createdAt: string | null;
      })
    | null;
  /** shown in the admin panel only */
  risk: { level: RiskLevel } | null;
}
export interface TonTokenPage extends TonToken {
  about: { fa: string; en: string };
  links: { website: string; telegram: string; twitter: string };
  facts: {
    totalSupply: number;
    mintable: boolean;
    admin: string | null;
    adminPct: number | null;
    top: Array<{ address: string; name: string | null; pct: number; kind: 'pool' | 'burned' | 'contract' | 'wallet' }>;
    top10Pct: number;
    lp: { wallets: number; contracts: number; burned: number } | null;
    codeHash?: string | null;
    /** where the name and picture are kept: null = on the chain itself */
    metadataUrl?: string | null;
    creator?: string | null;
  } | null;
  /** holders, one number a day, the oldest first */
  history: Array<{ day: string; holders: number }>;
  checkedAt: string | null;
  pools: TokenPool[];
}

export interface TokenTrade {
  id: string;
  buy: boolean;
  amount: number;
  price: number | null;
  usd: number | null;
  at: string;
  tx: string;
}

/** The look of the Spot page's cards. */
export const CARD = 'rounded-xl bg-[#0f1420]';

/** Loads an address now and every minute while the page is in use; the last answer stays when a later one fails. */
export function useTokens<T>(url: string): { data: T | null; failed: number | null } {
  const [state, setState] = useState<{ url: string; data: T | null; failed: number | null }>({ url, data: null, failed: null });
  const load = async () => {
    const r = await fetch(url).catch(() => null);
    const data = r?.ok ? ((await r.json().catch(() => null)) as T | null) : null;
    setState((s) => (data ? { url, data, failed: null } : { url, data: s.url === url ? s.data : null, failed: r?.status ?? 0 }));
  };
  useEffect(() => void load(), [url]); // eslint-disable-line react-hooks/exhaustive-deps
  useAutoRefresh(load, 60_000);
  return state.url === url ? state : { data: null, failed: null };
}

/* ---------- values ---------- */

/** All the digits of a small price, never 8.4e-7. */
export function priceText(n: number | null | undefined, sign = '$'): string {
  if (n === null || n === undefined || !(n > 0)) return '—';
  return sign + n.toLocaleString('en-US', n >= 1 ? { minimumFractionDigits: 2, maximumFractionDigits: n >= 1000 ? 2 : 4 } : { maximumSignificantDigits: 4, maximumFractionDigits: 20 });
}
export const priceDigits = (n: number | null) => (!n || n >= 1 ? 4 : Math.min(12, Math.ceil(-Math.log10(n)) + 3));
export const shortNumber = (n: number | null | undefined) =>
  n === null || n === undefined ? '—' : n.toLocaleString('en-US', n >= 1000 ? { notation: 'compact', maximumFractionDigits: 2 } : { maximumFractionDigits: 2 });
export const shortUsd = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `$${shortNumber(n)}`);
export const DEX: Record<string, string> = { stonfi: 'STON.fi', dedust: 'DeDust', tonco: 'TONCO' };
/** How long ago, in one short unit: 8d, 5mo, 2y. */
export function ageText(iso: string | null | undefined): string {
  if (!iso) return '—';
  const days = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 86_400_000));
  return days < 60 ? tr('{0} روز', '{0}d', days) : days < 730 ? tr('{0} ماه', '{0}mo', Math.floor(days / 30.44)) : tr('{0} سال', '{0}y', Math.floor(days / 365.25));
}
export const pctText = (n: number) => `${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}%`;
export const changeText = (n: number | null | undefined) =>
  n === null || n === undefined ? '—' : `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
export const changeColor = (n: number | null | undefined) => (!n ? 'text-slate-400' : n > 0 ? 'text-emerald-400' : 'text-rose-400');

export const riskName = (l: RiskLevel) =>
  l === 'high' ? tr('پرخطر', 'High risk') : l === 'medium' ? tr('احتیاط', 'Caution') : l === 'low' ? tr('کم‌خطر', 'Low risk') : tr('بررسی‌نشده', 'Not checked');
/* ---------- addresses of the pages ---------- */

export const tokenUrl = (address: string) => `/?section=tokens&token=${address}`;
/** ?token=EQ…: the token page this address stands for */
export function linkedToken(): string | null {
  const q = new URLSearchParams(window.location.search);
  const a = q.get('token') ?? '';
  return q.get('section') === 'tokens' && /^[\w-]{48}$/.test(a) ? a : null;
}

/** The token that Swap opens with, chosen on a token page. Read once. */
let wanted: SwapAsset | null = null;
export const wantSwap = (t: TonToken) => {
  wanted = { address: t.address, symbol: t.symbol, name: t.name, decimals: t.decimals, logoUrl: t.imageUrl };
};
export function takeWantedSwap(): SwapAsset | null {
  const t = wanted;
  wanted = null;
  return t;
}
