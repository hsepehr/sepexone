/**
 * Admin listing: add a token (asset) and open a market for it. Every change is written to
 * assets_history / markets_history by database triggers with the admin's uid.
 * New assets and markets start switched off (deposits/withdrawals disabled, market halted).
 */
import crypto from 'node:crypto';
import { Address } from '@ton/core';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { postTransactionInClient, toLedgerError, userAccount } from '../ledger/ledger.ts';
import { parseAmount } from '../payments/withdrawals.ts';
import { ammAccount, inventory, loadPool, spotPrice } from './amm.ts';
import { invalidateFeedConfigs, livePrice, resetMarketPrice, type FeedSource } from './oracle.ts';
import { cancelAllInMarket, getMarket, MAX_IMPACT_BPS, MIN_IMPACT_BPS, shownPool, SpotError } from './engine.ts';

const CODE_RE = /^[A-Z0-9]{2,16}$/;

function units(value: unknown, decimals: number, field: string): bigint {
  try {
    return parseAmount(String(value), decimals);
  } catch (err) {
    throw new SpotError(400, `${field}: ${(err as Error).message}`);
  }
}

function bps(value: unknown, field: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 1000) throw new SpotError(400, `${field} must be 0-1000 bps`);
  return n;
}

function impactBps(value: unknown): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < MIN_IMPACT_BPS || n > MAX_IMPACT_BPS) {
    throw new SpotError(400, `The price impact limit must be from ${MIN_IMPACT_BPS / 100}% to ${MAX_IMPACT_BPS / 100}%`);
  }
  return n;
}

async function decimalsOf(db: pg.Pool | pg.PoolClient, code: string): Promise<number> {
  const r = await db.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [code]);
  if (!r.rowCount) throw new SpotError(404, `Unknown asset ${code}`);
  return r.rows[0].decimals;
}

export interface NewAssetInput {
  code: string;
  name: string;
  decimals: number;
  /** jetton master address; omit only for native TON */
  contractAddress: string;
}

export async function createAsset(input: NewAssetInput, adminUid: string, pool: pg.Pool | pg.PoolClient = getPool()) {
  const code = String(input.code || '').trim().toUpperCase();
  if (!CODE_RE.test(code)) throw new SpotError(400, 'Code must be 2-16 letters/digits');
  const name = String(input.name || '').trim();
  if (name.length < 1 || name.length > 64) throw new SpotError(400, 'Name must be 1-64 characters');
  const decimals = Number(input.decimals);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new SpotError(400, 'Decimals must be 0-18');
  let contract: string;
  try {
    contract = Address.parse(String(input.contractAddress || '').trim()).toString({ bounceable: true, urlSafe: true });
  } catch {
    throw new SpotError(400, 'Invalid jetton master address');
  }
  // Re-adding a deleted (delisted) token with the same contract and decimals restores it.
  const prev = await pool.query<{ decimals: number; contract_address: string | null; delisted_at: Date | null }>(
    'SELECT decimals, contract_address, delisted_at FROM assets WHERE code = $1',
    [code],
  );
  if (prev.rowCount && prev.rows[0].delisted_at) {
    const p = prev.rows[0];
    const sameContract = (() => {
      try {
        return !!p.contract_address && Address.parse(p.contract_address).equals(Address.parse(contract));
      } catch {
        return false;
      }
    })();
    if (p.decimals !== decimals || !sameContract) {
      throw new SpotError(409, `${code} was used before with another contract or decimals; pick another code`);
    }
    await pool.query(
      `UPDATE assets SET delisted_at = NULL, is_active = true, name = $2, updated_by = $3 WHERE code = $1`,
      [code, name, adminUid],
    );
    return { code, restored: true };
  }
  try {
    const r = await pool.query(
      `INSERT INTO assets (code, name, chain, decimals, contract_address, updated_by)
       VALUES ($1, $2, 'TON', $3, $4, $5) RETURNING code`,
      [code, name, decimals, contract, adminUid],
    );
    return r.rows[0];
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw new SpotError(409, 'This code or contract is already listed');
    throw err;
  }
}

const ASSET_AMOUNT_FIELDS = [
  'min_deposit',
  'min_withdrawal',
  'withdrawal_fee',
  'daily_withdrawal_cap',
  'auto_approve_max',
  'hot_daily_cap',
  'hot_low_balance',
] as const;
const ASSET_FLAG_FIELDS = ['is_active', 'deposits_enabled', 'withdrawals_enabled'] as const;

/** patch keys: name, is_active, deposits_enabled, withdrawals_enabled, and amounts in whole tokens. */
export async function updateAsset(code: string, patch: Record<string, unknown>, adminUid: string, pool: pg.Pool = getPool()) {
  const decimals = await decimalsOf(pool, code);
  const sets: string[] = [];
  const vals: unknown[] = [code];
  const add = (col: string, v: unknown) => {
    vals.push(v);
    sets.push(`${col} = $${vals.length}`);
  };
  if (patch.name !== undefined) {
    const name = String(patch.name).trim();
    if (name.length < 1 || name.length > 64) throw new SpotError(400, 'Name must be 1-64 characters');
    add('name', name);
  }
  for (const f of ASSET_FLAG_FIELDS) {
    if (patch[f] === undefined) continue;
    if (typeof patch[f] !== 'boolean') throw new SpotError(400, `${f} must be true or false`);
    add(f, patch[f]);
  }
  for (const f of ASSET_AMOUNT_FIELDS) {
    if (patch[f] !== undefined) add(f, units(patch[f], decimals, f).toString());
  }
  if (!sets.length) throw new SpotError(400, 'Nothing to change');
  add('updated_by', adminUid);
  const r = await pool.query(`UPDATE assets SET ${sets.join(', ')} WHERE code = $1 RETURNING code`, vals);
  return r.rows[0];
}

