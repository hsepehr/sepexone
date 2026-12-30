/**
 * Spot order book and matching engine. Generic: works for every market in the `markets` table.
 *
 * Safety model
 *  - One market is matched by one database transaction at a time (transaction-scoped advisory
 *    lock per market), so two orders can never consume the same liquidity.
 *  - Every order locks its funds in the ledger before it can match; every fill is one balanced
 *    ledger transaction; leftovers are unlocked when the order ends. The database rejects any
 *    attempt to spend more than is locked (no negative balances).
 *  - Price-time priority, maker price, self-trade prevention (the incoming order is cancelled
 *    instead of trading with its owner's own resting order), market orders have a price band.
 *  - Amounts are integers in smallest units; prices are quote smallest-units per 1 whole base token.
 */
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { marketsChanged } from './marketCache.ts';
import {
  isRetryablePgError,
  LedgerError,
  postTransactionInClient,
  SYSTEM,
  toLedgerError,
  type AccountRef,
  type OwnerType,
} from '../ledger/ledger.ts';
import {
  addPayout,
  ammAccount,
  anchorPool,
  housePrice,
  baseForBudget,
  baseToPrice,
  costToBuy,
  dailyCap,
  inventory,
  loadPool,
  paidToday,
  payoutRoomToday,
  poolOwnerId,
  proceedsOfSell,
  routedReserves,
  saveReserves,
  spotPrice,
  type Pool,
} from './amm.ts';
import { dexLiquidityUsd, poolTradePrice, tradablePrice } from './oracle.ts';
import { poolAlert } from './poolAlerts.ts';

/**
 * Reference price for house pools in 'oracle' mode (null = no usable price: the house does not trade).
 * Replaceable for tests.
 */
type HousePriceProvider = (symbol: string, db: pg.Pool | pg.PoolClient) => Promise<bigint | null>;
let houseReference: HousePriceProvider = tradablePrice;
export function setHousePriceProvider(f: HousePriceProvider | null) {
  houseReference = f ?? tradablePrice;
}

/** Default minimum DEX liquidity for an auto pool without its own setting (admin: project_listing_settings). */
async function defaultMinDexLiquidity(db: pg.Pool): Promise<number> {
  const r = await db.query<{ v: string }>('SELECT min_dex_liquidity_usd::text AS v FROM project_listing_settings WHERE id').catch(() => null);
  return Number(r?.rows[0]?.v ?? 0) || 0;
}

/**
 * The market's house reference price, fetched BEFORE the market transaction (no network wait inside it).
 * 'oracle' pools: the live price. Auto pools (projects): the live DEX price while the token's DEX liquidity is
 * at least the pool's minimum, else null (the pool then prices itself from its reserves). A pool without the
 * jump guard trades an unconfirmed jump at the new price (and the admin is alerted).
 */
async function referenceFor(db: pg.Pool, symbol: string): Promise<bigint | null> {
  const r = await db.query<{ price_mode: string; auto_mode: boolean; jump_guard: boolean; min_liq: string | null }>(
    'SELECT price_mode, auto_mode, jump_guard, min_dex_liquidity_usd::text AS min_liq FROM amm_pools WHERE market = $1 AND enabled AND route_market IS NULL',
    [symbol],
  );
  const p = r.rows[0];
  if (!p) return null;
  if (p.auto_mode) {
    const min = p.min_liq !== null ? Number(p.min_liq) : await defaultMinDexLiquidity(db);
    const liq = await dexLiquidityUsd(symbol, db).catch(() => 0);
    if (!(liq > 0) || liq < min) return null;
  } else if (p.price_mode !== 'oracle') {
    return null;
  }
  if (houseReference !== tradablePrice || p.jump_guard) return houseReference(symbol, db).catch(() => null);
  return poolTradePrice(symbol, db, false, (kind, msg) => poolAlert(symbol, kind, `traded through a ${kind} (guard off): ${msg}`)).catch(() => null);
}

/** Reference prices of the two pools a routed market (a project's second pair) trades through. */
export interface RouteRefs {
  prim: bigint | null;
  bridge: bigint | null;
}

/** For a routed market: the reference prices of its project pool and its bridge pool (before the transaction). */
async function routeRefsFor(db: pg.Pool, symbol: string): Promise<RouteRefs | null> {
  const r = await db.query<{ route_market: string; bridge_market: string }>(
    'SELECT route_market, bridge_market FROM amm_pools WHERE market = $1 AND enabled AND route_market IS NOT NULL',
    [symbol],
  );
  const row = r.rows[0];
  if (!row) return null;
  const [prim, bridge] = await Promise.all([referenceFor(db, row.route_market), referenceFor(db, row.bridge_market)]);
  return { prim, bridge };
}

/**
 * A routed market's two pools inside one fill. Example KAFN/GRAM: prim = the project's KAFN/USDT pool,
 * bridge = the exchange's GRAM/USDT pool. A buy: the user's GRAM is sold to the bridge, its USDT buys KAFN from
 * the project pool. A sell: the reverse. Both in one ledger transaction: all or nothing.
 */
interface Route {
  primM: MarketRow;
  bridgeM: MarketRow;
  prim: Pool;
  bridge: Pool;
}
type TakerPoolT = Pool & { route?: Route };

/**
 * Exact amounts of one routed fill of `b` base: `q` in the routed market's quote (GRAM) the user pays (buy) or
 * gets (sell), and `u` in the project pool's quote (USDT) that moves between the two pools. q = 0: not possible.
 */
function routedQuote(r: Route, isBuy: boolean, b: bigint): { q: bigint; u: bigint } {
  if (b <= 0n) return { q: 0n, u: 0n };
  if (isBuy) {
    if (b >= r.prim.x) return { q: 0n, u: 0n };
    const u = costToBuy(r.prim, b);
    if (u >= r.bridge.y) return { q: 0n, u };
    // the least GRAM the bridge pool takes for u USDT (rounded up: the pool never loses on rounding)
    return { q: ceilDiv(u * r.bridge.x, r.bridge.y - u), u };
  }
  const u = proceedsOfSell(r.prim, b);
  return { q: baseForBudget(r.bridge, u), u };
}

/** 'oracle' or 'curve' right now: an auto pool follows the DEX only while it has a reference price. */
const effectiveMode = (p: Pool, ref: bigint | null): 'curve' | 'oracle' => (p.autoMode ? (ref !== null && ref > 0n ? 'oracle' : 'curve') : p.priceMode);

/**
 * The pool a taker on `side` trades with: a 'curve' pool as stored; an 'oracle' pool re-centred on the
 * house price for that side (reference +/- spread/2), or null when there is no usable reference price.
 */
async function takerPool(c: pg.PoolClient, m: MarketRow, side: Side, ref: bigint | null, rr?: RouteRefs | null): Promise<TakerPoolT | null> {
  const p = await loadPool(c, m.symbol, true);
  if (!p?.enabled) return null;
  if (p.routeMarket && p.bridgeMarket) return routedPool(c, m, p, side, rr ?? null);
  if (effectiveMode(p, ref) !== 'oracle') return p;
  if (ref === null || ref <= 0n) return null;
  const target = housePrice(ref, p.spreadBps, side);
  if (target <= 0n) return null;
  return anchorPool(p, target, m.price_base_decimals);
}

/**
 * A routed market's pool: both underlying pools locked and loaded for this side, and the synthetic reserves
 * (project curve, quote converted at the bridge ratio) used for price limits and display.
 */
async function routedPool(c: pg.PoolClient, m: MarketRow, p: Pool, side: Side, rr: RouteRefs | null): Promise<TakerPoolT | null> {
  // markets locked in one order (a routed order is the only one holding more than one market lock)
  for (const s of [p.routeMarket!, p.bridgeMarket!].sort()) await lockMarket(c, s);
  const primM = await getMarket(p.routeMarket!, c);
  const bridgeM = await getMarket(p.bridgeMarket!, c);
  if (!primM || !bridgeM || primM.status !== 'active' || bridgeM.status !== 'active') return null;
  if (primM.base_asset !== m.base_asset || bridgeM.base_asset !== m.quote_asset || bridgeM.quote_asset !== primM.quote_asset) return null;
  const prim = await takerPool(c, primM, side, rr?.prim ?? null);
  // a buyer of the token sells the routed quote (GRAM) to the bridge pool, a seller buys it from it
  const bridge = await takerPool(c, bridgeM, side === 'buy' ? 'sell' : 'buy', rr?.bridge ?? null);
  if (!prim || !bridge || prim.route || bridge.route) return null;
  return { ...p, ...routedReserves(prim, bridge), route: { primM, bridgeM, prim, bridge } };
}

/**
 * How much of `b` a routed fill may take: the project pool's guards and inventory (like a direct trade on
 * its own market) and the bridge pool's inventory and daily payout room.
 */
