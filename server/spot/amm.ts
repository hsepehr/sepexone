/**
 * Virtual constant-product pool (x * y = k), integer math only.
 *
 * x = base reserve (base units), y = quote reserve (quote units).
 * Prices are quote units per 1 WHOLE base token, like everywhere else in the spot engine:
 *   price = y * 10^baseDecimals / x
 * Rounding always favours the pool: buyers pay rounded up, sellers receive rounded down,
 * so k never decreases.
 */
import type pg from 'pg';
import type { AccountRef } from '../ledger/ledger.ts';

export interface Pool {
  market: string;
  enabled: boolean;
  x: bigint;
  y: bigint;
  dailySellCapQuote: bigint;
  /** 'curve' = free-floating x*y=k; 'oracle' = re-centred on the market price before every trade */
  priceMode: 'curve' | 'oracle';
  /** total spread of an oracle pool in bps (half on each side) */
  spreadBps: number;
  /** ledger owner the pool trades from: null = the exchange's pool account amm:<market>; pl:<listing> = a project */
  ownerId: string | null;
  /** follow the DEX price while its liquidity is at least minDexLiquidityUsd, else price from the reserves */
  autoMode: boolean;
  minDexLiquidityUsd: number | null;
  /** largest single fill in bps of the inventory the pool gives away (0 = off) */
  maxTradeBps: number;
  /** most paid to sellers per UTC day in bps of the quote inventory; > 0 replaces dailySellCapQuote */
  dailyCapBps: number;
  /** 'stop': guards limit the pool; 'warn': it trades on and the admin is alerted */
  guardAction: 'warn' | 'stop';
  /** a sudden price jump waits for confirmation before the pool trades at it */
  jumpGuard: boolean;
  /** routed pool (a project's second pair): trades through this market's pool ... */
  routeMarket?: string | null;
  /** ... and converts the quote through this one (e.g. GRAM/USDT) */
  bridgeMarket?: string | null;
}

export const ammOwnerId = (market: string) => `amm:${market}`;
/** The ledger owner a pool's inventory lives in. */
export const poolOwnerId = (p: Pick<Pool, 'market' | 'ownerId'>) => p.ownerId || ammOwnerId(p.market);
export const ammAccount = (market: string, asset: string, ownerId?: string | null): AccountRef => ({
  ownerType: 'system',
  ownerId: ownerId || ammOwnerId(market),
  asset,
  kind: 'available',
  sub: '',
});

const pow10 = (n: number) => 10n ** BigInt(n);
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

export function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error('isqrt of negative');
  if (n < 2n) return n;
  // start above the root, then Newton decreases monotonically to floor(sqrt(n))
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / 2) + 1);
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/** Marginal price, quote units per whole base. */
export const spotPrice = (p: Pick<Pool, 'x' | 'y'>, bd: number) => (p.y * pow10(bd)) / p.x;

/** Quote a buyer pays for exactly `b` base out of the pool (rounded up). */
export function costToBuy(p: Pick<Pool, 'x' | 'y'>, b: bigint): bigint {
  if (b <= 0n || b >= p.x) throw new Error('amm: invalid buy amount');
  return ceilDiv(p.y * b, p.x - b);
}

/** Quote a seller receives for exactly `b` base into the pool (rounded down). */
export const proceedsOfSell = (p: Pick<Pool, 'x' | 'y'>, b: bigint) => (p.y * b) / (p.x + b);

/** Most base that `budget` quote can buy (rounded down). */
export const baseForBudget = (p: Pick<Pool, 'x' | 'y'>, budget: bigint) => (p.x * budget) / (p.y + budget);

/**
 * How much base can be bought before the marginal price reaches `target` (buy) or
 * sold before it falls to `target` (sell). 0 when the pool is already past the target.
 */
export function baseToPrice(p: Pick<Pool, 'x' | 'y'>, target: bigint, bd: number, side: 'buy' | 'sell'): bigint {
  if (target <= 0n) return 0n;
  const k = p.x * p.y;
  // x' such that y' * 10^bd / x' = target with x' * y' = k  =>  x'^2 = k * 10^bd / target
  const xNew = isqrt((k * pow10(bd)) / target);
  if (side === 'buy') return xNew < p.x ? p.x - xNew : 0n;
  return xNew > p.x ? xNew - p.x : 0n;
}