export async function listAssetsAdmin(pool: pg.Pool = getPool()) {
  const r = await pool.query(
    `SELECT code, name, chain, decimals, contract_address, is_active, deposits_enabled, withdrawals_enabled,
            min_deposit::text, min_withdrawal::text, withdrawal_fee::text, daily_withdrawal_cap::text,
            auto_approve_max::text, hot_daily_cap::text, hot_low_balance::text, updated_by,
            ARRAY(SELECT n.network FROM asset_networks n WHERE n.asset = assets.code ORDER BY n.network) AS networks,
            (SELECT n.contract_address FROM asset_networks n WHERE n.asset = assets.code AND n.network = 'BSC') AS bsc_contract
       FROM assets WHERE delisted_at IS NULL ORDER BY code`,
  );
  return r.rows;
}

/** The TON network's native coin listing that other native listings are merged into. */
export const NATIVE_CODE = 'GRAM';

export interface DeleteAssetResult {
  code: string;
  /** 'deleted': the row is gone (never used). 'delisted': hidden and switched off, history kept. */
  mode: 'deleted' | 'delisted';
  /** accounts moved to GRAM when a legacy native listing (e.g. TON) was removed */
  merged: number;
  marketsHidden: string[];
}

/**
 * Admin "Delete token". Refuses while anything still depends on the token:
 *  - a market using it that is not halted (halting cancels its orders and unlocks the funds first),
 *  - any user balance (available, locked or staked) or open order,
 *  - a withdrawal that is not finished,
 *  - tokens held by the virtual pool, a project's liquidity account or the market-maker bot (move them out first).
 * A legacy duplicate of the native coin (TON) first has its balances moved to GRAM.
 * A token that was never used is deleted for real; otherwise it is delisted so the ledger history
 * that mentions it stays valid. Re-adding the same code + contract later restores it.
 */