async function routedRoom(
  c: pg.PoolClient,
  r: Route,
  isBuy: boolean,
  b: bigint,
  cap: { tradeCap: bigint | null; poolUsed: bigint },
): Promise<{ b: bigint; poolLimited: 'pool_empty' | 'pool_limit' | null; tradeCap: bigint | null }> {
  const { prim, bridge, primM, bridgeM } = r;
  const invP = await inventory(c, primM.symbol, primM.base_asset, primM.quote_asset, prim.ownerId);
  const invB = await inventory(c, bridgeM.symbol, bridgeM.base_asset, bridgeM.quote_asset, bridge.ownerId);
  let poolLimited: 'pool_empty' | 'pool_limit' | null = null;
  let tradeCap = cap.tradeCap;
  const warnP = prim.guardAction === 'warn';
  if (isBuy) {
    if (prim.maxTradeBps > 0) {
      tradeCap ??= (invP.base * BigInt(prim.maxTradeBps)) / 10000n;
      const left = tradeCap > cap.poolUsed ? tradeCap - cap.poolUsed : 0n;
      if (b > left) {
        if (warnP) poolAlert(primM.symbol, 'max_trade', `a buy larger than ${prim.maxTradeBps / 100}% of the pool's ${primM.base_asset}`);
        else {
          b = left;
          poolLimited = 'pool_limit';
        }
      }
    }
    if (b > invP.base) {
      b = invP.base;
      poolLimited = 'pool_empty';
    }
    if (b >= prim.x) b = prim.x - 1n;
    // the bridge pays the USDT out: its inventory and today's payout room
    const paid = await paidToday(c, bridgeM.symbol);
    const capToday = dailyCap(bridge, invB.quote, paid);
    let room = capToday > paid ? capToday - paid : 0n;
    if (bridge.guardAction === 'warn' && bridge.dailyCapBps > 0) {
      if (b > 0n && costToBuy(prim, b) > room) poolAlert(bridgeM.symbol, 'daily_cap', `paid more than ${bridge.dailyCapBps / 100}% of its ${bridgeM.quote_asset} today`);
      room = invB.quote;
    }
    let maxU = room < invB.quote ? room : invB.quote;
    if (maxU >= bridge.y) maxU = bridge.y - 1n;
    if (b > 0n && costToBuy(prim, b) > maxU) {
      b = baseForBudget(prim, maxU > 0n ? maxU : 0n);
      poolLimited = invB.quote <= room ? 'pool_empty' : 'pool_limit';
    }
    return { b, poolLimited, tradeCap };
  }
  const paid = await paidToday(c, primM.symbol);
  const capToday = dailyCap(prim, invP.quote, paid);
  let room = capToday > paid ? capToday - paid : 0n;
  if (warnP && prim.dailyCapBps > 0) {
    if (proceedsOfSell(prim, b) > room) poolAlert(primM.symbol, 'daily_cap', `paid sellers more than ${prim.dailyCapBps / 100}% of its ${primM.quote_asset} today`);
    room = invP.quote;
  }
  if (prim.maxTradeBps > 0) {
    tradeCap ??= (invP.quote * BigInt(prim.maxTradeBps)) / 10000n;
    const perTrade = tradeCap > cap.poolUsed ? tradeCap - cap.poolUsed : 0n;
    if (proceedsOfSell(prim, b) > perTrade) {
      if (warnP) poolAlert(primM.symbol, 'max_trade', `a sell larger than ${prim.maxTradeBps / 100}% of the pool's ${primM.quote_asset}`);
      else if (perTrade < room) room = perTrade;
    }
  }
  let maxQuote = room < invP.quote ? room : invP.quote;
  let empty = invP.quote <= room;
  // the bridge pays the routed quote (GRAM) out of its inventory: the most USDT it can convert
  const maxByBridge = invB.base < bridge.x ? (invB.base * bridge.y) / (bridge.x - invB.base) : maxQuote;
  if (maxByBridge < maxQuote) {
    maxQuote = maxByBridge;
    empty = true;
  }
  if (proceedsOfSell(prim, b) > maxQuote) {
    b = maxQuote < prim.y ? (maxQuote * prim.x) / (prim.y - maxQuote) : b;
    poolLimited = empty ? 'pool_empty' : 'pool_limit';
  }
  return { b, poolLimited, tradeCap };
}

/**
 * What a routed pair shows (order book, header price, admin, bot): the same two pools a taker would trade with,
 * each priced like the engine prices it (an oracle pool at its live reference, not its stored reserves).
 * ask = what a buyer pays (spreads on both pools), bid = what a seller gets, mid = no spread.
 */
export async function routedHousePools(db: pg.Pool, symbol: string): Promise<{ bid: Pool; ask: Pool; mid: Pool } | null> {
  const p = await loadPool(db, symbol);
  if (!p?.enabled || !p.routeMarket || !p.bridgeMarket) return null;
  const primM = await getMarket(p.routeMarket, db);
  const bridgeM = await getMarket(p.bridgeMarket, db);
  const prim = await loadPool(db, p.routeMarket);
  const bridge = await loadPool(db, p.bridgeMarket);
  if (!primM || !bridgeM || !prim?.enabled || !bridge?.enabled || prim.routeMarket || bridge.routeMarket) return null;
  const rr = await routeRefsFor(db, symbol);
  const priced = (q: Pool, qm: MarketRow, ref: bigint | null, side: Side | null): Pool | null => {
    if (effectiveMode(q, ref) !== 'oracle') return q;
    if (ref === null || ref <= 0n) return null;
    const target = side ? housePrice(ref, q.spreadBps, side) : ref;
    return target > 0n ? anchorPool(q, target, qm.price_base_decimals) : null;
  };
  const build = (side: Side | null): Pool | null => {
    const a = priced(prim, primM, rr?.prim ?? null, side);
    // a buyer of the token sells GRAM to the bridge pool, a seller buys GRAM from it
    const b = priced(bridge, bridgeM, rr?.bridge ?? null, side === null ? null : side === 'buy' ? 'sell' : 'buy');
    return a && b ? { ...p, ...routedReserves(a, b), priceMode: 'curve' } : null;
  };
  const ask = build('buy');
  const bid = build('sell');
  const mid = build(null);
  return ask && bid && mid ? { bid, ask, mid } : null;
}

/** A market's pool as shown: a routed pair at its live mid price, any other pool as stored. */
export async function shownPool(db: pg.Pool, symbol: string): Promise<Pool | null> {
  const p = await loadPool(db, symbol);
  if (!p?.routeMarket) return p;
  const r = await routedHousePools(db, symbol);
  return r ? r.mid : { ...p, enabled: false };
}

export class SpotError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type Side = 'buy' | 'sell';
export type OrderType = 'limit' | 'market';
export type Tif = 'GTC' | 'IOC' | 'POST_ONLY';

/** Range of a price impact limit: 0.1% to 90%. The limit itself is markets.max_impact_bps (admin panel). */
export const MIN_IMPACT_BPS = 10;
export const MAX_IMPACT_BPS = 9000;
const MAX_FILLS_PER_ORDER = 500;

export interface MarketRow {
  symbol: string;
  base_asset: string;
  quote_asset: string;
  base_decimals: number;
  quote_decimals: number;
  /** prices are stored in 10^-price_decimals quote tokens per 1 whole base token (>= quote_decimals) */
  price_decimals: number;
  /** base_decimals + price_decimals - quote_decimals: quote units = price * base units / 10^this */
  price_base_decimals: number;
  price_tick: string;
  min_order_base: string;
  qty_step: string;
  max_order_base: string;
  min_notional: string;
  max_open_orders: number;
  maker_fee_bps: number;
  taker_fee_bps: number;
  /** a market order never moves the price further than this from the best price it starts at (admin setting) */
  max_impact_bps: number;
  /** set when the limit above belongs to another market: a project's second pair uses its first market's limit */
  impact_market: string | null;
  status: 'active' | 'cancel_only' | 'halted';
  display_order: number;
}

