/**
 * Automatic checks for a token project that applies to be listed.
 *
 * Blockers stop the application; warnings are shown to the admin and to users but do not stop it.
 * There is deliberately NO minimum liquidity and NO LP-lock requirement: the project decides how much
 * liquidity its STON.fi pool holds. We only refuse what STON.fi itself flags as dangerous, tokens without
 * a STON.fi pool (no live price), and tokens that are already listed or already applied for.
 */
import { Address } from '@ton/core';
import { StonApiClient } from '@ston-fi/api';
import type pg from 'pg';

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
  | 'lookup_failed';

export type WarningCode = 'taxable' | 'suspicious' | 'low_liquidity' | 'no_liquidity' | 'community';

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
}

export interface PoolSummary {
  address: string;
  dex: string;
  quoteSymbol: string | null;
  liquidityUsd: number | null;
}

export interface CheckResult {
  ok: boolean;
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
  usdPrice: number | null;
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

export async function checkToken(
  input: { tokenAddress: string; poolAddress?: string | null },
  db: pg.Pool | pg.PoolClient,
  deps: CheckDeps = defaultCheckDeps,
): Promise<CheckResult> {
  const blockers: BlockerCode[] = [];
  const warnings: WarningCode[] = [];
  const empty = (b: BlockerCode): CheckResult => ({ ok: false, blockers: [b], warnings: [], token: null, pool: null, pools: [], usdPrice: null });

  const addr = parseTonAddress(input.tokenAddress);
  if (!addr) return empty('invalid_address');
  const raw = addr.toRawString();
  const friendly = addr.toString({ bounceable: true, urlSafe: true });

  let asset: StonAssetInfo | null;
  let pairs: DexPair[] = [];
  try {
    [asset, pairs] = await Promise.all([deps.stonAsset(friendly), deps.dexPairs(friendly).catch(() => [] as DexPair[])]);
  } catch {
    return empty('lookup_failed');
  }
  if (!asset) return empty('unknown_token');

  if (asset.kind !== 'Jetton') blockers.push('not_jetton');
  const tags = new Set(asset.tags);
  if (asset.blacklisted || tags.has('asset:blacklisted')) blockers.push('blacklisted');
  if (tags.has('asset:fake')) blockers.push('fake');
  if (tags.has('asset:honeypot')) blockers.push('honeypot');
  if (asset.deprecated || tags.has('asset:deprecated')) blockers.push('deprecated');
  if (asset.taxable || tags.has('asset:taxable')) warnings.push('taxable');
  if (tags.has('asset:suspicious')) warnings.push('suspicious');
  if (asset.community) warnings.push('community');

  // STON.fi pools of this token (DexScreener lists them with their liquidity)
  const pools: PoolSummary[] = pairs
    .filter((p) => p.chainId === 'ton' && /ston/i.test(p.dexId || '') && p.pairAddress)
    .filter((p) => sameAddress(p.baseToken?.address, addr) || sameAddress(p.quoteToken?.address, addr))
    .map((p) => ({
      address: p.pairAddress!,
      dex: p.dexId || 'stonfi',
      quoteSymbol: (sameAddress(p.baseToken?.address, addr) ? p.quoteToken?.symbol : p.baseToken?.symbol) || null,
      liquidityUsd: typeof p.liquidity?.usd === 'number' ? p.liquidity.usd : null,
    }))
    .sort((x, y) => (y.liquidityUsd ?? 0) - (x.liquidityUsd ?? 0));

  let pool: PoolSummary | null = null;
  if (input.poolAddress && String(input.poolAddress).trim()) {
    const pa = parseTonAddress(String(input.poolAddress));
    let info: StonPoolInfo | null = null;
    if (pa) {
      try {
        info = await deps.stonPool(pa.toString({ bounceable: true, urlSafe: true }));
      } catch {
        return { ...empty('lookup_failed'), token: null };
      }
    }
    if (!pa || !info || !(sameAddress(info.token0Address, addr) || sameAddress(info.token1Address, addr))) {
      blockers.push('pool_mismatch');
    } else {
      const known = pools.find((p) => sameAddress(p.address, pa));
      pool = known ?? {
        address: pa.toString({ bounceable: true, urlSafe: true }),
        dex: 'stonfi',
        quoteSymbol: null,
        liquidityUsd: num(info.lpTotalSupplyUsd),
      };
      if (info.deprecated) blockers.push('deprecated');
    }
  } else if (pools.length) {
    pool = pools[0];
  } else {
    blockers.push('no_pool');
  }

  if (pool) {
    if (pool.liquidityUsd === null || pool.liquidityUsd <= 0 || tags.has('asset:liquidity:no')) warnings.push('no_liquidity');
    else if (pool.liquidityUsd < LOW_LIQUIDITY_USD) warnings.push('low_liquidity');
  }

  // already listed on the exchange, or already applied for
  const listed = await db.query<{ contract_address: string | null }>(
    `SELECT contract_address FROM assets WHERE chain = 'TON' AND delisted_at IS NULL AND contract_address IS NOT NULL`,
  );
  if (listed.rows.some((r) => sameAddress(r.contract_address, addr))) blockers.push('already_listed');
  const open = await db.query(`SELECT 1 FROM project_listings WHERE token_raw = $1 AND status IN ('pending', 'approved')`, [raw]);
  if (open.rowCount) blockers.push('already_applied');

  const priceFromPair = pairs.find((p) => p.chainId === 'ton' && sameAddress(p.baseToken?.address, addr) && num(p.priceUsd));
  const usdPrice = num(asset.dexPriceUsd) ?? num(priceFromPair?.priceUsd);

  return {
    ok: blockers.length === 0,
    blockers: [...new Set(blockers)],
    warnings: [...new Set(warnings)],
    token: {
      address: friendly,
      raw,
      symbol: String(asset.symbol || '').slice(0, 32),
      name: String(asset.displayName || asset.symbol || '').slice(0, 64),
      decimals: asset.decimals,
      imageUrl: asset.imageUrl || null,
    },
    pool,
    pools,
    usdPrice,
  };
}
