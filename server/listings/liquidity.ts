/**
 * Project liquidity accounts (phase 2 of "project pools").
 *
 * Each listed project market can trade from its own ledger owner ('system', 'pl:<listing id>'). The project
 * owner moves token and USDT into it from their exchange balance; the market-maker bot quotes the market
 * from it, so users can buy the token and sell it back for USDT that really sits on the exchange.
 *
 * Rules that protect users:
 *   - reserve_quote: USDT the owner cannot take out while the market runs (the bot may spend it buying back).
 *   - exit: the owner asks to leave, the market runs "sell only" for exit_notice_days (the bot only buys),
 *     then the bot stops and the owner can take out everything.
 * Everything is public: balances and every move in or out, with the on-chain deposit that backs it.
 */
import crypto from 'node:crypto';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { postTransactionInClient, toLedgerError, userAccount, type AccountRef } from '../ledger/ledger.ts';
import { parseAmount } from '../payments/withdrawals.ts';
import { cancelOrder, listOwnerOrders, SpotError } from '../spot/engine.ts';
import { botBalances, mmOwner } from '../spot/marketMaker.ts';
import { createMarket } from '../spot/admin.ts';
import { resyncOwnedPools } from '../spot/amm.ts';
import { defaultQuoteUsd, LISTING_QUOTES, suggestMarketParams, toWhole, type QuoteUsdFn } from './listings.ts';

export interface LiquidityRow {
  market: string;
  listing_id: string;
  owner_uid: string;
  account_id: string;
  reserve_quote: string;
  daily_buy_cap_quote: string;
  skew_max_bps: number;
  exit_notice_days: number;
  exit_requested_at: Date | null;
  sell_only_until: Date | null;
  updated_at: Date;
  /** the market the project was approved with (its price leads the others) */
  is_primary: boolean;
}

const COLS = `market, listing_id, owner_uid, account_id, reserve_quote::text, daily_buy_cap_quote::text, skew_max_bps,
  exit_notice_days, exit_requested_at, sell_only_until, updated_at, is_primary`;

interface MarketInfo {
  symbol: string;
  base_asset: string;
  quote_asset: string;
  base_decimals: number;
  quote_decimals: number;
  status: string;
}

interface ListingInfo {
  public_id: string;
  applicant_uid: string;
  status: string;
  market_symbol: string | null;
  symbol: string;
  name: string;
  pool_address: string;
  token_address: string;
}

export const accountIdFor = (listingId: string) => `pl:${listingId}`;
const account = (accountId: string, asset: string): AccountRef => ({ ownerType: 'system', ownerId: accountId, asset, kind: 'available', sub: '' });

function amountIn(value: unknown, decimals: number, field: string): bigint {
  try {
    return parseAmount(String(value ?? '').trim(), decimals);
  } catch (err) {
    throw new SpotError(400, `${field}: ${(err as Error).message}`);
  }
}

function intIn(value: unknown, lo: number, hi: number, field: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < lo || n > hi) throw new SpotError(400, `${field} must be a whole number from ${lo} to ${hi}`);
  return n;
}

/** Explorer link for an on-chain transaction. */
export function explorerTxUrl(chain: string, hash: string): string {
  if (chain === 'BSC') return `https://bscscan.com/tx/${encodeURIComponent(hash)}`;
  return `https://tonscan.org/tx/${encodeURIComponent(hash)}`;
}

async function loadListing(db: pg.Pool | pg.PoolClient, listingId: string): Promise<ListingInfo> {
  const r = await db.query<ListingInfo>(
    `SELECT public_id, applicant_uid, status, market_symbol, symbol, name, pool_address, token_address
       FROM project_listings WHERE public_id = $1`,
    [listingId],
  );
  if (!r.rowCount) throw new SpotError(404, 'Project not found');
  return r.rows[0];
}

async function loadMarket(db: pg.Pool | pg.PoolClient, symbol: string): Promise<MarketInfo> {
  const r = await db.query<MarketInfo>(
    `SELECT m.symbol, m.base_asset, m.quote_asset, b.decimals AS base_decimals, q.decimals AS quote_decimals, m.status
       FROM markets m JOIN assets b ON b.code = m.base_asset JOIN assets q ON q.code = m.quote_asset
      WHERE m.symbol = $1`,
    [symbol],
  );
  if (!r.rowCount) throw new SpotError(404, 'Market not found');
  return r.rows[0];
}