/**
 * The house price for a taker on `side`: reference + spread/2 for buyers, reference - spread/2 for sellers.
 */
export function housePrice(reference: bigint, spreadBps: number, side: 'buy' | 'sell'): bigint {
  const half = BigInt(spreadBps); // in 1/20000
  return side === 'buy' ? ceilDiv(reference * (20000n + half), 20000n) : (reference * (20000n - half)) / 20000n;
}

/**
 * Re-centres a pool on `target` (quote units per whole base) keeping k = x * y, so its depth stays the same.
 * The new y is rounded up, so k never decreases. Returns a new pool object; the caller decides to save it.
 */
export function anchorPool<T extends Pick<Pool, 'x' | 'y'>>(p: T, target: bigint, bd: number): T {
  if (target <= 0n) throw new Error('amm: invalid anchor price');
  const k = p.x * p.y;
  let x = isqrt((k * pow10(bd)) / target);
  if (x < 1n) x = 1n;
  const y = ceilDiv(k, x);
  return { ...p, x, y };
}

/* ------------------------------------------------------------------------------------------ */

export async function loadPool(db: pg.Pool | pg.PoolClient, market: string, forUpdate = false): Promise<Pool | null> {
  const r = await db.query<{
    market: string; enabled: boolean; x: string; y: string; cap: string; price_mode: 'curve' | 'oracle'; spread_bps: number;
    owner_id: string | null; auto_mode: boolean; min_liq: string | null; max_trade_bps: number; daily_cap_bps: number;
    guard_action: 'warn' | 'stop'; jump_guard: boolean; route_market: string | null; bridge_market: string | null;
  }>(
    `SELECT market, enabled, base_reserve::text AS x, quote_reserve::text AS y, daily_sell_cap_quote::text AS cap,
            price_mode, spread_bps, owner_id, auto_mode, min_dex_liquidity_usd::text AS min_liq, max_trade_bps, daily_cap_bps,
            guard_action, jump_guard, route_market, bridge_market
       FROM amm_pools WHERE market = $1 ${forUpdate ? 'FOR UPDATE' : ''}`,
    [market],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    market: row.market,
    enabled: row.enabled,
    x: BigInt(row.x),
    y: BigInt(row.y),
    dailySellCapQuote: BigInt(row.cap),
    priceMode: row.price_mode ?? 'curve',
    spreadBps: row.spread_bps ?? 0,
    ownerId: row.owner_id ?? null,
    autoMode: !!row.auto_mode,
    minDexLiquidityUsd: row.min_liq === null || row.min_liq === undefined ? null : Number(row.min_liq),
    maxTradeBps: row.max_trade_bps ?? 0,
    dailyCapBps: row.daily_cap_bps ?? 0,
    guardAction: row.guard_action ?? 'stop',
    jumpGuard: row.jump_guard ?? true,
    routeMarket: row.route_market ?? null,
    bridgeMarket: row.bridge_market ?? null,
  };
}

/**
 * Reserves of a routed pool (price, order book depth, price limits). Two x*y=k pools in a row are exactly one
 * x*y=k pool: selling b gives u = y1*b/(x1+b) and then g = x2*u/(y2+u), which is Y*b/(X+b) with the X and Y
 * below. So a price limit counts how far BOTH pools move, not only the project's. Quote units are the routed
 * market's quote (e.g. GRAM).
 * bridge: base = the routed quote (GRAM), quote = the project pool's quote (USDT).
 */
export function routedReserves(primary: Pick<Pool, 'x' | 'y'>, bridge: Pick<Pool, 'x' | 'y'>): { x: bigint; y: bigint } {
  const sum = primary.y + bridge.y;
  const x = (primary.x * bridge.y) / sum;
  const y = (primary.y * bridge.x) / sum;
  return { x: x > 0n ? x : 1n, y: y > 0n ? y : 1n };
}

/**
 * A project token's price from its own pool, for a token without an outside (DEX) price: whole quote tokens
 * per whole token, with the pool's quote asset. null = no enabled project pool trades this token directly.
 */
