import type { Express, Request, Response } from 'express';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import { parseAmount } from '../payments/withdrawals.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import {
  createAsset,
  createMarket,
  deleteAsset,
  getPoolAdmin,
  listAssetsAdmin,
  movePoolInventory,
  setPool,
  updateAsset,
  updateMarket,
} from './admin.ts';
import { depth as ammDepth, loadPool, spotPrice } from './amm.ts';
import { mmMoveFunds, mmOverview, mmStopAll, mmUpdate } from './marketMaker.ts';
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
  previewOrder,
  SpotError,
  type MarketRow,
  type OrderRow,
  type Side,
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
      const out = [];
      for (const m of markets) {
        const p = await loadPool(getPool(), m.symbol);
        const poolPrice = p?.enabled ? spotPrice(p, m.base_decimals).toString() : null;
        const t = byS.get(m.symbol) || null;
        out.push({
          ...marketView(m),
          pool: !!p?.enabled,
          // the price users see: pool price if there is a pool, else last trade, else best bid/ask
          price: poolPrice ?? t?.last ?? t?.bestAsk ?? t?.bestBid ?? null,
          ticker: t ? { ...t, poolPrice } : null,
        });
      }
      res.set('Cache-Control', 'public, max-age=2');
      res.json({ markets: out });
    } catch (err) {
      fail(res, err, 'Could not load markets');
    }
  });

  app.get('/api/spot/orderbook', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const symbol = symbolParam(req);
      const n = Math.max(1, Math.min(50, Number(req.query.depth) || 20));
      const book = await getOrderBook(symbol, n);
      const m = await getMarket(symbol);
      const p = m ? await loadPool(getPool(), symbol) : null;
      let poolPrice: string | null = null;
      if (m && p?.enabled) {
        // show the pool's liquidity as price levels (0.5% apart) merged into the book
        const d = ammDepth(p, m.base_decimals, BigInt(m.price_tick), n, 50n);
        poolPrice = d.mid.toString();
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
      res.set('Cache-Control', 'public, max-age=1');
      res.json({ symbol, poolPrice, ...book });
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
        price: amount(q.price, m.quote_decimals, 'price'),
        baseQty: amount(q.quantity, m.base_decimals, 'quantity'),
        quoteBudget: amount(q.quoteAmount, m.quote_decimals, 'quoteAmount'),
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
      res.json(
        await setPool(
          symbolParam(req),
          {
            enabled: b.enabled,
            baseReserve: b.baseReserve !== undefined ? String(b.baseReserve) : undefined,
            quoteReserve: b.quoteReserve !== undefined ? String(b.quoteReserve) : undefined,
            dailySellCap: b.dailySellCap !== undefined ? String(b.dailySellCap) : undefined,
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