export interface OrderRow {
  id: string;
  public_id: string;
  owner_type: OwnerType;
  owner_id: string;
  client_order_id: string | null;
  market: string;
  side: Side;
  type: OrderType;
  tif: Tif;
  price: string | null;
  base_qty: string | null;
  quote_budget: string | null;
  filled_base: string;
  filled_quote: string;
  fee_paid: string;
  locked_asset: string;
  locked_total: string;
  locked_remaining: string;
  status: 'open' | 'partially_filled' | 'filled' | 'cancelled';
  cancel_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface TradeRow {
  id: string;
  market: string;
  price: string;
  base_amount: string;
  quote_amount: string;
  taker_side: Side;
  maker_order_id: string;
  taker_order_id: string;
  buyer_fee: string;
  seller_fee: string;
  created_at: Date;
}

export interface Owner {
  type: OwnerType;
  id: string;
}

export interface PlaceOrderInput {
  owner: Owner;
  market: string;
  side: Side;
  type: OrderType;
  tif?: Tif;
  /** limit orders: 10^-price_decimals quote tokens per 1 whole base token */
  price?: bigint;
  /** limit orders and market sells: base units */
  baseQty?: bigint;
  /** market buys: quote units to spend */
  quoteBudget?: bigint;
  clientOrderId?: string;
  /** market orders: the user's own price impact limit in bps; the market's limit still applies above it */
  maxImpactBps?: number;
}

export interface PlaceOrderResult {
  order: OrderRow;
  trades: TradeRow[];
  /** true when clientOrderId matched an existing order and nothing new happened */
  duplicate: boolean;
}

const LIVE = ['open', 'partially_filled'];
const pow10 = (n: number) => 10n ** BigInt(n);
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const min = (a: bigint, b: bigint) => (a < b ? a : b);

/**
 * quote units for `base` base-units at `price` (rounded down). Pass the market's price_base_decimals
 * (base decimals + extra price decimals), not the plain base decimals.
 */
export const quoteOf = (price: bigint, base: bigint, baseDecimals: number) => (price * base) / pow10(baseDecimals);

function available(owner: Owner, asset: string): AccountRef {
  return { ownerType: owner.type, ownerId: owner.id, asset, kind: 'available', sub: '' };
}
function locked(owner: Owner, asset: string): AccountRef {
  return { ownerType: owner.type, ownerId: owner.id, asset, kind: 'locked', sub: 'spot' };
}
const ownerOf = (o: OrderRow): Owner => ({ type: o.owner_type, id: o.owner_id });

const MARKET_SQL = `
  SELECT m.symbol, m.base_asset, m.quote_asset, b.decimals AS base_decimals, q.decimals AS quote_decimals,
         m.price_decimals, b.decimals + m.price_decimals - q.decimals AS price_base_decimals,
         m.price_tick::text, m.min_order_base::text, m.qty_step::text, m.max_order_base::text,
         m.min_notional::text, m.max_open_orders, m.maker_fee_bps, m.taker_fee_bps, m.status, m.display_order,
         coalesce(rm.max_impact_bps, m.max_impact_bps) AS max_impact_bps, rm.symbol AS impact_market
    FROM markets m JOIN assets b ON b.code = m.base_asset JOIN assets q ON q.code = m.quote_asset
    LEFT JOIN amm_pools rp ON rp.market = m.symbol LEFT JOIN markets rm ON rm.symbol = rp.route_market`;

const ORDER_COLS = `id::text, public_id::text, owner_type, owner_id, client_order_id, market, side, type, tif,
  price::text, base_qty::text, quote_budget::text, filled_base::text, filled_quote::text, fee_paid::text,
  locked_asset, locked_total::text, locked_remaining::text, status, cancel_reason, created_at, updated_at`;
const TRADE_COLS = `id::text, market, price::text, base_amount::text, quote_amount::text, taker_side,
  maker_order_id::text, taker_order_id::text, buyer_fee::text, seller_fee::text, created_at`;

export async function getMarket(symbol: string, db: pg.Pool | pg.PoolClient = getPool()): Promise<MarketRow | null> {
  const r = await db.query<MarketRow>(`${MARKET_SQL} WHERE m.symbol = $1`, [symbol]);
  return r.rows[0] || null;
}

export async function listMarkets(db: pg.Pool | pg.PoolClient = getPool(), includeHalted = false): Promise<MarketRow[]> {
  const r = await db.query<MarketRow>(
    `${MARKET_SQL} WHERE b.delisted_at IS NULL AND q.delisted_at IS NULL ${includeHalted ? '' : "AND m.status <> 'halted'"}
      ORDER BY m.display_order, m.symbol`,
  );
  return r.rows;
}

/** The price impact limit of one market order: the user's own, never above the market's. */
export function impactLimitBps(m: Pick<MarketRow, 'max_impact_bps'>, own?: number): number {
  if (own === undefined) return m.max_impact_bps;
  if (!Number.isInteger(own) || own < MIN_IMPACT_BPS || own > MAX_IMPACT_BPS) {
    throw new SpotError(400, `maxImpactBps must be a whole number from ${MIN_IMPACT_BPS} to ${MAX_IMPACT_BPS}`);
  }
  return Math.min(own, m.max_impact_bps);
}

async function lockMarket(c: pg.PoolClient, symbol: string) {
  await c.query('SELECT pg_advisory_xact_lock(727274100, hashtext($1))', [symbol]);
}

async function withMarketTx<T>(pool: pg.Pool, symbol: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await lockMarket(c, symbol);
      const out = await fn(c);
      await c.query('COMMIT');
      marketsChanged();
      return out;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      if (isRetryablePgError(err) && attempt < 4) continue;
      if (err instanceof SpotError) throw err;
      if ((err as { code?: string }).code === '23505') throw new SpotError(409, 'Duplicate order');
      const le = err instanceof LedgerError ? err : toLedgerError(err);
      if (le.code === 'insufficient_funds') throw new SpotError(400, 'Insufficient balance');
      throw err;
    } finally {
      c.release();
    }
  }
}

/* ------------------------------------------------------------------------------------------ */
/* validation                                                                                  */
/* ------------------------------------------------------------------------------------------ */

/** What the owner can use of an asset right now. */
async function balanceOf(c: pg.PoolClient, owner: Owner, asset: string): Promise<bigint> {
  const r = await c.query<{ balance: string }>(
    `SELECT balance::text AS balance FROM accounts WHERE owner_type = $1 AND owner_id = $2 AND asset = $3 AND kind = 'available' AND sub = ''`,
    [owner.type, owner.id, asset],
  );
  return r.rowCount ? BigInt(r.rows[0].balance) : 0n;
}

/**
 * `sellAll`: the order sells everything the owner has of the token (in whole lots). Such a sell may be below the
 * market minimum, so a holder can always sell what they have, e.g. after a buy by amount that filled less than
 * the minimum quantity, or the rest after a partial sell.
 */
/** true when a sell is below the market minimum but is all the owner holds of the token (rounded down to lots). */
async function sellsEverything(c: pg.PoolClient, m: MarketRow, input: PlaceOrderInput): Promise<boolean> {
  if (input.side !== 'sell' || input.baseQty === undefined || input.baseQty <= 0n) return false;
  if (input.baseQty >= BigInt(m.min_order_base) && (input.type !== 'limit' || input.price === undefined ||
      quoteOf(input.price, input.baseQty, m.price_base_decimals) >= BigInt(m.min_notional))) return false;
  const have = await balanceOf(c, input.owner, m.base_asset);
  const step = BigInt(m.qty_step);
  return have > 0n && input.baseQty === have - (have % step);
}

function validateOrder(m: MarketRow, input: PlaceOrderInput, sellAll = false): { lockAsset: string; lockAmount: bigint | null; tif: Tif } {
  if (input.side !== 'buy' && input.side !== 'sell') throw new SpotError(400, 'side must be buy or sell');
  if (input.type !== 'limit' && input.type !== 'market') throw new SpotError(400, 'type must be limit or market');
  if (input.clientOrderId !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(input.clientOrderId)) {
    throw new SpotError(400, 'Invalid clientOrderId');
  }
  const tif: Tif = input.type === 'market' ? 'IOC' : input.tif || 'GTC';
  if (!['GTC', 'IOC', 'POST_ONLY'].includes(tif)) throw new SpotError(400, 'Invalid time in force');
  if (m.status !== 'active') throw new SpotError(409, `Market ${m.symbol} is not accepting new orders`);

  const step = BigInt(m.qty_step);
  const checkQty = (q: bigint) => {
    if (q <= 0n) throw new SpotError(400, 'Quantity must be positive');
    if (q % step !== 0n) throw new SpotError(400, 'Quantity is not a multiple of the lot size');
    if (q < BigInt(m.min_order_base) && !sellAll) throw new SpotError(400, 'Quantity is below the market minimum');
    const max = BigInt(m.max_order_base);
    if (max > 0n && q > max) throw new SpotError(400, 'Quantity is above the market maximum');
  };

  if (input.type === 'limit') {
    if (input.price === undefined || input.baseQty === undefined) throw new SpotError(400, 'Limit orders need price and quantity');
    if (input.quoteBudget !== undefined) throw new SpotError(400, 'Limit orders do not take a quote amount');
    if (input.price <= 0n) throw new SpotError(400, 'Price must be positive');
    if (input.price % BigInt(m.price_tick) !== 0n) throw new SpotError(400, 'Price is not a multiple of the tick size');
    checkQty(input.baseQty);
    const notional = quoteOf(input.price, input.baseQty, m.price_base_decimals);
    if (notional <= 0n || (notional < BigInt(m.min_notional) && !sellAll)) throw new SpotError(400, 'Order value is below the minimum');
    return input.side === 'buy'
      ? { lockAsset: m.quote_asset, lockAmount: ceilDiv(input.price * input.baseQty, pow10(m.price_base_decimals)), tif }
      : { lockAsset: m.base_asset, lockAmount: input.baseQty, tif };
  }

  if (input.price !== undefined) throw new SpotError(400, 'Market orders do not take a price');
  if (input.side === 'buy') {
    if ((input.quoteBudget === undefined) === (input.baseQty === undefined)) {
      throw new SpotError(400, 'Market buys take either a quantity or a quote amount to spend');
    }
    if (input.baseQty !== undefined) {
      checkQty(input.baseQty);
      // locked once the price band is known
      return { lockAsset: m.quote_asset, lockAmount: null, tif };
    }
    if (input.quoteBudget! <= 0n || input.quoteBudget! < BigInt(m.min_notional)) {
      throw new SpotError(400, 'Order value is below the minimum');
    }
    return { lockAsset: m.quote_asset, lockAmount: input.quoteBudget!, tif };
  }
  if (input.baseQty === undefined || input.quoteBudget !== undefined) throw new SpotError(400, 'Market sells take a quantity');
  checkQty(input.baseQty);
  return { lockAsset: m.base_asset, lockAmount: input.baseQty, tif };
}