/** One market of a project (default: its primary market). */
async function loadLiquidity(db: pg.Pool | pg.PoolClient, listingId: string, lock = false, market?: unknown): Promise<LiquidityRow | null> {
  const sym = market === undefined || market === null || market === '' ? null : String(market).toUpperCase();
  const r = await db.query<LiquidityRow>(
    `SELECT ${COLS} FROM project_liquidity WHERE listing_id = $1 AND ${sym ? 'market = $2' : 'is_primary'} ${lock ? 'FOR UPDATE' : ''}`,
    sym ? [listingId, sym] : [listingId],
  );
  return r.rows[0] ?? null;
}

/** Every market of a project, primary first. */
async function loadAllLiquidity(db: pg.Pool | pg.PoolClient, listingId: string): Promise<LiquidityRow[]> {
  const r = await db.query<LiquidityRow>(`SELECT ${COLS} FROM project_liquidity WHERE listing_id = $1 ORDER BY is_primary DESC, market`, [
    listingId,
  ]);
  return r.rows;
}

/** 'active' | 'sell_only' (exit notice running) | 'exited' (notice over: owner may take everything out). */
export function liquidityPhase(row: Pick<LiquidityRow, 'sell_only_until'>, now = new Date()): 'active' | 'sell_only' | 'exited' {
  if (!row.sell_only_until) return 'active';
  return row.sell_only_until.getTime() > now.getTime() ? 'sell_only' : 'exited';
}

/* ------------------------------------------------------------------------------------------ */
/* admin                                                                                      */
/* ------------------------------------------------------------------------------------------ */

/**
 * Give an approved project its own liquidity account and point the market's bot at it. Can be called again
 * to change the rules. Amounts are whole USDT; the bot itself (size, spread, budgets) is set in the
 * market-maker panel as for any market. Moving a market to the project account switches its bot off, so the
 * admin turns it on again once the ladder settings fit the project's funds.
 */
export async function setupLiquidity(listingId: string, patch: Record<string, unknown>, adminUid: string, pool: pg.Pool = getPool()) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const l = await loadListing(c, listingId);
    if (l.status !== 'approved' || !l.market_symbol) throw new SpotError(409, 'Only an approved project with a market can have a liquidity account');
    const target = patch.market ? String(patch.market).toUpperCase() : l.market_symbol;
    const primary = target === l.market_symbol;
    const m = await loadMarket(c, target);
    const cur = await loadLiquidity(c, listingId, true, target);
    if (!primary && !cur) throw new SpotError(404, `${target} is not a market of this project: add the pair first`);
    const has = (k: string) => patch[k] !== undefined && patch[k] !== null && patch[k] !== '';
    const reserve = has('reserveQuote') ? amountIn(patch.reserveQuote, m.quote_decimals, 'reserveQuote') : BigInt(cur?.reserve_quote ?? 0);
    const cap = has('dailyBuyCapQuote') ? amountIn(patch.dailyBuyCapQuote, m.quote_decimals, 'dailyBuyCapQuote') : BigInt(cur?.daily_buy_cap_quote ?? 0);
    const skew = has('skewMaxBps') ? intIn(patch.skewMaxBps, 0, 2000, 'skewMaxBps') : (cur?.skew_max_bps ?? 0);
    const notice = has('exitNoticeDays') ? intIn(patch.exitNoticeDays, 1, 90, 'exitNoticeDays') : (cur?.exit_notice_days ?? 7);
    const accountId = accountIdFor(listingId);
    const reopen = patch.reopen === true; // after a finished exit the admin can open the account again
    await c.query(
      `INSERT INTO project_liquidity (market, listing_id, owner_uid, account_id, reserve_quote, daily_buy_cap_quote, skew_max_bps,
         exit_notice_days, updated_by, is_primary)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $11)
       ON CONFLICT (market) DO UPDATE SET reserve_quote = EXCLUDED.reserve_quote, daily_buy_cap_quote = EXCLUDED.daily_buy_cap_quote,
         skew_max_bps = EXCLUDED.skew_max_bps, exit_notice_days = EXCLUDED.exit_notice_days, updated_by = EXCLUDED.updated_by,
         updated_at = now(),
         exit_requested_at = CASE WHEN $10 THEN NULL ELSE project_liquidity.exit_requested_at END,
         sell_only_until = CASE WHEN $10 THEN NULL ELSE project_liquidity.sell_only_until END`,
      [m.symbol, listingId, l.applicant_uid, accountId, reserve.toString(), cap.toString(), skew, notice, `admin:${adminUid}`, reopen, primary],
    );
    // point the bot at the project account (insert a switched-off row if the market has no bot settings yet)
    await c.query(
      `INSERT INTO mm_markets (market, owner_id, enabled, updated_by) VALUES ($1, $2, false, $3)
       ON CONFLICT (market) DO UPDATE SET owner_id = EXCLUDED.owner_id, updated_by = EXCLUDED.updated_by, updated_at = now(),
         enabled = CASE WHEN mm_markets.owner_id = EXCLUDED.owner_id THEN mm_markets.enabled ELSE false END`,
      [m.symbol, accountId, adminUid],
    );
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
  return liquidityView(listingId, pool, { owner: true, market: patch.market });
}

