import type { Express, Request, Response } from 'express';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import { parseAmount } from '../payments/withdrawals.ts';
import { syncSoon } from '../points/points.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import {
  createAsset,
  createMarket,
  deleteAsset,
  getPoolAdmin,
  listAssetsAdmin,
  movePoolInventory,
  setPool,
  setPriceFeed,
  updateAsset,
  updateMarket,
  MIN_PRICE_UNITS,
  autoPrecision,
} from './admin.ts';
import { anchorPool, depth as ammDepth, housePrice, loadPool, spotPrice, type Pool } from './amm.ts';
import { assetUsdPrice, chartFeed, INTERVAL_SEC, livePrice, marketCandles, stats24h, type LivePrice } from './oracle.ts';
import { displayPrices } from './displayPrices.ts';
import { cachedMarket, marketVersion, setBotOn } from './marketCache.ts';
import { mmMoveFunds, mmOverview, mmStopAll, mmUpdate } from './marketMaker.ts';
import {
  cancelAllInMarket,
  cancelOrder,
  getCandles,
  getMarket,
  getOwnerOrder,
  getOrderBook,
  getRecentTrades,
  getTickers,
  houseSweep,
  listMarkets,
  listOwnerOrders,
  listOwnerTrades,
  placeOrder,
  previewOrder,
  SpotError,
  type MarketRow,
  type OrderRow,
  type Side,
  routedHousePools,
} from './engine.ts';

/** Per-user order rate limit (per instance): bursts of 20, refilling 5 per second. */
const buckets = new Map<string, { tokens: number; at: number }>();
function rateLimit(uid: string, perSec = 5, burst = 20) {
  const now = Date.now();
  const b = buckets.get(uid) || { tokens: burst, at: now };
  b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * perSec);
  b.at = now;
  if (b.tokens < 1) throw new SpotError(429, 'Too many requests, slow down');
  b.tokens -= 1;
  buckets.set(uid, b);
  if (buckets.size > 50000) buckets.clear();
}

/** Client IP on Cloud Run: the last X-Forwarded-For entry is added by Google's front end (earlier ones can be forged). */
function clientIp(req: Request): string {
  const xff = String(req.headers['x-forwarded-for'] || '');
  const parts = xff.split(',').map((x) => x.trim()).filter(Boolean);
  return parts[parts.length - 1] || req.socket.remoteAddress || 'unknown';
}

const optionalNumber = (v: unknown) => (v === undefined || v === null || v === '' ? undefined : Number(v));

function marketView(m: MarketRow) {
  return {
    symbol: m.symbol,
    base: m.base_asset,
    quote: m.quote_asset,
    baseDecimals: m.base_decimals,
    quoteDecimals: m.quote_decimals,
    priceDecimals: m.price_decimals,
    priceTick: m.price_tick,
    qtyStep: m.qty_step,
    minOrder: m.min_order_base,
    maxOrder: m.max_order_base,
    minNotional: m.min_notional,
    makerFeeBps: m.maker_fee_bps,
    takerFeeBps: m.taker_fee_bps,
    /** price impact limit of market orders (admin setting); impactMarket: the market it is set on, when another */
    maxImpactBps: m.max_impact_bps,
    impactMarket: m.impact_market,
    status: m.status,
  };
}

function orderView(o: OrderRow) {
  return {
    id: o.public_id,
    clientOrderId: o.client_order_id,
    market: o.market,
    side: o.side,
    type: o.type,
    tif: o.tif,
    price: o.price,
    quantity: o.base_qty,
    quoteAmount: o.quote_budget,
    filled: o.filled_base,
    filledQuote: o.filled_quote,
    fee: o.fee_paid,
    status: o.status,
    cancelReason: o.cancel_reason,
    createdAt: o.created_at,
    updatedAt: o.updated_at,
  };
}

