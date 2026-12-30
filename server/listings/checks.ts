/**
 * Automatic checks for a token project that applies to be listed, on TON or BSC.
 *
 * The project first answers "does the token have liquidity on a DEX?":
 *   'dex'   -> the token needs a DEX pool with at least the admin's minimum liquidity (min_dex_liquidity_usd);
 *              its live DEX price is the start price and the Sepex pool follows it.
 *   'sepex' -> no DEX pool needed: the owner sets the start price and the Sepex pool prices itself. If the token
 *              does have a DEX price, the start price may not be further from it than max_price_deviation_bps.
 *
 * Blockers stop the application. Warnings are for the admin and the project owner only, never for users.
 * Every limit is an admin setting (project_listing_settings). Safety data: STON.fi tags and the jetton master
 * (can the owner still mint?) on TON; GoPlus (honeypot, tax, mint, blacklist, pause) on BSC.
 */
import { Address } from '@ton/core';
import { StonApiClient } from '@ston-fi/api';
import type pg from 'pg';
import { createBscClient, normalizeEvmAddress } from '../chain/bscClient.ts';

export type BlockerCode =
  | 'invalid_address'
  | 'unknown_token'
  | 'not_jetton'
  | 'blacklisted'
  | 'fake'
  | 'honeypot'
  | 'deprecated'
  | 'no_pool'
  | 'pool_mismatch'
  | 'already_listed'
  | 'already_applied'
  | 'lookup_failed'
  | 'low_dex_liquidity'
  | 'no_initial_price'
  | 'price_far_from_dex'
  | 'high_tax'
  | 'cannot_sell';

export type WarningCode =
  | 'taxable'
  | 'suspicious'
  | 'low_liquidity'
  | 'no_liquidity'
  | 'community'
  | 'mintable'
  | 'blacklist_function'
  | 'pausable'
  | 'not_open_source'
  | 'proxy_contract'
  | 'owner_can_change_balance'
  | 'security_unavailable'
  | 'symbol_taken';

export type ListingChain = 'TON' | 'BSC';
export type ListingMode = 'dex' | 'sepex';

/** TON jetton master data (toncenter): used when STON.fi does not know the token, and for "can still mint". */
export interface TonJettonInfo {
  symbol: string;
  name: string;
  decimals: number;
  imageUrl?: string;
  /** the admin can still mint new tokens */
  mintable: boolean;
  totalSupply?: string;
}

export interface BscTokenInfo {
  symbol: string;
  name: string;
  decimals: number;
}

/** GoPlus token security, BSC. Taxes are fractions (0.05 = 5%). */
export interface BscSecurity {
  honeypot: boolean;
  buyTax: number;
  sellTax: number;
  cannotSellAll: boolean;
  mintable: boolean;
  blacklist: boolean;
  pausable: boolean;
  openSource: boolean;
  proxy: boolean;
  ownerChangeBalance: boolean;
  name?: string;
}

export interface StonAssetInfo {
  kind: string;
  symbol: string;
  displayName?: string;
  decimals: number;
  imageUrl?: string;
  blacklisted: boolean;
  deprecated: boolean;
  taxable: boolean;
  community: boolean;
  tags: string[];
  dexPriceUsd?: string;
}

export interface StonPoolInfo {
  address: string;
  token0Address: string;
  token1Address: string;
  lpTotalSupplyUsd?: string;
  deprecated: boolean;
}

export interface DexPair {
  chainId?: string;
  dexId?: string;
  pairAddress?: string;
  priceUsd?: string;
  baseToken?: { address?: string; symbol?: string };
  quoteToken?: { address?: string; symbol?: string };
  liquidity?: { usd?: number };
}

export interface CheckDeps {
  /** null when STON.fi does not know the address */
  stonAsset(address: string): Promise<StonAssetInfo | null>;
  stonPool(address: string): Promise<StonPoolInfo | null>;
  dexPairs(address: string): Promise<DexPair[]>;
  /** null when the address is not a jetton master */
  tonJetton?(address: string): Promise<TonJettonInfo | null>;
  /** null when the address is not an ERC-20 contract */
  bscToken?(address: string): Promise<BscTokenInfo | null>;
  /** null when GoPlus has no data */
  bscSecurity?(address: string): Promise<BscSecurity | null>;
}