/* ------------------------------------------------------------------------------------------ */
/* views                                                                                      */
/* ------------------------------------------------------------------------------------------ */

/**
 * The public transparency view (owner: true adds the owner's own balances and recent deposits they can
 * point to as proof). null when the project has no liquidity account.
 */
export async function liquidityView(listingId: string, pool: pg.Pool = getPool(), opts: { owner?: boolean; market?: unknown } = {}) {
  const row = (await loadLiquidity(pool, listingId, false, opts.market)) ?? (opts.market ? await loadLiquidity(pool, listingId) : null);
  if (!row) return null;
  const all = await loadAllLiquidity(pool, listingId);
  const mmRows = await pool.query<{ market: string; enabled: boolean; price_source: string; ask_budget_base: string; bid_budget_quote: string }>(
    `SELECT market, enabled, price_source, ask_budget_base::text, bid_budget_quote::text FROM mm_markets WHERE market = ANY($1::text[])`,
    [all.map((x) => x.market)],
  );
  // pairs that trade from another market's pool (KAFN/GRAM through KAFN/USDT): nothing to fund or set there
  const routedRows = await pool.query<{ market: string; route_market: string; bridge_market: string }>(
    'SELECT market, route_market, bridge_market FROM amm_pools WHERE market = ANY($1::text[]) AND route_market IS NOT NULL',
    [all.map((x) => x.market)],
  );
  const routeOf = (market: string) => routedRows.rows.find((r) => r.market === market) ?? null;
  const l = await loadListing(pool, listingId);
  const m = await loadMarket(pool, row.market);
  const dec = (asset: string) => (asset === m.base_asset ? m.base_decimals : m.quote_decimals);
  const [bal, moves, status, bought] = await Promise.all([
    botBalances(pool, row.account_id),
    pool.query<{
      id: string;
      direction: string;
      asset: string;
      amount: string;
      created_at: Date;
      chain: string | null;
      tx_hash: string | null;
      decimals: number;
    }>(
      `SELECT mv.id::text, mv.direction, mv.asset, mv.amount::text, mv.created_at, d.chain, d.tx_hash, a.decimals
         FROM project_liquidity_moves mv LEFT JOIN chain_deposits d ON d.id = mv.chain_deposit_id
         JOIN assets a ON a.code = mv.asset
        WHERE mv.listing_id = $1 ORDER BY mv.id DESC LIMIT 100`,
      [listingId],
    ),
    pool.query<{ state: string; enabled: boolean | null }>(
      `SELECT s.state, mm.enabled FROM mm_markets mm LEFT JOIN mm_status s ON s.market = mm.market WHERE mm.market = $1`,
      [row.market],
    ),
    pool.query<{ side: string; base: string; quote: string }>(
      // the bot's orders and the project's own pool (a user's sell is the project buying)
      `SELECT side, COALESCE(SUM(base), 0)::text AS base, COALESCE(SUM(quote), 0)::text AS quote FROM (
         SELECT o.side, t.base_amount AS base, t.quote_amount AS quote
           FROM trades t JOIN orders o ON o.id = t.maker_order_id
          WHERE t.market = $1 AND o.owner_type = 'system' AND o.owner_id = $2 AND t.created_at > now() - interval '24 hours'
         UNION ALL
         SELECT CASE t.taker_side WHEN 'sell' THEN 'buy' ELSE 'sell' END, t.base_amount, t.quote_amount
           FROM trades t JOIN amm_pools p ON p.market = t.market
          WHERE t.market = $1 AND t.maker_kind = 'amm' AND p.owner_id = $2 AND t.created_at > now() - interval '24 hours'
       ) f GROUP BY side`,
      [row.market, row.account_id],
    ),
  ]);
  const balances = [m.base_asset, m.quote_asset].map((asset) => {
    const b = bal.get(asset) || { available: 0n, locked: 0n };
    return {
      asset,
      decimals: dec(asset),
      total: toWhole(b.available + b.locked, dec(asset)),
      available: toWhole(b.available, dec(asset)),
      inOrders: toWhole(b.locked, dec(asset)),
    };
  });
  const flow = (side: string) => bought.rows.find((x) => x.side === side);
  const view = {
    listingId,
    symbol: l.symbol,
    name: l.name,
    market: row.market,
    primary: row.is_primary,
    base: m.base_asset,
    quote: m.quote_asset,
    // every market of the project (GRAM and/or USDT); each has its own reserve, exit and bot budget
    markets: all.map((x) => {
      const mm = mmRows.rows.find((r) => r.market === x.market);
      return {
        market: x.market,
        quote: x.market.split('/')[1],
        primary: x.is_primary,
        phase: liquidityPhase(x),
        botOn: Boolean(mm?.enabled),
        linkedPrice: mm?.price_source === 'linked',
        routedVia: routeOf(x.market)?.route_market ?? null,
      };
    }),
    // what the bot may use in this market: token to sell, quote to buy with (0 = nothing)
    allocation: (() => {
      const mm = mmRows.rows.find((r) => r.market === row.market);
      return {
        askBudgetBase: toWhole(BigInt(mm?.ask_budget_base ?? 0), m.base_decimals),
        bidBudgetQuote: toWhole(BigInt(mm?.bid_budget_quote ?? 0), m.quote_decimals),
      };
    })(),
    /** this pair trades from this market's pool, converted through `bridge` (no funds of its own) */
    routedVia: routeOf(row.market)?.route_market ?? null,
    bridge: routeOf(row.market)?.bridge_market ?? null,
    poolAddress: l.pool_address,
    tokenAddress: l.token_address,
    phase: liquidityPhase(row),
    sellOnlyUntil: row.sell_only_until,
    exitNoticeDays: row.exit_notice_days,
    reserveQuote: toWhole(BigInt(row.reserve_quote), m.quote_decimals),
    dailyBuyCapQuote: toWhole(BigInt(row.daily_buy_cap_quote), m.quote_decimals),
    skewMaxBps: row.skew_max_bps,
    botOn: Boolean(status.rows[0]?.enabled),
    botState: status.rows[0]?.state ?? null,
    balances,
    last24h: {
      // what the project account bought from users (users sold) and sold to users (users bought)
      boughtBase: toWhole(BigInt(flow('buy')?.base ?? 0), m.base_decimals),
      boughtQuote: toWhole(BigInt(flow('buy')?.quote ?? 0), m.quote_decimals),
      soldBase: toWhole(BigInt(flow('sell')?.base ?? 0), m.base_decimals),
      soldQuote: toWhole(BigInt(flow('sell')?.quote ?? 0), m.quote_decimals),
    },
    moves: moves.rows.map((x) => ({
      id: x.id,
      direction: x.direction,
      asset: x.asset,
      amount: toWhole(BigInt(x.amount), x.decimals),
      at: x.created_at,
      proofTx: x.tx_hash,
      proofUrl: x.tx_hash ? explorerTxUrl(x.chain || 'TON', x.tx_hash) : null,
    })),
  };
  if (!opts.owner) return view;
  const [mine, deposits] = await Promise.all([
    pool.query<{ asset: string; balance: string }>(
      `SELECT asset, balance::text FROM accounts WHERE owner_type = 'user' AND owner_id = $1 AND kind = 'available' AND sub = ''
          AND asset = ANY($2::text[])`,
      [row.owner_uid, [m.base_asset, m.quote_asset]],
    ),
    pool.query<{ id: string; chain: string; tx_hash: string; asset: string; amount: string; created_at: Date }>(
      `SELECT d.id::text, d.chain, d.tx_hash, d.asset, d.amount::text, d.created_at
         FROM chain_deposits d
        WHERE d.uid = $1 AND d.asset = ANY($2::text[]) AND d.status IN ('credited', 'manual_credited')
          AND NOT EXISTS (SELECT 1 FROM project_liquidity_moves mv WHERE mv.chain_deposit_id = d.id)
        ORDER BY d.id DESC LIMIT 20`,
      [row.owner_uid, [m.base_asset, m.quote_asset]],
    ),
  ]);
  const quoteHeld = bal.get(m.quote_asset) || { available: 0n, locked: 0n };
  const free = quoteHeld.available + quoteHeld.locked - BigInt(row.reserve_quote);
  return {
    ...view,
    ownerBalances: [m.base_asset, m.quote_asset].map((asset) => ({
      asset,
      available: toWhole(BigInt(mine.rows.find((x) => x.asset === asset)?.balance ?? 0), dec(asset)),
    })),
    withdrawableQuote: view.phase === 'exited' ? view.balances[1].total : toWhole(free > 0n ? free : 0n, m.quote_decimals),
    proofDeposits: deposits.rows.map((d) => ({
      id: d.id,
      asset: d.asset,
      amount: toWhole(BigInt(d.amount), dec(d.asset)),
      at: d.created_at,
      txUrl: explorerTxUrl(d.chain, d.tx_hash),
    })),
  };
}