/* ------------------------------------------------------------------------------------------ */
/* order lifecycle helpers (inside the market transaction)                                     */
/* ------------------------------------------------------------------------------------------ */

async function unlockRest(c: pg.PoolClient, o: OrderRow, actor: string) {
  const rest = BigInt(o.locked_remaining);
  if (rest === 0n) return;
  const owner = ownerOf(o);
  await postTransactionInClient(c, {
    idempotencyKey: `spot:unlock:${o.id}`,
    type: 'order_unlock',
    createdBy: actor,
    reference: { order: o.public_id, market: o.market },
    legs: [
      { account: locked(owner, o.locked_asset), amount: -rest },
      { account: available(owner, o.locked_asset), amount: rest },
    ],
  });
}

async function finish(
  c: pg.PoolClient,
  o: OrderRow,
  status: 'filled' | 'cancelled',
  reason: string | null,
  actor: string,
): Promise<OrderRow> {
  await unlockRest(c, o, actor);
  const r = await c.query<OrderRow>(
    `UPDATE orders SET status = $2, cancel_reason = $3, locked_remaining = 0 WHERE id = $1 RETURNING ${ORDER_COLS}`,
    [o.id, status, reason],
  );
  return r.rows[0];
}

async function bestOpposite(
  c: pg.PoolClient,
  market: string,
  takerSide: Side,
  limit: bigint | null,
  usersOnly = false,
): Promise<OrderRow | null> {
  const users = usersOnly ? "AND o.owner_type = 'user'" : '';
  const r =
    takerSide === 'buy'
      ? await c.query<OrderRow>(
          `SELECT ${ORDER_COLS} FROM orders o
            WHERE o.market = $1 AND o.side = 'sell' AND o.status IN ('open', 'partially_filled')
              AND ($2::numeric IS NULL OR o.price <= $2::numeric) ${users}
            ORDER BY o.price ASC, o.id ASC LIMIT 1 FOR UPDATE`,
          [market, limit?.toString() ?? null],
        )
      : await c.query<OrderRow>(
          `SELECT ${ORDER_COLS} FROM orders o
            WHERE o.market = $1 AND o.side = 'buy' AND o.status IN ('open', 'partially_filled')
              AND ($2::numeric IS NULL OR o.price >= $2::numeric) ${users}
            ORDER BY o.price DESC, o.id ASC LIMIT 1 FOR UPDATE`,
          [market, limit?.toString() ?? null],
        );
  return r.rows[0] || null;
}

/** One fill between a resting maker and the incoming taker. Returns the updated rows. */
async function fill(
  c: pg.PoolClient,
  m: MarketRow,
  maker: OrderRow,
  taker: OrderRow,
  base: bigint,
  actor: string,
): Promise<{ maker: OrderRow; taker: OrderRow; trade: TradeRow }> {
  const price = BigInt(maker.price!);
  const quote = quoteOf(price, base, m.price_base_decimals);
  const buyer = taker.side === 'buy' ? taker : maker;
  const seller = taker.side === 'sell' ? taker : maker;
  const bpsOf = (o: OrderRow) => BigInt(o === taker ? m.taker_fee_bps : m.maker_fee_bps);
  const buyerFee = (base * bpsOf(buyer)) / 10000n; // paid in base, the asset the buyer receives
  const sellerFee = (quote * bpsOf(seller)) / 10000n; // paid in quote
  const B = ownerOf(buyer);
  const S = ownerOf(seller);

  const legs = [
    { account: locked(B, m.quote_asset), amount: -quote },
    { account: available(S, m.quote_asset), amount: quote - sellerFee },
    { account: locked(S, m.base_asset), amount: -base },
    { account: available(B, m.base_asset), amount: base - buyerFee },
  ];
  if (sellerFee > 0n) legs.push({ account: SYSTEM.fees(m.quote_asset), amount: sellerFee });
  if (buyerFee > 0n) legs.push({ account: SYSTEM.fees(m.base_asset), amount: buyerFee });

  const txId = await postTransactionInClient(c, {
    idempotencyKey: `spot:fill:${taker.id}:${maker.id}:${taker.filled_base}:${taker.filled_quote}`,
    type: 'trade',
    createdBy: actor,
    reference: { market: m.symbol, maker: maker.public_id, taker: taker.public_id, price: price.toString() },
    legs: legs.filter((l) => l.amount !== 0n),
  });

  const tr = await c.query<TradeRow>(
    `INSERT INTO trades (market, price, base_amount, quote_amount, taker_side, maker_order_id, taker_order_id,
                         buyer_fee, seller_fee, ledger_tx_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING ${TRADE_COLS}`,
    [m.symbol, price.toString(), base.toString(), quote.toString(), taker.side, maker.id, taker.id,
     buyerFee.toString(), sellerFee.toString(), txId],
  );

  const makerFee = maker === buyer ? buyerFee : sellerFee;
  const takerFee = taker === buyer ? buyerFee : sellerFee;
  return {
    maker: await applyFill(c, maker, base, quote, makerFee, actor),
    taker: await applyFill(c, taker, base, quote, takerFee, actor),
    trade: tr.rows[0],
  };
}

/** Adds one fill to an order and finishes it when its quantity is complete. */
async function applyFill(c: pg.PoolClient, o: OrderRow, base: bigint, quote: bigint, fee: bigint, actor: string) {
  const used = o.side === 'buy' ? quote : base;
  const filledBase = BigInt(o.filled_base) + base;
  const done = o.base_qty !== null && filledBase === BigInt(o.base_qty);
  const r = await c.query<OrderRow>(
    `UPDATE orders SET filled_base = filled_base + $2, filled_quote = filled_quote + $3, fee_paid = fee_paid + $4,
            locked_remaining = locked_remaining - $5, status = $6
      WHERE id = $1 RETURNING ${ORDER_COLS}`,
    [o.id, base.toString(), quote.toString(), fee.toString(), used.toString(), done ? o.status : 'partially_filled'],
  );
  const row = r.rows[0];
  return done ? finish(c, row, 'filled', null, actor) : row;
}

/** One fill between the incoming taker and the virtual pool. */
async function ammFill(
  c: pg.PoolClient,
  m: MarketRow,
  pool: Pool,
  taker: OrderRow,
  base: bigint,
  quote: bigint,
  actor: string,
): Promise<{ taker: OrderRow; trade: TradeRow }> {
  const owner = ownerOf(taker);
  const fee = ((taker.side === 'buy' ? base : quote) * BigInt(m.taker_fee_bps)) / 10000n;
  const legs =
    taker.side === 'buy'
      ? [
          { account: locked(owner, m.quote_asset), amount: -quote },
          { account: ammAccount(m.symbol, m.quote_asset, pool.ownerId), amount: quote },
          { account: ammAccount(m.symbol, m.base_asset, pool.ownerId), amount: -base },
          { account: available(owner, m.base_asset), amount: base - fee },
          { account: SYSTEM.fees(m.base_asset), amount: fee },
        ]
      : [
          { account: locked(owner, m.base_asset), amount: -base },
          { account: ammAccount(m.symbol, m.base_asset, pool.ownerId), amount: base },
          { account: ammAccount(m.symbol, m.quote_asset, pool.ownerId), amount: -quote },
          { account: available(owner, m.quote_asset), amount: quote - fee },
          { account: SYSTEM.fees(m.quote_asset), amount: fee },
        ];
  const price = (quote * pow10(m.price_base_decimals)) / base;
  const txId = await postTransactionInClient(c, {
    idempotencyKey: `spot:amm:${taker.id}:${taker.filled_base}:${taker.filled_quote}`,
    type: 'trade',
    createdBy: actor,
    reference: { market: m.symbol, maker: 'amm', taker: taker.public_id, price: price.toString() },
    legs: legs.filter((l) => l.amount !== 0n),
  });
  const tr = await c.query<TradeRow>(
    `INSERT INTO trades (market, price, base_amount, quote_amount, taker_side, maker_order_id, maker_kind, taker_order_id,
                         buyer_fee, seller_fee, ledger_tx_id)
     VALUES ($1, $2, $3, $4, $5, NULL, 'amm', $6, $7, $8, $9) RETURNING ${TRADE_COLS}`,
    [m.symbol, (price > 0n ? price : 1n).toString(), base.toString(), quote.toString(), taker.side, taker.id,
     (taker.side === 'buy' ? fee : 0n).toString(), (taker.side === 'sell' ? fee : 0n).toString(), txId],
  );
  if (taker.side === 'buy') {
    pool.x -= base;
    pool.y += quote;
  } else {
    pool.x += base;
    pool.y -= quote;
    await addPayout(c, m.symbol, quote);
  }
  await saveReserves(c, pool);
  return { taker: await applyFill(c, taker, base, quote, fee, actor), trade: tr.rows[0] };
}

