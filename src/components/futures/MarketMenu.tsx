import React, { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { tr } from '../../i18n';
import { useFuturesMarkets } from '../../hooks/useFuturesMarkets';
import { gainers, losers, marketPrice, type FuturesMarket } from '../../lib/futuresMarkets';

/** Which markets the menu lists: crypto, stocks, or everything of TradFi. */
export type MarketView = 'futures' | 'stocks' | 'tradfi';

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });

interface Tab {
  id: string;
  label: string;
  pick: (list: FuturesMarket[]) => FuturesMarket[];
}

function tabsOf(view: MarketView): Tab[] {
  const all: Tab = { id: 'all', label: tr('همه', 'All'), pick: (l) => l };
  if (view !== 'tradfi') {
    return [
      all,
      { id: 'up', label: tr('بیشترین رشد', 'Gainers'), pick: gainers },
      { id: 'down', label: tr('بیشترین افت', 'Losers'), pick: losers },
    ];
  }
  const group = (id: FuturesMarket['group'], label: string): Tab => ({ id: id!, label, pick: (l) => l.filter((m) => m.group === id) });
  return [
    all,
    group('stocks', tr('سهام', 'Stocks')),
    group('metals', tr('فلزات', 'Metals')),
    group('indices', tr('شاخص‌ها', 'Indices')),
    group('commodities', tr('کالاها', 'Commodities')),
    group('etfs', tr('صندوق‌های ETF', 'ETFs')),
    group('forex', tr('فارکس', 'Forex')),
  ];
}

const inView = (view: MarketView) => (m: FuturesMarket) => (view === 'futures' ? !m.group : view === 'stocks' ? m.group === 'stocks' : !!m.group);

/** The three busiest markets of a kind, as small overlapping logos. TradFi shows one of each group, without stocks: they have their own entry. */
export function MarketLogos({ view }: { view: MarketView }) {
  const { markets } = useFuturesMarkets();
  const top = markets
    ?.filter((m) => inView(view)(m) && (view !== 'tradfi' || m.group !== 'stocks'))
    .sort((a, b) => b.volume - a.volume)
    .filter((m, i, all) => view !== 'tradfi' || all.findIndex((x) => x.group === m.group) === i)
    .slice(0, 3);
  return (
    <span aria-hidden className="flex shrink-0 -space-x-1.5">
      {top?.map((m) => <Logo key={m.logo} market={m} className="h-[18px] w-[18px] text-[9px] ring-2 ring-[#0d1322]" />)}
    </span>
  );
}

/** Futures markets of one kind with category tabs, search and live prices. Mount with key={view}: each kind starts at "All". */
export function MarketMenu({ view, onPick, className = '' }: { view: MarketView; onPick: (symbol: string) => void; className?: string }) {
  const { markets, failed } = useFuturesMarkets();
  const [tabId, setTabId] = useState('all');
  const [query, setQuery] = useState('');
  const list = useMemo(() => markets?.filter(inView(view)), [markets, view]);
  // a group without markets (Forex, for now) has no tab
  const tabs = tabsOf(view).filter((t) => t.id === 'all' || !list || t.pick(list).length > 0);
  const tab = tabs.find((t) => t.id === tabId) ?? tabs[0];
  const q = query.trim().toLowerCase();
  const shown = list && tab.pick(list).filter((m) => !q || m.ticker.toLowerCase().includes(q) || m.name?.toLowerCase().includes(q));

  return (
    <div className={`flex min-h-0 min-w-0 flex-col gap-2 ${className}`}>
      <div className="flex shrink-0 gap-1 overflow-x-auto [scrollbar-width:none]">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            aria-pressed={t === tab}
            onClick={() => setTabId(t.id)}
            className={`shrink-0 cursor-pointer whitespace-nowrap rounded-lg px-2.5 py-1.5 text-xs font-semibold transition-colors ${
              t === tab ? 'bg-brand-500/15 text-brand-300' : 'text-slate-400 hover:text-slate-100'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>
      <label className="flex shrink-0 items-center gap-2 rounded-xl border border-white/10 bg-white/[0.03] px-3 focus-within:border-brand-500/60">
        <Search className="h-4 w-4 shrink-0 text-slate-500" />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={tr('جستجوی مارکت', 'Search market')}
          aria-label={tr('جستجوی مارکت', 'Search market')}
          // 16px on phones: iOS zooms into smaller inputs
          className="h-10 min-w-0 flex-1 bg-transparent text-base text-white outline-none placeholder:text-slate-500 md:text-sm"
        />
      </label>
      <div className="flex shrink-0 justify-between px-2 text-[11px] font-normal text-slate-400">
        <span>{tr('مارکت / حجم', 'Market / Volume')}</span>
        <span>{tr('قیمت / ۲۴ ساعت', 'Price / 24h')}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {shown?.map((m) => <Row key={m.symbol} market={m} onPick={onPick} />)}
        {shown?.length === 0 && <Note>{tr('مارکتی پیدا نشد.', 'No market found.')}</Note>}
        {!shown && (failed ? <Note>{tr('مارکت‌ها بارگذاری نشد. دوباره تلاش می‌شود…', 'Markets could not be loaded. Trying again…')}</Note> : <Loading />)}
      </div>
    </div>
  );
}

function Row({ market: m, onPick }: { market: FuturesMarket; onPick: (symbol: string) => void }) {
  return (
    <button type="button" onClick={() => onPick(m.symbol)} className="flex w-full cursor-pointer items-center gap-3 rounded-xl px-2 py-2 text-start transition-colors hover:bg-white/[0.06]">
      <Logo key={m.logo} market={m} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span dir="ltr" className="truncate text-sm font-semibold text-white">{m.ticker}</span>
          {m.community && <span className="shrink-0 rounded bg-slate-800 px-1.5 py-px text-[10px] font-medium text-slate-400">{tr('کامیونیتی', 'Community')}</span>}
        </span>
        <span dir="ltr" className="block truncate text-xs font-normal text-slate-400 rtl:text-right">
          {m.name && `${m.name} | `}
          {compact.format(m.volume)} USDC
        </span>
      </span>
      <span dir="ltr" className="shrink-0 text-right font-mono-num rtl:text-left">
        <span className="block text-sm font-semibold text-white">{m.price > 0 ? marketPrice(m.price) : '--'}</span>
        <span className={`block text-xs ${m.change > 0 ? 'text-emerald-400' : m.change < 0 ? 'text-rose-400' : 'text-slate-500'}`}>
          {m.change > 0 ? '+' : ''}
          {m.change.toFixed(2)}%
        </span>
      </span>
    </button>
  );
}

function Logo({ market, className = 'h-7 w-7 text-[11px]' }: { market: FuturesMarket; className?: string }) {
  const [broken, setBroken] = useState(false);
  if (broken) return <span className={`grid shrink-0 place-items-center rounded-full bg-slate-800 font-bold text-slate-300 ${className}`}>{market.ticker[0]}</span>;
  return <img src={market.logo} alt="" width={28} height={28} loading="lazy" onError={() => setBroken(true)} className={`shrink-0 rounded-full ${className}`} />;
}

const Note = ({ children }: { children: React.ReactNode }) => <p className="px-2 py-8 text-center text-sm font-normal text-slate-400">{children}</p>;

const Loading = () => (
  <div aria-busy className="space-y-2 p-2">
    {Array.from({ length: 6 }, (_, i) => (
      <div key={i} className="h-10 animate-pulse rounded-xl bg-slate-800/50" />
    ))}
  </div>
);
