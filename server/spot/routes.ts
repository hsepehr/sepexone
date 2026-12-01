import type { Express, Request, Response } from 'express';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import { parseAmount } from '../payments/withdrawals.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import { createAsset, createMarket, listAssetsAdmin, updateAsset, updateMarket } from './admin.ts';
import {
  cancelAllInMarket,
  cancelOrder,
  getCandles,
  getMarket,
  getOrderBook,
  getRecentTrades,
  getTickers,
  listMarkets,
  listOwnerOrders,
  listOwnerTrades,
  placeOrder,
  SpotError,
  type MarketRow,
  type OrderRow,
  type Side,
} from './engine.ts';

/** Per-user order rate limit (per instance): bursts of 20, refilling 5 per second. */
const buckets = new Map<string, { tokens: number; at: number }>();
function rateLimit(uid: string) {
  const now = Date.now();
  const b = buckets.get(uid) || { tokens: 20, at: now };
  b.tokens = Math.min(20, b.tokens + ((now - b.at) / 1000) * 5);
  b.at = now;
  if (b.tokens < 1) throw new SpotError(429, 'Too many requests, slow down');
  b.tokens -= 1;
  buckets.set(uid, b);
  if (buckets.size > 50000) buckets.clear();
}

function marketView(m: MarketRow) {
  return {
    symbol: m.symbol,
    base: m.base_asset,
    quote: m.quote_asset,
    baseDecimals: m.base_decimals,
    quoteDecimals: m.quote_decimals,
    priceTick: m.price_tick,
    qtyStep: m.qty_step,
    minOrder: m.min_order_base,
    maxOrder: m.max_order_base,
    minNotional: m.min_notional,
    makerFeeBps: m.maker_fee_bps,
    takerFeeBps: m.taker_fee_bps,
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
      const [markets, tickers] = await Promise.all([listMarkets(), getTickers()]);
      const byS = new Map(tickers.map((t) => [t.symbol, t]));
      res.set('Cache-Control', 'public, max-age=2');
      res.json({ markets: markets.map((m) => ({ ...marketView(m), ticker: byS.get(m.symbol) || null })) });
    } catch (err) {
      fail(res, err, 'Could not load markets');
    }
  });

  app.get('/api/spot/orderbook', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const symbol = symbolParam(req);
      res.set('Cache-Control', 'public, max-age=1');
      res.json({ symbol, ...(await getOrderBook(symbol, Number(req.query.depth) || 50)) });
    } catch (err) {
      fail(res, err, 'Could not load order book');
    }
  });

  app.get('/api/spot/trades', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const symbol = symbolParam(req);
      res.set('Cache-Control', 'public, max-age=1');
      res.json({ symbol, trades: await getRecentTrades(symbol, Number(req.query.limit) || 50) });
    } catch (err) {
      fail(res, err, 'Could not load trades');
    }
  });

  app.get('/api/spot/candles', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const symbol = symbolParam(req);
      res.set('Cache-Control', 'public, max-age=5');
      res.json({ symbol, candles: await getCandles(symbol, String(req.query.interval || '15m'), Number(req.query.limit) || 200) });
    } catch (err) {
      fail(res, err, 'Could not load candles');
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
        price: amount(b.price, m.quote_decimals, 'price'),
        baseQty: amount(b.quantity, m.base_decimals, 'quantity'),
        quoteBudget: amount(b.quoteAmount, m.quote_decimals, 'quoteAmount'),
        clientOrderId: b.clientOrderId ? String(b.clientOrderId) : undefined,
      });
      res.status(result.duplicate ? 200 : 201).json({
        order: orderView(result.order),
        trades: result.trades.map((t) => ({ id: t.id, price: t.price, base: t.base_amount, quote: t.quote_amount })),
        duplicate: result.duplicate,
      });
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
      res.json({ assets: await listAssetsAdmin() });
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

  app.get('/api/admin/spot/markets', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      await requireAdmin(req, deps);
      const rows = await listMarkets(getPool(), true);
      res.json({ markets: rows.map((m) => ({ ...marketView(m), maxOpenOrders: m.max_open_orders, displayOrder: m.display_order })) });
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
