import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, ChevronUp, Columns3, RefreshCw, X } from 'lucide-react';
import { useAuthBridge } from '../context/AuthBridgeContext';
import { authedGet, authedPost } from '../firebase';
import { useMediaQuery } from '../hooks/useMediaQuery';
import { useAutoRefresh, useIdle } from '../lib/autoRefresh';
import { onSpotMarketPicked, pickedSpotMarket } from '../lib/menuMarkets';
import { formatUnits, parseUnits, toInput } from '../lib/units';
import { loadTradingView } from '../lib/tradingview';
import { dayStats, type ChartFeed } from './spot/chartData';
import { savedMarkets, saveMarkets } from './spot/marketsCache';
import { OrderBook } from './spot/OrderBook';
import { ImpactLimit, pctText, useImpactLimit } from './spot/ImpactLimit';
import { OrderDetailSheet, orderStatus } from './spot/OrderDetailSheet';
import { OrderField, OrderFieldGroup, OrderTypeSelect, PercentSlider } from './spot/OrderFields';
import { TradingViewChart } from './spot/TradingViewChart';
import { useAssetMeta } from './portfolio/assetMeta';
import { TokenIcon } from './swap/TokenIcon';
import { dateLocale, textDir, tr } from '../i18n';

interface Ticker {
  last: string | null;
  open24h: string | null;
  high24h: string | null;
  low24h: string | null;
  volumeQuote24h: string;
  bestBid: string | null;
  bestAsk: string | null;
}
export interface Market {
  symbol: string;
  /** false = nobody to trade with yet (no pool, no orders): listed for its price, the form shows a notice */
  tradable?: boolean;
  base: string;
  quote: string;
  baseDecimals: number;
  quoteDecimals: number;
  /** price = value x 10^priceDecimals quote per whole base (may exceed quoteDecimals for tiny prices) */
  priceDecimals?: number;
  priceTick: string;
  qtyStep: string;
  minOrder: string;
  minNotional: string;
  makerFeeBps: number;
  takerFeeBps: number;
  /** the furthest a market order may move the price here (admin setting) */
  maxImpactBps?: number;
  status: string;
  /** live market price, else the virtual pool's price, else last trade / best price */
  price: string | null;
  pool: boolean;
  /** 'oracle' = the house trades at the live market price; 'curve' = virtual pool; null = no pool */
  priceMode: 'oracle' | 'curve' | null;
  live: { price: string; source: string; status: 'ok' | 'jump' | 'stale' | 'disputed'; at: string } | null;
  /** outside market, whole quote per whole base */
  market24h: { open: number; high: number; low: number; close: number } | null;
  /** where the browser fetches chart candles (Binance / STON.fi); null = this exchange's own trades */
  chart?: ChartFeed | null;
  ticker: Ticker | null;
}
interface Preview {
  base: string;
  quote: string;
  fee: string;
  feeAsset: string;
  avgPrice: string | null;
  priceBefore: string | null;
  poolPriceAfter: string | null;
  impactBps: number | null;
  maxImpactBps?: number | null;
  complete: boolean;
  stopReason: string | null;
}
interface Level {
  price: string;
  base: string;
  orders: number;
}
interface PublicTrade {
  id: string;
  price: string;
  base_amount: string;
  taker_side: 'buy' | 'sell';
  created_at: string;
}
export interface Order {
  id: string;
  market: string;
  side: 'buy' | 'sell';
  type: 'limit' | 'market';
  price: string | null;
  quantity: string | null;
  quoteAmount: string | null;
  filled: string;
  filledQuote: string;
  fee: string;
  status: string;
  cancelReason: string | null;
  createdAt: string;
}

/** How often prices and the order book refresh while the page is in use (the server shares each answer for 5 s). */
const POLL_MS = 8000;
const MARKETS_POLL_MS = 10_000;
/** Desktop layout choice (order form on the right or the left), kept for the next visit. */
const LAYOUT_KEY = 'sepex_spot_layout';

/** 24 h change: the outside market's when the pair follows one, else this exchange's own trades. */
export const pdOf = (x: Market) => x.priceDecimals ?? x.quoteDecimals;
/** decimals that turn price x base units into quote units */
export const pbdOf = (x: Market) => x.baseDecimals + pdOf(x) - x.quoteDecimals;

export function marketChange(x: Market, priceUnits?: string | null): number | null {
  const p = priceUnits ?? x.price;
  if (x.market24h && x.market24h.open > 0 && p) return ((Number(p) / 10 ** pdOf(x) - x.market24h.open) / x.market24h.open) * 100;
  return changePct(x.ticker);
}

function changePct(t: Ticker | null): number | null {
  if (!t?.last || !t.open24h) return null;
  const o = Number(t.open24h);
  return o > 0 ? ((Number(t.last) - o) / o) * 100 : null;
}

/** Decimal places implied by a step in smallest units, e.g. tick 100 with 6 decimals -> 4. */
export function stepDecimals(step: string, decimals: number): number {
  let s = BigInt(step);
  let zeros = 0;
  while (s % 10n === 0n && s > 0n) {
    s /= 10n;
    zeros++;
  }
  return Math.max(0, decimals - zeros);
}

/** ?market=BNB/USDT: the pair of the link that opened this page (a price card in Telegram). */
function linkedMarket(): string {
  const s = new URLSearchParams(window.location.search).get('market') || '';
  return /^[A-Z0-9]{2,16}\/[A-Z0-9]{2,16}$/.test(s) ? s : '';
}

