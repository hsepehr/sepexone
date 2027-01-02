/** Shared pieces of the admin console. Texts are written as L(English, Persian). */
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { authedGet } from '../../firebase';
import { formatUnits } from '../../lib/units';
import { Btn, cx, Num, useL } from '../../p2p/ui';

export type Section =
  | 'overview' | 'treasury' | 'transactions' | 'withdrawals' | 'kyc' | 'listings' | 'users' | 'messages'
  | 'wallets' | 'markets' | 'staking' | 'projects' | 'transfers' | 'swap' | 'cards' | 'points' | 'gifts' | 'charity' | 'tokens';

export interface Party {
  uid: string;
  accountNo: string | null;
  name: string | null;
  system?: boolean;
}
export type Owner = { user: string } | { system: string };
export type Kind = 'all' | 'transfer' | 'deposit' | 'withdrawal' | 'project' | 'return' | 'trade' | 'p2p' | 'gift';
export interface TxFilter {
  kind: Kind;
  user?: string;
  asset?: string;
  status?: string;
  project?: string;
}

export interface ConsoleNav {
  go: (s: Section) => void;
  /** balances and statement of one account */
  openAccount: (o: Owner) => void;
  /** the transaction list, already filtered */
  openTransactions: (f: TxFilter) => void;
  search: (q: string) => void;
  /** security and profile of one user */
  manageUser: (user: string) => void;
}
const NavCtx = createContext<ConsoleNav | null>(null);
export const NavProvider = NavCtx.Provider;
/** null outside the console */
export const useConsole = () => useContext(NavCtx);

/* ------------------------------------------------------------------ */
/* loading                                                              */
/* ------------------------------------------------------------------ */

/** Loads once per address. `reload(true)` also skips the server's one-minute memory. */
export function useLoad<T>(url: string | null) {
  const [state, setState] = useState<{ url: string | null; data: T | null; error: string; busy: boolean }>({ url: null, data: null, error: '', busy: false });
  const latest = useRef(0);
  const load = useCallback(
    async (fresh = false) => {
      if (!url) return;
      const n = ++latest.current;
      setState((s) => ({ ...s, busy: true, error: '' }));
      const r = await authedGet<T>(fresh ? `${url}${url.includes('?') ? '&' : '?'}fresh=1` : url).catch((e: Error) => ({ ok: false as const, data: { error: e.message } }));
      // a slower, older answer must not replace a newer one
      if (n !== latest.current) return;
      setState((s) => (r.ok ? { url, data: r.data as T, error: '', busy: false } : { url, data: s.url === url ? s.data : null, error: r.data.error || 'Could not load', busy: false }));
    },
    [url],
  );
  useEffect(() => {
    void load();
    return () => void latest.current++;
  }, [load]);
  return { data: state.data, error: state.error, busy: state.busy, reload: load };
}

export const query = (path: string, params: Record<string, string | number | undefined>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
  const s = q.toString();
  return s ? `${path}?${s}` : path;
};

/* ------------------------------------------------------------------ */
/* pages                                                                */
/* ------------------------------------------------------------------ */

export function PagerButtons({ page, onPrev, onNext, busy, label }: { page: number; onPrev?: () => void; onNext?: () => void; busy?: boolean; label?: React.ReactNode }) {
  const { L } = useL();
  if (!onPrev && !onNext) return null;
  const b = 'inline-flex items-center gap-1 rounded-lg border border-[#1c2742] px-3 py-1.5 text-xs text-slate-300 enabled:hover:text-white enabled:cursor-pointer disabled:opacity-40';
  return (
    <div className="flex items-center justify-between gap-3 px-3 py-2.5 text-xs text-slate-400">
      <button type="button" disabled={!onPrev || busy} onClick={onPrev} className={b}>
        <ChevronLeft className="h-3.5 w-3.5 rtl:rotate-180" />
        {L('Previous', 'قبلی')}
      </button>
      <span>{label ?? L(`Page ${page + 1}`, `صفحه ${page + 1}`)}</span>
      <button type="button" disabled={!onNext || busy} onClick={onNext} className={b}>
        {L('Next', 'بعدی')}
        <ChevronRight className="h-3.5 w-3.5 rtl:rotate-180" />
      </button>
    </div>
  );
}

/** Pages for a list that is already in the browser. */
export function usePager<T>(rows: T[], size = 10): { rows: T[]; pager: React.ReactNode } {
  const [page, setPage] = useState(0);
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const at = Math.min(page, pages - 1);
  return {
    rows: rows.slice(at * size, (at + 1) * size),
    pager:
      pages > 1 ? (
        <PagerButtons
          page={at}
          onPrev={at > 0 ? () => setPage(at - 1) : undefined}
          onNext={at < pages - 1 ? () => setPage(at + 1) : undefined}
          label={<Num>{`${at * size + 1}-${Math.min(rows.length, (at + 1) * size)} / ${rows.length}`}</Num>}
        />
      ) : null,
  };
}