export async function ownPoolPrice(db: pg.Pool | pg.PoolClient, code: string): Promise<{ quote: string; price: number } | null> {
  const r = await db.query<{ market: string; quote: string; pbd: number; pd: number }>(
    `SELECT p.market, m.quote_asset AS quote, b.decimals + m.price_decimals - q.decimals AS pbd, m.price_decimals AS pd
       FROM amm_pools p JOIN markets m ON m.symbol = p.market
       JOIN assets b ON b.code = m.base_asset JOIN assets q ON q.code = m.quote_asset
      WHERE m.base_asset = $1 AND p.enabled AND p.owner_id LIKE 'pl:%' AND p.route_market IS NULL
      ORDER BY (m.quote_asset IN ('USDT', 'USDC')) DESC, p.market LIMIT 1`,
    [code],
  );
  const row = r.rows[0];
  if (!row) return null;
  const p = await loadPool(db, row.market);
  if (!p || p.x <= 0n || p.y <= 0n) return null;
  const price = Number(spotPrice(p, row.pbd)) / 10 ** row.pd;
  return price > 0 && Number.isFinite(price) ? { quote: row.quote, price } : null;
}

/** loadPool for display: a routed pool comes back with routedReserves from its two pools, as a 'curve' pool. */
export async function displayPool(db: pg.Pool | pg.PoolClient, market: string): Promise<Pool | null> {
  const p = await loadPool(db, market);
  if (!p?.routeMarket || !p.bridgeMarket) return p;
  const [prim, bridge] = await Promise.all([loadPool(db, p.routeMarket), loadPool(db, p.bridgeMarket)]);
  if (!prim?.enabled || !bridge?.enabled) return { ...p, enabled: false };
  return { ...p, ...routedReserves(prim, bridge), priceMode: 'curve' };
}

/** Writes the new reserves after a pool fill (settings are protected by a trigger). */
export async function saveReserves(c: pg.PoolClient, p: Pool): Promise<void> {
  await c.query("SELECT set_config('sepex.amm_trade', 'on', true)");
  await c.query('UPDATE amm_pools SET base_reserve = $2, quote_reserve = $3 WHERE market = $1', [
    p.market,
    p.x.toString(),
    p.y.toString(),
  ]);
  await c.query("SELECT set_config('sepex.amm_trade', 'off', true)");
}

/**
 * The pool's daily payout cap in quote units: dailyCapBps of (inventory + paid today) when set, else the absolute
 * cap (0 = the exchange's pool does not buy). A project pool with dailyCapBps 0 has no daily cap.
 */
export function dailyCap(p: Pick<Pool, 'dailyCapBps' | 'dailySellCapQuote' | 'ownerId'>, invQuote: bigint, paidToday: bigint): bigint {
  if (p.dailyCapBps > 0) return ((invQuote + paidToday) * BigInt(p.dailyCapBps)) / 10000n;
  // a project pool without a daily cap: no cap (only its real money limits it)
  if (p.ownerId) return invQuote + paidToday;
  return p.dailySellCapQuote;
}

/** Quote paid to sellers today (UTC). */
export async function paidToday(c: pg.PoolClient, market: string): Promise<bigint> {
  const r = await c.query<{ paid: string }>(
    `SELECT quote_paid::text AS paid FROM amm_daily_payout WHERE market = $1 AND day = (now() AT TIME ZONE 'UTC')::date`,
    [market],
  );
  return r.rowCount ? BigInt(r.rows[0].paid) : 0n;
}

/**
 * Quote the pool may still pay sellers today (UTC). With guardAction 'warn' a bps cap does not limit
 * (the caller alerts instead); `invQuote` is needed for a bps cap.
 */
export async function payoutRoomToday(c: pg.PoolClient, p: Pool, invQuote = 0n): Promise<bigint> {
  const paid = await paidToday(c, p.market);
  const cap = dailyCap(p, invQuote, paid);
  return cap > paid ? cap - paid : 0n;
}

export async function addPayout(c: pg.PoolClient, market: string, quote: bigint): Promise<void> {
  await c.query(
    `INSERT INTO amm_daily_payout (market, day, quote_paid) VALUES ($1, (now() AT TIME ZONE 'UTC')::date, $2)
     ON CONFLICT (market, day) DO UPDATE SET quote_paid = amm_daily_payout.quote_paid + EXCLUDED.quote_paid`,
    [market, quote.toString()],
  );
}