/** Admin limits used by the checks (project_listing_settings). */
export interface CheckLimits {
  minDexLiquidityUsd: number;
  maxPriceDeviationBps: number;
  maxTaxBps: number;
}

export interface PoolSummary {
  address: string;
  dex: string;
  quoteSymbol: string | null;
  liquidityUsd: number | null;
}

export interface CheckResult {
  ok: boolean;
  chain: ListingChain;
  mode: ListingMode;
  /** 'dex' when the best DEX pool has at least the minimum liquidity, else 'sepex' */
  suggestedMode: ListingMode;
  minDexLiquidityUsd: number;
  blockers: BlockerCode[];
  warnings: WarningCode[];
  token: {
    address: string;
    raw: string;
    symbol: string;
    name: string;
    decimals: number;
    imageUrl: string | null;
  } | null;
  /** the STON.fi pool that will give the live price */
  pool: PoolSummary | null;
  /** all STON.fi pools found for the token, most liquid first */
  pools: PoolSummary[];
  /** start price in USD: the DEX price ('dex'), or the owner's price ('sepex') */
  usdPrice: number | null;
  /** the token's DEX price in USD, if it has one */
  dexPriceUsd: number | null;
  /** 'sepex' mode: the owner's start price in whole quote tokens */
  initialPrice: string | null;
  quote: string | null;
  /** BSC: buy / sell tax in bps (GoPlus) */
  taxBps?: { buy: number; sell: number } | null;
}

/** Below this the pool is called "low liquidity" (a warning only, never a blocker). */
export const LOW_LIQUIDITY_USD = 1000;

/* ------------------------------------------------------------------------------------------ */
/* default (network) implementation                                                           */
/* ------------------------------------------------------------------------------------------ */

let api: StonApiClient | null = null;
const ston = () => (api ??= new StonApiClient());

const isNotFound = (err: unknown) => {
  const e = err as { status?: number; statusCode?: number; response?: { status?: number }; message?: string };
  const s = e?.status ?? e?.statusCode ?? e?.response?.status;
  return s === 404 || s === 400 || /not.?found|404/i.test(String(e?.message || ''));
};

