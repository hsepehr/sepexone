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
}

export const ammOwnerId = (market: string) => `amm:${market}`;
export const ammAccount = (market: string, asset: string): AccountRef => ({
  ownerType: 'system',
  ownerId: ammOwnerId(market),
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
  const r = await db.query<{ market: string; enabled: boolean; x: string; y: string; cap: string; price_mode: 'curve' | 'oracle'; spread_bps: number }>(
    `SELECT market, enabled, base_reserve::text AS x, quote_reserve::text AS y, daily_sell_cap_quote::text AS cap,
            price_mode, spread_bps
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
  };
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

/** Quote the pool may still pay sellers today (UTC). */
export async function payoutRoomToday(c: pg.PoolClient, p: Pool): Promise<bigint> {
  const r = await c.query<{ paid: string }>(
    `SELECT quote_paid::text AS paid FROM amm_daily_payout WHERE market = $1 AND day = (now() AT TIME ZONE 'UTC')::date`,
    [p.market],
  );
  const paid = r.rowCount ? BigInt(r.rows[0].paid) : 0n;
  return p.dailySellCapQuote > paid ? p.dailySellCapQuote - paid : 0n;
}

export async function addPayout(c: pg.PoolClient, market: string, quote: bigint): Promise<void> {
  await c.query(
    `INSERT INTO amm_daily_payout (market, day, quote_paid) VALUES ($1, (now() AT TIME ZONE 'UTC')::date, $2)
     ON CONFLICT (market, day) DO UPDATE SET quote_paid = amm_daily_payout.quote_paid + EXCLUDED.quote_paid`,
    [market, quote.toString()],
  );
}

/** Real inventory the pool holds in the ledger. */
export async function inventory(db: pg.Pool | pg.PoolClient, market: string, base: string, quote: string) {
  const r = await db.query<{ asset: string; balance: string }>(
    `SELECT asset, balance::text FROM accounts
      WHERE owner_type = 'system' AND owner_id = $1 AND kind = 'available' AND sub = '' AND asset = ANY($2)`,
    [ammOwnerId(market), [base, quote]],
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
