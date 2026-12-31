/**
 * Project listings (phase 1): a token project applies, an admin approves or rejects.
 *
 * Approving adds the token (switched off) and opens a TOKEN/USDT spot market (halted) in ONE database
 * transaction, using the same createAsset / createMarket as the admin listing tools, and charges the
 * listing fee (if any) from the applicant's exchange balance. Live prices then come from STON.fi
 * automatically (market_price_feeds default 'auto'). The admin opens deposits and the market in the
 * Spot panel when the project's liquidity is in place.
 */
import crypto from 'node:crypto';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { postTransactionInClient, SYSTEM, toLedgerError, userAccount } from '../ledger/ledger.ts';
import { parseAmount } from '../payments/withdrawals.ts';
import { createAsset, createMarket } from '../spot/admin.ts';
import { MAX_IMPACT_BPS, MIN_IMPACT_BPS, SpotError } from '../spot/engine.ts';
import { checkToken, codeFromSymbol, defaultCheckDeps, type CheckDeps, type CheckResult, type ListingMode } from './checks.ts';

export const LISTING_QUOTE = 'USDT';

export type ListingStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export interface ListingRow {
  id: string;
  public_id: string;
  applicant_uid: string;
  status: ListingStatus;
  chain: string;
  token_address: string;
  token_raw: string;
  symbol: string;
  name: string;
  decimals: number;
  image_url: string | null;
  pool_address: string | null;
  quote_asset: string;
  listing_mode: ListingMode;
  initial_price: string | null;
  website: string | null;
  telegram: string | null;
  twitter: string | null;
  description: string | null;
  contact: string | null;
  checks: CheckResult;
  fee_asset: string;
  listing_fee: string;
  fee_tx_id: string | null;
  asset_code: string | null;
  market_symbol: string | null;
  review_note: string | null;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  created_at: Date;
  updated_at: Date;
  /** taken off the public Pools page by the admin */
  hidden: boolean;
}

const COLS = `id::text, public_id, applicant_uid, status, chain, token_address, token_raw, symbol, name, decimals,
  image_url, pool_address, quote_asset, listing_mode, initial_price, website, telegram, twitter, description, contact, checks, fee_asset,
  listing_fee::text, fee_tx_id::text, asset_code, market_symbol, review_note, reviewed_by, reviewed_at,
  created_at, updated_at, hidden`;

/* ------------------------------------------------------------------------------------------ */
/* small helpers                                                                              */
/* ------------------------------------------------------------------------------------------ */

async function assetDecimals(db: pg.Pool | pg.PoolClient, code: string): Promise<number> {
  const r = await db.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1 AND delisted_at IS NULL', [code]);
  if (!r.rowCount) throw new SpotError(409, `${code} is not listed on the exchange`);
  return r.rows[0].decimals;
}