export async function deleteAsset(codeIn: string, adminUid: string, pool: pg.Pool = getPool()): Promise<DeleteAssetResult> {
  const code = String(codeIn || '').trim().toUpperCase();
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const a = await c.query<{ contract_address: string | null; decimals: number; delisted_at: Date | null }>(
      'SELECT contract_address, decimals, delisted_at FROM assets WHERE code = $1 FOR UPDATE',
      [code],
    );
    if (!a.rowCount || a.rows[0].delisted_at) throw new SpotError(404, `Unknown token ${code}`);
    if (code === NATIVE_CODE) throw new SpotError(400, 'GRAM is the native coin of the TON network and cannot be deleted');

    const markets = await c.query<{ symbol: string; status: string }>(
      'SELECT symbol, status FROM markets WHERE $1 IN (base_asset, quote_asset) ORDER BY symbol',
      [code],
    );
    const live = markets.rows.filter((m) => m.status !== 'halted').map((m) => m.symbol);
    if (live.length) throw new SpotError(409, `Halt these markets first (that cancels their orders): ${live.join(', ')}`);
    const openOrders = await c.query(
      `SELECT 1 FROM orders o JOIN markets m ON m.symbol = o.market
        WHERE o.status IN ('open', 'partially_filled') AND $1 IN (m.base_asset, m.quote_asset) LIMIT 1`,
      [code],
    );
    if (openOrders.rowCount) throw new SpotError(409, 'This token still has open orders; halt its markets first');
    const pendingWd = await c.query(
      `SELECT count(*)::int AS n FROM withdrawals WHERE asset = $1 AND status NOT IN ('completed', 'cancelled', 'rejected')`,
      [code],
    );
    if (pendingWd.rows[0].n > 0) {
      throw new SpotError(409, `${pendingWd.rows[0].n} withdrawal(s) of ${code} are not finished; complete or reject them first`);
    }

    // A second listing of the native coin (legacy TON): move its balances to GRAM first.
    let merged = 0;
    const isNativeDup =
      a.rows[0].decimals === 9 &&
      (() => {
        const ca = a.rows[0].contract_address?.trim();
        if (!ca) return true;
        try {
          return Address.parse(ca).toRawString() === '0:' + '0'.repeat(64);
        } catch {
          return false;
        }
      })();
    if (isNativeDup) {
      const g = await c.query('SELECT 1 FROM assets WHERE code = $1 AND decimals = 9 AND delisted_at IS NULL', [NATIVE_CODE]);
      if (!g.rowCount) throw new SpotError(409, 'List GRAM first: balances of the native coin are moved to it');
      const m = await c.query<{ n: number }>('SELECT merge_asset_balances($1, $2, $3) AS n', [code, NATIVE_CODE, `admin:${adminUid}`]);
      merged = m.rows[0].n;
    }

    const held = await c.query<{ owner_type: string; owner_id: string; total: string }>(
      `SELECT owner_type, owner_id, sum(balance)::text AS total FROM accounts
        WHERE asset = $1 AND balance <> 0
          AND (owner_type = 'user' OR owner_id = 'market_maker' OR owner_id LIKE 'amm:%' OR owner_id LIKE 'pl:%' OR owner_id IN ('staking_rewards_pool', 'staking_reserved', 'charity'))
        GROUP BY owner_type, owner_id ORDER BY owner_type, owner_id`,
      [code],
    );
    if (held.rowCount) {
      const users = held.rows.filter((h) => h.owner_type === 'user').length;
      const sys = held.rows.filter((h) => h.owner_type !== 'user').map((h) => h.owner_id);
      const parts: string[] = [];
      if (users) parts.push(`${users} user(s) still hold ${code}`);
      if (sys.length) parts.push(`${sys.join(', ')} still hold ${code}; move it out first`);
      throw new SpotError(409, `Cannot delete ${code}: ${parts.join('; ')}`);
    }

    const refs = await c.query<{ used: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM accounts WHERE asset = $1)
           OR EXISTS (SELECT 1 FROM chain_deposits WHERE asset = $1)
           OR EXISTS (SELECT 1 FROM withdrawals WHERE asset = $1)
           OR EXISTS (SELECT 1 FROM points_custom_tasks WHERE asset = $1)
           OR EXISTS (SELECT 1 FROM markets WHERE $1 IN (base_asset, quote_asset)) AS used`,
      [code],
    );
    let mode: DeleteAssetResult['mode'];
    if (!refs.rows[0].used) {
      await c.query(`SELECT set_config('sepex.asset_delete', 'on', true), set_config('sepex.actor', $1, true)`, [adminUid]);
      await c.query('DELETE FROM assets WHERE code = $1', [code]);
      mode = 'deleted';
    } else {
      await c.query(
        `UPDATE assets SET delisted_at = now(), is_active = false, deposits_enabled = false, withdrawals_enabled = false,
                           updated_by = $2
          WHERE code = $1`,
        [code, adminUid],
      );
      mode = 'delisted';
    }
    await c.query('COMMIT');
    return { code, mode, merged, marketsHidden: markets.rows.map((m) => m.symbol) };
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

export interface NewMarketInput {
  base: string;
  quote: string;
  /** all in whole tokens, e.g. priceTick "0.000001" (quote), minOrder "1000" (base) */
  priceTick: string;
  /** decimals of the price (default: the quote token's decimals); more for very cheap tokens */
  priceDecimals?: number;
  qtyStep: string;
  minOrder: string;
  maxOrder?: string;
  minNotional?: string;
  makerFeeBps?: number;
  takerFeeBps?: number;
  /** price impact limit of market orders (default 1000 = 10%) */
  maxImpactBps?: number;
  maxOpenOrders?: number;
  displayOrder?: number;
}

/** A live price below this many price units has under 3 significant digits: too coarse to trade. */
export const MIN_PRICE_UNITS = 100n;

export async function createMarket(input: NewMarketInput, adminUid: string, pool: pg.Pool | pg.PoolClient = getPool()) {
  const base = String(input.base || '').toUpperCase();
  const quote = String(input.quote || '').toUpperCase();
  if (!CODE_RE.test(base) || !CODE_RE.test(quote) || base === quote) throw new SpotError(400, 'Invalid base/quote');
  const bd = await decimalsOf(pool, base);
  const qd = await decimalsOf(pool, quote);
  const rawPd = input.priceDecimals as unknown;
  // default: the quote's decimals, or more when the tick itself is finer (e.g. 0.0000000001 USDT -> 10)
  const tickDp = (String(input.priceTick ?? '').trim().split('.')[1] || '').length;
  const pd = rawPd === undefined || rawPd === null || rawPd === '' ? Math.min(30, Math.max(qd, tickDp)) : Number(rawPd);
  if (!Number.isInteger(pd) || pd < qd || pd > 30) throw new SpotError(400, `priceDecimals must be a whole number from ${qd} to 30`);
  const tick = units(input.priceTick, pd, 'priceTick');
  const step = units(input.qtyStep, bd, 'qtyStep');
  const minOrder = units(input.minOrder, bd, 'minOrder');
  const maxOrder = input.maxOrder ? units(input.maxOrder, bd, 'maxOrder') : 0n;
  const minNotional = input.minNotional ? units(input.minNotional, qd, 'minNotional') : 0n;
  if (tick <= 0n || step <= 0n || minOrder <= 0n) throw new SpotError(400, 'Tick, lot size and minimum must be positive');
  if (minOrder % step !== 0n) throw new SpotError(400, 'Minimum order must be a multiple of the lot size');
  if (maxOrder && (maxOrder < minOrder || maxOrder % step !== 0n)) throw new SpotError(400, 'Invalid maximum order');
  // the smallest possible order must be worth at least 1 quote unit at the smallest price
  if ((tick * step) / 10n ** BigInt(bd + pd - qd) <= 0n) {
    throw new SpotError(400, 'Tick x lot size is too small: one lot at one tick is worth 0 quote units');
  }
  const maxOpen = input.maxOpenOrders ?? 200;
  if (!Number.isInteger(maxOpen) || maxOpen < 1 || maxOpen > 10000) throw new SpotError(400, 'maxOpenOrders must be 1-10000');
  try {
    await pool.query(
      `INSERT INTO markets (symbol, base_asset, quote_asset, price_tick, min_order_base, qty_step, max_order_base,
                            min_notional, maker_fee_bps, taker_fee_bps, max_open_orders, display_order, status, updated_by,
                            price_decimals, max_impact_bps)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'halted', $13, $14, $15)`,
      [
        `${base}/${quote}`, base, quote, tick.toString(), minOrder.toString(), step.toString(), maxOrder.toString(),
        minNotional.toString(), bps(input.makerFeeBps ?? 10, 'makerFeeBps'), bps(input.takerFeeBps ?? 20, 'takerFeeBps'),
        maxOpen, Number(input.displayOrder ?? 100) | 0, adminUid, pd, impactBps(input.maxImpactBps ?? 1000),
      ],
    );
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw new SpotError(409, 'Market already exists');
    throw err;
  }
  return { symbol: `${base}/${quote}` };
}

/**
 * patch keys: status ('active' | 'cancel_only' | 'halted'), makerFeeBps, takerFeeBps, maxImpactBps, minOrder, maxOrder,
 * minNotional, maxOpenOrders, displayOrder, priceTick (finer any time; coarser only without open orders),
 * priceDecimals (raise only, market halted; see rescaleMarketPrices), qtyStep (lot size: finer any time;
 * otherwise only while the market is halted, because resting orders were validated against it). Halting cancels every resting order and unlocks funds.
 */
/**
 * A project pool opens only once the project account holds the admin's minimum deposit (min_initial_deposit_usd,
 * 0 = none) on BOTH sides, valued at the pool price. Other markets are not affected.
 */
async function requireProjectDeposit(symbol: string, pool: pg.Pool): Promise<void> {
  const p = await loadPool(pool, symbol);
  if (!p?.ownerId) return;
  // a second pair (KAFN/GRAM) holds nothing itself: it trades from the main pool, which needs the deposit
  if (p.routeMarket) return requireProjectDeposit(p.routeMarket, pool);
  const r = await pool.query<{ min: string }>('SELECT min_initial_deposit_usd::text AS min FROM project_listing_settings WHERE id');
  const min = Number(r.rows[0]?.min ?? 0);
  if (!(min > 0)) return;
  const a = await marketAssets(pool, symbol);
  const inv = await inventory(pool, symbol, a.base, a.quote, p.ownerId);
  const { defaultQuoteUsd } = await import('../listings/listings.ts');
  const qUsd = await defaultQuoteUsd(a.quote, pool).catch(() => NaN);
  if (!(qUsd > 0)) throw new SpotError(409, `No USD price for ${a.quote} right now: try again in a minute`);
  const quoteUsd = (Number(inv.quote) / 10 ** a.qd) * qUsd;
  const priceQuote = Number(spotPrice(p, a.pbd)) / 10 ** a.pd;
  const baseUsd = (Number(inv.base) / 10 ** a.bd) * priceQuote * qUsd;
  if (quoteUsd < min || baseUsd < min) {
    throw new SpotError(
      409,
      `The project pool needs at least $${min} on each side before the market opens ` +
        `(now ${a.base} about $${baseUsd.toFixed(2)}, ${a.quote} about $${quoteUsd.toFixed(2)}). The owner moves funds in on the project's liquidity page.`,
    );
  }
}