export const defaultCheckDeps: CheckDeps = {
  async stonAsset(address) {
    try {
      const a = await ston().getAsset(address);
      return {
        kind: a.kind,
        symbol: a.symbol,
        displayName: a.displayName,
        decimals: a.decimals,
        imageUrl: a.imageUrl,
        blacklisted: a.blacklisted,
        deprecated: a.deprecated,
        taxable: a.taxable,
        community: a.community,
        tags: (a.tags || []).map((t) => String(t)),
        dexPriceUsd: a.dexPriceUsd,
      };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  },
  async stonPool(address) {
    try {
      const p = await ston().getPool(address);
      return {
        address: p.address,
        token0Address: p.token0Address,
        token1Address: p.token1Address,
        lpTotalSupplyUsd: p.lpTotalSupplyUsd,
        deprecated: p.deprecated,
      };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  },
  async dexPairs(address) {
    const r = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(address)}`, {
      signal: AbortSignal.timeout(6000),
      headers: { accept: 'application/json' },
    });
    if (!r.ok) throw new Error(`dexscreener answered ${r.status}`);
    const d = (await r.json()) as { pairs?: DexPair[] | null };
    return d.pairs || [];
  },
  async tonJetton(address) {
    const key = process.env.TONCENTER_API_KEY;
    const r = await fetch(`https://toncenter.com/api/v3/jetton/masters?address=${encodeURIComponent(address)}&limit=1`, {
      signal: AbortSignal.timeout(6000),
      headers: { accept: 'application/json', ...(key ? { 'X-API-Key': key } : {}) },
    });
    if (!r.ok) throw new Error(`toncenter answered ${r.status}`);
    const d = (await r.json()) as {
      jetton_masters?: Array<{ mintable?: boolean; total_supply?: string; jetton_content?: Record<string, string> }>;
      metadata?: Record<string, { token_info?: Array<{ symbol?: string; name?: string; image?: string; extra?: { decimals?: string } }> }>;
    };
    const m = d.jetton_masters?.[0];
    if (!m) return null;
    const meta = Object.values(d.metadata || {})[0]?.token_info?.[0];
    const c = m.jetton_content || {};
    const decimals = Number(c.decimals ?? meta?.extra?.decimals ?? 9);
    return {
      symbol: String(c.symbol || meta?.symbol || ''),
      name: String(c.name || meta?.name || c.symbol || ''),
      decimals: Number.isInteger(decimals) && decimals >= 0 && decimals <= 30 ? decimals : 9,
      imageUrl: c.image || meta?.image,
      mintable: m.mintable !== false,
      totalSupply: m.total_supply,
    };
  },
  async bscToken(address) {
    try {
      const meta = await createBscClient().tokenMeta(address);
      return { symbol: meta.symbol, name: meta.symbol, decimals: meta.decimals };
    } catch {
      return null;
    }
  },
  async bscSecurity(address) {
    const r = await fetch(`https://api.gopluslabs.io/api/v1/token_security/56?contract_addresses=${encodeURIComponent(address)}`, {
      signal: AbortSignal.timeout(8000),
      headers: { accept: 'application/json' },
    });
    if (!r.ok) throw new Error(`GoPlus answered ${r.status}`);
    const d = (await r.json()) as { result?: Record<string, Record<string, string | undefined>> };
    const x = d.result?.[address.toLowerCase()];
    if (!x) return null;
    const yes = (k: string) => x[k] === '1';
    const tax = (k: string) => {
      const n = Number(x[k]);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    return {
      honeypot: yes('is_honeypot'),
      buyTax: tax('buy_tax'),
      sellTax: tax('sell_tax'),
      cannotSellAll: yes('cannot_sell_all'),
      mintable: yes('is_mintable'),
      blacklist: yes('is_blacklisted'),
      pausable: yes('transfer_pausable'),
      openSource: x.is_open_source !== '0',
      proxy: yes('is_proxy'),
      ownerChangeBalance: yes('owner_change_balance'),
      name: x.token_name,
    };
  },
};

/* ------------------------------------------------------------------------------------------ */
/* helpers                                                                                    */
/* ------------------------------------------------------------------------------------------ */

export function parseTonAddress(value: string): Address | null {
  try {
    return Address.parse(String(value || '').trim());
  } catch {
    return null;
  }
}

const sameAddress = (a: string | undefined | null, b: Address) => {
  const x = a ? parseTonAddress(a) : null;
  return !!x && x.equals(b);
};

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** Uppercase letters/digits only, 2-16 long; '' when the symbol cannot become an asset code. */
export function codeFromSymbol(symbol: string): string {
  const c = String(symbol || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16);
  return c.length >= 2 ? c : '';
}

/* ------------------------------------------------------------------------------------------ */
/* the check                                                                                  */
/* ------------------------------------------------------------------------------------------ */

/** Admin limits from project_listing_settings (defaults when the columns are missing). */
export async function loadCheckLimits(db: pg.Pool | pg.PoolClient): Promise<CheckLimits> {
  const r = await db
    .query<{ liq: string; dev: number; tax: number }>(
      'SELECT min_dex_liquidity_usd::text AS liq, max_price_deviation_bps AS dev, max_tax_bps AS tax FROM project_listing_settings WHERE id',
    )
    .catch(() => null);
  const x = r?.rows[0];
  return { minDexLiquidityUsd: Number(x?.liq ?? 100), maxPriceDeviationBps: x?.dev ?? 500, maxTaxBps: x?.tax ?? 500 };
}

export interface CheckInput {
  tokenAddress: string;
  poolAddress?: string | null;
  /** TON (default) or BSC */
  chain?: string | null;
  /** 'dex' (default): follow the DEX price; 'sepex': the owner sets the start price */
  mode?: string | null;
  /** 'sepex' mode: start price in whole quote tokens per whole token */
  initialPrice?: string | null;
  /** quote of the market (for the start price check): USDT or GRAM */
  quote?: string | null;
}