/** The pool as users meet it right now: an oracle pool centred on the live price, one side each. */
function housePools(p: Pool | null, live: LivePrice | null, bd: number): { bid: Pool; ask: Pool } | null {
  if (!p?.enabled) return null;
  if (p.priceMode !== 'oracle') return { bid: p, ask: p };
  if (!live?.tradable) return null;
  const bid = housePrice(live.price, p.spreadBps, 'sell');
  const ask = housePrice(live.price, p.spreadBps, 'buy');
  // a price of a few units (too few price decimals for a tiny token) leaves no room for the spread: no house quote
  if (bid <= 0n || ask <= 0n) return null;
  return { bid: anchorPool(p, bid, bd), ask: anchorPool(p, ask, bd) };
}

/**
 * True when the market's price has fewer than 3 significant digits in its price unit (e.g. a $0.00000099 token on
 * a 6-decimal market shows as 1): the price is rounded and the house cannot quote around it. Fix: raise price decimals.
 */
const priceTooCoarse = (price: bigint | string | null | undefined) => price !== null && price !== undefined && BigInt(price) > 0n && BigInt(price) < MIN_PRICE_UNITS;

const liveView = (l: LivePrice | null) =>
  l ? { price: l.price.toString(), source: l.source, status: l.status, at: new Date(l.at).toISOString() } : null;

/**
 * At most one house sweep per market every few seconds, started by page views (no background polling).
 * When the house could not fill anything (empty pool, daily cap), it is not asked again until something
 * changes or SWEEP_RETRY_MS passes: each try reads the database.
 */
const SWEEP_RETRY_MS = 15 * 60_000;
const lastSweep = new Map<string, { at: number; nothingAt: number | null }>();
function maybeSweep(symbol: string) {
  const now = Date.now();
  const l = lastSweep.get(symbol);
  if (l && now - l.at < (l.nothingAt === marketVersion() ? SWEEP_RETRY_MS : 5000)) return;
  const mine = { at: now, nothingAt: null as number | null };
  lastSweep.set(symbol, mine);
  houseSweep(symbol)
    .then((fills) => {
      if (!fills) mine.nothingAt = marketVersion();
    })
    .catch((err) => console.warn(`[spot] house sweep ${symbol}: ${(err as Error).message}`));
}

/** Shared by all visitors through the CDN for a few seconds; browsers always ask the CDN. */
const PUBLIC_CACHE = 'public, max-age=0, s-maxage=5';

/** The market list with each market's own ticker and pool, from memory. */
const marketList = () =>
  cachedMarket('markets', async () => {
    const [markets, tickers, bot] = await Promise.all([
      listMarkets(),
      getTickers(),
      getPool().query('SELECT 1 FROM mm_markets WHERE enabled LIMIT 1'),
    ]);
    setBotOn(!!bot.rowCount);
    const byS = new Map(tickers.map((t) => [t.symbol, t]));
    return Promise.all(markets.map(async (m) => ({ m, t: byS.get(m.symbol) || null, p: await loadPool(getPool(), m.symbol) })));
  });
const cachedTrades = (symbol: string, limit: number) => {
  const n = Math.max(1, Math.min(200, Math.floor(limit) || 50));
  return cachedMarket(`trades:${symbol}:${n}`, () => getRecentTrades(symbol, n));
};

const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T | null> =>
  Promise.race([p.catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), ms))]);

function symbolParam(req: Request): string {
  const s = String(req.query.symbol || req.body?.symbol || '').toUpperCase();
  if (!/^[A-Z0-9]{2,16}\/[A-Z0-9]{2,16}$/.test(s)) throw new SpotError(400, 'Invalid market symbol');
  return s;
}

const amount = (v: unknown, decimals: number, field: string) => {
  if (v === undefined || v === null || v === '') return undefined;
  try {
    return parseAmount(String(v), decimals);
  } catch (err) {
    throw new SpotError(400, `${field}: ${(err as Error).message}`);
  }
};