export async function updateMarket(symbol: string, patch: Record<string, unknown>, adminUid: string, pool: pg.Pool = getPool()) {
  if (patch.priceDecimals !== undefined && patch.priceDecimals !== '') {
    await rescaleMarketPrices(symbol, patch.priceDecimals, adminUid, pool);
    const rest = { ...patch };
    delete rest.priceDecimals;
    if (!Object.keys(rest).length) return { symbol, cancelled: 0 };
    return updateMarket(symbol, rest, adminUid, pool);
  }
  const m = await pool.query<{
    base_asset: string;
    quote_asset: string;
    qty_step: string;
    price_tick: string;
    price_decimals: number;
    status: string;
    min_order_base: string;
    max_order_base: string;
  }>(
    `SELECT base_asset, quote_asset, qty_step::text, price_tick::text, price_decimals, status,
            min_order_base::text, max_order_base::text
       FROM markets WHERE symbol = $1`,
    [symbol],
  );
  if (!m.rowCount) throw new SpotError(404, 'Unknown market');
  const { base_asset, quote_asset } = m.rows[0];
  const bd = await decimalsOf(pool, base_asset);
  const qd = await decimalsOf(pool, quote_asset);
  const pd = m.rows[0].price_decimals;
  const sets: string[] = [];
  const vals: unknown[] = [symbol];
  const add = (col: string, v: unknown) => {
    vals.push(v);
    sets.push(`${col} = $${vals.length}`);
  };
  let step = BigInt(m.rows[0].qty_step);
  if (patch.qtyStep !== undefined && patch.qtyStep !== '') {
    const v = units(patch.qtyStep, bd, 'qtyStep');
    if (v <= 0n) throw new SpotError(400, 'Lot size must be positive');
    if (v !== step) {
      // a finer lot that divides the old one keeps every resting order valid, so it may change any time
      if (step % v !== 0n) {
        if (m.rows[0].status !== 'halted' || patch.status !== undefined) {
          throw new SpotError(409, 'Halt the market first: a larger lot size can only be set while the market is halted');
        }
        const live = await pool.query(`SELECT 1 FROM orders WHERE market = $1 AND status IN ('open', 'partially_filled') LIMIT 1`, [symbol]);
        if (live.rowCount) throw new SpotError(409, 'The market still has open orders');
      }
      step = v;
      add('qty_step', v.toString());
      // the minimum (and maximum) must stay multiples of the lot size
      if (patch.minOrder === undefined && BigInt(m.rows[0].min_order_base) % step !== 0n) {
        throw new SpotError(400, 'The current minimum order is not a multiple of the new lot size: set minOrder too');
      }
      if (patch.maxOrder === undefined && BigInt(m.rows[0].max_order_base) % step !== 0n) {
        throw new SpotError(400, 'The current maximum order is not a multiple of the new lot size: set maxOrder too');
      }
      if (patch.priceTick === undefined && (BigInt(m.rows[0].price_tick) * step) / 10n ** BigInt(bd + pd - qd) <= 0n) {
        throw new SpotError(400, 'Tick x lot size is too small: one lot at one tick is worth 0 quote units');
      }
    }
  }
  if (patch.status !== undefined) {
    if (!['active', 'cancel_only', 'halted'].includes(String(patch.status))) throw new SpotError(400, 'Invalid status');
    if (patch.status === 'active') {
      // a tiny token on too few price decimals shows as 1 or 2 units: its price is rounded and the house cannot quote
      const live = await Promise.race([
        livePrice(symbol, pool).catch(() => null),
        new Promise<null>((r) => setTimeout(() => r(null), 4000)),
      ]);
      if (live && live.price > 0n && live.price < MIN_PRICE_UNITS) {
        throw new SpotError(
          409,
          `The live price is only ${live.price} price unit(s) at ${pd} price decimals, so it is rounded. ` +
            `Raise the price decimals (e.g. to ${pd + 6}) and set a finer tick before activating ${symbol}`,
        );
      }
      await requireProjectDeposit(symbol, pool);
    }
    add('status', patch.status);
  }
  if (patch.priceTick !== undefined && patch.priceTick !== '') {
    const tick = units(patch.priceTick, pd, 'priceTick');
    const old = BigInt(m.rows[0].price_tick);
    if (tick <= 0n) throw new SpotError(400, 'Price tick must be positive');
    if ((tick * step) / 10n ** BigInt(bd + pd - qd) <= 0n) {
      throw new SpotError(400, 'Tick x lot size is too small: one lot at one tick is worth 0 quote units');
    }
    if (tick !== old && old % tick !== 0n) {
      // a coarser (or unrelated) tick would leave resting orders off the grid
      const live = await pool.query(`SELECT 1 FROM orders WHERE market = $1 AND status IN ('open', 'partially_filled') LIMIT 1`, [symbol]);
      if (live.rowCount) throw new SpotError(409, 'The market has open orders: the new tick must divide the old one (or halt the market first)');
    }
    add('price_tick', tick.toString());
  }
  if (patch.makerFeeBps !== undefined) add('maker_fee_bps', bps(patch.makerFeeBps, 'makerFeeBps'));
  if (patch.takerFeeBps !== undefined) add('taker_fee_bps', bps(patch.takerFeeBps, 'takerFeeBps'));
  if (patch.maxImpactBps !== undefined) {
    const from = (await getMarket(symbol, pool))?.impact_market;
    if (from) throw new SpotError(409, `${symbol} uses the price impact limit of ${from}: set it there`);
    add('max_impact_bps', impactBps(patch.maxImpactBps));
  }
  if (patch.minOrder !== undefined) {
    const v = units(patch.minOrder, bd, 'minOrder');
    if (v <= 0n || v % step !== 0n) throw new SpotError(400, 'Minimum order must be a positive multiple of the lot size');
    add('min_order_base', v.toString());
  }
  if (patch.maxOrder !== undefined) {
    const v = units(patch.maxOrder, bd, 'maxOrder');
    if (v % step !== 0n) throw new SpotError(400, 'Maximum order must be a multiple of the lot size');
    add('max_order_base', v.toString());
  }
  if (patch.minNotional !== undefined) add('min_notional', units(patch.minNotional, qd, 'minNotional').toString());
  if (patch.maxOpenOrders !== undefined) {
    const n = Number(patch.maxOpenOrders);
    if (!Number.isInteger(n) || n < 1 || n > 10000) throw new SpotError(400, 'maxOpenOrders must be 1-10000');
    add('max_open_orders', n);
  }
  if (patch.displayOrder !== undefined) add('display_order', Number(patch.displayOrder) | 0);
  if (!sets.length) throw new SpotError(400, 'Nothing to change');
  add('updated_by', adminUid);
  add('updated_at', new Date());
  await pool.query(`UPDATE markets SET ${sets.join(', ')} WHERE symbol = $1`, vals);
  let cancelled = 0;
  if (patch.status === 'halted') cancelled = await cancelAllInMarket(symbol, `admin:${adminUid}`, pool);
  return { symbol, cancelled };
}