export interface CheckOptions {
  limits?: CheckLimits;
  /** USD price of a quote token (for the 'sepex' start price check) */
  quoteUsd?: (code: string) => Promise<number>;
}

const PRICE_RE = /^[0-9]+(\.[0-9]+)?$/;

export async function checkToken(
  input: CheckInput,
  db: pg.Pool | pg.PoolClient,
  deps: CheckDeps = defaultCheckDeps,
  opts: CheckOptions = {},
): Promise<CheckResult> {
  const chain: ListingChain = String(input.chain || 'TON').toUpperCase() === 'BSC' ? 'BSC' : 'TON';
  const mode: ListingMode = input.mode === 'sepex' ? 'sepex' : 'dex';
  const limits = opts.limits ?? (await loadCheckLimits(db));
  const quote = input.quote ? String(input.quote).trim().toUpperCase() : null;
  const initialPrice = input.initialPrice !== undefined && input.initialPrice !== null && String(input.initialPrice).trim()
    ? String(input.initialPrice).trim()
    : null;
  const base = {
    chain,
    mode,
    minDexLiquidityUsd: limits.minDexLiquidityUsd,
    quote,
    initialPrice,
  };
  const empty = (b: BlockerCode): CheckResult => ({
    ...base, ok: false, suggestedMode: 'sepex', blockers: [b], warnings: [], token: null, pool: null, pools: [], usdPrice: null, dexPriceUsd: null,
  });

  const blockers: BlockerCode[] = [];
  const warnings: WarningCode[] = [];
  let token: NonNullable<CheckResult['token']>;
  let pools: PoolSummary[] = [];
  let pairs: DexPair[] = [];
  let pool: PoolSummary | null = null;
  let dexPriceUsd: number | null = null;
  let taxBps: CheckResult['taxBps'] = null;
  let tags = new Set<string>();

  if (chain === 'TON') {
    const addr = parseTonAddress(input.tokenAddress);
    if (!addr) return empty('invalid_address');
    const raw = addr.toRawString();
    const friendly = addr.toString({ bounceable: true, urlSafe: true });
    let asset: StonAssetInfo | null;
    let jetton: TonJettonInfo | null = null;
    try {
      [asset, pairs, jetton] = await Promise.all([
        deps.stonAsset(friendly),
        deps.dexPairs(friendly).catch(() => [] as DexPair[]),
        deps.tonJetton ? deps.tonJetton(friendly).catch(() => null) : Promise.resolve(null),
      ]);
    } catch {
      return empty('lookup_failed');
    }
    if (!asset && !jetton) return empty('unknown_token');
    if (asset) {
      if (asset.kind !== 'Jetton') blockers.push('not_jetton');
      tags = new Set(asset.tags);
      if (asset.blacklisted || tags.has('asset:blacklisted')) blockers.push('blacklisted');
      if (tags.has('asset:fake')) blockers.push('fake');
      if (tags.has('asset:honeypot')) blockers.push('honeypot');
      if (asset.deprecated || tags.has('asset:deprecated')) blockers.push('deprecated');
      if (asset.taxable || tags.has('asset:taxable')) warnings.push('taxable');
      if (tags.has('asset:suspicious')) warnings.push('suspicious');
      if (asset.community) warnings.push('community');
    }
    if (jetton?.mintable) warnings.push('mintable');
    token = {
      address: friendly,
      raw,
      symbol: String(asset?.symbol || jetton?.symbol || '').slice(0, 32),
      name: String(asset?.displayName || jetton?.name || asset?.symbol || jetton?.symbol || '').slice(0, 64),
      decimals: asset?.decimals ?? jetton!.decimals,
      imageUrl: asset?.imageUrl || jetton?.imageUrl || null,
    };

    // DEX pools of this token on TON (DexScreener lists them with their liquidity), STON.fi first
    pools = pairs
      .filter((p) => p.chainId === 'ton' && p.pairAddress)
      .filter((p) => sameAddress(p.baseToken?.address, addr) || sameAddress(p.quoteToken?.address, addr))
      .map((p) => ({
        address: p.pairAddress!,
        dex: p.dexId || 'stonfi',
        quoteSymbol: (sameAddress(p.baseToken?.address, addr) ? p.quoteToken?.symbol : p.baseToken?.symbol) || null,
        liquidityUsd: typeof p.liquidity?.usd === 'number' ? p.liquidity.usd : null,
      }))
      .sort((x, y) => (y.liquidityUsd ?? 0) - (x.liquidityUsd ?? 0));

    if (input.poolAddress && String(input.poolAddress).trim()) {
      const pa = parseTonAddress(String(input.poolAddress));
      let info: StonPoolInfo | null = null;
      if (pa) {
        try {
          info = await deps.stonPool(pa.toString({ bounceable: true, urlSafe: true }));
        } catch {
          return empty('lookup_failed');
        }
      }
      const known = pa ? pools.find((p) => sameAddress(p.address, pa)) : undefined;
      if (info && (sameAddress(info.token0Address, addr) || sameAddress(info.token1Address, addr))) {
        pool = known ?? {
          address: pa!.toString({ bounceable: true, urlSafe: true }),
          dex: 'stonfi',
          quoteSymbol: null,
          liquidityUsd: num(info.lpTotalSupplyUsd),
        };
        if (info.deprecated) blockers.push('deprecated');
      } else if (known) {
        pool = known; // a pool on another TON DEX (e.g. DeDust)
      } else {
        blockers.push('pool_mismatch');
      }
    } else if (pools.length) {
      pool = pools[0];
    }
    const priceFromPair = pairs.find((p) => p.chainId === 'ton' && sameAddress(p.baseToken?.address, addr) && num(p.priceUsd));
    dexPriceUsd = num(asset?.dexPriceUsd) ?? num(priceFromPair?.priceUsd);

    const listed = await db.query<{ contract_address: string | null }>(
      `SELECT contract_address FROM assets WHERE chain = 'TON' AND delisted_at IS NULL AND contract_address IS NOT NULL`,
    );
    if (listed.rows.some((r) => sameAddress(r.contract_address, addr))) blockers.push('already_listed');
  } else {
    const addr = normalizeEvmAddress(input.tokenAddress);
    if (!addr) return empty('invalid_address');
    let meta: BscTokenInfo | null = null;
    let sec: BscSecurity | null = null;
    try {
      [meta, pairs, sec] = await Promise.all([
        deps.bscToken ? deps.bscToken(addr) : Promise.resolve(null),
        deps.dexPairs(addr).catch(() => [] as DexPair[]),
        deps.bscSecurity ? deps.bscSecurity(addr).catch(() => null) : Promise.resolve(null),
      ]);
    } catch {
      return empty('lookup_failed');
    }
    if (!meta) return empty('unknown_token');
    if (!sec) warnings.push('security_unavailable');
    else {
      if (sec.honeypot) blockers.push('honeypot');
      if (sec.cannotSellAll) blockers.push('cannot_sell');
      taxBps = { buy: Math.round(sec.buyTax * 10000), sell: Math.round(sec.sellTax * 10000) };
      if (taxBps.buy > limits.maxTaxBps || taxBps.sell > limits.maxTaxBps) blockers.push('high_tax');
      else if (taxBps.buy > 0 || taxBps.sell > 0) warnings.push('taxable');
      if (sec.mintable) warnings.push('mintable');
      if (sec.blacklist) warnings.push('blacklist_function');
      if (sec.pausable) warnings.push('pausable');
      if (!sec.openSource) warnings.push('not_open_source');
      if (sec.proxy) warnings.push('proxy_contract');
      if (sec.ownerChangeBalance) warnings.push('owner_can_change_balance');
    }
    token = {
      address: addr,
      raw: addr,
      symbol: String(meta.symbol || '').slice(0, 32),
      name: String(sec?.name || meta.name || meta.symbol || '').slice(0, 64),
      decimals: meta.decimals,
      imageUrl: null,
    };
    const same = (x?: string) => !!x && x.toLowerCase() === addr;
    pools = pairs
      .filter((p) => p.chainId === 'bsc' && p.pairAddress && (same(p.baseToken?.address) || same(p.quoteToken?.address)))
      .map((p) => ({
        address: p.pairAddress!.toLowerCase(),
        dex: p.dexId || 'pancakeswap',
        quoteSymbol: (same(p.baseToken?.address) ? p.quoteToken?.symbol : p.baseToken?.symbol) || null,
        liquidityUsd: typeof p.liquidity?.usd === 'number' ? p.liquidity.usd : null,
      }))
      .sort((x, y) => (y.liquidityUsd ?? 0) - (x.liquidityUsd ?? 0));
    if (input.poolAddress && String(input.poolAddress).trim()) {
      const pa = normalizeEvmAddress(String(input.poolAddress));
      pool = pa ? (pools.find((p) => p.address === pa) ?? null) : null;
      if (!pool) blockers.push('pool_mismatch');
    } else if (pools.length) {
      pool = pools[0];
    }
    dexPriceUsd = num(pairs.find((p) => p.chainId === 'bsc' && same(p.baseToken?.address) && num(p.priceUsd))?.priceUsd);
    const listed = await db.query(
      `SELECT 1 FROM assets WHERE chain = 'BSC' AND delisted_at IS NULL AND lower(contract_address) = $1`,
      [addr],
    );
    if (listed.rowCount) blockers.push('already_listed');
  }

  // another token already uses this symbol as its code: the admin must give this one another code at approval
  const code = codeFromSymbol(token.symbol);
  if (code) {
    const taken = await db.query('SELECT 1 FROM assets WHERE code = $1 AND delisted_at IS NULL', [code]);
    if (taken.rowCount) warnings.push('symbol_taken');
  }
  const open = await db.query(`SELECT 1 FROM project_listings WHERE token_raw = $1 AND status IN ('pending', 'approved')`, [token.raw]);
  if (open.rowCount) blockers.push('already_applied');

  const liq = pool?.liquidityUsd ?? 0;
  const enough = !!pool && liq > 0 && liq >= limits.minDexLiquidityUsd && !tags.has('asset:liquidity:no');
  const suggestedMode: ListingMode = enough && dexPriceUsd ? 'dex' : 'sepex';
  if (pool) {
    if (!(liq > 0) || tags.has('asset:liquidity:no')) warnings.push('no_liquidity');
    else if (liq < LOW_LIQUIDITY_USD) warnings.push('low_liquidity');
  }

  let usdPrice: number | null = dexPriceUsd;
  if (mode === 'dex') {
    if (!pool && !blockers.includes('pool_mismatch')) blockers.push('no_pool');
    else if (pool && !enough) blockers.push('low_dex_liquidity');
  } else {
    // the owner's start price, in quote tokens
    if (!initialPrice || !PRICE_RE.test(initialPrice) || !(Number(initialPrice) > 0) || initialPrice.length > 40) {
      blockers.push('no_initial_price');
      usdPrice = null;
    } else {
      const qUsd = quote ? await (opts.quoteUsd ? opts.quoteUsd(quote) : Promise.resolve(quote === 'USDT' ? 1 : NaN)).catch(() => NaN) : NaN;
      const ownUsd = Number.isFinite(qUsd) && qUsd > 0 ? Number(initialPrice) * qUsd : null;
      usdPrice = ownUsd;
      // a token that already trades on a DEX: the start price stays near the DEX price (else it is free money for arbitrage)
      if (ownUsd && dexPriceUsd && liq > 0) {
        const gap = Math.abs(ownUsd - dexPriceUsd) / dexPriceUsd;
        if (gap * 10000 > limits.maxPriceDeviationBps) blockers.push('price_far_from_dex');
      }
    }
  }

  return {
    ...base,
    ok: blockers.length === 0,
    suggestedMode,
    blockers: [...new Set(blockers)],
    warnings: [...new Set(warnings)],
    token,
    pool,
    pools,
    usdPrice,
    dexPriceUsd,
    taxBps,
  };
}