export function SpotView() {
  const { user, setAuthModalOpen } = useAuthBridge();
  const L = tr;

  const [markets, setMarkets] = useState<Market[]>(savedMarkets);
  const [symbol, setSymbol] = useState(() => pickedSpotMarket() || linkedMarket() || markets[0]?.symbol || '');
  /** 24 h figures worked out here, for pairs the server has none for yet */
  const [ownStats, setOwnStats] = useState<Record<string, Market['market24h']>>({});
  const [book, setBook] = useState<{ bids: Level[]; asks: Level[] }>({ bids: [], asks: [] });
  const [trades, setTrades] = useState<PublicTrade[]>([]);
  const [balances, setBalances] = useState<Record<string, bigint>>({});
  const [openOrders, setOpenOrders] = useState<Order[]>([]);
  const [history, setHistory] = useState<Order[]>([]);
  const [tab, setTab] = useState<'open' | 'history'>('open');
  /** the order whose details are open */
  const [detail, setDetail] = useState<Order | null>(null);
  const [loadError, setLoadError] = useState('');
  const [search, setSearch] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  // a pair chosen in the Trade menu while this page is open
  useEffect(
    () =>
      onSpotMarketPicked((s) => {
        setSymbol(s);
        setPickerOpen(false);
      }),
    [],
  );
  // the phone layout is a different page arrangement
  const isDesktop = useMediaQuery('(min-width: 1024px)');
  const meta = useAssetMeta();
  const [sideTab, setSideTab] = useState<'book' | 'trades'>('book');
  /** phones: what the card above the order book shows, and whether it is folded */
  const [topTab, setTopTab] = useState<'chart' | 'trades'>('chart');
  const [topOpen, setTopOpen] = useState(true);
  const [formLeft, setFormLeft] = useState(() => {
    try {
      return localStorage.getItem(LAYOUT_KEY) === 'form-left';
    } catch {
      return false;
    }
  });
  const toggleLayout = useCallback(() => {
    setFormLeft((v) => {
      try {
        localStorage.setItem(LAYOUT_KEY, v ? 'form-right' : 'form-left');
      } catch {
        /* storage unavailable */
      }
      return !v;
    });
  }, []);
  /** live price from the order book poll (every 8 s), quote units */
  const [livePx, setLivePx] = useState<{ symbol: string; price: string | null; status: string | null } | null>(null);
  const [tick, setTick] = useState<'up' | 'down'>('up');

  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const [type, setType] = useState<'limit' | 'market'>('limit');
  const [price, setPrice] = useState('');
  const [qty, setQty] = useState('');
  /** the quote-side figure the user typed (Total, e.g. 10 USDT) */
  const [quoteIn, setQuoteIn] = useState('');
  /** which field the user typed last; the other one is worked out from the price */
  const [anchor, setAnchor] = useState<'base' | 'quote'>('base');
  const [preview, setPreview] = useState<{ key: string; data: Preview | null; error: string } | null>(null);
  const [ownImpact, setOwnImpact] = useImpactLimit();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const m = useMemo(() => {
    const x = markets.find((y) => y.symbol === symbol);
    return x ? { ...x, market24h: x.market24h ?? ownStats[symbol] ?? null } : null;
  }, [markets, symbol, ownStats]);
  const priceDp = m ? stepDecimals(m.priceTick, pdOf(m)) : 6;
  const qtyDp = m ? stepDecimals(m.qtyStep, m.baseDecimals) : 4;
  const fp = (v: string | null | undefined) => (m ? formatUnits(v, pdOf(m), priceDp) : '-');
  const fq = (v: string | null | undefined) => (m ? formatUnits(v, m.baseDecimals, qtyDp) : '-');
  const fQuote = (v: string | null | undefined) => (m ? formatUnits(v, m.quoteDecimals, 2) : '-');

  const loadMarkets = useCallback(async () => {
    try {
      const r = await fetch('/api/spot/markets');
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || 'error');
      // every pair the admin lists is shown, for its price too; the order form says when nobody trades it yet
      const list: Market[] = d.markets || [];
      // right after a server update some 24 h figures are not there yet: keep the ones already shown
      setMarkets((prev) => list.map((x) => (x.market24h ? x : { ...x, market24h: prev.find((p) => p.symbol === x.symbol)?.market24h ?? null })));
      saveMarkets(list);
      setSymbol((s) => (list.some((x) => x.symbol === s) ? s : list[0]?.symbol || ''));
      setLoadError('');
    } catch (err) {
      setLoadError((err as Error).message);
    }
  }, []);

  const shownSymbol = useRef(symbol);
  shownSymbol.current = symbol;
  /** fresh: right after an own order, skip the few seconds of shared caching */
  const loadMarketData = useCallback(async (fresh = false) => {
    if (!symbol) return;
    const q = encodeURIComponent(symbol);
    const b = await fetch(`/api/spot/orderbook?symbol=${q}&depth=12&trades=30${fresh ? `&t=${Date.now()}` : ''}`)
      .then((r) => r.json())
      .catch(() => null);
    if (shownSymbol.current !== symbol) return; // a late answer for the pair shown before
    if (b?.bids) setBook({ bids: b.bids, asks: b.asks });
    if (b && 'price' in b) {
      setLivePx((prev) => {
        if (prev?.symbol === symbol && prev.price && b.price && prev.price !== b.price) {
          setTick(BigInt(b.price) < BigInt(prev.price) ? 'down' : 'up');
        }
        return { symbol, price: b.price ?? null, status: b.live?.status ?? null };
      });
    }
    if (b?.trades) setTrades(b.trades);
  }, [symbol]);

  const loadMine = useCallback(async () => {
    if (!user || !symbol) return;
    const q = encodeURIComponent(symbol);
    const [bal, open, hist] = await Promise.all([
      authedGet<{ balances: Array<{ asset: string; kind: string; sub: string; balance: string }> }>('/api/ledger/balances'),
      authedGet<{ orders: Order[] }>(`/api/spot/orders?symbol=${q}&live=1`),
      authedGet<{ orders: Order[] }>(`/api/spot/orders?symbol=${q}&limit=50`),
    ]).catch(() => [null, null, null] as const);
    if (bal?.ok) {
      const map: Record<string, bigint> = {};
      for (const b of bal.data.balances) if (b.kind === 'available' && !b.sub) map[b.asset] = BigInt(b.balance);
      setBalances(map);
    }
    if (open?.ok) setOpenOrders(open.data.orders);
    if (hist?.ok) setHistory(hist.data.orders.filter((o) => o.status === 'filled' || o.status === 'cancelled'));
  }, [user, symbol]);

  useEffect(() => {
    void loadMarkets();
    // the chart library is the biggest download here: start it now, not after the pair list has come
    loadTradingView().catch(() => undefined);
  }, [loadMarkets]);
  useAutoRefresh(loadMarkets, MARKETS_POLL_MS);

  useEffect(() => {
    void loadMarketData();
    void loadMine();
  }, [loadMarketData, loadMine]);
  useAutoRefresh(() => loadMarketData(), POLL_MS);
  const idle = useIdle();

  // Balances and own orders are not polled. A new trade in this market may have filled one of the user's resting orders.
  const lastTrade = trades[0]?.id;
  const seenTrade = useRef<{ symbol: string; id?: string }>({ symbol: '' });
  useEffect(() => {
    const before = seenTrade.current;
    seenTrade.current = { symbol, id: lastTrade };
    if (before.symbol === symbol && lastTrade !== before.id && openOrders.length) void loadMine();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastTrade, symbol]);

  useEffect(() => {
    // never show the last pair's orders and trades under the new pair's name
    setBook({ bids: [], asks: [] });
    setTrades([]);
    setPrice('');
    setQty('');
    setQuoteIn('');
    setAnchor('base');
    setPreview(null);
    setMsg(null);
  }, [symbol]);

  // Fill the price field from the market the first time.
  useEffect(() => {
    if (!m || price) return;
    const ref = m.price || (side === 'buy' ? m.ticker?.bestAsk : m.ticker?.bestBid);
    if (ref) setPrice(toInput(BigInt(ref), pdOf(m)));
  }, [m, side, price]);

  const baseBal = m ? balances[m.base] || 0n : 0n;
  const quoteBal = m ? balances[m.quote] || 0n : 0n;
  const priceUnits = m ? parseUnits(price, pdOf(m)) : null;
  // Price used to link the two amount fields: the limit price, or for a market order the live price.
  const livePrice = livePx && m && livePx.symbol === m.symbol && livePx.price ? livePx.price : (m?.price ?? null);
  const refPrice: bigint | null =
    type === 'limit' ? priceUnits : livePrice && BigInt(livePrice) > 0n ? BigInt(livePrice) : null;
  const quoteUnitsIn = m ? parseUnits(quoteIn, m.quoteDecimals) : null;
  /** base worked out from the quote amount, rounded down to the market's step */
  const baseFromQuote = (() => {
    if (!m || !refPrice || refPrice <= 0n || quoteUnitsIn === null) return null;
    let b = (quoteUnitsIn * 10n ** BigInt(pbdOf(m))) / refPrice;
    const step = BigInt(m.qtyStep);
    if (step > 0n) b -= b % step;
    return b;
  })();
  const qtyUnits = m ? (anchor === 'base' ? parseUnits(qty, m.baseDecimals) : baseFromQuote) : null;
  const total = m && refPrice && qtyUnits !== null ? (refPrice * qtyUnits) / 10n ** BigInt(pbdOf(m)) : null;
  /** what each field shows: the one typed as is, the other worked out */
  const qtyShown = anchor === 'base' ? qty : m && baseFromQuote !== null && quoteIn ? toInput(baseFromQuote, m.baseDecimals) : '';
  /** a market buy typed in quote is sent as the exact amount to spend */
  const sendQuote = type === 'market' && side === 'buy' && anchor === 'quote';
  const qtyParam = m && qtyUnits !== null && qtyUnits > 0n ? toInput(qtyUnits, m.baseDecimals) : '';
  /** the order the estimate below is for; an estimate of an earlier one is not used for the Total */
  const previewKey = `${symbol}|${side}|${type}|${sendQuote ? `q${quoteIn.trim()}` : qtyParam}|${ownImpact ?? ''}`;
  const estimate = preview?.key === previewKey ? preview.data : null;
  const maxImpact = m?.maxImpactBps ?? 1000;
  const impactLimit = ownImpact === null ? maxImpact : Math.min(ownImpact, maxImpact);
  /** a market order's Total is what would really trade, not the amount times the price before the order */
  const totalShown = type === 'market' && estimate && BigInt(estimate.base) > 0n ? BigInt(estimate.quote) : total;
  const quoteShown = anchor === 'quote' ? quoteIn : m && totalShown !== null && qty ? toInput(totalShown, m.quoteDecimals) : '';
  const onBase = (v: string) => {
    setAnchor('base');
    setQty(v);
  };
  const onQuote = (v: string) => {
    setAnchor('quote');
    setQuoteIn(v);
  };

  /** for an older order: the limit may have been another one then, so no number */
  const pastReasonText = (r: string | null) =>
    r === 'band' ? L('قیمت به حد تغییر قیمت رسید؛ باقی لغو شد', 'The price impact limit was reached; the rest was cancelled') : reasonText(r);
  const reasonText = (r: string | null) =>
    r === 'band'
      ? L('قیمت بیش از {0}٪ حرکت می‌کرد؛ باقی لغو شد', 'Price would move more than {0}%; the rest was cancelled', pctText(impactLimit))
      : r === 'pool_empty'
        ? L('استخر هنوز موجودی کافی برای این معامله ندارد', 'The pool does not hold enough tokens for this trade yet')
        : r === 'pool_limit'
        ? L('سقف استخر برای امروز پر شده است', "The pool's limit for today is reached")
        : r === 'self_trade_prevention'
          ? L('با سفارش خودتان معامله نمی‌شود', 'Would trade with your own order')
          : r === 'ioc'
            ? L('باقی لغو شد', 'The rest was cancelled')
            : L('نقدینگی در این قیمت نبود', 'No liquidity at this price');

  // Live estimate: what this order would get right now (server dry run, nothing is executed).
  useEffect(() => {
    const amt = sendQuote ? quoteIn.trim() : qtyParam;
    if (!m || !amt || (type === 'limit' && !price)) {
      setPreview(null);
      return;
    }
    const id = setTimeout(async () => {
      const q = new URLSearchParams({ symbol: m.symbol, side, type });
      q.set(sendQuote ? 'quoteAmount' : 'quantity', amt);
      if (type === 'limit') q.set('price', price.trim());
      else if (ownImpact !== null) q.set('maxImpactBps', String(ownImpact));
      try {
        const r = await fetch(`/api/spot/preview?${q}`);
        const d = await r.json();
        setPreview(r.ok ? { key: previewKey, data: d.preview, error: '' } : { key: previewKey, data: null, error: d.error || 'error' });
      } catch {
        setPreview(null);
      }
    }, 350);
    return () => clearTimeout(id);
  }, [m?.symbol, side, type, qtyParam, quoteIn, sendQuote, price, livePrice, ownImpact, maxImpact]); // eslint-disable-line react-hooks/exhaustive-deps

  const setPercent = (pct: number) => {
    if (!m) return;
    if (pct === 0) return onBase('');
    if (side === 'buy' && type === 'market') {
      // market buys spend an exact share of the quote balance (the fee is taken in the base token)
      onQuote(toInput((quoteBal * BigInt(pct)) / 100n, m.quoteDecimals));
      return;
    }
    const step = BigInt(m.qtyStep);
    let base: bigint;
    if (side === 'sell') base = (baseBal * BigInt(pct)) / 100n;
    else {
      if (!priceUnits) return;
      base = (((quoteBal * BigInt(pct)) / 100n) * 10n ** BigInt(pbdOf(m))) / priceUnits;
    }
    base -= base % step;
    onBase(toInput(base, m.baseDecimals));
  };

  const submit = async () => {
    if (!user) {
      setAuthModalOpen(true);
      return;
    }
    if (!m) return;
    setBusy(true);
    setMsg(null);
    try {
      const body: Record<string, string> = { symbol: m.symbol, side, type, clientOrderId: crypto.randomUUID().replace(/-/g, '') };
      if (type === 'limit') body.price = price.trim();
      else if (ownImpact !== null) body.maxImpactBps = String(ownImpact);
      if (sendQuote) {
        if (!quoteIn.trim()) throw new Error(L('مقدار را وارد کنید', 'Enter an amount'));
        body.quoteAmount = quoteIn.trim();
      } else {
        if (!qtyParam) throw new Error(L('مقدار را وارد کنید', 'Enter an amount'));
        body.quantity = qtyParam;
      }
      const r = await authedPost<{ order: Order; trades: unknown[] }>('/api/spot/orders', body);
      if (!r.ok) throw new Error(r.data.error || 'Order failed');
      const o = r.data.order;
      const filled = BigInt(o.filled) > 0n;
      const avg = filled ? (BigInt(o.filledQuote) * 10n ** BigInt(pbdOf(m))) / BigInt(o.filled) : null;
      const done = `${fq(o.filled)} ${m.base} ${L('به قیمت میانگین', 'at avg')} ${avg !== null ? fp(avg.toString()) : '-'} ${m.quote}`;
      setMsg({
        ok: true,
        text:
          o.status === 'filled'
            ? L('انجام شد: {0}', 'Filled: {0}', done)
            : o.status === 'cancelled'
              ? filled
                ? `${L('بخشی انجام شد', 'Partly filled')}: ${done} (${reasonText(o.cancelReason)})`
                : reasonText(o.cancelReason)
              : filled
                ? `${L('بخشی انجام شد و باقی در دفتر سفارش ماند', 'Partly filled, the rest is on the book')}: ${done}`
                : L('سفارش در دفتر ثبت شد', 'Order placed on the book'),
      });
      setQty('');
      setQuoteIn('');
      setPreview(null);
      void loadMine();
      void loadMarketData(true);
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  const cancel = async (id: string) => {
    const r = await authedPost(`/api/spot/orders/${id}/cancel`, {});
    if (!r.ok) setMsg({ ok: false, text: r.data.error || L('لغو نشد.', 'Could not cancel.') });
    void loadMine();
    void loadMarketData(true);
  };

  const closeDetail = useCallback(() => setDetail(null), []);

  // every hook runs before this early return (React needs the same hooks on each render)
  const chartMarket = useMemo(
    () => (m ? { symbol: m.symbol, base: m.base, quote: m.quote, feed: m.chart ?? null } : null),
    // the markets list refreshes every few seconds: rebuild only when the pair or its source changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [m?.symbol, JSON.stringify(m?.chart ?? null)],
  );

  // no 24 h figures from the server (it restarts empty after an update): work them out from the pair's own candles
  const statsFeed = m && m.price && !m.market24h ? m.chart : null;
  useEffect(() => {
    if (!statsFeed) return;
    let stop = false;
    // the server often has them by its next answer
    const id = setTimeout(() => {
      dayStats(symbol, statsFeed)
        .then((s) => !stop && s && setOwnStats((all) => ({ ...all, [symbol]: s })))
        .catch(() => undefined);
    }, 2500);
    return () => {
      stop = true;
      clearTimeout(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [symbol, !!statsFeed]);

  if (loadError && !markets.length) {
    return (
      <div className="max-w-3xl mx-auto px-4 py-10 text-center text-sm text-slate-400">
        {L('بازار اسپات هنوز فعال نشده است.', 'Spot trading is not available yet.')} ({loadError})
      </div>
    );
  }

  const nowPrice = livePx && m && livePx.symbol === m.symbol && livePx.price ? livePx.price : (m?.price ?? null);
  const nowPriceNum = m && nowPrice ? Number(nowPrice) / 10 ** pdOf(m) : null;
  // the chart ends at the market price; without one, nowPrice is a last trade or an order in the book
  const hasMarketPrice = livePx && m && livePx.symbol === m.symbol ? !!livePx.status : !!m?.live;
  const fpNum = (v: number | null | undefined) => (v && m ? v.toFixed(priceDp) : '-');
  const pct = m ? marketChange(m, nowPrice) : null;

  const pairList = (
    <>
      <input
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        placeholder={L('جستجوی جفت', 'Search pair')}
        className="mb-2 w-full rounded-lg bg-[#1b2334] px-3 py-2 text-xs text-white outline-none ring-inset ring-brand-500 focus:ring-1"
      />
      <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] gap-2 px-2 pb-1 text-[11px] text-slate-500" dir="ltr">
        <span>{L('جفت / حجم', 'Pair / Vol')}</span>
        <span className="text-right">{L('قیمت', 'Price')}</span>
        <span className="w-14 text-right">{L('تغییر', 'Change')}</span>
      </div>
      <div className="min-h-0 flex-1 space-y-px overflow-y-auto">
        {markets
          .filter((x) => !search.trim() || x.symbol.toLowerCase().includes(search.trim().toLowerCase()))
          .map((x) => {
            const c = marketChange(x);
            return (
              <button
                key={x.symbol}
                onClick={() => {
                      setSymbol(x.symbol);
                      setPickerOpen(false);
                    }}
                className={`grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-slate-800/60 ${
                  x.symbol === symbol ? 'bg-sky-500/10' : ''
                }`}
                dir="ltr"
              >
                {/* the pair name is never cut; a very long price shortens instead */}
                <span className="flex items-center gap-2">
                  <TokenIcon symbol={x.base} logoUrl={meta.logo(x.base)} size={20} />
                  <span>
                  <span className="block whitespace-nowrap font-semibold text-slate-100">{x.symbol}</span>
                  <span className="block truncate text-[10px] text-slate-500">
                    {formatUnits(x.ticker?.volumeQuote24h || '0', x.quoteDecimals, 2)} {x.quote}
                  </span>
                  </span>
                </span>
                <span className="truncate text-right tabular-nums text-slate-200">
                  {x.price ? formatUnits(x.price, pdOf(x), stepDecimals(x.priceTick, pdOf(x))) : '-'}
                </span>
                <span className={`w-14 text-right tabular-nums ${c === null ? 'text-slate-500' : c >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                  {c === null ? '-' : `${c >= 0 ? '+' : ''}${c.toFixed(2)}%`}
                </span>
              </button>
            );
          })}
      </div>

    </>
  );

  const stats = (withChange: boolean) => m && (
    <>
      {withChange && <Stat k={L('تغییر ۲۴س', '24h')} v={pct === null ? '-' : `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`} tone={pct === null ? undefined : pct >= 0 ? 'up' : 'down'} />}
      <Stat k={L('بیشترین', 'High')} v={m.market24h ? fpNum(m.market24h.high) : fp(m.ticker?.high24h)} />
      <Stat k={L('کمترین', 'Low')} v={m.market24h ? fpNum(m.market24h.low) : fp(m.ticker?.low24h)} />
      <Stat k={`${L('حجم ۲۴س', '24h Vol')} ${m.quote}`} v={fQuote(m.ticker?.volumeQuote24h)} />
    </>
  );

  const chartEl = chartMarket && <TradingViewChart market={chartMarket} priceDp={priceDp} livePrice={hasMarketPrice ? nowPriceNum : null} phone={!isDesktop} />;

  /** the most this order can use: the whole balance, at the order's price */
  const balance = side === 'buy' ? quoteBal : baseBal;
  const maxBase = side === 'sell' ? baseBal : m && refPrice && refPrice > 0n ? (quoteBal * 10n ** BigInt(pbdOf(m))) / refPrice : 0n;
  const used = side === 'sell' ? qtyUnits : sendQuote ? quoteUnitsIn : total;
  const usedPct = used && balance > 0n ? Math.min(100, Math.round((Number(used) / Number(balance)) * 100)) : 0;

  const formEl = (compact: boolean) => (
    <div className={`space-y-2 rounded-xl bg-[#0f1420] ${compact ? 'p-2' : 'p-4'}`}>
      <OrderTypeSelect
        value={type}
        onChange={setType}
        options={[
          { value: 'limit', label: L('محدود (Limit)', 'Limit') },
          { value: 'market', label: L('بازار (Market)', 'Market') },
        ]}
      />
      <div className="grid grid-cols-2 gap-2">
        {(['buy', 'sell'] as const).map((s) => (
          <button
            key={s}
            onClick={() => setSide(s)}
            aria-pressed={side === s}
            className={`h-8 truncate rounded-md px-1 text-sm font-semibold ${
              side === s ? (s === 'buy' ? 'bg-emerald-600 text-white' : 'bg-rose-600 text-white') : 'bg-[#151c2c] text-slate-500'
            }`}
          >
            {s === 'buy' ? L('خرید', 'Buy') : L('فروش', 'Sell')}
          </button>
        ))}
      </div>
      <div className="flex justify-between py-0.5 text-xs font-semibold text-slate-400" dir="ltr">
        <span>{L('موجودی', 'Available')}</span>
        <span>
          <span className="text-slate-100">
            {!m ? '-' : side === 'buy' ? formatUnits(quoteBal, m.quoteDecimals, 4) : formatUnits(baseBal, m.baseDecimals, qtyDp)}
          </span>{' '}
          {side === 'buy' ? m?.quote : m?.base}
        </span>
      </div>

      <OrderFieldGroup>
        {type === 'limit' ? (
          <OrderField label={L('قیمت', 'Price')} value={price} onChange={setPrice} unit={m?.quote} />
        ) : (
          <OrderField label={L('قیمت بازار', 'Market price')} value={m && livePrice ? toInput(BigInt(livePrice), pdOf(m)) : ''} unit={m?.quote} />
        )}
        {/* Both amounts can be typed; the other fills in from the price (like Swap). A market buy
            typed in quote spends exactly that amount; elsewhere the figure filled in is an estimate. */}
        {(type === 'market' && side === 'buy' ? (['quote', 'base'] as const) : (['base', 'quote'] as const)).map((f) =>
          f === 'base' ? (
            <OrderField
              key="base"
              label={L('مقدار', 'Amount')}
              value={qtyShown}
              onChange={onBase}
              unit={m?.base}
              derived={anchor !== 'base' && type === 'market'}
            />
          ) : (
            <OrderField
              key="quote"
              label={L('جمع کل', 'Total')}
              value={quoteShown}
              onChange={onQuote}
              unit={m?.quote}
              derived={anchor !== 'quote' && type === 'market'}
            />
          ),
        )}
      </OrderFieldGroup>

      <div>
        <PercentSlider value={usedPct} onChange={setPercent} disabled={balance <= 0n} />
        <div className="flex justify-between text-xs font-semibold" dir="ltr">
          <span className={side === 'buy' ? 'text-emerald-500' : 'text-rose-500'}>{usedPct}%</span>
          <span className="text-slate-500">
            {side === 'buy' ? L('حداکثر خرید', 'Max buy') : L('حداکثر فروش', 'Max sell')}{' '}
            <span className={side === 'buy' ? 'text-emerald-500' : 'text-rose-500'}>{m ? formatUnits(maxBase, m.baseDecimals, qtyDp) : '-'}</span>
          </span>
        </div>
      </div>

      {m && type === 'market' && <ImpactLimit own={ownImpact} max={maxImpact} symbol={m.symbol} onChange={setOwnImpact} />}

      <div className="space-y-1 text-xs text-slate-400" dir="ltr">
        {m && preview?.data && BigInt(preview.data.base) > 0n && (
          <div className="space-y-1 rounded-lg bg-slate-900/70 p-2 text-slate-300">
            <div className="flex justify-between">
              <span>{type === 'limit' ? L('انجام فوری', 'Fills now') : side === 'buy' ? L('پرداخت تقریبی', 'You pay ≈') : L('دریافت تقریبی', 'You get ≈')}</span>
              <span className="font-semibold text-white">
                {type === 'limit' ? `${fq(preview.data.base)} ${m.base} · ` : ''}
                {formatUnits(preview.data.quote, m.quoteDecimals, 4)} {m.quote}
              </span>
            </div>
            <div className="flex justify-between">
              <span>{L('قیمت میانگین', 'Avg price')}</span>
              <span>{fp(preview.data.avgPrice)}</span>
            </div>
            {preview.data.impactBps !== null && (
              <div className="flex justify-between">
                <span>{L('اثر روی قیمت', 'Price impact')}</span>
                <span className={Math.abs(preview.data.impactBps) >= 300 ? 'text-amber-400' : ''}>
                  {(preview.data.impactBps / 100).toFixed(2)}%
                </span>
              </div>
            )}
            <div className="flex justify-between">
              <span>{L('کارمزد', 'Fee')}</span>
              <span>
                {formatUnits(preview.data.fee, preview.data.feeAsset === m.base ? m.baseDecimals : m.quoteDecimals, 6)} {preview.data.feeAsset}
              </span>
            </div>
            {!preview.data.complete && type === 'market' && (
              <div data-partial dir={textDir()} className="text-amber-400">
                {L(
                  'فقط {0} از {1} انجام می‌شود',
                  'Only {0} of {1} would fill',
                  ...(sendQuote
                    ? [formatUnits(preview.data.quote, m.quoteDecimals, 4), `${formatUnits(quoteUnitsIn ?? 0n, m.quoteDecimals, 4)} ${m.quote}`]
                    : [fq(preview.data.base), `${formatUnits(qtyUnits ?? 0n, m.baseDecimals, qtyDp)} ${m.base}`]),
                )}
                . {reasonText(preview.data.stopReason)}
              </div>
            )}
          </div>
        )}
        {preview?.data && preview.data.base === '0' && type === 'market' && m?.tradable !== false && (
          <div dir={textDir()} className="text-amber-400">{reasonText(preview.data.stopReason)}</div>
        )}
        {m?.tradable === false && (
          <div data-no-liquidity dir={textDir()} className="rounded-lg bg-amber-500/10 p-2 text-amber-300">
            {L('نقدینگی برای {0} هنوز موجود نیست؛ فعلاً خرید و فروش فوری ممکن نیست.', 'No liquidity for {0} yet; it cannot be bought or sold instantly for now.', m.base)}
          </div>
        )}
        {/* the notice above already says it, in the user's language */}
        {preview?.error && !(m?.tradable === false && preview.error.startsWith('No liquidity')) && (
          <div className="text-amber-400">{preview.error}</div>
        )}
        {m && (
          <div className="flex justify-between">
            <span>{L('کارمزد', 'Fee')}</span>
            <span>maker {m.makerFeeBps / 100}% / taker {m.takerFeeBps / 100}%</span>
          </div>
        )}
      </div>

      <button
        disabled={busy || !m || m.status !== 'active'}
        onClick={submit}
        className={`w-full rounded-lg py-3 text-sm font-semibold text-white disabled:opacity-50 ${
          side === 'buy' ? 'bg-emerald-600 hover:bg-emerald-500' : 'bg-rose-600 hover:bg-rose-500'
        }`}
      >
        {!user
          ? L('ورود برای معامله', 'Sign in to trade')
          : busy
            ? '...'
            : `${side === 'buy' ? L('خرید', 'Buy') : L('فروش', 'Sell')} ${m?.base || ''}`}
      </button>
      {msg && <div className={`text-xs ${msg.ok ? 'text-emerald-400' : 'text-rose-400'}`}>{msg.text}</div>}
      {m && (
        <div className="text-[11px] text-slate-500">
          {L('حداقل', 'Min')} <bdi>{fq(m.minOrder)} {m.base}</bdi> · {L('حداقل ارزش', 'min value')} <bdi>{formatUnits(m.minNotional, m.quoteDecimals)} {m.quote}</bdi>
        </div>
      )}
    </div>

  );

  const bookRow = (l: Level) => ({ id: l.price, price: fp(l.price), amount: fq(l.base), size: Number(l.base) });
  const bookEl = (rows: number, className: string) => (
    <OrderBook
      className={className}
      asks={book.asks.slice(0, rows).map(bookRow)}
      bids={book.bids.slice(0, rows).map(bookRow)}
      base={m?.base ?? ''}
      quote={m?.quote ?? ''}
      onPick={(p) => m && setPrice(toInput(BigInt(p), pdOf(m)))}
      middle={
        <>
          <span className={`text-sm ${tick === 'down' ? 'text-rose-400' : 'text-emerald-400'}`}>{fp(nowPrice)}</span>
          {idle && (
            <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] text-amber-300">
              {L('متوقف؛ صفحه را لمس کنید', 'Paused, tap to resume')}
            </span>
          )}
        </>
      }
    />
  );

  const tradesBox = (fill: boolean, bare = false) => (
    <div
      className={`p-3 text-xs ${bare ? '' : 'rounded-xl bg-[#0f1420]'} ${fill ? 'flex min-h-0 flex-1 flex-col' : ''}`}
      dir="ltr"
    >
      <div className="mb-2 flex justify-between text-slate-500">
        <span>{L('قیمت', 'Price')}</span>
        <span>{L('مقدار', 'Amount')}</span>
        <span>{L('زمان', 'Time')}</span>
      </div>
      <div className={`space-y-px overflow-y-auto ${fill ? 'min-h-0 flex-1' : 'max-h-[300px]'}`}>
        {trades.map((t) => (
          <div key={t.id} className="flex justify-between px-1 py-0.5">
            <span className={t.taker_side === 'buy' ? 'text-emerald-400' : 'text-rose-400'}>{fp(t.price)}</span>
            <span className="text-slate-300">{fq(t.base_amount)}</span>
            <span className="text-slate-500">{new Date(t.created_at).toLocaleTimeString()}</span>
          </div>
        ))}
        {!trades.length && <div className="py-4 text-center text-slate-600">{L('هنوز معامله‌ای نیست', 'No trades yet')}</div>}
      </div>
    </div>
  );

  /** quote per whole base over everything the order filled */
  const avgPrice = (o: Order) =>
    m && BigInt(o.filled) > 0n ? ((BigInt(o.filledQuote) * 10n ** BigInt(pbdOf(m))) / BigInt(o.filled)).toString() : null;
  const detailMarket = detail && markets.find((x) => x.symbol === detail.market);

  const ordersEl = (
    <div className="rounded-xl bg-[#0f1420] p-3">
      <div className="mb-2 flex items-center gap-4 text-sm">
        <button onClick={() => setTab('open')} className={tab === 'open' ? 'text-white font-semibold' : 'text-slate-400'}>
          {L('سفارش‌های باز', 'Open orders')} ({openOrders.length})
        </button>
        <button onClick={() => setTab('history')} className={tab === 'history' ? 'text-white font-semibold' : 'text-slate-400'}>
          {L('تاریخچه', 'History')}
        </button>
        <button onClick={() => void loadMine()} className="ms-auto text-slate-500 hover:text-slate-300" aria-label={L('تازه‌سازی', 'Refresh')}>
          <RefreshCw className="h-4 w-4" />
        </button>
      </div>
      {!user ? (
        <div className="py-4 text-center text-xs text-slate-500">{L('برای دیدن سفارش‌ها وارد شوید', 'Sign in to see your orders')}</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs" dir="ltr">
            <thead className="text-slate-500">
              <tr className="text-left">
                <th className="py-1 pr-2">{L('نوع', 'Side')}</th>
                <th className="pr-2">{L('قیمت', 'Price')}</th>
                <th className="pr-2">{L('مقدار', 'Amount')}</th>
                <th className="pr-2">{L('انجام‌شده', 'Filled')}</th>
                <th className="pr-2">{L('وضعیت', 'Status')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {(tab === 'open' ? openOrders : history).map((o) => (
                <tr
                  key={o.id}
                  onClick={() => setDetail(o)}
                  className="cursor-pointer border-t border-slate-800/70 text-slate-300 hover:bg-white/[0.03]"
                >
                  <td className={`py-1.5 pr-2 ${o.side === 'buy' ? 'text-emerald-400' : 'text-rose-400'}`}>
                    <span className="block whitespace-nowrap">
                      {o.side === 'buy' ? L('خرید', 'Buy') : L('فروش', 'Sell')} · {o.type === 'limit' ? L('محدود (Limit)', 'Limit') : L('بازار (Market)', 'Market')}
                    </span>
                    <span className="block whitespace-nowrap text-[10px] text-slate-500">
                      {new Date(o.createdAt).toLocaleString(dateLocale('fa-IR', 'en-GB'), { dateStyle: 'short', timeStyle: 'short' })}
                    </span>
                  </td>
                  <td className="pr-2">{o.price ? fp(o.price) : fp(avgPrice(o))}</td>
                  <td className="pr-2">{o.quantity ? fq(o.quantity) : `${fQuote(o.quoteAmount)} ${m?.quote}`}</td>
                  <td className="pr-2">{fq(o.filled)}</td>
                  <td className="pr-2">
                    {orderStatus(o).name}
                  </td>
                  <td className="whitespace-nowrap text-right">
                    {tab === 'open' && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          void cancel(o.id);
                        }}
                        className="p-1 text-slate-400 hover:text-rose-400"
                        aria-label={L('لغو', 'Cancel')}
                      >
                        <X className="h-4 w-4" />
                      </button>
                    )}
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setDetail(o);
                      }}
                      className="p-1 text-slate-500"
                      aria-label={L('جزئیات سفارش', 'Order details')}
                    >
                      <ChevronRight className="h-4 w-4" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!(tab === 'open' ? openOrders : history).length && (
            <div className="py-4 text-center text-xs text-slate-600">{L('چیزی نیست', 'Nothing here')}</div>
          )}
        </div>
      )}
      {detail && detailMarket && (
        <OrderDetailSheet order={detail} market={detailMarket} reasonText={pastReasonText} onClose={closeDetail} />
      )}
    </div>
  );

  if (!isDesktop) {
    // phones / tablets: pair picker on top (opens a list), chart, then book | order form side by side
    return (
      <div className="mx-auto max-w-3xl space-y-1 px-1 py-1 pb-24">
        <div className="relative rounded-xl bg-[#0f1420] px-3 py-2.5" dir="ltr">
          <div className="flex items-center gap-2">
            <button onClick={() => setPickerOpen((v) => !v)} className="flex items-center gap-1.5 text-left" aria-expanded={pickerOpen}>
              {m && <TokenIcon symbol={m.base} logoUrl={meta.logo(m.base)} size={24} />}
              <span className="text-base font-bold text-white">{m?.symbol || '-'}</span>
              <ChevronDown className={`h-4 w-4 text-slate-400 transition-transform ${pickerOpen ? 'rotate-180' : ''}`} />
            </button>
            {pct !== null && (
              <span className={`text-xs font-medium ${pct >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>
                {pct >= 0 ? '+' : ''}
                {pct.toFixed(2)}%
              </span>
            )}
            <span className={`ms-auto text-lg font-semibold tabular-nums ${tick === 'down' ? 'text-rose-400' : 'text-emerald-400'}`}>{fp(nowPrice)}</span>
          </div>
          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px]">{stats(false)}</div>
          {m && m.status !== 'active' && <div className="mt-1 text-xs text-amber-400">{L('فقط لغو', 'cancel only')}</div>}
          {pickerOpen && (
            <div className="absolute inset-x-0 top-full z-30 mt-1 flex max-h-[70vh] flex-col rounded-xl border border-slate-700 bg-[#0f172a] p-2 text-xs shadow-2xl">
              {pairList}
            </div>
          )}
        </div>

        <div className="overflow-hidden rounded-xl bg-[#0f1420]">
          <div className="flex items-center gap-1 p-2 text-xs font-semibold" dir="ltr">
            {(['chart', 'trades'] as const).map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => {
                  setTopTab(k);
                  setTopOpen(true);
                }}
                aria-pressed={topTab === k}
                className={`rounded-md px-3 py-1.5 ${topTab === k ? 'bg-[#242d40] text-white' : 'bg-[#151c2c] text-slate-500'}`}
              >
                {k === 'chart' ? L('چارت', 'Chart') : L('معاملات', 'Trades')}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setTopOpen((v) => !v)}
              aria-expanded={topOpen}
              aria-label={L('باز و بسته کردن چارت', 'Show or hide the chart')}
              className="ms-auto px-4 py-1.5 text-slate-400"
            >
              <ChevronUp className={`h-3.5 w-3.5 transition-transform ${topOpen ? '' : 'rotate-180'}`} />
            </button>
          </div>
          {/* folded, the chart stays loaded: opening it again is instant and keeps the drawings */}
          <div className={topOpen && topTab === 'chart' ? 'h-[380px]' : 'hidden'}>{chartEl}</div>
          {topOpen && topTab === 'trades' && tradesBox(false, true)}
        </div>

        {/* the book stays on the left in every language, as on Futures */}
        <div className="grid grid-cols-[minmax(0,4fr)_minmax(0,6fr)] gap-1" dir="ltr">
          {bookEl(8, 'rounded-xl bg-[#0f1420] p-2')}
          <div dir={textDir()} className="[&>div]:h-full">
            {formEl(true)}
          </div>
        </div>

        {ordersEl}
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-[1920px] space-y-3 px-3 py-3 pb-10">
      {m && (
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1 rounded-xl bg-[#0f1420] px-4 py-3" dir="ltr">
          <div className="flex items-center gap-2">
            <TokenIcon symbol={m.base} logoUrl={meta.logo(m.base)} size={28} />
            <span className="text-lg font-bold text-white">{m.symbol}</span>
            {m.status !== 'active' && <span className="ms-2 text-xs text-amber-400">{L('فقط لغو', 'cancel only')}</span>}
          </div>
          <div className={`text-xl font-semibold tabular-nums transition-colors ${tick === 'down' ? 'text-rose-400' : 'text-emerald-400'}`}>
            {fp(nowPrice)}
          </div>
          {stats(true)}
          <button
            onClick={toggleLayout}
            className="ms-auto flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-300 hover:text-white"
            title={L('جای فرم سفارش و فهرست بازارها را عوض کن', 'Swap the order form and markets sides')}
          >
            <Columns3 className="h-3.5 w-3.5" />
            {L('چیدمان', 'Layout')}
          </button>
        </div>
      )}

      {/*
        Same arrangement as the Futures page: markets | chart + order book / trades, open orders below | order form.
        "Layout" swaps the markets and the order form sides. The side columns end level with the middle one.
      */}
      <div
        className={`grid gap-3 ${
          formLeft
            ? 'grid-cols-[250px_minmax(0,1fr)_236px] xl:grid-cols-[280px_minmax(0,1fr)_262px] 2xl:grid-cols-[320px_minmax(0,1fr)_300px]'
            : 'grid-cols-[236px_minmax(0,1fr)_250px] xl:grid-cols-[262px_minmax(0,1fr)_280px] 2xl:grid-cols-[300px_minmax(0,1fr)_320px]'
        }`}
      >
        <div className={`relative min-h-[560px] ${formLeft ? 'order-3' : ''}`}>
          <div className="absolute inset-0 flex flex-col rounded-xl bg-[#0f1420] p-2 text-xs">{pairList}</div>
        </div>

        <div className="order-2 min-w-0 space-y-3">
          {/* from 1280 px the order book sits next to the chart; on smaller laptops under it, so the chart keeps its width */}
          <div className="grid grid-cols-1 gap-3 xl:h-[560px] xl:grid-cols-[minmax(0,1fr)_250px] 2xl:grid-cols-[minmax(0,1fr)_280px]">
            <div className="h-[460px] min-w-0 overflow-hidden rounded-xl bg-[#0f1420] xl:h-auto">{chartEl}</div>
            <div className="flex h-[420px] min-h-0 flex-col overflow-hidden rounded-xl bg-[#0f1420] xl:h-auto">
              <div className="flex gap-1 border-b border-slate-800 p-1.5 text-xs">
                {(['book', 'trades'] as const).map((k) => (
                  <button
                    key={k}
                    onClick={() => setSideTab(k)}
                    className={`rounded-md px-3 py-1.5 ${sideTab === k ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'}`}
                  >
                    {k === 'book' ? L('دفتر سفارش', 'Order book') : L('معاملات اخیر', 'Last trades')}
                  </button>
                ))}
              </div>
              <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
                {sideTab === 'book' ? bookEl(9, 'flex-1 p-3') : tradesBox(true, true)}
              </div>
            </div>
          </div>
          {ordersEl}
        </div>

        <div className={`${formLeft ? 'order-1' : 'order-3'} [&>div]:h-full`}>{formEl(false)}</div>
      </div>
    </div>
  );
}

function Stat({ k, v, tone }: { k: string; v: string; tone?: 'up' | 'down' }) {
  return (
    <div className="text-xs">
      <span className="text-slate-500">{k} </span>
      <span dir="ltr" className={tone === 'up' ? 'text-emerald-400' : tone === 'down' ? 'text-rose-400' : 'text-slate-200'}>{v}</span>
    </div>
  );
}
