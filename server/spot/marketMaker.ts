/**
 * Market-maker bot for the internal spot order book.
 *
 * One internal ledger owner, ('system', 'market_maker'), funded by an admin from their own exchange
 * balance. Every few seconds, for each market the admin switched on, the bot:
 *   1. reads a reference price (STON.fi, the internal virtual pool, or a price the admin sets),
 *   2. builds a ladder of buy and sell levels around it (spread, level gap, size, budgets),
 *   3. cancels its own orders that are no longer on the ladder and places the missing ones.
 *
 * Honest liquidity only:
 *   - the bot places POST_ONLY limit orders and nothing else. A POST_ONLY order that would trade on
 *     arrival is rejected by the engine, so the bot never takes liquidity, never trades with itself
 *     and never creates volume on its own. Every bot trade has a real user on the other side.
 *   - its ladder is built from one price, so its own bids are always below its own asks; it cancels
 *     before it places, so a moved ladder never meets its old orders.
 * Safety: budgets per side, base inventory limits, a jump guard (a big price move pulls the orders
 * until the new price is confirmed) and a stale guard (no price for a while pulls the orders).
 * The bot only moves funds between its own available and locked balances via the spot engine;
 * it never touches on-chain funds.
 */
import crypto from 'node:crypto';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { postTransactionInClient, toLedgerError, userAccount, type AccountRef } from '../ledger/ledger.ts';
import { parseAmount } from '../payments/withdrawals.ts';
import { displayPool, spotPrice } from './amm.ts';
import {
  cancelOrder,
  getMarket,
  listMarkets,
  listOwnerOrders,
  placeOrder,
  quoteOf,
  SpotError,
  type MarketRow,
  type OrderRow,
  type Owner,
  type Side,
} from './engine.ts';
import { stonfiPrice, toUnits, type PriceAsset } from './mmPrices.ts';
import { assetUsdPrice, livePrice } from './oracle.ts';
import { backgroundIntervalMs, sleepUntilNextSlot } from '../schedule.ts';

export const MM_OWNER: Owner = { type: 'system', id: 'market_maker' };
/** Ledger owner the bot quotes a market from: the exchange's own account or a project's liquidity account. */
export const mmOwner = (id: string = MM_OWNER.id): Owner => ({ type: 'system', id });
/** SQL condition for "an order or balance of any bot account" (columns owner_type / owner_id). */
const BOT_OWNERS_SQL = `owner_type = 'system' AND (owner_id = 'market_maker' OR owner_id LIKE 'pl:%')`;
/** Without a fresh price for this long the bot pulls its orders. */
export const STALE_MS = 5 * 60_000;
/** A price that jumped more than max_jump_bps must be seen this many ticks in a row. */
export const JUMP_CONFIRMATIONS = 3;

const pow10 = (n: number) => 10n ** BigInt(n);
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;
const absDiff = (a: bigint, b: bigint) => (a > b ? a - b : b - a);
const minB = (a: bigint, b: bigint) => (a < b ? a : b);
/** |a - b| / b > bps / 10000 */
export const movedMore = (a: bigint, b: bigint, bps: number) => absDiff(a, b) * 10000n > BigInt(bps) * b;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 'linked': a project's second market follows the project's primary market (see linkedPrice). */
export type PriceSource = 'stonfi' | 'amm' | 'manual' | 'linked';

export interface MmConfig {
  market: string;
  /** Ledger owner id the bot quotes from ('market_maker' or a project account 'pl:<id>'). */
  ownerId: string;
  enabled: boolean;
  priceSource: PriceSource;
  manualPrice: bigint | null;
  spreadBps: number;
  levelStepBps: number;
  levels: number;
  orderSize: bigint;
  bidBudgetQuote: bigint;
  askBudgetBase: bigint;
  maxBaseInventory: bigint;
  minBaseInventory: bigint;
  requoteBps: number;
  maxJumpBps: number;
}

export interface MmStatus {
  market: string;
  state: string;
  message: string | null;
  refPrice: bigint | null;
  refAt: Date | null;
  quotedPrice: bigint | null;
  pendingPrice: bigint | null;
  pendingCount: number;
  bids: number;
  asks: number;
}

export const DEFAULT_CONFIG: Omit<MmConfig, 'market'> = {
  ownerId: MM_OWNER.id,
  enabled: false,
  priceSource: 'stonfi',
  manualPrice: null,
  spreadBps: 100,
  levelStepBps: 50,
  levels: 5,
  orderSize: 0n,
  bidBudgetQuote: 0n,
  askBudgetBase: 0n,
  maxBaseInventory: 0n,
  minBaseInventory: 0n,
  requoteBps: 30,
  maxJumpBps: 1000,
};

/* ------------------------------------------------------------------------------------------ */
/* ladder (pure)                                                                              */
/* ------------------------------------------------------------------------------------------ */

export interface Level {
  side: Side;
  price: bigint;
  qty: bigint;
}

export interface Ladder {
  bids: Level[];
  asks: Level[];
  notes: string[];
}

type LadderMarket = Pick<MarketRow, 'price_tick' | 'qty_step' | 'min_order_base' | 'max_order_base' | 'min_notional' | 'price_base_decimals'>;

/**
 * Levels around `mid`. Level i sits (spread/2 + i * step) bps away from mid on each side, rounded
 * away from mid to the tick. Bids use at most budget.quote, asks at most budget.base.
 */
