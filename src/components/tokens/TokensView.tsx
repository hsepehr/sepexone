/** TON tokens: the list of the tokens Sepex chose. A token opens its own page, which has an address of its own. */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, BadgeCheck, Search, ShieldAlert, ShieldCheck, ShieldQuestion } from 'lucide-react';
import { tr } from '../../i18n';
import { changeColor, changeText, linkedToken, priceText, riskName, shortNumber, shortUsd, tokenUrl, useTokens, type RiskLevel, type TonToken } from '../../lib/tonTokens';
import type { NavSection } from '../../types/exchange';
import { Notice } from '../portfolio/Sheet';
import { TokenIcon } from '../swap/TokenIcon';
import { TokenPage } from './TokenPage';

export function TokensView({ onNavigate }: { onNavigate: (s: NavSection) => void }) {
  const [token, setToken] = useState(linkedToken);
  /** opened from the list, so the browser's Back leads there */
  const pushed = useRef(false);
  useEffect(() => {
    const onPop = () => {
      pushed.current = false;
      setToken(linkedToken());
    };
    window.addEventListener('popstate', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      // another page of the site has opened: a reload must not come back here
      if (linkedToken()) window.history.replaceState(null, '', '/');
    };
  }, []);
  const open = (address: string) => {
    window.history.pushState(null, '', tokenUrl(address));
    pushed.current = true;
    setToken(address);
    window.scrollTo(0, 0);
  };
  const back = () => {
    if (pushed.current) return window.history.back();
    window.history.replaceState(null, '', '/?section=tokens');
    setToken(null);
  };
  return token ? <TokenPage key={token} address={token} onBack={back} onNavigate={onNavigate} /> : <TokenList onOpen={open} />;
}