/** Public: every project with a liquidity account, keyed by listing id (for the pools page). */
export async function listLiquiditySummaries(pool: pg.Pool = getPool()) {
  const r = await pool.query<{ listing_id: string; sell_only_until: Date | null }>(
    `SELECT pl.listing_id, pl.sell_only_until FROM project_liquidity pl JOIN project_listings l ON l.public_id = pl.listing_id
      WHERE pl.is_primary AND NOT l.hidden`,
  );
  return r.rows.map((x) => ({ listingId: x.listing_id, phase: liquidityPhase(x) }));
}

/* ------------------------------------------------------------------------------------------ */
/* owner actions                                                                              */
/* ------------------------------------------------------------------------------------------ */

async function ownedLiquidity(db: pg.Pool | pg.PoolClient, uid: string, listingId: string, lock = false, market?: unknown) {
  const row = await loadLiquidity(db, listingId, lock, market);
  if (!row || row.owner_uid !== uid) throw new SpotError(404, 'This project has no liquidity account of yours');
  return row;
}

async function cancelAccountOrders(pool: pg.Pool, accountId: string, market: string) {
  const owner = mmOwner(accountId);
  const live = await listOwnerOrders(owner, { market, live: true, limit: 500 }, pool);
  for (const o of live) {
    try {
      await cancelOrder(owner, o.public_id, pool, 'project_withdraw', `system:${accountId}`);
    } catch (err) {
      if (!(err instanceof SpotError && (err.status === 409 || err.status === 404))) throw err;
    }
  }
}

