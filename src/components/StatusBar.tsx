import React, { useCallback, useRef, useState } from 'react';
import { Check, SlidersHorizontal, Wifi, WifiOff } from 'lucide-react';
import { useDismiss } from '../hooks/useDismiss';
import { useFuturesMarkets } from '../hooks/useFuturesMarkets';
import { useLatency } from '../hooks/useLatency';
import { tr } from '../i18n';
import { favoriteSymbols, gainers, losers, marketPrice, type FuturesMarket } from '../lib/futuresMarkets';

const TICKERS = ['hide', 'favorites', 'gainers', 'losers', 'volume'] as const;
type Ticker = (typeof TICKERS)[number];
const KEY = 'sepex_ticker';
/** more than a wide screen can hold; what does not fit is left out */
const MAX_ITEMS = 24;
const SLOW_MS = 1000;
/** the service behind each page: prices and orders come from there */
const PING = { spot: '/api/health', futures: 'https://api.orderly.org/v1/public/system_info' };

function savedTicker(): Ticker {
  try {
    const saved = localStorage.getItem(KEY) as Ticker;
    if (TICKERS.includes(saved)) return saved;
  } catch {
    /* storage unavailable */
  }
  return 'gainers';
}

function pick(ticker: Ticker, list: FuturesMarket[]): FuturesMarket[] {
  if (ticker === 'gainers') return gainers(list);
  if (ticker === 'losers') return losers(list);
  if (ticker === 'volume') return list; // comes sorted by volume
  const starred = ticker === 'favorites' ? favoriteSymbols() : [];
  return starred.flatMap((s) => list.find((m) => m.symbol === s) ?? []);
}

/** Thin bar at the bottom of the trading pages on computers: the connection, and futures markets with their live price and 24h change. */
export function StatusBar({ page, onPickMarket }: { page: 'spot' | 'futures'; onPickMarket: (symbol: string) => void }) {
  const { markets } = useFuturesMarkets();
  const [ticker, setTicker] = useState(savedTicker);
  const choose = (next: Ticker) => {
    setTicker(next);
    try {
      localStorage.setItem(KEY, next);
    } catch {
      /* storage unavailable */
    }
  };
  const shown = markets ? pick(ticker, markets).slice(0, MAX_ITEMS) : [];

  return (
    <div data-status-bar className="fixed inset-x-0 bottom-0 z-30 flex h-8 items-center gap-3 border-t border-slate-800 bg-[#0B0F19] px-4 text-xs">
      <Connection url={PING[page]} />
      <TickerMenu ticker={ticker} markets={markets} onChoose={choose} />
      {/* wraps into a hidden second line, so a market is shown whole or not at all */}
      <div className="flex h-full min-w-0 flex-1 flex-wrap gap-x-4 overflow-hidden">
        {shown.map((m) => (
          <button
            key={m.symbol}
            type="button"
            dir="ltr"
            onClick={() => onPickMarket(m.symbol)}
            className="flex h-full cursor-pointer items-center gap-1.5 whitespace-nowrap text-slate-200 transition-colors hover:text-white"
          >
            <span className="font-semibold">{m.ticker}</span>
            <span className="font-mono-num text-slate-400">{marketPrice(m.price)}</span>
            <span className={`font-mono-num ${m.change > 0 ? 'text-emerald-400' : m.change < 0 ? 'text-rose-400' : 'text-slate-500'}`}>
              {m.change > 0 ? '+' : ''}
              {m.change.toFixed(2)}%
            </span>
          </button>
        ))}
        {markets && ticker === 'favorites' && !shown.length && (
          <span className="flex h-full items-center text-slate-500">{tr('در فیوچرز، مارکت‌ها را ستاره بزنید تا اینجا بیایند.', 'Star markets in Futures to see them here.')}</span>
        )}
      </div>
    </div>
  );
}

function Connection({ url }: { url: string }) {
  const ms = useLatency(url);
  if (ms === undefined) return <span className="h-3 w-20 shrink-0 animate-pulse rounded bg-slate-800" />;
  const [color, label] =
    ms === null
      ? ['text-rose-400', tr('قطع است', 'Disconnected')]
      : ms > SLOW_MS
        ? ['text-amber-400', tr('کند', 'Slow')]
        : ['text-emerald-400', tr('پایدار', 'Stable')];
  const Icon = ms === null ? WifiOff : Wifi;
  return (
    <span className={`flex shrink-0 items-center gap-1.5 whitespace-nowrap font-medium ${color}`}>
      <Icon className="h-3.5 w-3.5" />
      {label}
      {ms !== null && (
        <span dir="ltr" className="font-mono-num">
          {ms}ms
        </span>
      )}
    </span>
  );
}

function TickerMenu({ ticker, markets, onChoose }: { ticker: Ticker; markets: FuturesMarket[] | null; onChoose: (t: Ticker) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(ref, open, close);
  const labels: Record<Ticker, string> = {
    hide: tr('پنهان کردن', 'Hide'),
    favorites: tr('ستاره‌دارها', 'Favorites'),
    gainers: tr('بیشترین رشد', 'Gainers'),
    losers: tr('بیشترین افت', 'Losers'),
    volume: tr('بیشترین حجم', 'Volume'),
  };
  const name = tr('چه مارکت‌هایی نشان داده شود', 'Markets to show');
  return (
    <div ref={ref} className="relative shrink-0">
      <button
        type="button"
        aria-label={name}
        title={name}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`flex h-6 cursor-pointer items-center gap-1.5 rounded-md px-1.5 transition-colors hover:bg-slate-800 hover:text-slate-100 ${open ? 'bg-slate-800 text-slate-100' : 'text-slate-400'}`}
      >
        <SlidersHorizontal className="h-3.5 w-3.5" />
        {ticker !== 'hide' && <span>{labels[ticker]}</span>}
      </button>
      {open && (
        <div role="menu" className="absolute bottom-full start-0 mb-2 w-48 rounded-xl border border-slate-800 bg-slate-900 p-1.5 shadow-2xl">
          {TICKERS.map((t) => (
            <button
              key={t}
              type="button"
              role="menuitemradio"
              aria-checked={t === ticker}
              onClick={() => {
                onChoose(t);
                close();
              }}
              className={`flex w-full cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-start text-sm font-medium transition-colors hover:bg-slate-800 ${t === ticker ? 'text-white' : 'text-slate-300'}`}
            >
              <span className="flex-1">{labels[t]}</span>
              {/* how many markets are up or down right now */}
              {markets && t === 'gainers' && <span className="font-mono-num text-xs text-emerald-400">{gainers(markets).length}</span>}
              {markets && t === 'losers' && <span className="font-mono-num text-xs text-rose-400">{losers(markets).length}</span>}
              <Check className={`h-3.5 w-3.5 text-brand-400 ${t === ticker ? '' : 'invisible'}`} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