/** One routed fill: the taker trades with the project pool through the bridge pool, in one ledger transaction. */
async function routedFill(
  c: pg.PoolClient,
  m: MarketRow,
  amm: TakerPoolT,
  taker: OrderRow,
  base: bigint,
  actor: string,
): Promise<{ taker: OrderRow; trade: TradeRow; used: bigint }> {
  const r = amm.route!;
  const isBuy = taker.side === 'buy';
  const { q, u } = routedQuote(r, isBuy, base);
  if (q <= 0n || u <= 0n) throw new Error('amm: invalid routed fill');
  const owner = ownerOf(taker);
  const fee = ((isBuy ? base : q) * BigInt(m.taker_fee_bps)) / 10000n;
  const P = r.primM;
  const B = r.bridgeM;
  const pAcc = (a: string) => ammAccount(P.symbol, a, r.prim.ownerId);
  const bAcc = (a: string) => ammAccount(B.symbol, a, r.bridge.ownerId);
  const legs = isBuy
    ? [
        { account: locked(owner, m.quote_asset), amount: -q },
        { account: bAcc(B.base_asset), amount: q },
        { account: bAcc(B.quote_asset), amount: -u },
        { account: pAcc(P.quote_asset), amount: u },
        { account: pAcc(P.base_asset), amount: -base },
        { account: available(owner, m.base_asset), amount: base - fee },
        { account: SYSTEM.fees(m.base_asset), amount: fee },
      ]
    : [
        { account: locked(owner, m.base_asset), amount: -base },
        { account: pAcc(P.base_asset), amount: base },
        { account: pAcc(P.quote_asset), amount: -u },
        { account: bAcc(B.quote_asset), amount: u },
        { account: bAcc(B.base_asset), amount: -q },
        { account: available(owner, m.quote_asset), amount: q - fee },
        { account: SYSTEM.fees(m.quote_asset), amount: fee },
      ];
  const price = (q * pow10(m.price_base_decimals)) / base;
  const txId = await postTransactionInClient(c, {
    idempotencyKey: `spot:amm:${taker.id}:${taker.filled_base}:${taker.filled_quote}`,
    type: 'trade',
    createdBy: actor,
    reference: { market: m.symbol, maker: 'amm', via: [P.symbol, B.symbol], taker: taker.public_id, price: price.toString(), [P.quote_asset]: u.toString() },
    legs: legs.filter((l) => l.amount !== 0n),
  });
  const tr = await c.query<TradeRow>(
    `INSERT INTO trades (market, price, base_amount, quote_amount, taker_side, maker_order_id, maker_kind, taker_order_id,
                         buyer_fee, seller_fee, ledger_tx_id)
     VALUES ($1, $2, $3, $4, $5, NULL, 'amm', $6, $7, $8, $9) RETURNING ${TRADE_COLS}`,
    [m.symbol, (price > 0n ? price : 1n).toString(), base.toString(), q.toString(), taker.side, taker.id,
     (isBuy ? fee : 0n).toString(), (isBuy ? 0n : fee).toString(), txId],
  );
  if (isBuy) {
    r.prim.x -= base;
    r.prim.y += u;
    r.bridge.x += q;
    r.bridge.y -= u;
    await addPayout(c, B.symbol, u);
  } else {
    r.prim.x += base;
    r.prim.y -= u;
    r.bridge.x -= q;
    r.bridge.y += u;
    await addPayout(c, P.symbol, u);
  }
  await saveReserves(c, r.prim);
  await saveReserves(c, r.bridge);
  Object.assign(amm, routedReserves(r.prim, r.bridge));
  return { taker: await applyFill(c, taker, base, q, fee, actor), trade: tr.rows[0], used: isBuy ? base : u };
}

/* ------------------------------------------------------------------------------------------ */
/* public API                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export async function placeOrder(input: PlaceOrderInput, pool: pg.Pool = getPool()): Promise<PlaceOrderResult> {
  if (input.clientOrderId) {
    const existing = await findByClientId(pool, input.owner, input.clientOrderId);
    if (existing) return { order: existing, trades: await tradesOfOrder(pool, existing.id), duplicate: true };
  }
  const ref = await referenceFor(pool, input.market);
  const rr = await routeRefsFor(pool, input.market);
  return withMarketTx(pool, input.market, async (c) => (await execute(c, input, false, ref, false, rr)).result);
}

export interface OrderPreview {
  /** base the order would get (buy) or give (sell) right now */
  base: string;
  /** quote it would pay (buy) or receive (sell), before fees */
  quote: string;
  fee: string;
  feeAsset: string;
  /** average price of the fills, quote units per whole base */
  avgPrice: string | null;
  /** price before the order (best of book and pool) */
  priceBefore: string | null;
  /** pool price after the order (null if no pool) */
  poolPriceAfter: string | null;
  /** (avg - before) / before in basis points, signed */
  impactBps: number | null;
  /** the price impact limit applied to a market order (null for limit orders) */
  maxImpactBps: number | null;
  /** true when the whole quantity / budget would fill */
  complete: boolean;
  stopReason: string | null;
}

/**
 * Dry run: matches the order exactly like placeOrder would, inside a transaction that is always
 * rolled back. Uses a synthetic, funded owner, so the caller's own balance does not matter.
 */
export async function previewOrder(input: Omit<PlaceOrderInput, 'owner' | 'clientOrderId'>, pool: pg.Pool = getPool()): Promise<OrderPreview> {
  const ref = await referenceFor(pool, input.market);
  const rr = await routeRefsFor(pool, input.market);
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await lockMarket(c, input.market);
    const m = await getMarket(input.market, c);
    if (!m) throw new SpotError(404, 'Unknown market');
    const owner: Owner = { type: 'system', id: 'preview' };
    const big = 10n ** 40n;
    for (const asset of [m.base_asset, m.quote_asset]) {
      await postTransactionInClient(c, {
        idempotencyKey: `preview:${asset}:${Date.now()}:${Math.random().toString(36).slice(2)}`,
        type: 'test',
        createdBy: 'preview',
        legs: [
          { account: SYSTEM.deposits(asset), amount: -big },
          { account: available(owner, asset), amount: big },
        ],
      });
    }
    const tif = input.type === 'limit' ? 'IOC' : input.tif;
    const before = await referencePrice(c, m, input.side, await takerPool(c, m, input.side, ref, rr));
    const { result: r, amm: after } = await execute(c, { ...input, tif, owner }, true, ref, false, rr);
    const o = r.order;
    const base = BigInt(o.filled_base);
    const quote = BigInt(o.filled_quote);
    const avg = base > 0n ? (quote * pow10(m.price_base_decimals)) / base : null;
    const impact = avg !== null && before ? Number(((avg - before) * 10000n) / before) : null;
    return {
      base: base.toString(),
      quote: quote.toString(),
      fee: o.fee_paid,
      feeAsset: input.side === 'buy' ? m.base_asset : m.quote_asset,
      avgPrice: avg?.toString() ?? null,
      priceBefore: before?.toString() ?? null,
      poolPriceAfter: after?.enabled ? spotPrice(after, m.price_base_decimals).toString() : null,
      impactBps: impact,
      maxImpactBps: input.type === 'market' ? impactLimitBps(m, input.maxImpactBps) : null,
      complete: o.status === 'filled',
      stopReason: o.status === 'filled' ? null : o.cancel_reason,
    };
  } catch (err) {
    if (err instanceof SpotError) throw err;
    const le = err instanceof LedgerError ? err : toLedgerError(err);
    if (le.code === 'insufficient_funds') throw new SpotError(409, 'Not enough liquidity');
    throw err;
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    c.release();
  }
}