/** smallest units -> whole-token string, e.g. (1500000n, 6) -> "1.5" */
export function toWhole(units: bigint, decimals: number): string {
  const neg = units < 0n;
  const v = neg ? -units : units;
  const base = 10n ** BigInt(decimals);
  const int = v / base;
  const frac = (v % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${int}${frac ? '.' + frac : ''}`;
}

function wholeToUnits(value: unknown, decimals: number, field: string): bigint {
  try {
    return parseAmount(String(value), decimals);
  } catch (err) {
    throw new SpotError(400, `${field}: ${(err as Error).message}`);
  }
}

function cleanText(v: unknown, max: number, field: string): string | null {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (!s) return null;
  if (s.length > max) throw new SpotError(400, `${field} is too long (max ${max})`);
  return s;
}

function cleanUrl(v: unknown, field: string): string | null {
  const s = cleanText(v, 200, field);
  if (!s) return null;
  let u: URL;
  try {
    u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    throw new SpotError(400, `${field} is not a valid link`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new SpotError(400, `${field} must be a web link`);
  return u.toString();
}

/** "@name", "t.me/name" or a full link -> https://t.me/name */
function cleanTelegram(v: unknown): string | null {
  const s = cleanText(v, 200, 'telegram');
  if (!s) return null;
  const m = s.match(/^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/([A-Za-z0-9_]{3,64})\/?$/i) || s.match(/^@?([A-Za-z0-9_]{3,64})$/);
  if (!m) throw new SpotError(400, 'telegram: use @name or a t.me link');
  return `https://t.me/${m[1]}`;
}

/**
 * Market parameters for a token worth `usd` dollars, quoted in a token worth `quoteUsd` dollars:
 * price tick ~4 significant digits, lot size worth about one cent, minimum order about one dollar.
 * When 4 significant digits need more decimals than the quote token has (e.g. a $0.00000099 token in
 * USDT, which has 6 decimals), the market gets more price decimals.
 */
export function suggestMarketParams(usd: number, baseDecimals: number, quoteDecimals: number, quoteUsd = 1) {
  if (!(usd > 0) || !Number.isFinite(usd) || !(quoteUsd > 0)) throw new SpotError(400, 'No live price yet: enter tick, lot size and minimum order');
  const price = usd / quoteUsd; // quote tokens per whole base token
  const mag = Math.floor(Math.log10(price)) - 3; // tick = 10^mag quote tokens
  const priceDecimals = Math.min(30, Math.max(quoteDecimals, -mag));
  const tick = 10n ** BigInt(Math.max(0, mag + priceDecimals));
  let sExp = Math.min(baseDecimals + 12, Math.max(0, baseDecimals + Math.floor(Math.log10(0.01 / usd))));
  let step = 10n ** BigInt(sExp);
  const pbd = 10n ** BigInt(baseDecimals + priceDecimals - quoteDecimals);
  while ((tick * step) / pbd <= 0n) {
    sExp += 1;
    step *= 10n;
  }
  const lots = Math.max(1, Math.ceil(((1 / usd) * 10 ** baseDecimals) / Number(step)));
  const minOrder = BigInt(lots) * step;
  return {
    priceTick: toWhole(tick, priceDecimals),
    priceDecimals,
    qtyStep: toWhole(step, baseDecimals),
    minOrder: toWhole(minOrder, baseDecimals),
  };
}

/** Quote tokens a project can list against: USDT, or GRAM (TON's native coin, where most TON pools are). */
export const LISTING_QUOTES = ['USDT', 'GRAM'] as const;

/** Quotes per network: GRAM is TON's own coin, so a BSC token lists against USDT. */
export const LISTING_QUOTES_BY_CHAIN: Record<'TON' | 'BSC', readonly string[]> = { TON: LISTING_QUOTES, BSC: ['USDT'] };

function cleanQuote(v: unknown, chain: 'TON' | 'BSC' = 'TON'): string {
  const q = v === undefined || v === null || v === '' ? LISTING_QUOTE : String(v).trim().toUpperCase();
  const ok = LISTING_QUOTES_BY_CHAIN[chain];
  if (!ok.includes(q)) throw new SpotError(400, `Quote must be ${ok.join(' or ')}${chain === 'BSC' ? ' for a BSC token' : ''}`);
  return q;
}

function cleanChain(v: unknown): 'TON' | 'BSC' {
  const c = v === undefined || v === null || v === '' ? 'TON' : String(v).trim().toUpperCase();
  if (c !== 'TON' && c !== 'BSC') throw new SpotError(400, 'Network must be TON or BSC');
  return c;
}

function cleanMode(v: unknown): ListingMode {
  if (v === undefined || v === null || v === '') return 'dex';
  if (v !== 'dex' && v !== 'sepex') throw new SpotError(400, "mode must be 'dex' or 'sepex'");
  return v;
}

/** 1.234e-7 -> "0.0000001234" (at most 12 significant digits) */
export function plainDecimal(n: number): string {
  if (!(n > 0) || !Number.isFinite(n)) return '0';
  const [m, e] = n.toPrecision(12).split('e');
  const exp = e ? Number(e) : 0;
  let [int, frac = ''] = m.split('.');
  let digits = int + frac;
  let point = int.length + exp;
  if (point <= 0) {
    digits = '0'.repeat(1 - point) + digits;
    point = 1;
  } else if (point > digits.length) digits = digits.padEnd(point, '0');
  int = digits.slice(0, point).replace(/^0+(?=\d)/, '');
  frac = digits.slice(point).replace(/0+$/, '');
  return frac ? `${int}.${frac}` : int;
}

/** USD price of a quote token (1 for USD stablecoins). */
export type QuoteUsdFn = (code: string, db: pg.Pool | pg.PoolClient) => Promise<number>;
export const defaultQuoteUsd: QuoteUsdFn = async (code, db) => {
  if (code === 'USDT' || code === 'USDC') return 1;
  const r = await db.query<{ code: string; decimals: number; contract_address: string | null }>(
    'SELECT code, decimals, contract_address FROM assets WHERE code = $1',
    [code],
  );
  if (!r.rowCount) throw new SpotError(409, `${code} is not listed on the exchange`);
  // a project token: the price its own pool on this exchange trades at (the only price a token without a DEX
  // pool has; a pool that follows the DEX sits at the DEX price)
  const { ownPoolPrice } = await import('../spot/amm.ts');
  const own = await ownPoolPrice(db, code).catch(() => null);
  if (own && own.quote !== code) return own.price * (await defaultQuoteUsd(own.quote, db));
  const { usdPrice } = await import('../spot/mmPrices.ts');
  return usdPrice(r.rows[0]);
};

/* ------------------------------------------------------------------------------------------ */
/* settings                                                                                   */
/* ------------------------------------------------------------------------------------------ */

/**
 * Numbers the admin sets for project listings and new project pools. Nothing here is hardcoded elsewhere:
 * the checks, the approval and the pools read them from this row.
 */
const NUM_SETTINGS = {
  minDexLiquidityUsd: { col: 'min_dex_liquidity_usd', min: 0, max: 1e12, int: false },
  minInitialDepositUsd: { col: 'min_initial_deposit_usd', min: 0, max: 1e12, int: false },
  maxPriceDeviationBps: { col: 'max_price_deviation_bps', min: 0, max: 100000, int: true },
  maxTaxBps: { col: 'max_tax_bps', min: 0, max: 10000, int: true },
  poolSpreadBps: { col: 'pool_spread_bps', min: 0, max: 2000, int: true },
  poolMaxTradeBps: { col: 'pool_max_trade_bps', min: 0, max: 10000, int: true },
  poolDailyCapBps: { col: 'pool_daily_cap_bps', min: 0, max: 10000, int: true },
  poolMaxImpactBps: { col: 'pool_max_impact_bps', min: MIN_IMPACT_BPS, max: MAX_IMPACT_BPS, int: true },
} as const;

export async function getListingSettings(db: pg.Pool | pg.PoolClient = getPool()) {
  const r = await db.query<{
    fee_asset: string; default_fee: string; max_pending_per_user: number; updated_by: string; updated_at: Date;
    min_dex_liquidity_usd: string; min_initial_deposit_usd: string; max_price_deviation_bps: number; max_tax_bps: number;
    pool_spread_bps: number; pool_max_trade_bps: number; pool_daily_cap_bps: number; pool_max_impact_bps: number; pool_guard_action: 'warn' | 'stop'; pool_jump_guard: boolean;
  }>(
    `SELECT fee_asset, default_fee::text, max_pending_per_user, updated_by, updated_at,
            min_dex_liquidity_usd::text, min_initial_deposit_usd::text, max_price_deviation_bps, max_tax_bps,
            pool_spread_bps, pool_max_trade_bps, pool_daily_cap_bps, pool_max_impact_bps, pool_guard_action, pool_jump_guard
       FROM project_listing_settings WHERE id`,
  );
  const s = r.rows[0];
  const decimals = await assetDecimals(db, s.fee_asset).catch(() => 6);
  return {
    feeAsset: s.fee_asset,
    feeDecimals: decimals,
    defaultFee: s.default_fee,
    defaultFeeWhole: toWhole(BigInt(s.default_fee), decimals),
    maxPendingPerUser: s.max_pending_per_user,
    /** 'dex' listings need a DEX pool with at least this much liquidity; auto pools follow the DEX above it */
    minDexLiquidityUsd: Number(s.min_dex_liquidity_usd),
    /** the owner puts at least this much (each side, in USD) into the project pool before the market opens */
    minInitialDepositUsd: Number(s.min_initial_deposit_usd),
    /** 'sepex' listings: the start price may differ from an existing DEX price by at most this */
    maxPriceDeviationBps: s.max_price_deviation_bps,
    /** BSC: a buy or sell tax above this blocks the token */
    maxTaxBps: s.max_tax_bps,
    /** new project pools start with these */
    poolSpreadBps: s.pool_spread_bps,
    poolMaxTradeBps: s.pool_max_trade_bps,
    poolDailyCapBps: s.pool_daily_cap_bps,
    /** price impact limit of market orders on a new project's market */
    poolMaxImpactBps: s.pool_max_impact_bps,
    poolGuardAction: s.pool_guard_action,
    poolJumpGuard: s.pool_jump_guard,
    updatedBy: s.updated_by,
    updatedAt: s.updated_at,
  };
}

/** patch: defaultFee (whole tokens, "0" = free), maxPendingPerUser */
export async function updateListingSettings(patch: Record<string, unknown>, adminUid: string, pool: pg.Pool = getPool()) {
  const cur = await getListingSettings(pool);
  const sets: string[] = [];
  const vals: unknown[] = [];
  const add = (col: string, v: unknown) => {
    vals.push(v);
    sets.push(`${col} = $${vals.length}`);
  };
  if (patch.defaultFee !== undefined) add('default_fee', wholeToUnits(patch.defaultFee, cur.feeDecimals, 'defaultFee').toString());
  if (patch.maxPendingPerUser !== undefined) {
    const n = Number(patch.maxPendingPerUser);
    if (!Number.isInteger(n) || n < 1 || n > 50) throw new SpotError(400, 'maxPendingPerUser must be 1-50');
    add('max_pending_per_user', n);
  }
  for (const [key, d] of Object.entries(NUM_SETTINGS)) {
    const v = patch[key];
    if (v === undefined || v === null || v === '') continue;
    const n = Number(v);
    if (!Number.isFinite(n) || n < d.min || n > d.max || (d.int && !Number.isInteger(n))) {
      throw new SpotError(400, `${key} must be ${d.int ? 'a whole number' : 'a number'} from ${d.min} to ${d.max}`);
    }
    add(d.col, n);
  }
  if (patch.poolGuardAction !== undefined) {
    if (patch.poolGuardAction !== 'warn' && patch.poolGuardAction !== 'stop') throw new SpotError(400, "poolGuardAction must be 'warn' or 'stop'");
    add('pool_guard_action', patch.poolGuardAction);
  }
  if (patch.poolJumpGuard !== undefined) {
    if (typeof patch.poolJumpGuard !== 'boolean') throw new SpotError(400, 'poolJumpGuard must be true or false');
    add('pool_jump_guard', patch.poolJumpGuard);
  }
  if (!sets.length) throw new SpotError(400, 'Nothing to change');
  add('updated_by', adminUid);
  add('updated_at', new Date());
  await pool.query(`UPDATE project_listing_settings SET ${sets.join(', ')} WHERE id`, vals);
  return getListingSettings(pool);
}

/* ------------------------------------------------------------------------------------------ */
/* applicant                                                                                  */
/* ------------------------------------------------------------------------------------------ */

export interface ListingInput {
  tokenAddress: string;
  /** TON (default) or BSC */
  chain?: string | null;
  /** 'dex' (default): the token has DEX liquidity and Sepex follows its price; 'sepex': the owner sets the start price */
  mode?: string | null;
  /** 'sepex' mode: start price in whole quote tokens per whole token */
  initialPrice?: string | null;
  /** USDT (default) or GRAM */
  quote?: string | null;
  poolAddress?: string | null;
  website?: string | null;
  telegram?: string | null;
  twitter?: string | null;
  description?: string | null;
  contact?: string | null;
}

export class ListingCheckError extends SpotError {
  check: CheckResult;
  constructor(check: CheckResult) {
    super(400, `The token did not pass the checks: ${check.blockers.join(', ')}`);
    this.check = check;
  }
}

export async function submitListing(
  uid: string,
  input: ListingInput,
  deps: CheckDeps = defaultCheckDeps,
  pool: pg.Pool = getPool(),
  quoteUsd: QuoteUsdFn = defaultQuoteUsd,
) {
  if (!uid) throw new SpotError(401, 'Sign in required');
  const website = cleanUrl(input.website, 'website');
  const twitter = cleanUrl(input.twitter, 'twitter');
  const telegram = cleanTelegram(input.telegram);
  const description = cleanText(input.description, 1000, 'description');
  const contact = cleanText(input.contact, 200, 'contact');
  if (!website && !telegram && !twitter) throw new SpotError(400, 'Add at least one link: website, Telegram or X');
  const chain = cleanChain(input.chain);
  const mode = cleanMode(input.mode);
  const quote = cleanQuote(input.quote, chain);

  const settings = await getListingSettings(pool);
  const pending = await pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM project_listings WHERE applicant_uid = $1 AND status = 'pending'`,
    [uid],
  );
  if (pending.rows[0].n >= settings.maxPendingPerUser) {
    throw new SpotError(429, `You already have ${pending.rows[0].n} applications waiting for review`);
  }

  const check = await checkToken(
    { tokenAddress: input.tokenAddress, poolAddress: input.poolAddress, chain, mode, initialPrice: input.initialPrice, quote },
    pool,
    deps,
    { quoteUsd: (code) => quoteUsd(code, pool) },
  );
  if (!check.ok || !check.token || (mode === 'dex' && !check.pool)) throw new ListingCheckError(check);
  if (check.token.decimals > 18) throw new SpotError(400, 'Tokens with more than 18 decimals cannot be listed yet');
  // the start price: the owner's ('sepex') or the DEX price in the quote token ('dex')
  let initialPrice = check.initialPrice;
  if (mode === 'dex') {
    const qUsd = await quoteUsd(quote, pool).catch(() => NaN);
    initialPrice = check.dexPriceUsd && qUsd > 0 ? plainDecimal(check.dexPriceUsd / qUsd) : null;
  }

  const publicId = 'PL' + crypto.randomBytes(6).toString('hex').toUpperCase();
  try {
    const r = await pool.query<ListingRow>(
      `INSERT INTO project_listings (public_id, applicant_uid, token_address, token_raw, symbol, name, decimals, image_url,
                                     pool_address, quote_asset, website, telegram, twitter, description, contact, checks,
                                     fee_asset, listing_fee, updated_by, chain, listing_mode, initial_price)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $2, $19, $20, $21)
       RETURNING ${COLS}`,
      [
        publicId, uid, check.token.address, check.token.raw, check.token.symbol, check.token.name, check.token.decimals,
        check.token.imageUrl, check.pool?.address ?? null, quote, website, telegram, twitter, description, contact,
        JSON.stringify(check), settings.feeAsset, settings.defaultFee, chain, mode, initialPrice,
      ],
    );
    return r.rows[0];
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw new SpotError(409, 'This token already has an open application');
    throw err;
  }
}

export async function listMyListings(uid: string, pool: pg.Pool = getPool()) {
  const r = await pool.query<ListingRow>(
    `SELECT ${COLS} FROM project_listings WHERE applicant_uid = $1 ORDER BY created_at DESC LIMIT 50`,
    [uid],
  );
  return r.rows;
}

export async function cancelListing(uid: string, publicId: string, pool: pg.Pool = getPool()) {
  const r = await pool.query<ListingRow>(
    `UPDATE project_listings SET status = 'cancelled', updated_by = $1, updated_at = now()
      WHERE public_id = $2 AND applicant_uid = $1 AND status = 'pending'
      RETURNING ${COLS}`,
    [uid, publicId],
  );
  if (!r.rowCount) throw new SpotError(404, 'No pending application with this id');
  return r.rows[0];
}

/* ------------------------------------------------------------------------------------------ */
/* public                                                                                     */
/* ------------------------------------------------------------------------------------------ */

/** Approved projects for the Pools page ("Our curated pools"). */
export async function listPublicListings(pool: pg.Pool = getPool()) {
  const r = await pool.query<ListingRow & { market_status: string | null }>(
    `SELECT ${COLS.split(',').map((c) => 'l.' + c.trim()).join(', ')}, m.status AS market_status
       FROM project_listings l LEFT JOIN markets m ON m.symbol = l.market_symbol
      WHERE l.status = 'approved' AND NOT l.hidden
      ORDER BY l.reviewed_at DESC NULLS LAST LIMIT 200`,
  );
  return r.rows;
}

/** The admin hides an approved project from the public Pools page, or shows it again. */
export async function setListingHidden(publicId: string, hidden: unknown, adminUid: string, pool: pg.Pool = getPool()) {
  if (typeof hidden !== 'boolean') throw new SpotError(400, 'hidden must be true or false');
  const r = await pool.query<ListingRow>(
    `UPDATE project_listings SET hidden = $2, updated_at = now() WHERE public_id = $1 RETURNING ${COLS}`,
    [publicId, hidden],
  );
  if (!r.rowCount) throw new SpotError(404, 'Unknown application');
  console.info(`[listings] ${publicId} ${hidden ? 'hidden from' : 'shown on'} the Pools page by admin:${adminUid}`);
  return r.rows[0];
}

/* ------------------------------------------------------------------------------------------ */
/* admin                                                                                      */
/* ------------------------------------------------------------------------------------------ */

export async function listListingsAdmin(status: string | null, pool: pg.Pool = getPool()) {
  if (status && !['pending', 'approved', 'rejected', 'cancelled'].includes(status)) throw new SpotError(400, 'Invalid status');
  const r = await pool.query<ListingRow>(
    `SELECT ${COLS} FROM project_listings WHERE ($1::text IS NULL OR status = $1) ORDER BY created_at DESC LIMIT 200`,
    [status],
  );
  return r.rows;
}

/** Change the fee of a pending application (whole tokens of the fee asset, "0" = free). */
export async function setListingFee(publicId: string, fee: unknown, adminUid: string, pool: pg.Pool = getPool()) {
  const cur = await pool.query<{ fee_asset: string }>(`SELECT fee_asset FROM project_listings WHERE public_id = $1`, [publicId]);
  if (!cur.rowCount) throw new SpotError(404, 'Unknown application');
  const units = wholeToUnits(fee, await assetDecimals(pool, cur.rows[0].fee_asset), 'fee');
  const r = await pool.query<ListingRow>(
    `UPDATE project_listings SET listing_fee = $2, updated_by = $3, updated_at = now()
      WHERE public_id = $1 AND status = 'pending' RETURNING ${COLS}`,
    [publicId, units.toString(), adminUid],
  );
  if (!r.rowCount) throw new SpotError(409, 'Only a pending application can change its fee');
  return r.rows[0];
}

export async function rejectListing(publicId: string, note: unknown, adminUid: string, pool: pg.Pool = getPool()) {
  const reason = cleanText(note, 500, 'note');
  if (!reason) throw new SpotError(400, 'Write a short reason for the project');
  const r = await pool.query<ListingRow>(
    `UPDATE project_listings SET status = 'rejected', review_note = $2, reviewed_by = $3, reviewed_at = now(),
                                 updated_by = $3, updated_at = now()
      WHERE public_id = $1 AND status = 'pending' RETURNING ${COLS}`,
    [publicId, reason, adminUid],
  );
  if (!r.rowCount) throw new SpotError(409, 'Only a pending application can be rejected');
  return r.rows[0];
}

export interface ApproveInput {
  /** asset code on the exchange; default: the token symbol */
  code?: string;
  /** whole tokens; default: suggested from the live price */
  priceTick?: string;
  qtyStep?: string;
  minOrder?: string;
  /** price decimals for a manual tick; default: the suggested ones, or the quote token's decimals */
  priceDecimals?: number | string;
  /** change the quote the project asked for: USDT or GRAM */
  quote?: string;
  note?: string;
}

export async function approveListing(
  publicId: string,
  input: ApproveInput,
  adminUid: string,
  pool: pg.Pool = getPool(),
  quoteUsd: QuoteUsdFn = defaultQuoteUsd,
) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await c.query<ListingRow>(`SELECT ${COLS} FROM project_listings WHERE public_id = $1 FOR UPDATE`, [publicId]);
    if (!r.rowCount) throw new SpotError(404, 'Unknown application');
    const l = r.rows[0];
    if (l.status !== 'pending') throw new SpotError(409, `This application is already ${l.status}`);

    const code = input.code ? String(input.code).trim().toUpperCase() : codeFromSymbol(l.symbol);
    if (!code) throw new SpotError(400, 'The token symbol cannot be used as a code: enter a code (2-16 letters/digits)');
    const taken = await c.query('SELECT 1 FROM assets WHERE code = $1 AND delisted_at IS NULL', [code]);
    if (taken.rowCount) throw new SpotError(409, `The code ${code} is already used by another token: enter another code`);

    const chain = l.chain === 'BSC' ? 'BSC' : 'TON';
    const quote = input.quote ? cleanQuote(input.quote, chain) : l.quote_asset;
    const quoteDecimals = await assetDecimals(c, quote);
    // the start price in USD: the DEX price at submission ('dex') or the owner's price ('sepex')
    const qUsd = await quoteUsd(quote, c).catch(() => NaN);
    const oldQUsd = quote === l.quote_asset ? qUsd : await quoteUsd(l.quote_asset, c).catch(() => NaN);
    const startUsd = Number(l.checks?.usdPrice) > 0 ? Number(l.checks.usdPrice) : Number(l.initial_price) * oldQUsd;
    const manual = input.priceTick || input.qtyStep || input.minOrder;
    let params: { priceTick: string; qtyStep: string; minOrder: string; priceDecimals?: number };
    if (manual) {
      if (!input.priceTick || !input.qtyStep || !input.minOrder) throw new SpotError(400, 'Enter tick, lot size and minimum order together');
      const pd = input.priceDecimals === undefined || input.priceDecimals === '' ? undefined : Number(input.priceDecimals);
      params = { priceTick: input.priceTick, qtyStep: input.qtyStep, minOrder: input.minOrder, priceDecimals: pd };
    } else {
      params = suggestMarketParams(startUsd, l.decimals, quoteDecimals, qUsd);
    }
    // start price in whole quote tokens (the quote may have changed at approval)
    const startQuote = startUsd > 0 && qUsd > 0 ? plainDecimal(startUsd / qUsd) : quote === l.quote_asset ? l.initial_price : null;

    // listing fee from the applicant's exchange balance
    let feeTx: string | null = null;
    const fee = BigInt(l.listing_fee);
    if (fee > 0n) {
      try {
        feeTx = await postTransactionInClient(c, {
          idempotencyKey: `listing_fee:${l.public_id}`,
          type: 'fee',
          createdBy: `admin:${adminUid}`,
          reference: { kind: 'listing_fee', listing: l.public_id },
          legs: [
            { account: userAccount(l.applicant_uid, l.fee_asset), amount: -fee },
            { account: SYSTEM.fees(l.fee_asset), amount: fee },
          ],
        });
      } catch (err) {
        const e = toLedgerError(err);
        if (e.code === 'insufficient_funds') {
          throw new SpotError(409, `The project does not have ${toWhole(fee, await assetDecimals(c, l.fee_asset).catch(() => quoteDecimals))} ${l.fee_asset} in its exchange balance for the listing fee`);
        }
        throw e;
      }
    }

    if (chain === 'BSC') await createBscAsset(c, { code, name: l.name, decimals: l.decimals, contract: l.token_address }, adminUid);
    else await createAsset({ code, name: l.name, decimals: l.decimals, contractAddress: l.token_address }, adminUid, c);
    const market = await createMarket({ base: code, quote, ...params, maxImpactBps: (await getListingSettings(c)).poolMaxImpactBps }, adminUid, c);
    await createProjectPool(c, { listingId: l.public_id, ownerUid: l.applicant_uid, market: market.symbol, startQuote }, adminUid);

    const u = await c.query<ListingRow>(
      `UPDATE project_listings SET status = 'approved', asset_code = $2, market_symbol = $3, fee_tx_id = $4,
                                   review_note = $5, reviewed_by = $6, reviewed_at = now(), updated_by = $6, updated_at = now(),
                                   quote_asset = $7
        WHERE public_id = $1 RETURNING ${COLS}`,
      [publicId, code, market.symbol, feeTx, cleanText(input.note, 500, 'note'), adminUid, quote],
    );
    await c.query('COMMIT');
    return { listing: u.rows[0], market: market.symbol, params };
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

/** A BEP20 token from an approved listing: the asset (chain BSC) and its BSC network row, all switched off. */
async function createBscAsset(c: pg.PoolClient, a: { code: string; name: string; decimals: number; contract: string }, adminUid: string) {
  try {
    await c.query(
      `INSERT INTO assets (code, name, chain, decimals, contract_address, updated_by) VALUES ($1, $2, 'BSC', $3, $4, $5)`,
      [a.code, a.name, Math.min(a.decimals, 18), a.contract.toLowerCase(), adminUid],
    );
    await c.query(
      `INSERT INTO asset_networks (asset, network, contract_address, onchain_decimals, updated_by) VALUES ($1, 'BSC', $2, $3, $4)`,
      [a.code, a.contract.toLowerCase(), a.decimals, adminUid],
    );
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw new SpotError(409, 'This code or contract is already listed');
    throw err;
  }
}

/**
 * The project's liquidity account and its pool, created with the market: the pool trades from the project
 * account ('system', 'pl:<listing>'), follows the DEX price while the DEX has enough liquidity and prices itself
 * from its reserves otherwise. Its guards start from the admin defaults. The market stays halted until the
 * owner has moved in the minimum deposit and the admin opens it.
 */
async function createProjectPool(
  c: pg.PoolClient,
  p: { listingId: string; ownerUid: string; market: string; startQuote: string | null },
  adminUid: string,
) {
  const s = await getListingSettings(c);
  const accountId = `pl:${p.listingId}`;
  await c.query(
    `INSERT INTO project_liquidity (market, listing_id, owner_uid, account_id, reserve_quote, daily_buy_cap_quote, skew_max_bps,
       exit_notice_days, updated_by, is_primary)
     VALUES ($1, $2, $3, $4, 0, 0, 0, 7, $5, true) ON CONFLICT (market) DO NOTHING`,
    [p.market, p.listingId, p.ownerUid, accountId, `admin:${adminUid}`],
  );
  const m = await c.query<{ bd: number; qd: number }>(
    `SELECT b.decimals AS bd, q.decimals AS qd FROM markets m JOIN assets b ON b.code = m.base_asset JOIN assets q ON q.code = m.quote_asset
      WHERE m.symbol = $1`,
    [p.market],
  );
  const { bd, qd } = m.rows[0];
  // reserves only carry the price until the owner's money arrives (then they follow the real inventory)
  const SCALE = 12;
  const x = 10n ** BigInt(bd + SCALE);
  let y = 0n;
  if (p.startQuote && Number(p.startQuote) > 0) {
    const [i, f = ''] = p.startQuote.split('.');
    const digits = qd + SCALE;
    y = BigInt(i + f.slice(0, digits).padEnd(digits, '0'));
  }
  if (y <= 0n) y = 1n;
  await c.query(
    `INSERT INTO amm_pools (market, enabled, base_reserve, quote_reserve, daily_sell_cap_quote, price_mode, spread_bps, updated_by,
                            owner_id, auto_mode, max_trade_bps, daily_cap_bps, guard_action, jump_guard)
     VALUES ($1, true, $2, $3, 0, 'curve', $4, $5, $6, true, $7, $8, $9, $10)`,
    [p.market, x.toString(), y.toString(), s.poolSpreadBps, adminUid, accountId, s.poolMaxTradeBps, s.poolDailyCapBps, s.poolGuardAction, s.poolJumpGuard],
  );
}

/** Re-run the automatic checks of an application (the admin sees the current state, not only the old one). */
export async function recheckListing(publicId: string, deps: CheckDeps = defaultCheckDeps, pool: pg.Pool = getPool()) {
  const r = await pool.query<ListingRow>(`SELECT ${COLS} FROM project_listings WHERE public_id = $1`, [publicId]);
  if (!r.rowCount) throw new SpotError(404, 'Unknown application');
  const l = r.rows[0];
  const check = await checkToken(
    { tokenAddress: l.token_address, poolAddress: l.pool_address, chain: l.chain, mode: l.listing_mode, initialPrice: l.initial_price, quote: l.quote_asset },
    pool,
    deps,
    { quoteUsd: (code) => defaultQuoteUsd(code, pool) },
  );
  // this application itself counts as "already applied": that is not a problem here
  const blockers = check.blockers.filter((b) => !(b === 'already_applied' && l.status !== 'cancelled' && l.status !== 'rejected'));
  return { ...check, blockers, ok: blockers.length === 0 };
}
