/**
 * Admin listing: add a token (asset) and open a market for it. Every change is written to
 * assets_history / markets_history by database triggers with the admin's uid.
 * New assets and markets start switched off (deposits/withdrawals disabled, market halted).
 */
import { Address } from '@ton/core';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { parseAmount } from '../payments/withdrawals.ts';
import { cancelAllInMarket, SpotError } from './engine.ts';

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

export async function createAsset(input: NewAssetInput, adminUid: string, pool: pg.Pool = getPool()) {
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

const ASSET_AMOUNT_FIELDS = ['min_deposit', 'min_withdrawal', 'withdrawal_fee', 'daily_withdrawal_cap', 'auto_approve_max'] as const;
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
            auto_approve_max::text, updated_by
       FROM assets ORDER BY code`,
  );
  return r.rows;
}

export interface NewMarketInput {
  base: string;
  quote: string;
  /** all in whole tokens, e.g. priceTick "0.000001" (quote), minOrder "1000" (base) */
  priceTick: string;
  qtyStep: string;
  minOrder: string;
  maxOrder?: string;
  minNotional?: string;
  makerFeeBps?: number;
  takerFeeBps?: number;
  maxOpenOrders?: number;
  displayOrder?: number;
}

export async function createMarket(input: NewMarketInput, adminUid: string, pool: pg.Pool = getPool()) {
  const base = String(input.base || '').toUpperCase();
  const quote = String(input.quote || '').toUpperCase();
  if (!CODE_RE.test(base) || !CODE_RE.test(quote) || base === quote) throw new SpotError(400, 'Invalid base/quote');
  const bd = await decimalsOf(pool, base);
  const qd = await decimalsOf(pool, quote);
  const tick = units(input.priceTick, qd, 'priceTick');
  const step = units(input.qtyStep, bd, 'qtyStep');
  const minOrder = units(input.minOrder, bd, 'minOrder');
  const maxOrder = input.maxOrder ? units(input.maxOrder, bd, 'maxOrder') : 0n;
  const minNotional = input.minNotional ? units(input.minNotional, qd, 'minNotional') : 0n;
  if (tick <= 0n || step <= 0n || minOrder <= 0n) throw new SpotError(400, 'Tick, lot size and minimum must be positive');
  if (minOrder % step !== 0n) throw new SpotError(400, 'Minimum order must be a multiple of the lot size');
  if (maxOrder && (maxOrder < minOrder || maxOrder % step !== 0n)) throw new SpotError(400, 'Invalid maximum order');
  // the smallest possible order must be worth at least 1 quote unit at the smallest price
  if ((tick * step) / 10n ** BigInt(bd) <= 0n) {
    throw new SpotError(400, 'Tick x lot size is too small: one lot at one tick is worth 0 quote units');
  }
  const maxOpen = input.maxOpenOrders ?? 200;
  if (!Number.isInteger(maxOpen) || maxOpen < 1 || maxOpen > 10000) throw new SpotError(400, 'maxOpenOrders must be 1-10000');
  try {
    await pool.query(
      `INSERT INTO markets (symbol, base_asset, quote_asset, price_tick, min_order_base, qty_step, max_order_base,
                            min_notional, maker_fee_bps, taker_fee_bps, max_open_orders, display_order, status, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'halted', $13)`,
      [
        `${base}/${quote}`, base, quote, tick.toString(), minOrder.toString(), step.toString(), maxOrder.toString(),
        minNotional.toString(), bps(input.makerFeeBps ?? 10, 'makerFeeBps'), bps(input.takerFeeBps ?? 20, 'takerFeeBps'),
        maxOpen, Number(input.displayOrder ?? 100) | 0, adminUid,
      ],
    );
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw new SpotError(409, 'Market already exists');
    throw err;
  }
  return { symbol: `${base}/${quote}` };
}

/**
 * patch keys: status ('active' | 'cancel_only' | 'halted'), makerFeeBps, takerFeeBps, minOrder, maxOrder,
 * minNotional, maxOpenOrders, displayOrder. Tick and lot size are fixed once a market exists, because
 * resting orders were validated against them. Halting cancels every resting order and unlocks funds.
 */
export async function updateMarket(symbol: string, patch: Record<string, unknown>, adminUid: string, pool: pg.Pool = getPool()) {
  const m = await pool.query<{ base_asset: string; quote_asset: string; qty_step: string }>(
    'SELECT base_asset, quote_asset, qty_step::text FROM markets WHERE symbol = $1',
    [symbol],
  );
  if (!m.rowCount) throw new SpotError(404, 'Unknown market');
  const { base_asset, quote_asset } = m.rows[0];
  const step = BigInt(m.rows[0].qty_step);
  const bd = await decimalsOf(pool, base_asset);
  const qd = await decimalsOf(pool, quote_asset);
  const sets: string[] = [];
  const vals: unknown[] = [symbol];
  const add = (col: string, v: unknown) => {
    vals.push(v);
    sets.push(`${col} = $${vals.length}`);
  };
  if (patch.status !== undefined) {
    if (!['active', 'cancel_only', 'halted'].includes(String(patch.status))) throw new SpotError(400, 'Invalid status');
    add('status', patch.status);
  }
  if (patch.makerFeeBps !== undefined) add('maker_fee_bps', bps(patch.makerFeeBps, 'makerFeeBps'));
  if (patch.takerFeeBps !== undefined) add('taker_fee_bps', bps(patch.takerFeeBps, 'takerFeeBps'));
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