/** Best price a taker on `side` would get right now: lowest of book ask / pool (buy), highest for sell. */
async function referencePrice(c: pg.PoolClient, m: MarketRow, side: Side, amm: Pool | null): Promise<bigint | null> {
  const book = await bestOpposite(c, m.symbol, side, null);
  const candidates: bigint[] = [];
  if (book) candidates.push(BigInt(book.price!));
  if (amm) candidates.push(spotPrice(amm, m.price_base_decimals));
  if (!candidates.length) return null;
  return candidates.reduce((a, b) => (side === 'buy' ? (b < a ? b : a) : b > a ? b : a));
}

async function execute(
  c: pg.PoolClient,
  input: PlaceOrderInput,
  preview: boolean,
  ref: bigint | null,
  house = false,
  rr: RouteRefs | null = null,
): Promise<{ result: PlaceOrderResult; amm: Pool | null }> {
  const actor = `${input.owner.type}:${input.owner.id}`;
  const m = await getMarket(input.market, c);
  if (!m) throw new SpotError(404, 'Unknown market');
  const v = validateOrder(m, input, await sellsEverything(c, m, input));
  const tif = v.tif;
  let lockAmount = v.lockAmount;

  if (!preview && input.clientOrderId) {
    const existing = await findByClientId(c, input.owner, input.clientOrderId);
    if (existing) return { result: { order: existing, trades: await tradesOfOrder(c, existing.id), duplicate: true }, amm: null };
  }

  if (!preview) {
    const open = await c.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM orders
        WHERE owner_type = $1 AND owner_id = $2 AND market = $3 AND status IN ('open', 'partially_filled')`,
      [input.owner.type, input.owner.id, m.symbol],
    );
    if (open.rows[0].n >= m.max_open_orders) throw new SpotError(429, 'Too many open orders in this market');
  }

  // the house's own sweep orders only meet users' resting orders, never the pool or the bot
  const amm = house ? null : await takerPool(c, m, input.side, ref, rr);
  const route = amm?.route;
  const isBuy = input.side === 'buy';
  const step = BigInt(m.qty_step);

  // limit price for matching: the order's own price, or the price band around the best price for market orders
  let limit: bigint | null = input.type === 'limit' ? input.price! : null;
  /** a market buy by quantity whose balance does not cover the worst price of the band */
  let shortFunds = false;
  if (input.type === 'market') {
    const best = await referencePrice(c, m, input.side, amm);
    if (best === null) throw new SpotError(409, 'No liquidity in this market yet');
    const band = (best * BigInt(impactLimitBps(m, input.maxImpactBps))) / 10000n;
    limit = isBuy ? best + band : best - band > 0n ? best - band : 1n;
    if (lockAmount === null) {
      lockAmount = ceilDiv(limit * input.baseQty!, pow10(m.price_base_decimals));
      // the real cost is far below the worst case of a wide band: lock what the buyer has, and refuse the whole
      // order if a fill turns out to cost more than that
      const have = await balanceOf(c, input.owner, m.quote_asset);
      if (have > 0n && have < lockAmount) {
        lockAmount = have;
        shortFunds = true;
      }
    }
  }

  if (tif === 'POST_ONLY') {
    const cross = await bestOpposite(c, m.symbol, input.side, input.price!);
    const ammPrice = amm ? spotPrice(amm, m.price_base_decimals) : null;
    const crossesPool = ammPrice !== null && (isBuy ? input.price! >= ammPrice : input.price! <= ammPrice);
    if (cross || crossesPool) throw new SpotError(409, 'Post-only order would trade immediately');
  }

  const ins = await c.query<OrderRow>(
    `INSERT INTO orders (owner_type, owner_id, client_order_id, market, side, type, tif, price, base_qty, quote_budget,
                         locked_asset, locked_total, locked_remaining)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12) RETURNING ${ORDER_COLS}`,
    [
      input.owner.type,
      input.owner.id,
      preview ? null : (input.clientOrderId ?? null),
      m.symbol,
      input.side,
      input.type,
      tif,
      input.price?.toString() ?? null,
      input.baseQty?.toString() ?? null,
      input.quoteBudget?.toString() ?? null,
      v.lockAsset,
      lockAmount!.toString(),
    ],
  );
  let taker = ins.rows[0];
  await postTransactionInClient(c, {
    idempotencyKey: `spot:lock:${taker.id}`,
    type: 'order_lock',
    createdBy: actor,
    reference: { order: taker.public_id, market: m.symbol },
    legs: [
      { account: available(input.owner, v.lockAsset), amount: -lockAmount! },
      { account: locked(input.owner, v.lockAsset), amount: lockAmount! },
    ],
  });

  const trades: TradeRow[] = [];
  let endReason: 'done' | 'no_liquidity' | 'self_trade_prevention' | 'budget' | 'band' | 'pool_limit' | 'pool_empty' = 'no_liquidity';
  const better = (a: bigint, b: bigint) => (isBuy ? a <= b : a >= b); // a is at least as good as b for the taker
  // per-order cap of a pool with maxTradeBps: fixed from the inventory at the first pool fill
  let tradeCap: bigint | null = null;
  let poolUsed = 0n; // base (buy) or quote (sell) this order took from the pool so far

  for (let i = 0; i < MAX_FILLS_PER_ORDER; i++) {
    if (taker.status === 'filled') {
      endReason = 'done';
      break;
    }
    const book = await bestOpposite(c, m.symbol, input.side, limit, house);
    const bookPrice = book ? BigInt(book.price!) : null;
    const ammPrice = amm ? spotPrice(amm, m.price_base_decimals) : null;
    const ammUsable = ammPrice !== null && (limit === null || (isBuy ? ammPrice < limit : ammPrice > limit));

    if (ammUsable && (bookPrice === null || !better(bookPrice, ammPrice!))) {
      // trade with the pool until its price reaches the next book order or the limit
      let target = limit!;
      if (bookPrice !== null) target = isBuy ? (bookPrice < target ? bookPrice : target) : bookPrice > target ? bookPrice : target;
      let b = baseToPrice(amm!, target, m.price_base_decimals, input.side);
      const rem =
        taker.base_qty !== null
          ? BigInt(taker.base_qty) - BigInt(taker.filled_base)
          : route
            ? baseForBudget(route.prim, proceedsOfSell(route.bridge, BigInt(taker.locked_remaining)))
            : baseForBudget(amm!, BigInt(taker.locked_remaining));
      let limitedByRem = false;
      if (rem < b) {
        b = rem;
        limitedByRem = true;
      }
      // what stops the pool: its real inventory ('pool_empty') or a guard: today's payout cap or the
      // per-trade cap ('pool_limit'). A guard set to 'warn' does not stop the pool; the admin is alerted.
      let poolLimited: 'pool_empty' | 'pool_limit' | null = null;
      const warnOnly = amm!.guardAction === 'warn';
      if (route) {
        const g = await routedRoom(c, route, isBuy, b, { tradeCap, poolUsed });
        b = g.b;
        poolLimited = g.poolLimited;
        tradeCap = g.tradeCap;
      } else if (isBuy) {
        const inv = await inventory(c, m.symbol, m.base_asset, m.quote_asset, amm!.ownerId);
        if (amm!.maxTradeBps > 0) {
          tradeCap ??= (inv.base * BigInt(amm!.maxTradeBps)) / 10000n;
          const cap = tradeCap > poolUsed ? tradeCap - poolUsed : 0n;
          if (b > cap) {
            if (warnOnly) poolAlert(m.symbol, 'max_trade', `a buy larger than ${amm!.maxTradeBps / 100}% of the pool's ${m.base_asset}`);
            else {
              b = cap;
              poolLimited = 'pool_limit';
            }
          }
        }
        if (b > inv.base) {
          b = inv.base;
          poolLimited = 'pool_empty';
        }
      } else {
        const inv = await inventory(c, m.symbol, m.base_asset, m.quote_asset, amm!.ownerId);
        const paid = await paidToday(c, m.symbol);
        const capToday = dailyCap(amm!, inv.quote, paid);
        let room = capToday > paid ? capToday - paid : 0n;
        if (warnOnly && amm!.dailyCapBps > 0) {
          if (proceedsOfSell(amm!, b) > room) poolAlert(m.symbol, 'daily_cap', `paid sellers more than ${amm!.dailyCapBps / 100}% of its ${m.quote_asset} today`);
          room = inv.quote;
        }
        if (amm!.maxTradeBps > 0) {
          tradeCap ??= (inv.quote * BigInt(amm!.maxTradeBps)) / 10000n;
          const perTrade = tradeCap > poolUsed ? tradeCap - poolUsed : 0n;
          if (proceedsOfSell(amm!, b) > perTrade) {
            if (warnOnly) poolAlert(m.symbol, 'max_trade', `a sell larger than ${amm!.maxTradeBps / 100}% of the pool's ${m.quote_asset}`);
            else if (perTrade < room) room = perTrade;
          }
        }
        const maxQuote = room < inv.quote ? room : inv.quote;
        if (proceedsOfSell(amm!, b) > maxQuote) {
          b = maxQuote < amm!.y ? (maxQuote * amm!.x) / (amm!.y - maxQuote) : b;
          poolLimited = inv.quote <= room ? 'pool_empty' : 'pool_limit';
        }
      }
      b -= b % step;
      let q = 0n;
      if (shortFunds && b > 0n && (route ? routedQuote(route, true, b).q : costToBuy(amm!, b)) > BigInt(taker.locked_remaining)) {
        throw new SpotError(400, 'Insufficient balance');
      }
      while (b > 0n) {
        q = route ? routedQuote(route, isBuy, b).q : isBuy ? costToBuy(amm!, b) : proceedsOfSell(amm!, b);
        const affordable = isBuy ? q <= BigInt(taker.locked_remaining) : true;
        if (affordable && q > 0n) break;
        b -= step;
      }
      if (b > 0n && q > 0n) {
        const r = route ? await routedFill(c, m, amm!, taker, b, actor) : { ...(await ammFill(c, m, amm!, taker, b, q, actor)), used: isBuy ? b : q };
        poolUsed += r.used;
        taker = r.taker;
        trades.push(r.trade);
        continue;
      }
      if (!book) {
        // pool exhausted (inventory / daily cap), budget used up, or the price reached the limit
        endReason = poolLimited ? poolLimited : limitedByRem && taker.base_qty === null ? 'budget' : 'no_liquidity';
        break;
      }
      // the pool cannot fill even one lot before reaching the book: take the book order instead
    }

    if (!book) {
      endReason = 'no_liquidity';
      break;
    }
    if (book.owner_type === taker.owner_type && book.owner_id === taker.owner_id) {
      endReason = 'self_trade_prevention';
      break;
    }
    const makerLeft = BigInt(book.base_qty!) - BigInt(book.filled_base);
    let takerLeft: bigint;
    if (taker.base_qty !== null) {
      takerLeft = BigInt(taker.base_qty) - BigInt(taker.filled_base);
    } else {
      const affordable = (BigInt(taker.locked_remaining) * pow10(m.price_base_decimals)) / bookPrice!;
      takerLeft = affordable - (affordable % step);
    }
    const base = min(makerLeft, takerLeft);
    if (base <= 0n || quoteOf(bookPrice!, base, m.price_base_decimals) <= 0n) {
      endReason = 'budget';
      break;
    }
    if (shortFunds && quoteOf(bookPrice!, base, m.price_base_decimals) > BigInt(taker.locked_remaining)) {
      throw new SpotError(400, 'Insufficient balance');
    }
    const r = await fill(c, m, book, taker, base, actor);
    taker = r.taker;
    trades.push(r.trade);
  }

  if (input.type === 'market' && endReason === 'no_liquidity') {
    // stopped at the price impact limit while liquidity remains beyond it?
    const beyond = (await bestOpposite(c, m.symbol, input.side, null)) || amm;
    if (beyond) endReason = 'band';
  }

  if (taker.status !== 'filled') {
    const isLive = taker.status === 'open' || taker.status === 'partially_filled';
    if (isLive && endReason === 'budget') {
      taker = await finish(c, taker, 'filled', null, actor);
    } else if (isLive && (tif === 'IOC' || endReason === 'self_trade_prevention')) {
      const reason =
        endReason === 'self_trade_prevention' || endReason === 'pool_limit' || endReason === 'pool_empty'
          ? endReason
          : input.type === 'market'
            ? endReason
            : 'ioc';
      taker = await finish(c, taker, 'cancelled', reason, actor);
    }
    // GTC / POST_ONLY with remaining quantity rests on the book with its funds still locked.
  }
  return { result: { order: taker, trades, duplicate: false }, amm };
}