/* ------------------------------------------------------------------ */
/* values                                                               */
/* ------------------------------------------------------------------ */

export const usdValue = (units: string | null | undefined, decimals: number, usd: number | null | undefined) =>
  units == null || usd == null ? null : (Number(units) / 10 ** decimals) * usd;
export const fmtUsd = (v: number | null) =>
  v === null ? '—' : `${v <= -0.005 ? '-' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function Amount({ units, decimals, asset, max = 4, className }: { units: string; decimals: number; asset?: string; max?: number; className?: string }) {
  const shown = formatUnits(units, decimals, max);
  // never show a small amount as zero
  const text = /^-?0$/.test(shown) && BigInt(units) !== 0n ? formatUnits(units, decimals) : shown;
  return (
    <Num className={cx('whitespace-nowrap', className)}>
      {text}
      {asset ? ` ${asset}` : ''}
    </Num>
  );
}

export const shortTime = (iso: string, fa: boolean) => new Date(iso).toLocaleString(fa ? 'fa-IR' : 'en-GB', { dateStyle: 'short', timeStyle: 'short' });
export const short = (s: string, a = 6, b = 4) => (s.length > a + b + 1 ? `${s.slice(0, a)}…${s.slice(-b)}` : s);

/** What an account of the exchange itself is for. */
export function systemName(id: string, L: (en: string, fa: string) => string): string {
  const names: Record<string, string> = {
    fees: L('Fees earned', 'کارمزدهای صرافی'),
    staking_rewards_pool: L('Staking rewards pool', 'صندوق سود استیکینگ'),
    staking_reserved: L('Staking rewards set aside', 'سود رزروشده استیکینگ'),
    charity: L('Charity funds', 'صندوق‌های خیریه'),
    market_maker: L('Market maker bot', 'ربات بازارساز'),
    deposits: L('Deposits from the blockchain', 'واریز از بلاکچین'),
    withdrawals: L('Withdrawals to the blockchain', 'برداشت به بلاکچین'),
    genesis: L('Opening balance', 'موجودی آغازین'),
    asset_migration: L('Token rename (TON to GRAM)', 'تغییر نام توکن (TON به GRAM)'),
  };
  if (names[id]) return names[id];
  if (id.startsWith('amm:')) return `${L('Pool', 'استخر')} ${id.slice(4)}`;
  if (id.startsWith('pl:')) return `${L('Project liquidity', 'نقدینگی پروژه')} ${id.slice(3)}`;
  return id;
}

export const lockReason = (r: string, L: (en: string, fa: string) => string) =>
  ({
    staked: L('staking', 'استیکینگ'),
    spot: L('open Spot orders', 'سفارش‌های باز اسپات'),
    withdrawal: L('withdrawals', 'برداشت‌ها'),
    gift: L('Leema Gift', 'لیما گیفت'),
    p2p_ad: L('P2P ads', 'آگهی‌های P2P'),
    p2p_order: L('P2P escrow', 'امانت P2P'),
    partner_claim: L('held for a new user', 'نگه‌داشته برای کاربر جدید'),
    virtual_card: L('virtual card orders', 'سفارش‌های کارت مجازی'),
    partner_return: L('returns to a project', 'برگشت به پروژه'),
  })[r] ?? r;

/** A user (or the exchange) as a link to its balances. */
export function PartyLink({ p }: { p: Party | null }) {
  const { L } = useL();
  const nav = useConsole();
  if (!p) return <span className="text-slate-500">—</span>;
  const label = p.system ? systemName(p.uid, L) : p.name || (p.accountNo ? '' : short(p.uid));
  const inner = (
    <>
      {label && <bdi>{label}</bdi>}{label && ' '}
      {!p.system && p.accountNo && <Num className={label ? 'text-slate-500' : ''}>#{p.accountNo}</Num>}
    </>
  );
  if (!p.uid || !nav) return <span>{inner}</span>;
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        nav.openAccount(p.system ? { system: p.uid } : { user: p.uid });
      }}
      className="text-start hover:text-sky-300 cursor-pointer"
    >
      {inner}
    </button>
  );
}

export function PageTitle({ children, sub, right }: { children: React.ReactNode; sub?: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 className="text-xl font-bold text-white">{children}</h1>
        {sub && <p className="mt-0.5 text-xs text-slate-400">{sub}</p>}
      </div>
      {right && <div className="flex flex-wrap items-center gap-2">{right}</div>}
    </div>
  );
}

export function RefreshBtn({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  const { L } = useL();
  return (
    <Btn kind="ghost" busy={busy} onClick={onClick} className="!px-3.5 !py-2 !text-xs">
      {L('Refresh', 'تازه کردن')}
    </Btn>
  );
}

export const th = 'px-3 py-2.5 text-start text-xs font-medium text-slate-400 whitespace-nowrap';
export const td = 'px-3 py-2.5';