/**
 * Move funds between the owner's exchange balance and the project account.
 * 'in': owner -> project (optionally naming one of their on-chain deposits as public proof).
 * 'out': project -> owner. While the market runs, USDT can only come out down to the reserve; after the
 * exit notice everything can. The bot's open orders are cancelled first (it re-quotes on its next pass).
 */
export async function moveLiquidity(
  uid: string,
  listingId: string,
  input: { direction?: unknown; asset?: unknown; amount?: unknown; depositId?: unknown; market?: unknown },
  pool: pg.Pool = getPool(),
) {
  const direction = input.direction;
  if (direction !== 'in' && direction !== 'out') throw new SpotError(400, "direction must be 'in' or 'out'");
  const pre = await ownedLiquidity(pool, uid, listingId, false, input.market);
  const m = await loadMarket(pool, pre.market);
  const asset = String(input.asset || '').toUpperCase();
  if (asset !== m.base_asset && asset !== m.quote_asset) throw new SpotError(400, `Asset must be ${m.base_asset} or ${m.quote_asset}`);
  const decimals = asset === m.base_asset ? m.base_decimals : m.quote_decimals;
  const amount = amountIn(input.amount, decimals, 'amount');
  if (amount <= 0n) throw new SpotError(400, 'Amount must be positive');
  let depositId: string | null = null;
  if (input.depositId !== undefined && input.depositId !== null && input.depositId !== '') {
    if (direction !== 'in') throw new SpotError(400, 'A deposit proof only goes with money in');
    if (!/^\d{1,18}$/.test(String(input.depositId))) throw new SpotError(400, 'Invalid deposit');
    depositId = String(input.depositId);
  }
  if (direction === 'out') {
    // the token is shared by every market of the project: taking it out cancels the bot's orders in all of them
    const markets = asset === m.base_asset ? (await loadAllLiquidity(pool, listingId)).map((x) => x.market) : [pre.market];
    for (const mk of markets) await cancelAccountOrders(pool, pre.account_id, mk);
  }

  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const row = await ownedLiquidity(c, uid, listingId, true, pre.market);
    if (depositId) {
      const d = await c.query<{ asset: string; amount: string }>(
        `SELECT asset, amount::text FROM chain_deposits WHERE id = $1 AND uid = $2 AND status IN ('credited', 'manual_credited')`,
        [depositId, uid],
      );
      if (!d.rowCount || d.rows[0].asset !== asset) throw new SpotError(400, 'That deposit is not one of your credited deposits of this token');
      if (BigInt(d.rows[0].amount) < amount) throw new SpotError(400, 'The amount is larger than the deposit you point to');
      const used = await c.query('SELECT 1 FROM project_liquidity_moves WHERE chain_deposit_id = $1', [depositId]);
      if (used.rowCount) throw new SpotError(409, 'That deposit already backs another move');
    }
    if (direction === 'out' && asset === m.quote_asset && liquidityPhase(row) !== 'exited') {
      const held = (await botBalances(c, row.account_id)).get(asset) || { available: 0n, locked: 0n };
      if (held.available + held.locked - amount < BigInt(row.reserve_quote)) {
        throw new SpotError(
          409,
          `The reserve of ${toWhole(BigInt(row.reserve_quote), decimals)} ${asset} stays in the account while the market runs. ` +
            `To take it out, start the exit: the market runs sell-only for ${row.exit_notice_days} days first.`,
        );
      }
    }
    const sign = direction === 'in' ? 1n : -1n;
    const txId = await postTransactionInClient(c, {
      idempotencyKey: `pl:${direction}:${listingId}:${crypto.randomUUID()}`,
      type: 'project_liquidity',
      createdBy: `user:${uid}`,
      reference: { listing: listingId, market: row.market, direction },
      legs: [
        { account: userAccount(uid, asset), amount: -sign * amount },
        { account: account(row.account_id, asset), amount: sign * amount },
      ],
    });
    await c.query(
      `INSERT INTO project_liquidity_moves (market, direction, asset, amount, chain_deposit_id, ledger_tx_id, by_uid, listing_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [row.market, direction, asset, amount.toString(), depositId, txId, uid, listingId],
    );
    await resyncOwnedPools(c, row.account_id);
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    if (toLedgerError(err).code === 'insufficient_funds') {
      throw new SpotError(
        400,
        direction === 'in' ? 'Your exchange balance is too low' : 'The project account does not hold that much (part may be in open orders, try again)',
      );
    }
    throw err;
  } finally {
    c.release();
  }
  return liquidityView(listingId, pool, { owner: true, market: pre.market });
}

/**
 * Move an approved project (and its liquidity account, if it has one) to another market of the same token,
 * e.g. ANTS/USDT -> ANTS/GRAM. The account's open orders in the old market are cancelled, and whatever it still
 * holds of the old quote token goes back to the owner's exchange balance (logged as a money-out move). Reserve
 * and daily cap are in the old quote token, so they reset to 0. The bot is switched off on both markets until
 * the admin sets it up for the new one.
 */
export async function switchProjectMarket(listingId: string, input: { market?: unknown }, adminUid: string, pool: pg.Pool = getPool()) {
  const target = String(input.market || '').toUpperCase().trim();
  const l = await loadListing(pool, listingId);
  if (l.status !== 'approved' || !l.market_symbol) throw new SpotError(409, 'Only an approved project with a market can switch markets');
  if (target === l.market_symbol) throw new SpotError(400, 'The project already uses that market');
  const from = await loadMarket(pool, l.market_symbol);
  const to = await loadMarket(pool, target);
  if (to.base_asset !== from.base_asset) throw new SpotError(400, `The new market must trade ${from.base_asset}`);
  const pre = await loadLiquidity(pool, listingId);
  if (pre && liquidityPhase(pre) !== 'active') throw new SpotError(409, 'An exit is running for this project: finish or call it off first');
  const taken = await pool.query<{ listing_id: string }>('SELECT listing_id FROM project_liquidity WHERE market = $1', [to.symbol]);
  if (taken.rowCount) {
    throw new SpotError(
      409,
      taken.rows[0].listing_id === listingId ? `${to.symbol} is already a market of this project` : `${to.symbol} already belongs to another project account`,
    );
  }
  if (pre) await cancelAccountOrders(pool, pre.account_id, from.symbol);

  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const row = await loadLiquidity(c, listingId, true);
    await c.query(`UPDATE project_listings SET market_symbol = $2, quote_asset = $3 WHERE public_id = $1`, [listingId, to.symbol, to.quote_asset]);
    if (row) {
      // the old quote token goes back to the owner, so nothing is left behind in a market the account no longer serves
      // (unless another market of the project still trades against it)
      const others = await c.query('SELECT 1 FROM project_liquidity WHERE listing_id = $1 AND market <> $2 AND split_part(market, \'/\', 2) = $3', [
        listingId,
        from.symbol,
        from.quote_asset,
      ]);
      if (from.quote_asset !== to.quote_asset && !others.rowCount) {
        const held = (await botBalances(c, row.account_id)).get(from.quote_asset) || { available: 0n, locked: 0n };
        if (held.locked > 0n) throw new SpotError(409, 'Some of the account is still in open orders: try again in a moment');
        if (held.available > 0n) {
          const txId = await postTransactionInClient(c, {
            idempotencyKey: `pl:switch:${listingId}:${crypto.randomUUID()}`,
            type: 'project_liquidity',
            createdBy: `admin:${adminUid}`,
            reference: { listing: listingId, market: from.symbol, direction: 'out', switchTo: to.symbol },
            legs: [
              { account: account(row.account_id, from.quote_asset), amount: -held.available },
              { account: userAccount(row.owner_uid, from.quote_asset), amount: held.available },
            ],
          });
          await c.query(
            `INSERT INTO project_liquidity_moves (market, direction, asset, amount, chain_deposit_id, ledger_tx_id, by_uid, listing_id)
             VALUES ($1, 'out', $2, $3, NULL, $4, $5, $6)`,
            [from.symbol, from.quote_asset, held.available.toString(), txId, `admin:${adminUid}`, listingId],
          );
        }
      }
      await c.query(
        `UPDATE project_liquidity SET market = $2, reserve_quote = 0, daily_buy_cap_quote = 0, updated_by = $3, updated_at = now()
          WHERE listing_id = $1 AND market = $4`,
        [listingId, to.symbol, `admin:${adminUid}`, from.symbol],
      );
      // the old market's bot goes back to the house account (off); the new one quotes from the project account (off)
      await c.query(
        `UPDATE mm_markets SET owner_id = 'market_maker', enabled = false, updated_by = $2, updated_at = now()
          WHERE market = $1 AND owner_id = $3`,
        [from.symbol, adminUid, row.account_id],
      );
      await c.query(
        `INSERT INTO mm_markets (market, owner_id, enabled, updated_by) VALUES ($1, $2, false, $3)
         ON CONFLICT (market) DO UPDATE SET owner_id = EXCLUDED.owner_id, enabled = false, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [to.symbol, row.account_id, adminUid],
      );
    }
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
  return { market: to.symbol, liquidity: await liquidityView(listingId, pool, { owner: true }) };
}