/**
 * Give a market more price decimals (e.g. 6 -> 12 for a USDT market of a very cheap token). The market must
 * be halted. Every stored price of the market is multiplied by 10^(new - old) in one transaction, so orders,
 * trade history, manual prices and the bot's state keep their meaning; balances do not change. The tick is
 * scaled too (same value), so make it finer afterwards.
 */
export async function rescaleMarketPrices(symbol: string, value: unknown, adminUid: string, pool: pg.Pool = getPool()) {
  const n = Number(value);
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await c.query<{ status: string; price_decimals: number; qd: number }>(
      `SELECT m.status, m.price_decimals, q.decimals AS qd FROM markets m JOIN assets q ON q.code = m.quote_asset
        WHERE m.symbol = $1 FOR UPDATE OF m`,
      [symbol],
    );
    if (!r.rowCount) throw new SpotError(404, 'Unknown market');
    const { status, price_decimals: old, qd } = r.rows[0];
    if (!Number.isInteger(n) || n < qd || n > 30) throw new SpotError(400, `Price decimals must be a whole number from ${qd} to 30`);
    if (n === old) {
      await c.query('ROLLBACK');
      return { symbol, priceDecimals: old };
    }
    if (n < old) throw new SpotError(400, 'Price decimals can only be raised (lowering would cut prices)');
    if (status !== 'halted') throw new SpotError(409, 'Halt the market first (that cancels its open orders), then change the price decimals');
    const k = (10n ** BigInt(n - old)).toString();
    await c.query(`SELECT set_config('sepex.price_rescale', $1, true)`, [symbol]);
    await c.query('UPDATE trades SET price = price * $2::numeric WHERE market = $1', [symbol, k]);
    await c.query('UPDATE orders SET price = price * $2::numeric WHERE market = $1 AND price IS NOT NULL', [symbol, k]);
    await c.query(
      `UPDATE markets SET price_decimals = $2, price_tick = price_tick * $3::numeric, updated_by = $4, updated_at = now() WHERE symbol = $1`,
      [symbol, n, k, adminUid],
    );
    await c.query(
      `UPDATE market_price_feeds SET manual_price = manual_price * $2::numeric, updated_by = $3, updated_at = now()
        WHERE market = $1 AND manual_price IS NOT NULL`,
      [symbol, k, adminUid],
    );
    await c.query(
      `UPDATE mm_markets SET manual_price = manual_price * $2::numeric, updated_by = $3, updated_at = now()
        WHERE market = $1 AND manual_price IS NOT NULL`,
      [symbol, k, adminUid],
    );
    await c.query(
      `UPDATE mm_status SET ref_price = ref_price * $2::numeric, quoted_price = quoted_price * $2::numeric,
         pending_price = pending_price * $2::numeric WHERE market = $1`,
      [symbol, k],
    );
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
  resetMarketPrice(symbol);
  return { symbol, priceDecimals: n };
}