const RISK: Record<RiskLevel, [React.ComponentType<{ className?: string }>, string]> = {
  low: [ShieldCheck, 'bg-emerald-400/10 text-emerald-300'],
  medium: [ShieldAlert, 'bg-amber-400/10 text-amber-300'],
  high: [ShieldAlert, 'bg-rose-500/10 text-rose-300'],
  unknown: [ShieldQuestion, 'bg-white/[0.06] text-slate-400'],
};
export function RiskBadge({ level }: { level: RiskLevel }) {
  const [Icon, color] = RISK[level];
  return (
    <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold ${color}`}>
      <Icon className="h-3.5 w-3.5" />
      {riskName(level)}
    </span>
  );
}
export function Verified({ show }: { show: boolean | null }) {
  return show ? <BadgeCheck role="img" aria-label={tr('تأییدشده در TonAPI', 'Verified on TonAPI')} className="h-4 w-4 flex-none text-brand-400" /> : null;
}

type Column = 'price' | 'h1' | 'h24' | 'volume' | 'liquidity' | 'cap' | 'holders';
const VALUE: Record<Column, (t: TonToken) => number | null | undefined> = {
  price: (t) => t.market?.priceUsd,
  h1: (t) => t.market?.change.h1,
  h24: (t) => t.market?.change.h24,
  volume: (t) => t.market?.volume24h,
  liquidity: (t) => t.market?.liquidityUsd,
  cap: (t) => t.market?.marketCap,
  holders: (t) => t.holders,
};
type View = 'all' | 'volume' | 'up' | 'down';

function TokenList({ onOpen }: { onOpen: (address: string) => void }) {
  const { data, failed } = useTokens<{ tokens: TonToken[] }>('/api/tokens');
  const [view, setView] = useState<View>('all');
  const [sort, setSort] = useState<{ by: Column; up: boolean } | null>(null);
  const [q, setQ] = useState('');
  const views: Array<[View, string, typeof sort]> = [
    ['all', tr('همه', 'All'), null],
    ['volume', tr('پرمعامله', 'Most traded'), { by: 'volume', up: false }],
    ['up', tr('بیشترین رشد', 'Gainers'), { by: 'h24', up: false }],
    ['down', tr('بیشترین افت', 'Losers'), { by: 'h24', up: true }],
  ];
  const rows = useMemo(() => {
    const s = q.trim().toLowerCase();
    let list = (data?.tokens ?? []).filter((t) => !s || t.symbol.toLowerCase().includes(s) || t.name.toLowerCase().includes(s) || t.address.toLowerCase() === s);
    if (view === 'up') list = list.filter((t) => (t.market?.change.h24 ?? 0) > 0);
    if (view === 'down') list = list.filter((t) => (t.market?.change.h24 ?? 0) < 0);
    if (!sort) return list;
    const value = VALUE[sort.by];
    // unknown values stay at the end both ways
    return [...list].sort((a, b) => {
      const [x, y] = [value(a) ?? null, value(b) ?? null];
      if (x === null || y === null) return Number(x === null) - Number(y === null);
      return sort.up ? x - y : y - x;
    });
  }, [data, q, view, sort]);

  const columns: Array<[Column, string, string]> = [
    ['price', tr('قیمت', 'Price'), ''],
    ['h1', tr('۱ ساعت', '1h'), 'max-lg:hidden'],
    ['h24', tr('۲۴ ساعت', '24h'), ''],
    ['volume', tr('حجم ۲۴ ساعت', '24h volume'), ''],
    ['liquidity', tr('نقدینگی', 'Liquidity'), ''],
    ['cap', tr('ارزش بازار', 'Market cap'), 'max-lg:hidden'],
    ['holders', tr('هولدرها', 'Holders'), 'max-lg:hidden'],
  ];
  const cell = (t: TonToken, c: Column) => {
    if (c === 'price') return <span className="text-white">{priceText(t.market?.priceUsd)}</span>;
    if (c === 'h1' || c === 'h24') return <span className={changeColor(t.market?.change[c])}>{changeText(t.market?.change[c])}</span>;
    return c === 'holders' ? shortNumber(t.holders) : shortUsd(VALUE[c](t));
  };
  const link = (t: TonToken) => ({
    href: tokenUrl(t.address),
    onClick: (e: React.MouseEvent) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey) return; // a new tab
      e.preventDefault();
      onOpen(t.address);
    },
  });

  return (
    <div className="mx-auto max-w-6xl space-y-4 px-3 py-6 pb-28 sm:px-6 md:pb-10">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-xl font-bold text-white sm:text-2xl">{tr('توکن‌های TON', 'TON tokens')}</h1>
          <p className="mt-1 max-w-xl text-sm leading-6 text-slate-400">{tr('قیمت، نقدینگی، هولدرها و خطرهای هر توکن را پیش از خرید ببینید.', 'See the price, liquidity, holders and risks of a token before you buy it.')}</p>
        </div>
        <label className="relative w-full sm:w-72">
          <Search className="pointer-events-none absolute start-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-500" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            type="search"
            aria-label={tr('جستجوی توکن', 'Search tokens')}
            placeholder={tr('نام یا آدرس توکن', 'Token name or address')}
            className="w-full rounded-full border border-slate-800 bg-[#0d1424] py-2.5 pe-4 ps-10 text-sm text-slate-100 outline-none placeholder:text-slate-500 focus:border-brand-500"
          />
        </label>
      </div>

      <div className="flex gap-1.5 overflow-x-auto [scrollbar-width:none]">
        {views.map(([id, label, by]) => (
          <button
            key={id}
            type="button"
            aria-pressed={view === id}
            onClick={() => { setView(id); setSort(by); }}
            className={`cursor-pointer whitespace-nowrap rounded-full px-3.5 py-2 text-sm font-semibold ${view === id ? 'bg-brand-500/15 text-brand-300' : 'text-slate-400 hover:bg-white/[0.05] hover:text-white'}`}
          >
            {label}
          </button>
        ))}
      </div>

      {failed !== null && !data && <Notice kind="error">{tr('صفحه بارگذاری نشد. کمی بعد دوباره امتحان کنید.', 'The page could not be loaded. Please try again later.')}</Notice>}

      <div className="overflow-hidden rounded-[22px] border border-slate-800/90 bg-[#0d1424]/90">
        {/* tablets and computers */}
        <table className="hidden w-full text-sm md:table">
          <thead className="text-xs text-slate-400">
            <tr>
              <th className="px-5 py-3 text-start font-medium">{tr('توکن', 'Token')}</th>
              {columns.map(([c, label, hide]) => (
                <th key={c} aria-sort={sort?.by === c ? (sort.up ? 'ascending' : 'descending') : undefined} className={`px-3 py-3 text-end font-medium ${hide}`}>
                  <button type="button" onClick={() => setSort(sort?.by === c ? { by: c, up: !sort.up } : { by: c, up: false })} className={`inline-flex cursor-pointer items-center gap-1 hover:text-white ${sort?.by === c ? 'text-white' : ''}`}>
                    {sort?.by === c && <ArrowDown className={`h-3 w-3 ${sort.up ? 'rotate-180' : ''}`} />}
                    {label}
                  </button>
                </th>
              ))}
              <th className="px-5 py-3 text-end font-medium">{tr('خطر', 'Risk')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.address} onClick={() => onOpen(t.address)} className="cursor-pointer border-t border-slate-800/80 hover:bg-white/[0.03]">
                <td className="px-5 py-3">
                  <a {...link(t)} onClickCapture={(e) => e.stopPropagation()} className="flex items-center gap-3"><Name t={t} /></a>
                </td>
                {columns.map(([c, , hide]) => <td key={c} className={`px-3 py-3 text-end font-mono-num text-slate-300 ${hide}`}><bdi dir="ltr">{cell(t, c)}</bdi></td>)}
                <td className="px-5 py-3 text-end">{t.risk ? <RiskBadge level={t.risk.level} /> : <span className="text-slate-500">—</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {/* phones */}
        <ul className="md:hidden">
          {rows.map((t) => (
            <li key={t.address} className="border-t border-slate-800/80 first:border-0">
              <a {...link(t)} className="block px-4 py-3.5 active:bg-white/[0.04]">
                <span className="flex items-center gap-3">
                  <Name t={t} />
                  <span className="ms-auto flex-none text-end font-mono-num">
                    <bdi dir="ltr" className="block text-end text-sm font-semibold text-white rtl:text-left">{priceText(t.market?.priceUsd)}</bdi>
                    <bdi dir="ltr" className={`block text-end text-xs rtl:text-left ${changeColor(t.market?.change.h24)}`}>{changeText(t.market?.change.h24)}</bdi>
                  </span>
                </span>
                <span className="mt-2.5 flex items-center justify-between gap-2 text-xs text-slate-400">
                  <span>{tr('نقدینگی', 'Liquidity')} <bdi className="font-mono-num text-slate-200">{shortUsd(t.market?.liquidityUsd)}</bdi></span>
                  <span>{tr('حجم', 'Volume')} <bdi className="font-mono-num text-slate-200">{shortUsd(t.market?.volume24h)}</bdi></span>
                  {t.risk && <RiskBadge level={t.risk.level} />}
                </span>
              </a>
            </li>
          ))}
        </ul>
        {!data && failed === null && <div aria-busy className="space-y-3 p-5">{[0, 1, 2].map((i) => <div key={i} className="h-10 animate-pulse rounded-xl bg-white/[0.04]" />)}</div>}
        {data && !rows.length && <p className="border-slate-800/80 px-5 py-10 text-center text-sm text-slate-400 md:border-t">{tr('توکنی پیدا نشد', 'No tokens found')}</p>}
      </div>
      <p className="text-xs leading-5 text-slate-500">
        {tr('این معلومات مشورهٔ مالی نیست. بودن یک توکن در این لست به معنای امن بودن آن نیست.', 'This is information, not financial advice. Being in this list does not mean that a token is safe.')}
      </p>
    </div>
  );
}

function Name({ t }: { t: TonToken }) {
  return (
    <>
      <TokenIcon symbol={t.symbol} logoUrl={t.imageUrl || undefined} size={36} />
      <span className="min-w-0">
        <span className="flex items-center gap-1 font-bold text-white"><bdi className="truncate">{t.symbol}</bdi><Verified show={t.verified} /></span>
        <bdi className="block max-w-[150px] truncate text-xs text-slate-400">{t.name}</bdi>
      </span>
    </>
  );
}