/**
 * Give a project a second (or third) market of its token from the SAME project account, e.g. ANTS/USDT next
 * to ANTS/GRAM, so the owner does not need a second project. The market is created halted with parameters from
 * the token's live price (as at listing), or an existing unclaimed market of that pair is used. The new
 * market's bot quotes from the project account at the primary market's price converted at the live rate
 * between the two quote tokens ('linked'); it starts switched off and the admin opens the market.
 * Called by the project owner (uid) or an admin (uid null).
 */
export async function addProjectMarket(
  uid: string | null,
  listingId: string,
  input: { quote?: unknown },
  actor: string,
  pool: pg.Pool = getPool(),
  usd: QuoteUsdFn = defaultQuoteUsd,
) {
  const primary = uid ? await ownedLiquidity(pool, uid, listingId) : await loadLiquidity(pool, listingId);
  if (!primary) throw new SpotError(409, 'Set up the project liquidity account first');
  if (liquidityPhase(primary) !== 'active') throw new SpotError(409, 'An exit is running for this project');
  const pm = await loadMarket(pool, primary.market);
  const quote = String(input.quote || '').trim().toUpperCase();
  if (!(LISTING_QUOTES as readonly string[]).includes(quote)) throw new SpotError(400, `Quote must be ${LISTING_QUOTES.join(' or ')}`);
  const symbol = `${pm.base_asset}/${quote}`;
  const mine = await pool.query<{ listing_id: string }>('SELECT listing_id FROM project_liquidity WHERE market = $1', [symbol]);
  if (mine.rowCount) {
    throw new SpotError(409, mine.rows[0].listing_id === listingId ? `${symbol} is already a market of this project` : `${symbol} belongs to another project`);
  }
  const exists = await pool.query('SELECT 1 FROM markets WHERE symbol = $1', [symbol]);
  if (!exists.rowCount) {
    const q = await pool.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [quote]);
    if (!q.rowCount) throw new SpotError(409, `${quote} is not listed on the exchange`);
    const [baseUsd, quoteUsd] = await Promise.all([usd(pm.base_asset, pool).catch(() => NaN), usd(quote, pool).catch(() => NaN)]);
    const params = suggestMarketParams(baseUsd, pm.base_decimals, q.rows[0].decimals, quoteUsd);
    await createMarket({ base: pm.base_asset, quote, ...params }, actor, pool);
  }
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `INSERT INTO project_liquidity (market, listing_id, owner_uid, account_id, exit_notice_days, skew_max_bps, updated_by, is_primary)
       VALUES ($1, $2, $3, $4, $5, $6, $7, false)`,
      [symbol, listingId, primary.owner_uid, primary.account_id, primary.exit_notice_days, primary.skew_max_bps, actor],
    );
    await c.query(
      `INSERT INTO mm_markets (market, owner_id, enabled, price_source, updated_by) VALUES ($1, $2, false, 'linked', $3)
       ON CONFLICT (market) DO UPDATE SET owner_id = EXCLUDED.owner_id, enabled = false, price_source = 'linked',
         manual_price = NULL, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [symbol, primary.account_id, actor],
    );
    // a project with its own pool trades the new pair from that same pool: the pair routes through the exchange's
    // pool of the new quote (e.g. KAFN/GRAM through GRAM/USDT), in one transaction
    const bridge = `${quote}/${pm.quote_asset}`;
    const can = await c.query(
      `SELECT 1 FROM amm_pools p JOIN amm_pools b ON b.market = $3 AND b.route_market IS NULL
        WHERE p.market = $1 AND p.owner_id = $2 AND p.route_market IS NULL`,
      [primary.market, primary.account_id, bridge],
    );
    if (can.rowCount) {
      await c.query(
        `INSERT INTO amm_pools (market, enabled, base_reserve, quote_reserve, daily_sell_cap_quote, price_mode, updated_by,
                                owner_id, auto_mode, route_market, bridge_market)
         VALUES ($1, true, 1, 1, 0, 'curve', $2, $3, false, $4, $5) ON CONFLICT (market) DO NOTHING`,
        [symbol, actor, primary.account_id, primary.market, bridge],
      );
    }
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    if ((err as { code?: string }).code === '23505') throw new SpotError(409, `${symbol} is already taken`);
    throw err;
  } finally {
    c.release();
  }
  return liquidityView(listingId, pool, { owner: true, market: symbol });
}

/**
 * The owner splits the project's funds between its markets: how much token the bot may sell and how much
 * quote it may spend buying in one market (the bot's ask / bid budgets; both still capped by what the
 * account holds).
 */
export async function setAllocation(
  uid: string,
  listingId: string,
  input: { market?: unknown; askBudgetBase?: unknown; bidBudgetQuote?: unknown },
  pool: pg.Pool = getPool(),
) {
  const row = await ownedLiquidity(pool, uid, listingId, false, input.market);
  const m = await loadMarket(pool, row.market);
  const has = (v: unknown) => v !== undefined && v !== null && v !== '';
  if (!has(input.askBudgetBase) && !has(input.bidBudgetQuote)) throw new SpotError(400, 'Nothing to change');
  const ask = has(input.askBudgetBase) ? amountIn(input.askBudgetBase, m.base_decimals, 'askBudgetBase') : null;
  const bid = has(input.bidBudgetQuote) ? amountIn(input.bidBudgetQuote, m.quote_decimals, 'bidBudgetQuote') : null;
  await pool.query(
    `INSERT INTO mm_markets (market, owner_id, enabled, ask_budget_base, bid_budget_quote, updated_by)
     VALUES ($1, $2, false, COALESCE($3::numeric, 0), COALESCE($4::numeric, 0), $5)
     ON CONFLICT (market) DO UPDATE SET ask_budget_base = COALESCE($3::numeric, mm_markets.ask_budget_base),
       bid_budget_quote = COALESCE($4::numeric, mm_markets.bid_budget_quote), updated_by = EXCLUDED.updated_by, updated_at = now()
     WHERE mm_markets.owner_id = $2`,
    [row.market, row.account_id, ask?.toString() ?? null, bid?.toString() ?? null, `user:${uid}`],
  );
  return liquidityView(listingId, pool, { owner: true, market: row.market });
}

/** Start the exit (sell-only notice) or, while it still runs, call it off. */
export async function setExit(uid: string, listingId: string, start: boolean, pool: pg.Pool = getPool(), market?: unknown) {
  const c = await pool.connect();
  let sym = '';
  try {
    await c.query('BEGIN');
    const row = await ownedLiquidity(c, uid, listingId, true, market);
    sym = row.market;
    const phase = liquidityPhase(row);
    if (start) {
      if (phase !== 'active') throw new SpotError(409, 'The exit has already started');
      await c.query(
        `UPDATE project_liquidity SET exit_requested_at = now(), sell_only_until = now() + exit_notice_days * interval '1 day',
           updated_by = $2, updated_at = now() WHERE market = $1`,
        [row.market, `user:${uid}`],
      );
    } else {
      if (phase !== 'sell_only') throw new SpotError(409, phase === 'active' ? 'No exit is running' : 'The exit notice is over');
      await c.query(
        `UPDATE project_liquidity SET exit_requested_at = NULL, sell_only_until = NULL, updated_by = $2, updated_at = now() WHERE market = $1`,
        [row.market, `user:${uid}`],
      );
    }
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
  return liquidityView(listingId, pool, { owner: true, market: sym });
}