/** Real inventory the pool holds in the ledger. */
export async function inventory(db: pg.Pool | pg.PoolClient, market: string, base: string, quote: string, ownerId?: string | null) {
  const r = await db.query<{ asset: string; balance: string }>(
    `SELECT asset, balance::text FROM accounts
      WHERE owner_type = 'system' AND owner_id = $1 AND kind = 'available' AND sub = '' AND asset = ANY($2)`,
    [ownerId || ammOwnerId(market), [base, quote]],
  );
  const get = (a: string) => BigInt(r.rows.find((x) => x.asset === a)?.balance ?? '0');
  return { base: get(base), quote: get(quote) };
}

/** Synthetic depth for display: `levels` price steps of `stepBps` each, on both sides. */
export function depth(p: Pick<Pool, 'x' | 'y'>, bd: number, tick: bigint, levels: number, stepBps: bigint) {
  const mid = spotPrice(p, bd);
  const asks: Array<{ price: bigint; base: bigint }> = [];
  const bids: Array<{ price: bigint; base: bigint }> = [];
  let prevA = 0n;
  let prevB = 0n;
  for (let i = 1; i <= levels; i++) {
    let pa = (mid * (10000n + stepBps * BigInt(i))) / 10000n;
    pa = ceilDiv(pa, tick) * tick;
    const ba = baseToPrice(p, pa, bd, 'buy');
    if (ba > prevA) asks.push({ price: pa, base: ba - prevA });
    prevA = ba > prevA ? ba : prevA;
    let pb = (mid * (10000n - stepBps * BigInt(i))) / 10000n;
    pb = (pb / tick) * tick;
    if (pb <= 0n) break;
    const bb = baseToPrice(p, pb, bd, 'sell');
    if (bb > prevB) bids.push({ price: pb, base: bb - prevB });
    prevB = bb > prevB ? bb : prevB;
  }
  return { mid, asks, bids };
}

/**
 * Reserves for a pool whose real inventory changed (an owner moved liquidity in or out): same price, depth
 * set by the smaller side of the inventory, so the curve never promises more than the pool holds.
 * Returns null when the inventory is empty on both sides (keep the old reserves).
 */
export function reservesForInventory(p: Pick<Pool, 'x' | 'y'>, invBase: bigint, invQuote: bigint, bd: number): { x: bigint; y: bigint } | null {
  const price = spotPrice(p, bd); // quote units per whole base
  if (price <= 0n) return null;
  const xFromQuote = (invQuote * pow10(bd)) / price;
  let x = invBase > 0n && xFromQuote > 0n ? (invBase < xFromQuote ? invBase : xFromQuote) : invBase > xFromQuote ? invBase : xFromQuote;
  if (x <= 0n) return null;
  let y = ceilDiv(x * price, pow10(bd));
  if (y <= 0n) y = 1n;
  if (x <= 0n) x = 1n;
  return { x, y };
}

/**
 * After the project owner moves money in or out: every pool that trades from `ownerId` gets its depth set
 * from the real inventory, at the same price. Run inside the transaction that moved the money.
 */
export async function resyncOwnedPools(c: pg.PoolClient, ownerId: string): Promise<void> {
  const r = await c.query<{ market: string; base_asset: string; quote_asset: string; bd: number }>(
    `SELECT p.market, m.base_asset, m.quote_asset, b.decimals + m.price_decimals - q.decimals AS bd
       FROM amm_pools p JOIN markets m ON m.symbol = p.market
       JOIN assets b ON b.code = m.base_asset JOIN assets q ON q.code = m.quote_asset
      WHERE p.owner_id = $1 AND p.route_market IS NULL ORDER BY p.market`,
    [ownerId],
  );
  for (const row of r.rows) {
    const p = await loadPool(c, row.market, true);
    if (!p) continue;
    const inv = await inventory(c, row.market, row.base_asset, row.quote_asset, ownerId);
    const next = reservesForInventory(p, inv.base, inv.quote, row.bd);
    if (next) await saveReserves(c, { ...p, ...next });
  }
}