/* ------------------------------------------------------------------------------------------ */
/* virtual pool (AMM)                                                                          */
/* ------------------------------------------------------------------------------------------ */

async function marketAssets(db: pg.Pool | pg.PoolClient, symbol: string) {
  const r = await db.query<{ base: string; quote: string; bd: number; qd: number; pd: number; pbd: number }>(
    `SELECT m.base_asset AS base, m.quote_asset AS quote, b.decimals AS bd, q.decimals AS qd,
            m.price_decimals AS pd, b.decimals + m.price_decimals - q.decimals AS pbd
       FROM markets m JOIN assets b ON b.code = m.base_asset JOIN assets q ON q.code = m.quote_asset
      WHERE m.symbol = $1`,
    [symbol],
  );
  if (!r.rowCount) throw new SpotError(404, 'Unknown market');
  return r.rows[0];
}

export async function getPoolAdmin(symbol: string, pool: pg.Pool = getPool()) {
  const a = await marketAssets(pool, symbol);
  // a routed pair shows the price it really trades at (its own reserves are placeholders)
  const p = await shownPool(pool, symbol);
  const inv = await inventory(pool, symbol, a.base, a.quote, p?.ownerId);
  const feed = await pool.query<{ source: string; manual_price: string | null; max_jump_bps: number }>(
    'SELECT source, manual_price::text, max_jump_bps FROM market_price_feeds WHERE market = $1',
    [symbol],
  );
  const live = await livePrice(symbol, pool, { wait: true }).catch(() => null);
  const paid = await pool.query<{ paid: string }>(
    `SELECT quote_paid::text AS paid FROM amm_daily_payout WHERE market = $1 AND day = (now() AT TIME ZONE 'UTC')::date`,
    [symbol],
  );
  return {
    symbol,
    base: a.base,
    quote: a.quote,
    baseDecimals: a.bd,
    quoteDecimals: a.qd,
    priceDecimals: a.pd,
    exists: !!p,
    enabled: p?.enabled ?? false,
    baseReserve: p?.x.toString() ?? null,
    quoteReserve: p?.y.toString() ?? null,
    price: p ? spotPrice(p, a.pbd).toString() : null,
    dailySellCap: p?.dailySellCapQuote.toString() ?? '0',
    paidToday: paid.rows[0]?.paid ?? '0',
    inventoryBase: inv.base.toString(),
    inventoryQuote: inv.quote.toString(),
    priceMode: p?.priceMode ?? 'oracle',
    spreadBps: p?.spreadBps ?? 40,
    /** project pools trade from the project's own account (pl:<listing>); null = the exchange's pool */
    ownerId: p?.ownerId ?? null,
    autoMode: p?.autoMode ?? false,
    minDexLiquidityUsd: p?.minDexLiquidityUsd ?? null,
    maxTradeBps: p?.maxTradeBps ?? 0,
    dailyCapBps: p?.dailyCapBps ?? 0,
    guardAction: p?.guardAction ?? 'stop',
    jumpGuard: p?.jumpGuard ?? true,
    /** price impact limit of market orders here (a market setting) */
    maxImpactBps: (await getMarket(symbol, pool))?.max_impact_bps ?? 1000,
    /** a project's second pair: trades from this market's pool, converting through the bridge pool */
    routeMarket: p?.routeMarket ?? null,
    bridgeMarket: p?.bridgeMarket ?? null,
    feed: {
      source: (feed.rows[0]?.source ?? 'auto') as FeedSource,
      manualPrice: feed.rows[0]?.manual_price ?? null,
      maxJumpBps: feed.rows[0]?.max_jump_bps ?? 1500,
    },
    live: live
      ? { price: live.price.toString(), source: live.source, status: live.status, message: live.message, at: new Date(live.at) }
      : null,
  };
}

/**
 * Where a market's live price comes from: 'auto' (outside markets), 'manual' (manualPrice, in whole quote
 * tokens) or 'off'. maxJumpBps: a bigger sudden move must be confirmed before the house trades at it.
 */