export function buildLadder(
  m: LadderMarket,
  cfg: Pick<MmConfig, 'spreadBps' | 'levelStepBps' | 'levels' | 'orderSize'>,
  mid: bigint,
  budget: { quote: bigint; base: bigint },
  allow: { bids: boolean; asks: boolean } = { bids: true, asks: true },
): Ladder {
  const notes: string[] = [];
  const out: Ladder = { bids: [], asks: [], notes };
  const tick = BigInt(m.price_tick);
  const step = BigInt(m.qty_step);
  let qty = cfg.orderSize - (cfg.orderSize % step);
  const maxOrder = BigInt(m.max_order_base);
  if (maxOrder > 0n && qty > maxOrder) qty = maxOrder - (maxOrder % step);
  if (mid <= 0n) {
    notes.push('no price');
    return out;
  }
  if (qty <= 0n || qty < BigInt(m.min_order_base)) {
    notes.push('order size is below the market minimum');
    return out;
  }
  const minNotional = BigInt(m.min_notional);
  const unit = pow10(m.price_base_decimals);
  let quoteUsed = 0n;
  let baseUsed = 0n;
  let bidsOpen = allow.bids;
  let asksOpen = allow.asks;
  if (!allow.bids) notes.push('bids paused: base inventory limit');
  if (!allow.asks) notes.push('asks paused: base inventory limit');

  for (let i = 0; i < cfg.levels; i++) {
    const off = BigInt(cfg.spreadBps + 2 * i * cfg.levelStepBps); // in 1/20000 of mid
    if (bidsOpen && off < 20000n) {
      let bid = (mid * (20000n - off)) / 20000n;
      bid -= bid % tick;
      const last = out.bids[out.bids.length - 1];
      if (bid > 0n && (!last || bid < last.price)) {
        const cost = ceilDiv(bid * qty, unit);
        if (quoteOf(bid, qty, m.price_base_decimals) < minNotional || cost <= 0n) {
          // too small at this price: deeper levels are even smaller
          if (!out.bids.length) notes.push('bid value is below the market minimum');
          bidsOpen = false;
        } else if (quoteUsed + cost > budget.quote) {
          if (!out.bids.length) notes.push('no quote budget for bids');
          bidsOpen = false;
        } else {
          quoteUsed += cost;
          out.bids.push({ side: 'buy', price: bid, qty });
        }
      }
    }
    if (asksOpen) {
      let ask = ceilDiv(mid * (20000n + off), 20000n);
      if (ask % tick !== 0n) ask += tick - (ask % tick);
      const last = out.asks[out.asks.length - 1];
      if (!last || ask > last.price) {
        if (quoteOf(ask, qty, m.price_base_decimals) < minNotional) {
          // deeper asks are pricier, so a later level may pass; skip this one
        } else if (baseUsed + qty > budget.base) {
          if (!out.asks.length) notes.push('no base budget for asks');
          asksOpen = false;
        } else {
          baseUsed += qty;
          out.asks.push({ side: 'sell', price: ask, qty });
        }
      }
    }
  }
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* storage                                                                                    */
/* ------------------------------------------------------------------------------------------ */

const CFG_COLS = `market, owner_id, enabled, price_source, manual_price::text, spread_bps, level_step_bps, levels, order_size::text,
  bid_budget_quote::text, ask_budget_base::text, max_base_inventory::text, min_base_inventory::text, requote_bps, max_jump_bps,
  updated_by, updated_at`;

interface CfgRow {
  market: string;
  owner_id: string;
  enabled: boolean;
  price_source: PriceSource;
  manual_price: string | null;
  spread_bps: number;
  level_step_bps: number;
  levels: number;
  order_size: string;
  bid_budget_quote: string;
  ask_budget_base: string;
  max_base_inventory: string;
  min_base_inventory: string;
  requote_bps: number;
  max_jump_bps: number;
  updated_by: string;
  updated_at: Date;
}

const toConfig = (r: CfgRow): MmConfig => ({
  market: r.market,
  ownerId: r.owner_id,
  enabled: r.enabled,
  priceSource: r.price_source,
  manualPrice: r.manual_price ? BigInt(r.manual_price) : null,
  spreadBps: r.spread_bps,
  levelStepBps: r.level_step_bps,
  levels: r.levels,
  orderSize: BigInt(r.order_size),
  bidBudgetQuote: BigInt(r.bid_budget_quote),
  askBudgetBase: BigInt(r.ask_budget_base),
  maxBaseInventory: BigInt(r.max_base_inventory),
  minBaseInventory: BigInt(r.min_base_inventory),
  requoteBps: r.requote_bps,
  maxJumpBps: r.max_jump_bps,
});

export async function loadConfigs(db: pg.Pool | pg.PoolClient): Promise<Map<string, MmConfig>> {
  const r = await db.query<CfgRow>(`SELECT ${CFG_COLS} FROM mm_markets`);
  return new Map(r.rows.map((x) => [x.market, toConfig(x)]));
}

interface StatusRow {
  market: string;
  state: string;
  message: string | null;
  ref_price: string | null;
  ref_at: Date | null;
  quoted_price: string | null;
  pending_price: string | null;
  pending_count: number;
  bids: number;
  asks: number;
  updated_at: Date;
}

const toStatus = (r: StatusRow): MmStatus => ({
  market: r.market,
  state: r.state,
  message: r.message,
  refPrice: r.ref_price ? BigInt(r.ref_price) : null,
  refAt: r.ref_at,
  quotedPrice: r.quoted_price ? BigInt(r.quoted_price) : null,
  pendingPrice: r.pending_price ? BigInt(r.pending_price) : null,
  pendingCount: r.pending_count,
  bids: r.bids,
  asks: r.asks,
});

async function loadStatuses(db: pg.Pool | pg.PoolClient): Promise<Map<string, StatusRow>> {
  const r = await db.query<StatusRow>(
    `SELECT market, state, message, ref_price::text, ref_at, quoted_price::text, pending_price::text, pending_count, bids, asks, updated_at
       FROM mm_status`,
  );
  return new Map(r.rows.map((x) => [x.market, x]));
}

async function saveStatus(db: pg.Pool, s: MmStatus) {
  await db.query(
    `INSERT INTO mm_status (market, state, message, ref_price, ref_at, quoted_price, pending_price, pending_count, bids, asks, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
     ON CONFLICT (market) DO UPDATE SET state = EXCLUDED.state, message = EXCLUDED.message, ref_price = EXCLUDED.ref_price,
       ref_at = EXCLUDED.ref_at, quoted_price = EXCLUDED.quoted_price, pending_price = EXCLUDED.pending_price,
       pending_count = EXCLUDED.pending_count, bids = EXCLUDED.bids, asks = EXCLUDED.asks, updated_at = now()`,
    [
      s.market,
      s.state,
      s.message ? s.message.slice(0, 500) : null,
      s.refPrice?.toString() ?? null,
      s.refAt,
      s.quotedPrice?.toString() ?? null,
      s.pendingPrice?.toString() ?? null,
      s.pendingCount,
      s.bids,
      s.asks,
    ],
  );
}

/** The bot's balances: available and locked (in orders) per asset. */
export async function botBalances(
  db: pg.Pool | pg.PoolClient,
  ownerId: string = MM_OWNER.id,
): Promise<Map<string, { available: bigint; locked: bigint }>> {
  const r = await db.query<{ asset: string; kind: string; balance: string }>(
    `SELECT asset, kind, balance::text FROM accounts
      WHERE owner_type = $1 AND owner_id = $2 AND (kind = 'available' OR (kind = 'locked' AND sub = 'spot'))`,
    ['system', ownerId],
  );
  const out = new Map<string, { available: bigint; locked: bigint }>();
  for (const row of r.rows) {
    const cur = out.get(row.asset) || { available: 0n, locked: 0n };
    if (row.kind === 'available') cur.available += BigInt(row.balance);
    else cur.locked += BigInt(row.balance);
    out.set(row.asset, cur);
  }
  return out;
}

/* ------------------------------------------------------------------------------------------ */
/* one market, one tick                                                                       */
/* ------------------------------------------------------------------------------------------ */

export type PriceFn = (m: MarketRow, cfg: MmConfig, db: pg.Pool) => Promise<bigint>;

async function assetRow(db: pg.Pool, code: string): Promise<PriceAsset> {
  const r = await db.query<PriceAsset>('SELECT code, decimals, contract_address FROM assets WHERE code = $1', [code]);
  if (!r.rowCount) throw new Error(`Unknown asset ${code}`);
  return r.rows[0];
}

/**
 * Price for a project's second market (e.g. ANTS/USDT next to ANTS/GRAM): the primary market's own reference
 * price (manual or live, as set there) times the live rate between the two quote tokens, so both markets show
 * the same token value. Throws when the market has no primary to follow.
 */
export async function linkedPrice(m: MarketRow, cfg: MmConfig, db: pg.Pool): Promise<bigint> {
  const p = await db.query<{ market: string }>(
    `SELECT market FROM project_liquidity WHERE account_id = $1 AND is_primary AND market <> $2`,
    [cfg.ownerId, m.symbol],
  );
  if (!p.rowCount) throw new Error('Linked price: this market is not the second market of a project');
  const pm = await getMarket(p.rows[0].market, db);
  if (!pm) throw new Error('Linked price: the primary market is gone');
  const pcfg = (await loadConfigs(db)).get(pm.symbol) ?? { market: pm.symbol, ...DEFAULT_CONFIG };
  const primaryPrice = await defaultPriceFn(pm, { ...pcfg, priceSource: pcfg.priceSource === 'linked' ? 'stonfi' : pcfg.priceSource }, db);
  if (pm.quote_asset === m.quote_asset) return primaryPrice;
  const assets = await db.query<{ code: string; chain: string; decimals: number; contract_address: string | null }>(
    'SELECT code, chain, decimals, contract_address FROM assets WHERE code = ANY($1::text[])',
    [[pm.quote_asset, m.quote_asset]],
  );
  const a = (code: string) => {
    const row = assets.rows.find((x) => x.code === code);
    if (!row) throw new Error(`Linked price: unknown asset ${code}`);
    return row;
  };
  const [from, to] = await Promise.all([assetUsdPrice(a(pm.quote_asset)), assetUsdPrice(a(m.quote_asset))]);
  if (from.disputed || to.disputed) throw new Error(`Linked price: ${from.disputed || to.disputed}`);
  if (!(from.usd > 0) || !(to.usd > 0)) throw new Error('Linked price: no rate between the quote tokens');
  const value = (Number(primaryPrice) / 10 ** pm.price_decimals) * (from.usd / to.usd);
  const price = toUnits(value, m.price_decimals);
  if (price <= 0n) throw new Error('Linked price rounds to 0: raise the price decimals of this market');
  return price;
}

/** Reference price from the source the admin picked. */
export const defaultPriceFn: PriceFn = async (m, cfg, db) => {
  if (cfg.priceSource === 'linked') return linkedPrice(m, cfg, db);
  if (cfg.priceSource === 'manual') {
    if (!cfg.manualPrice) throw new Error('No manual price set');
    return cfg.manualPrice;
  }
  if (cfg.priceSource === 'amm') {
    const p = await displayPool(db, m.symbol);
    if (!p?.enabled) throw new Error('The virtual pool of this market is off');
    if (p.priceMode !== 'oracle') return spotPrice(p, m.price_base_decimals);
  }
  // 'stonfi' (shown as "market price") and an oracle pool: the same live price the Spot page shows
  const live = await livePrice(m.symbol, db, { wait: true }).catch(() => null);
  if (live?.status === 'ok') return live.price;
  return stonfiPrice(await assetRow(db, m.base_asset), await assetRow(db, m.quote_asset), m.price_decimals);
};

async function cancelMine(db: pg.Pool, orders: OrderRow[], reason: string): Promise<number> {
  let n = 0;
  for (const o of orders) {
    try {
      await cancelOrder(mmOwner(o.owner_id), o.public_id, db, reason, `system:${o.owner_id}`);
      n++;
    } catch (err) {
      // already filled / cancelled in the meantime: nothing to do
      if (!(err instanceof SpotError && (err.status === 409 || err.status === 404))) throw err;
    }
  }
  return n;
}

const liveOrders = (db: pg.Pool, market: string, ownerId: string = MM_OWNER.id) =>
  listOwnerOrders(mmOwner(ownerId), { market, live: true, limit: 500 }, db);

/** Bot accounts other than `ownerId` that still have orders in this market (e.g. after the account changed). */
async function otherBotOwners(db: pg.Pool, market: string, ownerId: string): Promise<string[]> {
  const r = await db.query<{ owner_id: string }>(
    `SELECT DISTINCT owner_id FROM orders WHERE ${BOT_OWNERS_SQL} AND market = $1 AND owner_id <> $2
        AND status IN ('open', 'partially_filled')`,
    [market, ownerId],
  );
  return r.rows.map((x) => x.owner_id);
}

/** Project liquidity rules for a market, if the market trades from a project account. */
export interface ProjectRules {
  accountId: string;
  dailyBuyCapQuote: bigint;
  skewMaxBps: number;
  sellOnlyUntil: Date | null;
}

export async function loadProjectRules(db: pg.Pool | pg.PoolClient, market: string): Promise<ProjectRules | null> {
  const r = await db.query<{ account_id: string; daily_buy_cap_quote: string; skew_max_bps: number; sell_only_until: Date | null }>(
    `SELECT account_id, daily_buy_cap_quote::text, skew_max_bps, sell_only_until FROM project_liquidity WHERE market = $1`,
    [market],
  );
  const x = r.rows[0];
  if (!x) return null;
  return {
    accountId: x.account_id,
    dailyBuyCapQuote: BigInt(x.daily_buy_cap_quote),
    skewMaxBps: x.skew_max_bps,
    sellOnlyUntil: x.sell_only_until,
  };
}

/** Quote the account spent on buys in this market in the 24 hours before `now` (bot orders are always makers). */
export async function boughtLast24h(db: pg.Pool | pg.PoolClient, market: string, ownerId: string, now = new Date()): Promise<bigint> {
  const r = await db.query<{ spent: string }>(
    `SELECT COALESCE(SUM(t.quote_amount), 0)::text AS spent
       FROM trades t JOIN orders o ON o.id = t.maker_order_id
      WHERE t.market = $1 AND o.owner_type = 'system' AND o.owner_id = $2 AND o.side = 'buy'
        AND t.created_at > $3::timestamptz - interval '24 hours'`,
    [market, ownerId, now],
  );
  return BigInt(r.rows[0].spent);
}

/**
 * Inventory lean: shifts the price down when the account holds mostly token and up when it holds mostly
 * quote, linearly, at most skewMaxBps (all token = -max, half/half = 0, all quote = +max).
 */
export function skewPrice(price: bigint, baseHeld: bigint, quoteHeld: bigint, baseDecimals: number, skewMaxBps: number): bigint {
  if (skewMaxBps <= 0 || price <= 0n) return price;
  const baseValue = (baseHeld * price) / pow10(baseDecimals);
  const total = baseValue + quoteHeld;
  if (total <= 0n) return price;
  // share of value in token, in 1/10000; shift = max * (5000 - share) / 5000
  const share = (baseValue * 10000n) / total;
  const shift = (BigInt(skewMaxBps) * (5000n - share)) / 5000n;
  return (price * (10000n + shift)) / 10000n;
}
const remaining = (o: OrderRow) => BigInt(o.base_qty!) - BigInt(o.filled_base);

/**
 * One pass for one market. Returns the new status (also saved). `prev` is the last saved status.
 */
export async function runMarket(
  db: pg.Pool,
  m: MarketRow,
  cfg: MmConfig | undefined,
  prev: MmStatus | undefined,
  priceFn: PriceFn = defaultPriceFn,
  now = new Date(),
): Promise<MmStatus> {
  const ownerId = cfg?.ownerId ?? MM_OWNER.id;
  const owner = mmOwner(ownerId);
  // orders left by another bot account (the market moved to a project account, or back): take them down
  for (const other of await otherBotOwners(db, m.symbol, ownerId)) {
    await cancelMine(db, await liveOrders(db, m.symbol, other), 'mm_owner_changed');
  }
  const live = await liveOrders(db, m.symbol, ownerId);
  const project = ownerId === MM_OWNER.id ? null : await loadProjectRules(db, m.symbol);
  const base: MmStatus = {
    market: m.symbol,
    state: 'off',
    message: null,
    refPrice: prev?.refPrice ?? null,
    refAt: prev?.refAt ?? null,
    quotedPrice: prev?.quotedPrice ?? null,
    pendingPrice: null,
    pendingCount: 0,
    bids: 0,
    asks: 0,
  };
  const pull = async (state: string, message: string | null, extra: Partial<MmStatus> = {}) => {
    await cancelMine(db, live, `mm_${state}`);
    const s = { ...base, state, message, quotedPrice: null, ...extra };
    await saveStatus(db, s);
    return s;
  };

  if (!cfg?.enabled) return pull('off', null);
  if (m.status !== 'active') return pull('market_closed', `market is ${m.status}`);
  if (ownerId !== MM_OWNER.id && project?.accountId !== ownerId) return pull('error', 'project account is not set up for this market');
  if (project?.sellOnlyUntil && project.sellOnlyUntil.getTime() <= now.getTime()) {
    return pull('exit_done', 'the project left: its exit notice has ended');
  }
  const sellOnly = Boolean(project?.sellOnlyUntil);

  // 1. reference price
  let price: bigint;
  try {
    price = await priceFn(m, cfg, db);
    if (price <= 0n) throw new Error('Reference price is 0');
  } catch (err) {
    const fresh = prev?.refAt && now.getTime() - prev.refAt.getTime() < STALE_MS;
    if (fresh) {
      // keep the current orders for a short outage, but do not move or refill them
      const s = {
        ...base,
        state: 'stale',
        message: errText(err),
        bids: live.filter((o) => o.side === 'buy').length,
        asks: live.filter((o) => o.side === 'sell').length,
      };
      await saveStatus(db, s);
      return s;
    }
    return pull('no_price', errText(err));
  }

  // 2. jump guard: a big move must be confirmed before the bot quotes around it
  const recent = prev?.refAt && now.getTime() - prev.refAt.getTime() < STALE_MS;
  if (recent && prev?.refPrice && cfg.priceSource !== 'manual' && movedMore(price, prev.refPrice, cfg.maxJumpBps)) {
    const same = prev.pendingPrice && !movedMore(price, prev.pendingPrice, cfg.maxJumpBps);
    const count = same ? prev.pendingCount + 1 : 1;
    if (count < JUMP_CONFIRMATIONS) {
      return pull('price_jump', `price moved from ${prev.refPrice} to ${price}; waiting for confirmation (${count}/${JUMP_CONFIRMATIONS})`, {
        pendingPrice: price,
        pendingCount: count,
      });
    }
  }
  base.refPrice = price;
  base.refAt = now;

  // 3. what the account really holds
  const bal = await botBalances(db, ownerId);
  const qb = bal.get(m.quote_asset) || { available: 0n, locked: 0n };
  const bb = bal.get(m.base_asset) || { available: 0n, locked: 0n };
  const baseHeld = bb.available + bb.locked;

  // 4. the ladder stays where it is until the (leaned) price moved more than requote_bps
  const target = project ? skewPrice(price, baseHeld, qb.available + qb.locked, m.price_base_decimals, project.skewMaxBps) : price;
  let quoted = prev?.quotedPrice ?? null;
  if (!quoted || cfg.priceSource === 'manual' || movedMore(target, quoted, cfg.requoteBps)) quoted = target;
  base.quotedPrice = quoted;

  // 5. budgets
  const preNotes: string[] = [];
  const lockedHere = (side: Side) => live.filter((o) => o.side === side).reduce((s, o) => s + BigInt(o.locked_remaining), 0n);
  const budget = {
    quote: minB(cfg.bidBudgetQuote, qb.available + lockedHere('buy')),
    base: minB(cfg.askBudgetBase, bb.available + lockedHere('sell')),
  };
  if (project && project.dailyBuyCapQuote > 0n) {
    const spent = await boughtLast24h(db, m.symbol, ownerId, now);
    const left = project.dailyBuyCapQuote > spent ? project.dailyBuyCapQuote - spent : 0n;
    if (left < budget.quote) budget.quote = left;
    if (left === 0n) preNotes.push('bids paused: daily buy limit reached');
  }
  const allow = {
    bids: cfg.maxBaseInventory === 0n || baseHeld < cfg.maxBaseInventory,
    asks: !sellOnly && baseHeld > cfg.minBaseInventory,
  };
  if (sellOnly) preNotes.push(`sell only until ${project!.sellOnlyUntil!.toISOString()}: the bot only buys`);
  const ladder = buildLadder(m, cfg, quoted, budget, allow);
  if (sellOnly) ladder.notes = ladder.notes.filter((n) => !n.startsWith('asks paused'));
  const wanted = [...ladder.bids, ...ladder.asks];

  // 6. keep orders that are still on the ladder (and at least half full), cancel the rest
  const key = (side: string, p: bigint | string) => `${side}:${p}`;
  const want = new Map(wanted.map((l) => [key(l.side, l.price), l]));
  const keep = new Set<string>();
  const stale: OrderRow[] = [];
  for (const o of live) {
    const k = key(o.side, o.price!);
    const l = want.get(k);
    if (l && !keep.has(k) && BigInt(o.base_qty!) === l.qty && remaining(o) * 2n >= l.qty) keep.add(k);
    else stale.push(o);
  }
  await cancelMine(db, stale, 'mm_requote');

  // 7. place what is missing, nearest levels first
  const notes = [...preNotes, ...ladder.notes];
  let skipped = 0;
  const closed = new Set<Side>();
  const order = [...wanted].sort((a, b) => Number(absDiff(a.price, quoted) - absDiff(b.price, quoted)));
  for (const l of order) {
    if (keep.has(key(l.side, l.price)) || closed.has(l.side)) continue;
    try {
      await placeOrder({ owner, market: m.symbol, side: l.side, type: 'limit', tif: 'POST_ONLY', price: l.price, baseQty: l.qty }, db);
    } catch (err) {
      if (err instanceof SpotError && err.status === 409 && /Post-only/i.test(err.message)) {
        skipped++; // a user order or the pool is already at this price: the bot never takes it
      } else if (err instanceof SpotError && (err.status === 400 || err.status === 429)) {
        closed.add(l.side);
        notes.push(`${l.side}: ${err.message}`);
      } else if (err instanceof SpotError && err.status === 409) {
        notes.push(err.message);
        break; // market stopped accepting orders
      } else {
        throw err;
      }
    }
  }
  if (skipped) notes.push(`${skipped} level(s) skipped: they would have traded with a user order or the pool`);

  const after = await liveOrders(db, m.symbol, ownerId);
  const s: MmStatus = {
    ...base,
    state: 'quoting',
    message: notes.length ? notes.join('; ') : null,
    bids: after.filter((o) => o.side === 'buy').length,
    asks: after.filter((o) => o.side === 'sell').length,
  };
  await saveStatus(db, s);
  return s;
}

/* ------------------------------------------------------------------------------------------ */
/* runner                                                                                     */
/* ------------------------------------------------------------------------------------------ */

/**
 * Feature level of this bot code, written next to its version in mm_runner. Level 2 understands per-market
 * price decimals (migration 014); an older runner quotes such markets on the wrong price scale. Level 3
 * understands the 'linked' price source (a project's second pair, priced from its main pair).
 */
export const MM_PROTOCOL = 3;
const PROTOCOL_TAG = `|p${MM_PROTOCOL}`;
/** True when the runner's version string comes from code older than this one's feature level. */
export const runnerOutdated = (version: string | null | undefined, level = MM_PROTOCOL) => {
  const m = /\|p(\d+)$/.exec(version || '');
  return !m || Number(m[1]) < level;
};

/** Takes or renews the single-runner lease. false = another process is quoting. */
export async function acquireLease(db: pg.Pool, holder: string, leaseMs: number, version = ''): Promise<boolean> {
  version = `${version}${PROTOCOL_TAG}`;
  const r = await db.query(
    `INSERT INTO mm_runner (id, holder, lease_until, heartbeat_at, version)
     VALUES (true, $1, now() + ($2::int * interval '1 millisecond'), now(), $3)
     ON CONFLICT (id) DO UPDATE SET holder = EXCLUDED.holder, lease_until = EXCLUDED.lease_until,
       heartbeat_at = now(), version = EXCLUDED.version
     WHERE mm_runner.holder = EXCLUDED.holder OR mm_runner.lease_until < now()
     RETURNING holder`,
    [holder, leaseMs, version],
  );
  return (r.rowCount || 0) > 0;
}

/** One pass over every market that has bot settings or bot orders. */
export async function marketMakerTick(db: pg.Pool, priceFn: PriceFn = defaultPriceFn, log: (m: string) => void = console.log) {
  const [markets, cfgs, statuses] = await Promise.all([listMarkets(db, true), loadConfigs(db), loadStatuses(db)]);
  const withOrders = await db.query<{ market: string }>(
    `SELECT DISTINCT market FROM orders WHERE ${BOT_OWNERS_SQL} AND status IN ('open', 'partially_filled')`,
  );
  const touched = new Set([...cfgs.keys(), ...withOrders.rows.map((r) => r.market)]);
  const results: MmStatus[] = [];
  for (const m of markets) {
    if (!touched.has(m.symbol)) continue;
    const prevRow = statuses.get(m.symbol);
    try {
      results.push(await runMarket(db, m, cfgs.get(m.symbol), prevRow ? toStatus(prevRow) : undefined, priceFn));
    } catch (err) {
      log(`[mm] ${m.symbol}: ${errText(err)}`);
      const prev = prevRow ? toStatus(prevRow) : undefined;
      await saveStatus(db, {
        market: m.symbol,
        state: 'error',
        message: errText(err),
        refPrice: prev?.refPrice ?? null,
        refAt: prev?.refAt ?? null,
        quotedPrice: prev?.quotedPrice ?? null,
        pendingPrice: null,
        pendingCount: 0,
        bids: prev?.bids ?? 0,
        asks: prev?.asks ?? 0,
      }).catch(() => {});
    }
  }
  return results;
}

/** True when some market has the bot switched on, or the bot still has open orders to look after. */
export async function mmHasWork(db: pg.Pool): Promise<boolean> {
  const r = await db.query<{ busy: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM mm_markets WHERE enabled)
         OR EXISTS (SELECT 1 FROM orders WHERE ${BOT_OWNERS_SQL} AND status IN ('open', 'partially_filled')) AS busy`,
  );
  return Boolean(r.rows[0]?.busy);
}

/**
 * Background loop (runs inside the signer worker). Never throws; stop() ends it after the current pass.
 * MARKET_MAKER_INTERVAL_MS (default 15000) sets the pace while a market is on; MARKET_MAKER=off disables the loop.
 * While no market is on and the bot has no open orders, it only checks once per idle slot (`idleMs`, the
 * signer's SIGNER_INTERVAL_MS, default 30 minutes, on the same wall-clock slots as the signer), so the
 * database can suspend. A market switched on in the admin panel starts quoting at the next slot.
 */
export function startMarketMaker(db: pg.Pool, opts: { intervalMs?: number; idleMs?: number; version?: string; log?: (m: string) => void } = {}) {
  const intervalMs = Math.max(3000, opts.intervalMs ?? Number(process.env.MARKET_MAKER_INTERVAL_MS || 15_000));
  const idleMs = Math.max(intervalMs, opts.idleMs ?? backgroundIntervalMs());
  const log = opts.log ?? console.log;
  const holder = `${process.env.K_REVISION || 'local'}:${crypto.randomUUID().slice(0, 8)}`;
  let stopped = false;
  let lastErr = '';
  let wasIdle: boolean | null = null;
  const done = (async () => {
    log(`[mm] market maker loop every ${intervalMs} ms while a market is on, else every ${idleMs} ms (${holder})`);
    while (!stopped) {
      let idle = true;
      try {
        idle = !(await mmHasWork(db));
        // The lease doubles as the heartbeat: while idle it is held until just after the next slot.
        const leaseMs = idle ? idleMs + 5 * 60_000 : Math.max(30_000, intervalMs * 4);
        if ((await acquireLease(db, holder, leaseMs, opts.version)) && !idle) {
          await marketMakerTick(db, defaultPriceFn, log);
        }
        lastErr = '';
      } catch (err) {
        // e.g. migration 006 not applied yet, or the database is briefly unreachable
        const msg = errText(err);
        if (msg !== lastErr) log(`[mm] tick error: ${msg}`);
        lastErr = msg;
      }
      if (idle !== wasIdle) log(idle ? '[mm] no market on: idle until the next slot' : '[mm] quoting');
      wasIdle = idle;
      if (idle) await sleepUntilNextSlot(idleMs, () => stopped);
      else for (let waited = 0; waited < intervalMs && !stopped; waited += 500) await new Promise((r) => setTimeout(r, 500));
    }
  })();
  return {
    stop: async () => {
      stopped = true;
      await done;
      // Hand the lease back so a new revision can start quoting right away.
      await db.query('UPDATE mm_runner SET lease_until = now() WHERE holder = $1', [holder]).catch(() => undefined);
    },
  };
}

/* ------------------------------------------------------------------------------------------ */
/* admin                                                                                      */
/* ------------------------------------------------------------------------------------------ */

function units(value: unknown, decimals: number, field: string): bigint {
  try {
    return parseAmount(String(value).trim(), decimals);
  } catch (err) {
    throw new SpotError(400, `${field}: ${(err as Error).message}`);
  }
}

function intIn(value: unknown, lo: number, hi: number, field: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < lo || n > hi) throw new SpotError(400, `${field} must be a whole number from ${lo} to ${hi}`);
  return n;
}

const cfgView = (c: MmConfig) => ({
  ownerId: c.ownerId,
  enabled: c.enabled,
  priceSource: c.priceSource,
  manualPrice: c.manualPrice?.toString() ?? null,
  spreadBps: c.spreadBps,
  levelStepBps: c.levelStepBps,
  levels: c.levels,
  orderSize: c.orderSize.toString(),
  bidBudgetQuote: c.bidBudgetQuote.toString(),
  askBudgetBase: c.askBudgetBase.toString(),
  maxBaseInventory: c.maxBaseInventory.toString(),
  minBaseInventory: c.minBaseInventory.toString(),
  requoteBps: c.requoteBps,
  maxJumpBps: c.maxJumpBps,
});

/** Everything the admin panel shows. */
export async function mmOverview(db: pg.Pool = getPool()) {
  const [markets, cfgs, statuses, bal, runner, assets] = await Promise.all([
    listMarkets(db, true),
    loadConfigs(db),
    loadStatuses(db),
    botBalances(db),
    db.query<{ holder: string; heartbeat_at: Date; lease_until: Date; version: string | null }>(
      'SELECT holder, heartbeat_at, lease_until, version FROM mm_runner WHERE id',
    ),
    db.query<{ code: string; decimals: number }>('SELECT code, decimals FROM assets ORDER BY code'),
  ]);
  const decimals = new Map(assets.rows.map((a) => [a.code, a.decimals]));
  const run = runner.rows[0];
  return {
    owner: `${MM_OWNER.type}:${MM_OWNER.id}`,
    runner: run
      ? {
          heartbeatAt: run.heartbeat_at,
          // Alive while its lease runs (idle leases last until just after the next slot).
          alive: Date.now() - new Date(run.heartbeat_at).getTime() < 2 * 60_000 || new Date(run.lease_until).getTime() > Date.now(),
          idle: new Date(run.lease_until).getTime() - new Date(run.heartbeat_at).getTime() > 5 * 60_000,
          version: run.version,
          // the signer service was not redeployed after an update: it must be, before the bot is trusted
          outdated: runnerOutdated(run.version),
        }
      : null,
    balances: [...bal.entries()]
      .filter(([, v]) => v.available !== 0n || v.locked !== 0n)
      .map(([asset, v]) => ({ asset, decimals: decimals.get(asset) ?? 0, available: v.available.toString(), locked: v.locked.toString() })),
    markets: markets.map((m) => {
      const s = statuses.get(m.symbol);
      return {
        symbol: m.symbol,
        base: m.base_asset,
        quote: m.quote_asset,
        baseDecimals: m.base_decimals,
        quoteDecimals: m.quote_decimals,
        priceDecimals: m.price_decimals,
        marketStatus: m.status,
        config: cfgView(cfgs.get(m.symbol) ?? { market: m.symbol, ...DEFAULT_CONFIG }),
        status: s
          ? {
              state: s.state,
              message: s.message,
              refPrice: s.ref_price,
              refAt: s.ref_at,
              quotedPrice: s.quoted_price,
              bids: s.bids,
              asks: s.asks,
              updatedAt: s.updated_at,
            }
          : null,
      };
    }),
  };
}

/**
 * Change one market's bot settings. Sizes, budgets and inventory limits are whole-token decimals in the
 * market's base (or quote for bidBudgetQuote / manualPrice) token; spreads are bps.
 */
export async function mmUpdate(symbol: string, patch: Record<string, unknown>, adminUid: string, db: pg.Pool = getPool()) {
  const m = await getMarket(symbol, db);
  if (!m) throw new SpotError(404, 'Unknown market');
  const cur = (await loadConfigs(db)).get(symbol) ?? { market: symbol, ...DEFAULT_CONFIG };
  const next: MmConfig = { ...cur };
  const has = (k: string) => patch[k] !== undefined && patch[k] !== null && patch[k] !== '';
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') throw new SpotError(400, 'enabled must be true or false');
    next.enabled = patch.enabled;
  }
  if (has('priceSource')) {
    if (!['stonfi', 'amm', 'manual', 'linked'].includes(String(patch.priceSource))) {
      throw new SpotError(400, 'priceSource must be stonfi, amm, manual or linked');
    }
    if (patch.priceSource === 'linked') {
      const second = await db.query(
        `SELECT 1 FROM project_liquidity WHERE market = $1 AND NOT is_primary`,
        [symbol],
      );
      if (!second.rowCount) throw new SpotError(400, "'linked' is only for a project's second market (it follows the project's primary market)");
    }
    next.priceSource = patch.priceSource as PriceSource;
  }
  if (has('manualPrice')) next.manualPrice = units(patch.manualPrice, m.price_decimals, 'manualPrice') || null;
  if (has('spreadBps')) next.spreadBps = intIn(patch.spreadBps, 2, 5000, 'spreadBps');
  if (has('levelStepBps')) next.levelStepBps = intIn(patch.levelStepBps, 1, 5000, 'levelStepBps');
  if (has('levels')) next.levels = intIn(patch.levels, 1, 20, 'levels');
  if (has('requoteBps')) next.requoteBps = intIn(patch.requoteBps, 1, 5000, 'requoteBps');
  if (has('maxJumpBps')) next.maxJumpBps = intIn(patch.maxJumpBps, 10, 10000, 'maxJumpBps');
  if (has('orderSize')) next.orderSize = units(patch.orderSize, m.base_decimals, 'orderSize');
  if (has('bidBudgetQuote')) next.bidBudgetQuote = units(patch.bidBudgetQuote, m.quote_decimals, 'bidBudgetQuote');
  if (has('askBudgetBase')) next.askBudgetBase = units(patch.askBudgetBase, m.base_decimals, 'askBudgetBase');
  if (has('maxBaseInventory')) next.maxBaseInventory = units(patch.maxBaseInventory, m.base_decimals, 'maxBaseInventory');
  if (has('minBaseInventory')) next.minBaseInventory = units(patch.minBaseInventory, m.base_decimals, 'minBaseInventory');

  if (next.priceSource === 'manual' && !next.manualPrice) throw new SpotError(400, 'Set a manual price first');
  const needLevel = next.priceSource === 'linked' ? 3 : m.price_decimals !== m.quote_decimals ? 2 : 0;
  if (next.enabled && patch.enabled === true && needLevel) {
    // an older bot runner would quote this market on the wrong price scale, or not know the linked price
    const run = await db.query<{ version: string | null; lease_until: Date }>('SELECT version, lease_until FROM mm_runner WHERE id');
    const r = run.rows[0];
    if (r && runnerOutdated(r.version, needLevel)) {
      throw new SpotError(
        409,
        needLevel === 3
          ? 'The bot runner (sepex-signer) runs an older version that does not know linked prices: redeploy it first (scripts/hot-wallet-setup.sh)'
          : 'The bot runner (sepex-signer) runs an older version that does not know price decimals: redeploy it first (scripts/hot-wallet-setup.sh)',
      );
    }
  }
  // the order size follows the market's lot and minimum (they can change, e.g. after an auto-fix): round it
  // to the nearest lot and lift it to the minimum instead of refusing the save
  if (next.orderSize > 0n) {
    const step = BigInt(m.qty_step);
    const min = BigInt(m.min_order_base);
    const rounded = ((next.orderSize + step / 2n) / step) * step;
    next.orderSize = rounded < min ? min : rounded;
  }
  if (next.enabled) {
    if (next.orderSize <= 0n) throw new SpotError(400, 'Set the order size first');
    if (next.bidBudgetQuote === 0n && next.askBudgetBase === 0n) throw new SpotError(400, 'Set a budget for bids or asks first');
  }

  await db.query(
    `INSERT INTO mm_markets (market, enabled, price_source, manual_price, spread_bps, level_step_bps, levels, order_size,
       bid_budget_quote, ask_budget_base, max_base_inventory, min_base_inventory, requote_bps, max_jump_bps, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, now())
     ON CONFLICT (market) DO UPDATE SET enabled = EXCLUDED.enabled, price_source = EXCLUDED.price_source,
       manual_price = EXCLUDED.manual_price, spread_bps = EXCLUDED.spread_bps, level_step_bps = EXCLUDED.level_step_bps,
       levels = EXCLUDED.levels, order_size = EXCLUDED.order_size, bid_budget_quote = EXCLUDED.bid_budget_quote,
       ask_budget_base = EXCLUDED.ask_budget_base, max_base_inventory = EXCLUDED.max_base_inventory,
       min_base_inventory = EXCLUDED.min_base_inventory, requote_bps = EXCLUDED.requote_bps, max_jump_bps = EXCLUDED.max_jump_bps,
       updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [
      symbol,
      next.enabled,
      next.priceSource,
      next.manualPrice?.toString() ?? null,
      next.spreadBps,
      next.levelStepBps,
      next.levels,
      next.orderSize.toString(),
      next.bidBudgetQuote.toString(),
      next.askBudgetBase.toString(),
      next.maxBaseInventory.toString(),
      next.minBaseInventory.toString(),
      next.requoteBps,
      next.maxJumpBps,
      adminUid,
    ],
  );
  // switching off takes the orders down right away instead of at the next bot pass
  if (!next.enabled) await cancelMine(db, await liveOrders(db, symbol, next.ownerId), 'mm_off');
  return mmOverview(db);
}