/**
 * The house fills users' resting limit orders that the market price has reached, at each order's own price
 * (like any exchange: a buy at 0.80 fills once the market sells at 0.80 or lower). The house's side comes
 * from the pool's real inventory; buying from users also counts against the pool's daily payout cap.
 * Only for pools in 'oracle' mode with a usable reference price. Returns the number of fills.
 */
export async function houseSweep(symbol: string, pool: pg.Pool = getPool()): Promise<number> {
  const ref = await referenceFor(pool, symbol);
  if (ref === null) return 0;
  return withMarketTx(pool, symbol, async (c) => {
    const m = await getMarket(symbol, c);
    const p = await loadPool(c, symbol, true);
    if (!m || m.status !== 'active' || !p?.enabled || effectiveMode(p, ref) !== 'oracle') return 0;
    const owner: Owner = { type: 'system', id: poolOwnerId(p) };
    const step = BigInt(m.qty_step);
    const maxOrder = BigInt(m.max_order_base);
    let fills = 0;
    for (const houseSide of ['sell', 'buy'] as const) {
      // the house sells at its ask (to users bidding at least that), buys at its bid (from users asking at most that)
      const limit = housePrice(ref, p.spreadBps, houseSide === 'sell' ? 'buy' : 'sell');
      if (limit <= 0n) continue;
      const crossing = await c.query<{ base: string; worst: string | null }>(
        `SELECT coalesce(sum(base_qty - filled_base), 0)::text AS base, ${houseSide === 'sell' ? 'min' : 'max'}(price)::text AS worst
           FROM orders WHERE market = $1 AND side = $2 AND status IN ('open', 'partially_filled') AND owner_type = 'user'
            AND price ${houseSide === 'sell' ? '>=' : '<='} $3`,
        [symbol, houseSide === 'sell' ? 'buy' : 'sell', limit.toString()],
      );
      let qty = BigInt(crossing.rows[0].base);
      if (qty <= 0n) continue;
      const inv = await inventory(c, symbol, m.base_asset, m.quote_asset, p.ownerId);
      if (houseSide === 'sell') {
        if (qty > inv.base) qty = inv.base;
      } else {
        const room = p.guardAction === 'warn' && p.dailyCapBps > 0 ? inv.quote : await payoutRoomToday(c, p, inv.quote);
        const quoteCap = room < inv.quote ? room : inv.quote;
        const maxBase = (quoteCap * pow10(m.price_base_decimals)) / limit;
        if (qty > maxBase) qty = maxBase;
      }
      if (maxOrder > 0n && qty > maxOrder) qty = maxOrder;
      qty -= qty % step;
      if (qty <= 0n || qty < BigInt(m.min_order_base) || quoteOf(limit, qty, m.price_base_decimals) < BigInt(m.min_notional)) continue;
      await c.query('SAVEPOINT house_sweep');
      try {
        const { result } = await execute(
          c,
          { owner, market: symbol, side: houseSide, type: 'limit', tif: 'IOC', price: limit, baseQty: qty },
          false,
          null,
          true,
        );
        if (houseSide === 'buy' && BigInt(result.order.filled_quote) > 0n) {
          await addPayout(c, symbol, BigInt(result.order.filled_quote));
        }
        fills += result.trades.length;
        await c.query('RELEASE SAVEPOINT house_sweep');
      } catch (err) {
        await c.query('ROLLBACK TO SAVEPOINT house_sweep');
        if (!(err instanceof SpotError) && !(err instanceof LedgerError) && !(err as { code?: string }).code) throw err;
      }
    }
    return fills;
  });
}

export async function cancelOrder(
  owner: Owner | null,
  publicId: string,
  pool: pg.Pool = getPool(),
  reason = 'user',
  actor = owner ? `${owner.type}:${owner.id}` : 'system',
): Promise<OrderRow> {
  if (!/^[0-9a-f-]{36}$/i.test(publicId)) throw new SpotError(404, 'Order not found');
  const peek = await pool.query<{ market: string }>('SELECT market FROM orders WHERE public_id = $1', [publicId]);
  if (!peek.rowCount) throw new SpotError(404, 'Order not found');
  return withMarketTx(pool, peek.rows[0].market, async (c) => {
    const r = await c.query<OrderRow>(`SELECT ${ORDER_COLS} FROM orders WHERE public_id = $1 FOR UPDATE`, [publicId]);
    const o = r.rows[0];
    if (!o || (owner && (o.owner_type !== owner.type || o.owner_id !== owner.id))) throw new SpotError(404, 'Order not found');
    if (!LIVE.includes(o.status)) throw new SpotError(409, 'Order is no longer open');
    return finish(c, o, 'cancelled', reason, actor);
  });
}