export function registerSpotRoutes(app: Express, deps: SecureRouteDeps): void {
  const needLedger = (res: Response) => {
    if (isLedgerConfigured()) return true;
    res.status(503).json({ error: 'Exchange is not configured yet' });
    return false;
  };

  /* ---------- public market data ---------- */
  app.get('/api/spot/markets', async (_req, res) => {
    try {
      if (!needLedger(res)) return;
      const list = await marketList();
      const out = [];
      const rows = await Promise.all(
        list.map(async ({ m, t, p }) => {
          // one market's bad state must never take the whole list (and the Spot page) down
          try {
            // a routed pair (KAFN/GRAM): priced from its two pools exactly as orders fill, no outside price of its own
            const routed = p?.routeMarket ? await withTimeout(routedHousePools(getPool(), m.symbol), 6000) : null;
            const [live, stats, chart] = await Promise.all([
              p?.routeMarket ? null : withTimeout(livePrice(m.symbol, getPool(), { display: true }), 4000),
              // never hold the whole page for these: when they come later, the next refresh (10 s) has them
              withTimeout(stats24h(m.symbol), 800),
              chartFeed(m.symbol).catch(() => null),
            ]);
            const house = p?.routeMarket ? routed : housePools(p, live, m.price_base_decimals);
            const poolPrice = routed
              ? spotPrice(routed.mid, m.price_base_decimals).toString()
              : house && p?.priceMode !== 'oracle'
                ? spotPrice(house.ask, m.price_base_decimals).toString()
                : null;
            return {
              ...marketView(m),
              pool: p?.routeMarket ? !!routed : !!p?.enabled,
              // someone to trade with: the house pool, or orders in the book. The Spot page lists every pair and warns on the others.
              tradable: !!p?.enabled || !!t?.bestBid || !!t?.bestAsk,
              priceMode: p?.enabled ? p.priceMode : null,
              // the price users see: live market price, else the virtual pool's price, else last trade / best bid / ask
              price: live?.price.toString() ?? poolPrice ?? t?.last ?? t?.bestAsk ?? t?.bestBid ?? null,
              live: liveView(live),
              // 24 h change / high / low of the outside market (whole quote per whole base)
              market24h: stats,
              // where the browser fetches chart candles itself (Binance / STON.fi pool); null = this exchange's trades
              chart,
              ticker: t ? { ...t, poolPrice } : null,
            };
          } catch (err) {
            console.warn(`[spot] market ${m.symbol}: ${(err as Error).message}`);
            return { ...marketView(m), pool: false, tradable: true, priceMode: null, price: t?.last ?? null, live: null, market24h: null, chart: null, ticker: t };
          }
        }),
      );
      out.push(...rows);
      res.set('Cache-Control', PUBLIC_CACHE);
      res.json({ markets: out });
    } catch (err) {
      fail(res, err, 'Could not load markets');
    }
  });

  // USD value of one whole token of everything on the exchange, for the wallet page
  app.get('/api/spot/prices', async (_req, res) => {
    try {
      if (!needLedger(res)) return;
      const prices = await displayPrices();
      res.set('Cache-Control', PUBLIC_CACHE);
      res.json({ prices });
    } catch (err) {
      fail(res, err, 'Could not load prices');
    }
  });

  app.get('/api/spot/orderbook', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const symbol = symbolParam(req);
      const n = Math.max(1, Math.min(50, Math.floor(Number(req.query.depth)) || 20));
      // trades=N adds the latest trades, so the page needs one request instead of two
      const nTrades = Number(req.query.trades) || 0;
      const [stored, trades] = await Promise.all([
        cachedMarket(`book:${symbol}:${n}`, async () => {
          const [levels, market, pool] = await Promise.all([getOrderBook(symbol, n), getMarket(symbol), loadPool(getPool(), symbol)]);
          return { levels, market, pool };
        }),
        nTrades > 0 ? cachedTrades(symbol, nTrades) : undefined,
      ]);
      // a copy: the house's levels are merged in below
      const book = { ...stored.levels };
      const m = stored.market;
      const p = m ? stored.pool : null;
      const routed = m && p?.routeMarket ? await withTimeout(routedHousePools(getPool(), symbol), 6000) : null;
      const live = m && !p?.routeMarket ? await withTimeout(livePrice(symbol, getPool(), { display: true }), 4000) : null;
      const house = m ? (p?.routeMarket ? routed : housePools(p, live, m.price_base_decimals)) : null;
      let poolPrice: string | null = null;
      let houseBid: string | null = null;
      let houseAsk: string | null = null;
      if (m && house) {
        // show the house's liquidity as price levels merged into the book
        const step = p!.priceMode === 'oracle' ? 20n : 50n;
        const db = ammDepth(house.bid, m.price_base_decimals, BigInt(m.price_tick), n, step);
        const da = ammDepth(house.ask, m.price_base_decimals, BigInt(m.price_tick), n, step);
        const d = { mid: live?.price ?? (routed ? spotPrice(routed.mid, m.price_base_decimals) : db.mid), bids: db.bids, asks: da.asks };
        poolPrice = d.mid.toString();
        houseBid = db.mid.toString();
        houseAsk = da.mid.toString();
        // users' resting orders the market has reached are filled by the house
        if (p!.priceMode === 'oracle') {
          const bb = book.bids[0] ? BigInt(book.bids[0].price) : null;
          const ba = book.asks[0] ? BigInt(book.asks[0].price) : null;
          if ((bb !== null && bb >= da.mid) || (ba !== null && ba <= db.mid)) maybeSweep(symbol);
        }
        const merge = (lv: typeof book.bids, extra: Array<{ price: bigint; base: bigint }>, desc: boolean) => {
          const map = new Map<string, { price: string; base: bigint; orders: number }>();
          for (const l of lv) map.set(l.price, { price: l.price, base: BigInt(l.base), orders: l.orders });
          for (const e of extra) {
            const k = e.price.toString();
            const cur = map.get(k) || { price: k, base: 0n, orders: 0 };
            cur.base += e.base;
            map.set(k, cur);
          }
          return [...map.values()]
            .sort((a, b) => (BigInt(a.price) < BigInt(b.price) ? (desc ? 1 : -1) : desc ? -1 : 1))
            .slice(0, n)
            .map((l) => ({ price: l.price, base: l.base.toString(), orders: l.orders }));
        };
        book.bids = merge(book.bids, d.bids, true);
        book.asks = merge(book.asks, d.asks, false);
      }
      res.set('Cache-Control', PUBLIC_CACHE);
      res.json({ symbol, poolPrice, price: live?.price.toString() ?? poolPrice, live: liveView(live), houseBid, houseAsk, ...book, trades });
    } catch (err) {
      fail(res, err, 'Could not load order book');
    }
  });

  app.get('/api/spot/trades', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const symbol = symbolParam(req);
      res.set('Cache-Control', PUBLIC_CACHE);
      res.json({ symbol, trades: await cachedTrades(symbol, Number(req.query.limit)) });
    } catch (err) {
      fail(res, err, 'Could not load trades');
    }
  });

  app.get('/api/spot/candles', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const symbol = symbolParam(req);
      const interval = String(req.query.interval || '15m');
      if (!INTERVAL_SEC[interval]) throw new SpotError(400, 'Unsupported interval');
      const limit = Math.max(10, Math.min(1000, Number(req.query.limit) || 300));
      const m = await cachedMarket(`market:${symbol}`, () => getMarket(symbol));
      if (!m) throw new SpotError(404, 'Unknown market');
      // our own trades give the volume bars (real volume only); the outside market gives the price candles
      const [outside, own] = await Promise.all([
        withTimeout(marketCandles(symbol, interval, limit), 8000),
        cachedMarket(`candles:${symbol}:${interval}:${limit}`, () => getCandles(symbol, interval, limit)),
      ]);
      const qd = 10 ** m.price_decimals;
      const bd = 10 ** m.base_decimals;
      const volume = own.map((c) => ({ t: Math.floor(new Date(c.t).getTime() / 1000), v: Number(c.v) / bd }));
      const candles =
        outside && outside.candles.length
          ? outside.candles
          : own.map((c) => ({
              t: Math.floor(new Date(c.t).getTime() / 1000),
              o: Number(c.o) / qd,
              h: Number(c.h) / qd,
              l: Number(c.l) / qd,
              c: Number(c.c) / qd,
            }));
      res.set('Cache-Control', PUBLIC_CACHE);
      res.json({ symbol, interval, source: outside?.candles.length ? outside.source : 'trades', candles, volume });
    } catch (err) {
      fail(res, err, 'Could not load candles');
    }
  });

  /* ---------- order preview: what an order would get right now ---------- */
  app.get('/api/spot/preview', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      rateLimit(`ip:${clientIp(req)}`, 10, 30);
      const symbol = symbolParam(req);
      const m = await getMarket(symbol);
      if (!m) throw new SpotError(404, 'Unknown market');
      const q = req.query;
      const preview = await previewOrder({
        market: symbol,
        side: String(q.side) as Side,
        type: String(q.type) as 'limit' | 'market',
        price: amount(q.price, m.price_decimals, 'price'),
        baseQty: amount(q.quantity, m.base_decimals, 'quantity'),
        quoteBudget: amount(q.quoteAmount, m.quote_decimals, 'quoteAmount'),
        maxImpactBps: optionalNumber(q.maxImpactBps),
      });
      res.json({ symbol, preview });
    } catch (err) {
      fail(res, err, 'Could not preview order');
    }
  });

  /* ---------- user orders ---------- */
  app.post('/api/spot/orders', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      rateLimit(user.uid);
      const symbol = symbolParam(req);
      const m = await getMarket(symbol);
      if (!m) throw new SpotError(404, 'Unknown market');
      const b = req.body || {};
      const result = await placeOrder({
        owner: { type: 'user', id: user.uid },
        market: symbol,
        side: String(b.side) as Side,
        type: String(b.type) as 'limit' | 'market',
        tif: b.tif ? (String(b.tif) as 'GTC' | 'IOC' | 'POST_ONLY') : undefined,
        price: amount(b.price, m.price_decimals, 'price'),
        baseQty: amount(b.quantity, m.base_decimals, 'quantity'),
        quoteBudget: amount(b.quoteAmount, m.quote_decimals, 'quoteAmount'),
        clientOrderId: b.clientOrderId ? String(b.clientOrderId) : undefined,
        maxImpactBps: optionalNumber(b.maxImpactBps),
      });
      res.status(result.duplicate ? 200 : 201).json({
        order: orderView(result.order),
        trades: result.trades.map((t) => ({ id: t.id, price: t.price, base: t.base_amount, quote: t.quote_amount })),
        duplicate: result.duplicate,
      });
      if (result.trades.length && !result.duplicate) syncSoon();
    } catch (err) {
      fail(res, err, 'Could not place order');
    }
  });

  app.post('/api/spot/orders/:id/cancel', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      rateLimit(user.uid);
      const o = await cancelOrder({ type: 'user', id: user.uid }, String(req.params.id));
      res.json({ order: orderView(o) });
    } catch (err) {
      fail(res, err, 'Could not cancel order');
    }
  });

  app.get('/api/spot/orders', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const market = req.query.symbol ? symbolParam(req) : undefined;
      const rows = await listOwnerOrders({ type: 'user', id: user.uid }, {
        market,
        live: req.query.live === '1' || req.query.live === 'true',
        limit: Number(req.query.limit) || 100,
      });
      res.json({ orders: rows.map(orderView) });
    } catch (err) {
      fail(res, err, 'Could not load orders');
    }
  });

  /** One order with its fills. Only the owner's side: never who was on the other side. */
  app.get('/api/spot/orders/:id', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const found = await getOwnerOrder({ type: 'user', id: user.uid }, String(req.params.id));
      if (!found) throw new SpotError(404, 'Order not found');
      res.json({
        order: orderView(found.order),
        trades: found.trades.map((t) => ({
          id: t.id,
          role: t.role,
          price: t.price,
          base: t.base_amount,
          quote: t.quote_amount,
          fee: t.fee,
          createdAt: t.created_at,
        })),
      });
    } catch (err) {
      fail(res, err, 'Could not load order');
    }
  });

  app.get('/api/spot/my-trades', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const market = req.query.symbol ? symbolParam(req) : undefined;
      const rows = await listOwnerTrades({ type: 'user', id: user.uid }, { market, limit: Number(req.query.limit) || 100 });
      res.json({
        trades: rows.map((t) => ({
          id: t.id,
          market: t.market,
          side: t.side,
          role: t.role,
          price: t.price,
          base: t.base_amount,
          quote: t.quote_amount,
          fee: t.fee,
          createdAt: t.created_at,
        })),
      });
    } catch (err) {
      fail(res, err, 'Could not load trades');
    }
  });

  /* ---------- admin: tokens and markets ---------- */
  app.get('/api/admin/spot/assets', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      await requireAdmin(req, deps);
      const assets = await listAssetsAdmin();
      // live USD price of each token and its source, so the admin can check it before opening a market
      const priced = await Promise.all(
        assets.map(async (a: { code: string; chain: string; decimals: number; contract_address: string | null }) => {
          const p = await withTimeout(assetUsdPrice({ code: a.code, chain: a.chain, decimals: a.decimals, contract_address: a.contract_address }), 6000);
          return { ...a, usd: p ? { price: p.usd, source: p.source, disputed: p.disputed ?? null } : null };
        }),
      );
      res.json({ assets: priced });
    } catch (err) {
      fail(res, err, 'Could not load assets');
    }
  });

  app.post('/api/admin/spot/assets', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      res.status(201).json(await createAsset(req.body || {}, admin.uid));
    } catch (err) {
      fail(res, err, 'Could not add asset');
    }
  });

  app.patch('/api/admin/spot/assets/:code', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      res.json(await updateAsset(String(req.params.code).toUpperCase(), req.body || {}, admin.uid));
    } catch (err) {
      fail(res, err, 'Could not update asset');
    }
  });

  app.delete('/api/admin/spot/assets/:code', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      res.json(await deleteAsset(String(req.params.code), admin.uid));
    } catch (err) {
      fail(res, err, 'Could not delete asset');
    }
  });

  app.get('/api/admin/spot/markets', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      await requireAdmin(req, deps);
      const rows = await listMarkets(getPool(), true);
      const lives = await Promise.all(rows.map((m) => withTimeout(livePrice(m.symbol), 3000)));
      res.json({
        markets: rows.map((m, i) => ({
          ...marketView(m),
          maxOpenOrders: m.max_open_orders,
          displayOrder: m.display_order,
          livePrice: lives[i]?.price.toString() ?? null,
          priceTooCoarse: priceTooCoarse(lives[i]?.price),
        })),
      });
    } catch (err) {
      fail(res, err, 'Could not load markets');
    }
  });

  app.post('/api/admin/spot/markets', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      res.status(201).json(await createMarket(req.body || {}, admin.uid));
    } catch (err) {
      fail(res, err, 'Could not create market');
    }
  });

  app.patch('/api/admin/spot/markets', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const { symbol: _s, ...patch } = req.body || {};
      res.json(await updateMarket(symbolParam(req), patch, admin.uid));
    } catch (err) {
      fail(res, err, 'Could not update market');
    }
  });

  // halted market: set price decimals, tick, lot and minimum from the live price in one go
  app.post('/api/admin/spot/markets/auto-precision', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      res.json(await autoPrecision(symbolParam(req), admin.uid));
    } catch (err) {
      fail(res, err, 'Could not set the market precision');
    }
  });

  app.get('/api/admin/spot/pool', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      await requireAdmin(req, deps);
      res.json(await getPoolAdmin(symbolParam(req)));
    } catch (err) {
      fail(res, err, 'Could not load pool');
    }
  });

  app.patch('/api/admin/spot/pool', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const b = req.body || {};
      const feed = b.feed && typeof b.feed === 'object' ? b.feed : null;
      if (feed) await setPriceFeed(symbolParam(req), feed, admin.uid);
      if (b.maxImpactBps !== undefined) await updateMarket(symbolParam(req), { maxImpactBps: b.maxImpactBps }, admin.uid);
      const poolKeys = ['enabled', 'baseReserve', 'quoteReserve', 'dailySellCap', 'priceMode', 'spreadBps',
        'autoMode', 'minDexLiquidityUsd', 'maxTradeBps', 'dailyCapBps', 'guardAction', 'jumpGuard'];
      if (!poolKeys.some((k) => b[k] !== undefined)) {
        res.json(await getPoolAdmin(symbolParam(req)));
        return;
      }
      res.json(
        await setPool(
          symbolParam(req),
          {
            enabled: b.enabled,
            baseReserve: b.baseReserve !== undefined ? String(b.baseReserve) : undefined,
            quoteReserve: b.quoteReserve !== undefined ? String(b.quoteReserve) : undefined,
            dailySellCap: b.dailySellCap !== undefined ? String(b.dailySellCap) : undefined,
            priceMode: b.priceMode !== undefined ? String(b.priceMode) : undefined,
            spreadBps: b.spreadBps,
            autoMode: b.autoMode,
            minDexLiquidityUsd: b.minDexLiquidityUsd,
            maxTradeBps: b.maxTradeBps,
            dailyCapBps: b.dailyCapBps,
            guardAction: b.guardAction,
            jumpGuard: b.jumpGuard,
          },
          admin.uid,
        ),
      );
    } catch (err) {
      fail(res, err, 'Could not update pool');
    }
  });

  app.post('/api/admin/spot/pool/inventory', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const b = req.body || {};
      res.json(
        await movePoolInventory(symbolParam(req), String(b.asset || '').toUpperCase(), String(b.amount || ''), b.direction, admin.uid),
      );
    } catch (err) {
      fail(res, err, 'Could not move pool inventory');
    }
  });

  /* ---------- admin: market-maker bot ---------- */
  app.get('/api/admin/spot/mm', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      await requireAdmin(req, deps);
      res.json(await mmOverview());
    } catch (err) {
      fail(res, err, 'Could not load the market maker');
    }
  });

  app.patch('/api/admin/spot/mm', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const { symbol: _s, ...patch } = req.body || {};
      res.json(await mmUpdate(symbolParam(req), patch, admin.uid));
    } catch (err) {
      fail(res, err, 'Could not update the market maker');
    }
  });

  app.post('/api/admin/spot/mm/funds', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const b = req.body || {};
      res.json(await mmMoveFunds(String(b.asset || '').toUpperCase(), String(b.amount || ''), b.direction, admin.uid));
    } catch (err) {
      fail(res, err, 'Could not move market maker funds');
    }
  });

  app.post('/api/admin/spot/mm/stop', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      res.json(await mmStopAll(admin.uid));
    } catch (err) {
      fail(res, err, 'Could not stop the market maker');
    }
  });

  app.post('/api/admin/spot/markets/cancel-all', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      res.json({ cancelled: await cancelAllInMarket(symbolParam(req), `admin:${admin.uid}`) });
    } catch (err) {
      fail(res, err, 'Could not cancel orders');
    }
  });
}
