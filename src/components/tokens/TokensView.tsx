/** TON tokens: the list of the tokens Sepex chose. A token opens its own page, which has an address of its own. */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, BadgeCheck, LockKeyhole, LockKeyholeOpen, Search, Shield, ShieldAlert, ShieldCheck, ShieldQuestion, Users } from 'lucide-react';
import { tr } from '../../i18n';
import { ageText, changeColor, changeText, DEX, linkedToken, pctText, priceText, riskText, riskName, shortNumber, shortUsd, tokenUrl, useTokens, type RiskLevel, type TonToken } from '../../lib/tonTokens';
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

const trades = ({ market: m }: TonToken) => (m && m.buys24h !== null && m.sells24h !== null ? m.buys24h + m.sells24h : null);
const perHolder = (t: TonToken) => (t.market?.marketCap && t.holders ? t.market.marketCap / t.holders : null);
type Column = 'price' | 'm5' | 'h1' | 'h6' | 'h24' | 'volume' | 'liquidity' | 'cap' | 'fdv' | 'trades' | 'buys' | 'holders' | 'perHolder' | 'age' | 'security';
const VALUE: Record<Column, (t: TonToken) => number | null | undefined> = {
  price: (t) => t.market?.priceUsd,
  m5: (t) => t.market?.change.m5,
  h1: (t) => t.market?.change.h1,
  h6: (t) => t.market?.change.h6,
  h24: (t) => t.market?.change.h24,
  volume: (t) => t.market?.volume24h,
  liquidity: (t) => t.market?.liquidityUsd,
  cap: (t) => t.market?.marketCap,
  fdv: (t) => t.market?.fdv,
  trades,
  buys: (t) => t.market?.buys24h,
  holders: (t) => t.holders,
  perHolder,
  age: (t) => (t.market?.createdAt ? Date.now() - Date.parse(t.market.createdAt) : null),
  security: (t) => t.risk?.score,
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

  const columns: Array<[Column, string]> = [
    ['price', tr('قیمت', 'Price')],
    ['m5', tr('۵ دقیقه', '5m')],
    ['h1', tr('۱ ساعت', '1h')],
    ['h6', tr('۶ ساعت', '6h')],
    ['h24', tr('۲۴ ساعت', '24h')],
    ['volume', tr('حجم ۲۴ ساعت', '24h volume')],
    ['liquidity', tr('نقدینگی', 'Liquidity')],
    ['cap', tr('ارزش بازار', 'Market cap')],
    ['fdv', 'FDV'],
    ['trades', tr('معاملات ۲۴ ساعت', '24h trades')],
    ['buys', tr('خرید / فروش', 'Buys / sells')],
    ['holders', tr('هولدرها', 'Holders')],
    ['perHolder', tr('ارزش بازار / هولدر', 'Mkt cap / holder')],
    ['age', tr('عمر بازار', 'Age')],
    ['security', tr('امنیت', 'Security')],
  ];
  const cell = (t: TonToken, c: Column) => {
    const m = t.market;
    switch (c) {
      case 'price': return <><span className="block font-semibold text-white rtl:text-left">{priceText(m?.priceUsd)}</span>{m?.priceGram != null && <span className="block text-xs text-slate-500 rtl:text-left">{priceText(m.priceGram, '')} GRAM</span>}</>;
      case 'm5': case 'h1': case 'h6': case 'h24': return <span className={changeColor(m?.change[c])}>{changeText(m?.change[c])}</span>;
      case 'buys': return <BuysSells t={t} />;
      case 'trades': return trades(t)?.toLocaleString('en-US') ?? '—';
      case 'holders': return shortNumber(t.holders);
      case 'age': return <bdi className="font-sans">{ageText(m?.createdAt)}</bdi>;
      case 'security': return <Security t={t} />;
      default: return shortUsd(VALUE[c](t));
    }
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
        {/* wider than the page: it scrolls sideways under the first column, which stays */}
        <div className="overflow-x-auto overscroll-x-contain">
          <table className="w-full min-w-max border-separate border-spacing-0 text-sm">
            <thead className="text-xs text-slate-400">
              <tr>
                <th className={`${first} py-3 text-start font-medium`}>{tr('توکن', 'Token')}</th>
                {columns.map(([c, label]) => (
                  <th key={c} aria-sort={sort?.by === c ? (sort.up ? 'ascending' : 'descending') : undefined} className="px-3 py-3 text-end font-medium last:pe-5">
                    <button type="button" onClick={() => setSort(sort?.by === c ? { by: c, up: !sort.up } : { by: c, up: false })} className={`inline-flex cursor-pointer items-center gap-1 whitespace-nowrap hover:text-white ${sort?.by === c ? 'text-white' : ''}`}>
                      {sort?.by === c && <ArrowDown className={`h-3 w-3 ${sort.up ? 'rotate-180' : ''}`} />}
                      {label}
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((t, i) => (
                <tr key={t.address} onClick={() => onOpen(t.address)} className="group cursor-pointer">
                  <td className={`${first} border-t border-t-slate-800/80 py-3 group-hover:bg-[#121a2c]`}>
                    <a {...link(t)} onClickCapture={(e) => e.stopPropagation()} className="flex items-center gap-2.5 sm:gap-3"><span className="w-4 flex-none text-center font-mono-num text-xs text-slate-500 max-sm:hidden">{i + 1}</span><Name t={t} /></a>
                  </td>
                  {columns.map(([c]) => <td key={c} className="whitespace-nowrap border-t border-slate-800/80 px-3 py-3 text-end font-mono-num text-slate-300 last:pe-5 group-hover:bg-white/[0.03]"><bdi dir="ltr">{cell(t, c)}</bdi></td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!data && failed === null && <div aria-busy className="space-y-3 p-5">{[0, 1, 2].map((i) => <div key={i} className="h-10 animate-pulse rounded-xl bg-white/[0.04]" />)}</div>}
        {data && !rows.length && <p className="border-slate-800/80 px-5 py-10 text-center text-sm text-slate-400 border-t">{tr('توکنی پیدا نشد', 'No tokens found')}</p>}
      </div>
      <p className="text-xs leading-5 text-slate-500">
        {tr('امنیت: نمره از ۱۰۰، سهم ۱۰ کیف پول بزرگ، و قفل بسته وقتی که دیگر توکن نو ساخته نمی‌شود. دلیل‌ها در صفحهٔ هر توکن است.', 'Security: a score out of 100, the share of the 10 biggest wallets, and a closed lock when no new tokens can be created. The reasons are on the page of each token.')}
        <br />
        {tr('این معلومات مشورهٔ مالی نیست. بودن یک توکن در این لست به معنای امن بودن آن نیست.', 'This is information, not financial advice. Being in this list does not mean that a token is safe.')}
      </p>
    </div>
  );
}

/** The first column. Its own solid background: the others pass under it. */
const first = 'sticky start-0 z-10 border-e border-e-slate-800/80 bg-[#0d1424] px-3 sm:ps-4 sm:pe-5';

function BuysSells({ t: { market: m } }: { t: TonToken }) {
  if (!m || m.buys24h === null || m.sells24h === null) return <>—</>;
  const all = m.buys24h + m.sells24h;
  return (
    <span className="inline-block min-w-20">
      <span className="flex justify-end gap-2 rtl:justify-start"><span className="text-emerald-400">{m.buys24h.toLocaleString('en-US')}</span><span className="text-rose-400">{m.sells24h.toLocaleString('en-US')}</span></span>
      {all > 0 && <span aria-hidden className="mt-1 flex h-0.5 overflow-hidden rounded-full bg-rose-400"><span className="bg-emerald-400" style={{ width: `${(100 * m.buys24h) / all}%` }} /></span>}
    </span>
  );
}

/** The safety check in numbers. What is behind them is on the token's page. */
function Security({ t: { risk, top10Pct, mintable } }: { t: TonToken }) {
  if (!risk || risk.score === null) return <>—</>;
  const Lock = mintable ? LockKeyholeOpen : LockKeyhole;
  const canMint = `${tr('ساختن توکن نو', 'New tokens can be created')}: ${mintable ? tr('ممکن است', 'Yes') : tr('ممکن نیست', 'No')}`;
  // large wallets and new tokens are normal for a token with a known issuer
  const warn = (bad: boolean) => (bad && !risk.issuer ? 'text-rose-300' : 'text-slate-400');
  return (
    <span className="inline-flex items-center gap-2.5">
      <span title={risk.flags.map(riskText).join('\n') || undefined} className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-semibold ${RISK[risk.level][1]}`}><Shield className="h-3 w-3" />{risk.score}</span>
      {top10Pct !== null && <span title={tr('سهم ۱۰ هولدر بزرگ', 'Held by the top 10')} className={`inline-flex items-center gap-1 text-xs ${warn(top10Pct >= 50)}`}><Users className="h-3 w-3" />{pctText(Math.floor(top10Pct))}</span>}
      {mintable !== null && <span role="img" title={canMint} aria-label={canMint} className={mintable ? warn(true) : 'text-emerald-300'}><Lock className="h-3.5 w-3.5" /></span>}
    </span>
  );
}

function Name({ t }: { t: TonToken }) {
  const m = t.native ? null : t.market;
  return (
    <>
      <TokenIcon symbol={t.symbol} logoUrl={t.imageUrl || undefined} size={36} />
      <span className="min-w-0">
        <span className="flex items-center gap-1 font-bold text-white"><bdi className="max-w-[90px] truncate sm:max-w-[120px]">{t.symbol}</bdi><Verified show={t.verified} />{m?.quote && <bdi dir="ltr" className="text-xs font-normal text-slate-500 max-sm:hidden">/{m.quote}</bdi>}</span>
        <span className="block max-w-[90px] truncate text-xs text-slate-400 sm:max-w-[190px]"><bdi>{t.name}</bdi>{m?.dex && <span className="text-slate-500 max-sm:hidden"> · <bdi>{DEX[m.dex] ?? m.dex}</bdi></span>}</span>
      </span>
    </>
  );
}