/** Admin: cancel every resting order of a market (e.g. before halting or delisting it). */
export async function cancelAllInMarket(symbol: string, actor: string, pool: pg.Pool = getPool()): Promise<number> {
  return withMarketTx(pool, symbol, async (c) => {
    const r = await c.query<OrderRow>(
      `SELECT ${ORDER_COLS} FROM orders o WHERE o.market = $1 AND o.status IN ('open', 'partially_filled') ORDER BY o.id FOR UPDATE`,
      [symbol],
    );
    for (const o of r.rows) await finish(c, o, 'cancelled', 'admin', actor);
    return r.rowCount || 0;
  });
}

async function findByClientId(db: pg.Pool | pg.PoolClient, owner: Owner, clientOrderId: string): Promise<OrderRow | null> {
  const r = await db.query<OrderRow>(
    `SELECT ${ORDER_COLS} FROM orders WHERE owner_type = $1 AND owner_id = $2 AND client_order_id = $3`,
    [owner.type, owner.id, clientOrderId],
  );
  return r.rows[0] || null;
}

async function tradesOfOrder(db: pg.Pool | pg.PoolClient, orderId: string): Promise<TradeRow[]> {
  const r = await db.query<TradeRow>(
    `SELECT ${TRADE_COLS} FROM trades t WHERE t.maker_order_id = $1 OR t.taker_order_id = $1 ORDER BY t.id`,
    [orderId],
  );
  return r.rows;
}

/* ------------------------------------------------------------------------------------------ */
/* read models                                                                                 */
/* ------------------------------------------------------------------------------------------ */

export interface BookLevel {
  price: string;
  base: string;
  orders: number;
}

export async function getOrderBook(symbol: string, depth = 50, pool: pg.Pool = getPool()) {
  const d = Math.max(1, Math.min(200, depth));
  const q = (side: Side) =>
    pool.query<BookLevel>(
      `SELECT o.price::text AS price, sum(o.base_qty - o.filled_base)::text AS base, count(*)::int AS orders
         FROM orders o WHERE o.market = $1 AND o.side = $2 AND o.status IN ('open', 'partially_filled')
        GROUP BY o.price ORDER BY o.price ${side === 'buy' ? 'DESC' : 'ASC'} LIMIT $3`,
      [symbol, side, d],
    );
  const [bids, asks] = await Promise.all([q('buy'), q('sell')]);
  return { bids: bids.rows, asks: asks.rows };
}

export async function getRecentTrades(symbol: string, limit = 50, pool: pg.Pool = getPool()) {
  const r = await pool.query<Pick<TradeRow, 'id' | 'price' | 'base_amount' | 'quote_amount' | 'taker_side' | 'created_at'>>(
    `SELECT id::text, price::text, base_amount::text, quote_amount::text, taker_side, created_at
       FROM trades t WHERE t.market = $1 ORDER BY t.id DESC LIMIT $2`,
    [symbol, Math.max(1, Math.min(200, limit))],
  );
  return r.rows;
}

export interface Ticker {
  symbol: string;
  last: string | null;
  open24h: string | null;
  high24h: string | null;
  low24h: string | null;
  volumeBase24h: string;
  volumeQuote24h: string;
  bestBid: string | null;
  bestAsk: string | null;
}

export async function getTickers(pool: pg.Pool = getPool()): Promise<Ticker[]> {
  const r = await pool.query<Ticker>(
    `SELECT m.symbol,
            (SELECT price::text FROM trades t WHERE t.market = m.symbol ORDER BY id DESC LIMIT 1) AS last,
            (SELECT price::text FROM trades t WHERE t.market = m.symbol AND created_at >= now() - interval '24 hours'
              ORDER BY id ASC LIMIT 1) AS "open24h",
            s.high::text AS "high24h", s.low::text AS "low24h",
            coalesce(s.vb, 0)::text AS "volumeBase24h", coalesce(s.vq, 0)::text AS "volumeQuote24h",
            (SELECT max(price)::text FROM orders o WHERE o.market = m.symbol AND side = 'buy'
               AND status IN ('open', 'partially_filled')) AS "bestBid",
            (SELECT min(price)::text FROM orders o WHERE o.market = m.symbol AND side = 'sell'
               AND status IN ('open', 'partially_filled')) AS "bestAsk"
       FROM markets m
       LEFT JOIN LATERAL (SELECT max(price) AS high, min(price) AS low, sum(base_amount) AS vb, sum(quote_amount) AS vq
                            FROM trades t WHERE t.market = m.symbol AND created_at >= now() - interval '24 hours') s ON true
      WHERE m.status <> 'halted'
      ORDER BY m.display_order, m.symbol`,
  );
  return r.rows;
}

const CANDLE_INTERVALS: Record<string, string> = {
  '1m': '1 minute',
  '5m': '5 minutes',
  '15m': '15 minutes',
  '1h': '1 hour',
  '4h': '4 hours',
  '1d': '1 day',
};

export async function getCandles(symbol: string, interval: string, limit = 200, pool: pg.Pool = getPool()) {
  const iv = CANDLE_INTERVALS[interval];
  if (!iv) throw new SpotError(400, 'Unsupported interval');
  const n = Math.max(1, Math.min(1000, limit));
  const r = await pool.query<{ t: Date; o: string; h: string; l: string; c: string; v: string }>(
    `SELECT bucket AS t,
            (array_agg(price ORDER BY id ASC))[1]::text AS o, max(price)::text AS h, min(price)::text AS l,
            (array_agg(price ORDER BY id DESC))[1]::text AS c, sum(base_amount)::text AS v
       FROM (SELECT id, price, base_amount, date_bin($2::interval, created_at, timestamptz '2000-01-01') AS bucket
               FROM trades WHERE market = $1 AND created_at >= now() - ($2::interval * $3)) x
      GROUP BY bucket ORDER BY bucket`,
    [symbol, iv, n],
  );
  return r.rows;
}

export async function listOwnerOrders(owner: Owner, opts: { market?: string; live?: boolean; limit?: number }, pool: pg.Pool = getPool()) {
  const r = await pool.query<OrderRow>(
    `SELECT ${ORDER_COLS} FROM orders o
      WHERE o.owner_type = $1 AND o.owner_id = $2 AND ($3::text IS NULL OR o.market = $3)
        AND (NOT $4 OR o.status IN ('open', 'partially_filled'))
      ORDER BY o.id DESC LIMIT $5`,
    [owner.type, owner.id, opts.market ?? null, !!opts.live, Math.max(1, Math.min(500, opts.limit ?? 100))],
  );
  return r.rows;
}

export async function listOwnerTrades(owner: Owner, opts: { market?: string; limit?: number }, pool: pg.Pool = getPool()) {
  const r = await pool.query<TradeRow & { side: Side; role: 'maker' | 'taker'; fee: string }>(
    `SELECT t.id::text, t.market, t.price::text, t.base_amount::text, t.quote_amount::text, t.taker_side,
            t.maker_order_id::text, t.taker_order_id::text, t.buyer_fee::text, t.seller_fee::text, t.created_at,
            o.side, CASE WHEN o.id = t.maker_order_id THEN 'maker' ELSE 'taker' END AS role,
            (CASE WHEN o.side = 'buy' THEN t.buyer_fee ELSE t.seller_fee END)::text AS fee
       FROM orders o JOIN trades t ON t.maker_order_id = o.id OR t.taker_order_id = o.id
      WHERE o.owner_type = $1 AND o.owner_id = $2 AND ($3::text IS NULL OR o.market = $3)
      ORDER BY t.id DESC LIMIT $4`,
    [owner.type, owner.id, opts.market ?? null, Math.max(1, Math.min(500, opts.limit ?? 100))],
  );
  return r.rows;
}

/** One of the owner's orders with every fill it got, oldest first. Null when it is not theirs. */
export async function getOwnerOrder(owner: Owner, publicId: string, pool: pg.Pool = getPool()) {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(publicId)) return null;
  const o = await pool.query<OrderRow>(`SELECT ${ORDER_COLS} FROM orders WHERE public_id = $1 AND owner_type = $2 AND owner_id = $3`, [
    publicId,
    owner.type,
    owner.id,
  ]);
  const order = o.rows[0];
  if (!order) return null;
  const trades = (await tradesOfOrder(pool, order.id)).map((t) => ({
    ...t,
    role: t.maker_order_id === order.id ? ('maker' as const) : ('taker' as const),
    fee: order.side === 'buy' ? t.buyer_fee : t.seller_fee,
  }));
  return { order, trades };
}

export async function spotHealth(pool: pg.Pool = getPool()) {
  const [drift, crossed] = await Promise.all([
    pool.query('SELECT owner_type, owner_id, asset, orders_hold::text, locked_balance::text FROM spot_lock_drift'),
    pool.query('SELECT market, best_bid::text, best_ask::text FROM spot_crossed_books'),
  ]);
  return { ok: drift.rowCount === 0 && crossed.rowCount === 0, lockDrift: drift.rows, crossedBooks: crossed.rows };
}