export async function setPriceFeed(
  symbol: string,
  patch: { source?: unknown; manualPrice?: unknown; maxJumpBps?: unknown },
  adminUid: string,
  pool: pg.Pool = getPool(),
) {
  const a = await marketAssets(pool, symbol);
  const cur = await pool.query<{ source: string; manual_price: string | null; max_jump_bps: number }>(
    'SELECT source, manual_price::text, max_jump_bps FROM market_price_feeds WHERE market = $1',
    [symbol],
  );
  let source = cur.rows[0]?.source ?? 'auto';
  let manual: bigint | null = cur.rows[0]?.manual_price ? BigInt(cur.rows[0].manual_price) : null;
  let jump = cur.rows[0]?.max_jump_bps ?? 1500;
  if (patch.source !== undefined) {
    if (!['auto', 'manual', 'off'].includes(String(patch.source))) throw new SpotError(400, 'source must be auto, manual or off');
    source = String(patch.source);
  }
  if (patch.manualPrice !== undefined && patch.manualPrice !== null && patch.manualPrice !== '') {
    manual = units(patch.manualPrice, a.pd, 'manualPrice');
    if (manual <= 0n) throw new SpotError(400, 'manualPrice must be positive');
  }
  if (patch.maxJumpBps !== undefined && patch.maxJumpBps !== '') {
    const n = Number(patch.maxJumpBps);
    if (!Number.isInteger(n) || n < 50 || n > 10000) throw new SpotError(400, 'maxJumpBps must be a whole number from 50 to 10000');
    jump = n;
  }
  if (source === 'manual' && !manual) throw new SpotError(400, 'Set a manual price first');
  await pool.query(
    `INSERT INTO market_price_feeds (market, source, manual_price, max_jump_bps, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (market) DO UPDATE SET source = EXCLUDED.source, manual_price = EXCLUDED.manual_price,
       max_jump_bps = EXCLUDED.max_jump_bps, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [symbol, source, manual?.toString() ?? null, jump, adminUid],
  );
  invalidateFeedConfigs();
}

/**
 * Create or change a market's virtual pool. Reserves are in whole tokens; their ratio sets the price
 * (price = quoteReserve / baseReserve) and their size sets the depth (bigger = price moves less).
 */
export async function setPool(
  symbol: string,
  patch: {
    enabled?: boolean;
    baseReserve?: string;
    quoteReserve?: string;
    dailySellCap?: string;
    /** 'oracle' = live market price; 'curve' = virtual, the reserves set the price */
    priceMode?: string;
    spreadBps?: unknown;
    /** project pools: follow the DEX price while its liquidity is enough, else price from the reserves */
    autoMode?: unknown;
    /** auto pools: minimum DEX liquidity in USD ('' / null = use the listing default) */
    minDexLiquidityUsd?: unknown;
    /** largest single fill in bps of the pool's inventory (0 = off) */
    maxTradeBps?: unknown;
    /** daily payout cap in bps of the quote inventory (0 = use dailySellCap) */
    dailyCapBps?: unknown;
    /** 'warn' = guards only alert the admin, 'stop' = guards limit the pool */
    guardAction?: unknown;
    /** wait for a sudden price jump to be confirmed before trading at it */
    jumpGuard?: unknown;
  },
  adminUid: string,
  pool: pg.Pool = getPool(),
) {
  const a = await marketAssets(pool, symbol);
  // looked up before the transaction (an outside request must not hold the market lock)
  const hasMarket = patch.priceMode ? true : !!(await livePrice(symbol, pool, { wait: true }).catch(() => null));
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(727274100, hashtext($1))', [symbol]);
    const cur = await loadPool(c, symbol, true);
    if (cur?.routeMarket && Object.keys(patch).some((k) => k !== 'enabled')) {
      throw new SpotError(409, `${symbol} trades from the ${cur.routeMarket} pool: change that pool instead (here only on/off)`);
    }
    const x = patch.baseReserve !== undefined ? units(patch.baseReserve, a.bd, 'baseReserve') : cur?.x;
    const y = patch.quoteReserve !== undefined ? units(patch.quoteReserve, a.qd, 'quoteReserve') : cur?.y;
    if (!x || !y || x <= 0n || y <= 0n) throw new SpotError(400, 'Both reserves must be positive');
    if (spotPrice({ x, y }, a.pbd) <= 0n) throw new SpotError(400, 'Price would round to 0; raise the quote reserve');
    const cap = patch.dailySellCap !== undefined ? units(patch.dailySellCap, a.qd, 'dailySellCap') : (cur?.dailySellCapQuote ?? 0n);
    if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') throw new SpotError(400, 'enabled must be true or false');
    const enabled = patch.enabled ?? cur?.enabled ?? false;
    if (patch.priceMode !== undefined && !['oracle', 'curve'].includes(patch.priceMode)) {
      throw new SpotError(400, 'priceMode must be oracle or curve');
    }
    // a new pool follows the outside market if the token has one; otherwise it starts virtual, priced by
    // the reserves the admin puts in (like opening a pool on STON.fi)
    const mode = patch.priceMode ?? cur?.priceMode ?? (hasMarket ? 'oracle' : 'curve');
    let spread = cur?.spreadBps ?? 40;
    if (patch.spreadBps !== undefined && patch.spreadBps !== '') {
      const n = Number(patch.spreadBps);
      if (!Number.isInteger(n) || n < 0 || n > 2000) throw new SpotError(400, 'spreadBps must be a whole number from 0 to 2000');
      spread = n;
    }
    const bps = (v: unknown, field: string, cur: number) => {
      if (v === undefined || v === '' || v === null) return cur;
      const n = Number(v);
      if (!Number.isInteger(n) || n < 0 || n > 10000) throw new SpotError(400, `${field} must be a whole number from 0 to 10000`);
      return n;
    };
    const bool = (v: unknown, field: string, cur: boolean) => {
      if (v === undefined) return cur;
      if (typeof v !== 'boolean') throw new SpotError(400, `${field} must be true or false`);
      return v;
    };
    const autoMode = bool(patch.autoMode, 'autoMode', cur?.autoMode ?? false);
    const jumpGuard = bool(patch.jumpGuard, 'jumpGuard', cur?.jumpGuard ?? true);
    const maxTrade = bps(patch.maxTradeBps, 'maxTradeBps', cur?.maxTradeBps ?? 0);
    const dailyBps = bps(patch.dailyCapBps, 'dailyCapBps', cur?.dailyCapBps ?? 0);
    let guard = cur?.guardAction ?? 'stop';
    if (patch.guardAction !== undefined) {
      if (patch.guardAction !== 'warn' && patch.guardAction !== 'stop') throw new SpotError(400, "guardAction must be 'warn' or 'stop'");
      guard = patch.guardAction;
    }
    let minLiq: number | null = cur?.minDexLiquidityUsd ?? null;
    if (patch.minDexLiquidityUsd !== undefined) {
      if (patch.minDexLiquidityUsd === null || patch.minDexLiquidityUsd === '') minLiq = null;
      else {
        const n = Number(patch.minDexLiquidityUsd);
        if (!Number.isFinite(n) || n < 0) throw new SpotError(400, 'minDexLiquidityUsd must be 0 or more');
        minLiq = n;
      }
    }
    await c.query(
      `INSERT INTO amm_pools (market, enabled, base_reserve, quote_reserve, daily_sell_cap_quote, price_mode, spread_bps, updated_by, updated_at,
                              auto_mode, min_dex_liquidity_usd, max_trade_bps, daily_cap_bps, guard_action, jump_guard)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), $9, $10, $11, $12, $13, $14)
       ON CONFLICT (market) DO UPDATE SET enabled = EXCLUDED.enabled, base_reserve = EXCLUDED.base_reserve,
         quote_reserve = EXCLUDED.quote_reserve, daily_sell_cap_quote = EXCLUDED.daily_sell_cap_quote,
         price_mode = EXCLUDED.price_mode, spread_bps = EXCLUDED.spread_bps,
         auto_mode = EXCLUDED.auto_mode, min_dex_liquidity_usd = EXCLUDED.min_dex_liquidity_usd,
         max_trade_bps = EXCLUDED.max_trade_bps, daily_cap_bps = EXCLUDED.daily_cap_bps,
         guard_action = EXCLUDED.guard_action, jump_guard = EXCLUDED.jump_guard,
         updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [symbol, enabled, x.toString(), y.toString(), cap.toString(), mode, spread, adminUid,
       autoMode, minLiq, maxTrade, dailyBps, guard, jumpGuard],
    );
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
  return getPoolAdmin(symbol, pool);
}