/** Emergency stop: every market off and every bot order cancelled now. */
export async function mmStopAll(adminUid: string, db: pg.Pool = getPool()) {
  await db.query(`UPDATE mm_markets SET enabled = false, updated_by = $1, updated_at = now() WHERE enabled`, [adminUid]);
  const r = await db.query<{ market: string; owner_id: string }>(
    `SELECT DISTINCT market, owner_id FROM orders WHERE ${BOT_OWNERS_SQL} AND status IN ('open', 'partially_filled')`,
  );
  let cancelled = 0;
  for (const { market, owner_id } of r.rows) cancelled += await cancelMine(db, await liveOrders(db, market, owner_id), 'mm_stop');
  return { cancelled, overview: await mmOverview(db) };
}

const botAccount = (asset: string): AccountRef => ({ ownerType: MM_OWNER.type, ownerId: MM_OWNER.id, asset, kind: 'available', sub: '' });

/**
 * Move tokens between the admin's own exchange balance and the bot's balance.
 * 'fund': admin -> bot; 'withdraw': bot -> admin (only what is not locked in orders).
 */
export async function mmMoveFunds(
  assetCode: string,
  amountHuman: string,
  direction: 'fund' | 'withdraw',
  adminUid: string,
  db: pg.Pool = getPool(),
) {
  if (direction !== 'fund' && direction !== 'withdraw') throw new SpotError(400, 'Invalid direction');
  const a = await db.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [assetCode]);
  if (!a.rowCount) throw new SpotError(404, 'Unknown asset');
  const amount = units(amountHuman, a.rows[0].decimals, 'amount');
  if (amount <= 0n) throw new SpotError(400, 'Amount must be positive');
  const sign = direction === 'fund' ? 1n : -1n;
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    await postTransactionInClient(c, {
      idempotencyKey: `mm:${direction}:${assetCode}:${crypto.randomUUID()}`,
      type: 'admin_adjustment',
      createdBy: `admin:${adminUid}`,
      reference: { bot: 'market_maker', direction, admin: adminUid },
      legs: [
        { account: userAccount(adminUid, assetCode), amount: -sign * amount },
        { account: botAccount(assetCode), amount: sign * amount },
      ],
    });
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    if (toLedgerError(err).code === 'insufficient_funds') {
      throw new SpotError(
        400,
        direction === 'fund' ? 'Your exchange balance is too low' : 'The bot does not hold that much outside its open orders',
      );
    }
    throw err;
  } finally {
    c.release();
  }
  return mmOverview(db);
}