/**
 * Move real tokens between the admin's own exchange balance and the pool's inventory.
 * direction 'fund': admin -> pool; 'withdraw': pool -> admin.
 */
export async function movePoolInventory(
  symbol: string,
  asset: string,
  amountHuman: string,
  direction: 'fund' | 'withdraw',
  adminUid: string,
  pool: pg.Pool = getPool(),
) {
  const a = await marketAssets(pool, symbol);
  if (asset !== a.base && asset !== a.quote) throw new SpotError(400, 'Asset is not part of this market');
  const amount = units(amountHuman, asset === a.base ? a.bd : a.qd, 'amount');
  if (amount <= 0n) throw new SpotError(400, 'Amount must be positive');
  if (direction !== 'fund' && direction !== 'withdraw') throw new SpotError(400, 'Invalid direction');
  const sign = direction === 'fund' ? 1n : -1n;
  const owned = await loadPool(pool, symbol);
  if (owned?.ownerId) throw new SpotError(409, "This is a project pool: its money is the project owner's and moves from the project's liquidity page");
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(727274100, hashtext($1))', [symbol]);
    await postTransactionInClient(c, {
      idempotencyKey: `amm:${direction}:${symbol}:${crypto.randomUUID()}`,
      type: 'admin_adjustment',
      createdBy: `admin:${adminUid}`,
      reference: { market: symbol, direction, admin: adminUid },
      legs: [
        { account: userAccount(adminUid, asset), amount: -sign * amount },
        { account: ammAccount(symbol, asset), amount: sign * amount },
      ],
    });
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    const le = toLedgerError(err);
    if (le.code === 'insufficient_funds') {
      throw new SpotError(400, direction === 'fund' ? 'Your exchange balance is too low' : 'The pool does not hold that much');
    }
    throw err;
  } finally {
    c.release();
  }
  return getPoolAdmin(symbol, pool);
}

/**
 * One click for a halted market whose price is too coarse (e.g. a $0.000001 token on 6 price decimals): from the
 * live price, raise the price decimals and set a tick of about 4 significant digits, a lot worth about one cent and
 * a minimum order of about one dollar (the same rules as a new listing). The admin then reopens the market.
 */
export async function autoPrecision(symbol: string, adminUid: string, pool: pg.Pool = getPool(), quoteUsdFn?: (code: string) => Promise<number>) {
  const r = await pool.query<{ status: string; price_decimals: number; base_asset: string; quote_asset: string; bd: number; qd: number }>(
    `SELECT m.status, m.price_decimals, m.base_asset, m.quote_asset, b.decimals AS bd, q.decimals AS qd
       FROM markets m JOIN assets b ON b.code = m.base_asset JOIN assets q ON q.code = m.quote_asset WHERE m.symbol = $1`,
    [symbol],
  );
  if (!r.rowCount) throw new SpotError(404, 'Unknown market');
  const m = r.rows[0];
  if (m.status !== 'halted') throw new SpotError(409, 'Halt the market first: precision can only change while the market is halted');
  const live = await livePrice(symbol, pool, { wait: true }).catch(() => null);
  if (!live || live.price <= 0n) throw new SpotError(409, 'This market has no live price yet: set the tick and lot by hand');
  const priceQuote = Number(live.price) / 10 ** m.price_decimals;
  // listings.ts imports this module, so load it lazily
  const { suggestMarketParams, defaultQuoteUsd } = await import('../listings/listings.ts');
  const qUsd = await (quoteUsdFn ? quoteUsdFn(m.quote_asset) : defaultQuoteUsd(m.quote_asset, pool)).catch(() => NaN);
  const quoteUsd = Number.isFinite(qUsd) && qUsd > 0 ? qUsd : 1;
  const s = suggestMarketParams(priceQuote * quoteUsd, m.bd, m.qd, quoteUsd);
  if (s.priceDecimals > m.price_decimals) await rescaleMarketPrices(symbol, s.priceDecimals, adminUid, pool);
  await updateMarket(symbol, { qtyStep: s.qtyStep, minOrder: s.minOrder, priceTick: s.priceTick }, adminUid, pool);
  return { symbol, priceDecimals: Math.max(s.priceDecimals, m.price_decimals), priceTick: s.priceTick, qtyStep: s.qtyStep, minOrder: s.minOrder };
}
