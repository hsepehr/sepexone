/**
 * Public market overview of every listed project for the Pools page: price, 24 h change and volume,
 * supply and market cap, and what the project holds on the exchange (amount + USD value per asset).
 * Prices and supply come from outside sources and are cached; a missing source only blanks its own field.
 */
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { getTickers } from '../spot/engine.ts';
import { botBalances } from '../spot/marketMaker.ts';
import { ownPoolPrice } from '../spot/amm.ts';
import { assetUsdPrice, stats24h, type OracleAsset } from '../spot/oracle.ts';
import { toWhole } from './listings.ts';

export interface ProjectOverview {
  listingId: string;
  priceUsd: number | null;
  change24h: number | null;
  volume24hUsd: number | null;
  totalSupply: number | null;
  marketCapUsd: number | null;
  /** what the project's account holds on the exchange, primary market's assets first */
  reserve: { asset: string; amount: string; usd: number | null }[];
  reserveUsd: number | null;
}

export interface OverviewDeps {
  usd: (a: OracleAsset) => Promise<number | null>;
  supply: (tokenAddress: string, decimals: number) => Promise<number | null>;
  change: (market: string) => Promise<number | null>;
}

const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T | null> =>
  Promise.race([p.catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), ms))]);

const STABLES = new Set(['USDT', 'USDC']);

const supplyCache = new Map<string, { at: number; value: number | null }>();
async function jettonSupply(tokenAddress: string, decimals: number): Promise<number | null> {
  const hit = supplyCache.get(tokenAddress);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.value;
  const key = (process.env.TONCENTER_API_KEY || '').trim();
  const r = await fetch(`https://toncenter.com/api/v3/jetton/masters?address=${encodeURIComponent(tokenAddress)}&limit=1`, {
    headers: key ? { 'X-API-Key': key } : {},
    signal: AbortSignal.timeout(6000),
  });
  if (!r.ok) throw new Error(`supply ${r.status}`);
  const d = (await r.json()) as { jetton_masters?: Array<{ total_supply?: string }> };
  const raw = d.jetton_masters?.[0]?.total_supply;
  const value = raw && /^\d+$/.test(raw) ? Number(toWhole(BigInt(raw), decimals)) : null;
  supplyCache.set(tokenAddress, { at: Date.now(), value });
  return value;
}

export const defaultOverviewDeps: OverviewDeps = {
  usd: async (a) => (STABLES.has(a.code) ? 1 : ((await assetUsdPrice(a)).usd || null)),
  supply: jettonSupply,
  change: async (market) => {
    const s = await stats24h(market);
    return s && s.open > 0 ? ((s.close - s.open) / s.open) * 100 : null;
  },
};

let cache: { at: number; rows: ProjectOverview[] } | null = null;
export const resetOverviewCache = () => {
  cache = null;
};

export async function listProjectOverviews(pool: pg.Pool = getPool(), deps: OverviewDeps = defaultOverviewDeps): Promise<ProjectOverview[]> {
  if (cache && Date.now() - cache.at < 30_000) return cache.rows;
  const listings = await pool.query<{ public_id: string; token_address: string; decimals: number; asset_code: string | null; market_symbol: string | null }>(
    `SELECT public_id, token_address, decimals, asset_code, market_symbol FROM project_listings WHERE status = 'approved' AND NOT hidden`,
  );
  const liq = await pool.query<{ listing_id: string; market: string; account_id: string; is_primary: boolean }>(
    `SELECT listing_id, market, account_id, is_primary FROM project_liquidity ORDER BY is_primary DESC, market`,
  );
  const assets = await pool.query<OracleAsset>('SELECT code, chain, decimals, contract_address FROM assets');
  const assetBy = new Map(assets.rows.map((a) => [a.code, a]));
  const tickers = await getTickers(pool).catch(() => []);
  const tickerBy = new Map(tickers.map((t) => [t.symbol, t]));

  const usdMemo = new Map<string, Promise<number | null>>();
  const usdOf = (code: string): Promise<number | null> => {
    let p = usdMemo.get(code);
    if (!p) {
      const a = assetBy.get(code);
      p = (a ? withTimeout(deps.usd(a), 6000) : Promise.resolve(null)).then(async (usd) => {
        if (usd !== null && usd > 0) return usd;
        // no outside price (a token without a DEX pool): its own pool's price on this exchange
        const own = await ownPoolPrice(pool, code).catch(() => null);
        if (!own || own.quote === code) return null;
        const q = await usdOf(own.quote);
        return q === null ? null : own.price * q;
      });
      usdMemo.set(code, p);
    }
    return p;
  };

  const rows = await Promise.all(
    listings.rows.map(async (l): Promise<ProjectOverview> => {
      const mine = liq.rows.filter((x) => x.listing_id === l.public_id);
      const markets = [...new Set([...(l.market_symbol ? [l.market_symbol] : []), ...mine.map((x) => x.market)])];
      const code = l.asset_code || l.market_symbol?.split('/')[0] || null;

      const [priceUsd, totalSupply, change24h] = await Promise.all([
        code ? usdOf(code) : Promise.resolve(null),
        withTimeout(deps.supply(l.token_address, l.decimals), 6000),
        l.market_symbol ? withTimeout(deps.change(l.market_symbol), 4000) : Promise.resolve(null),
      ]);

      // 24 h volume on this exchange, every market of the project, in USD
      let volume24hUsd: number | null = 0;
      for (const m of markets) {
        const t = tickerBy.get(m);
        const quote = m.split('/')[1];
        const raw = t?.volumeQuote24h && /^\d+$/.test(t.volumeQuote24h) ? BigInt(t.volumeQuote24h) : 0n;
        if (!raw) continue;
        const vq = Number(toWhole(raw, assetBy.get(quote)?.decimals ?? 9));
        const q = await usdOf(quote);
        if (q === null) {
          volume24hUsd = null;
          break;
        }
        volume24hUsd += vq * q;
      }

      // what the project's account holds (one account per project, shared by its markets)
      const reserve: ProjectOverview['reserve'] = [];
      const accountIds = [...new Set(mine.map((x) => x.account_id))];
      const held = new Map<string, bigint>();
      for (const id of accountIds) {
        for (const [asset, b] of await botBalances(pool, id)) held.set(asset, (held.get(asset) || 0n) + b.available + b.locked);
      }
      const order = [...new Set([code, ...markets.map((m) => m.split('/')[1]), ...held.keys()].filter(Boolean) as string[])];
      for (const asset of order) {
        const units = held.get(asset);
        if (!units || units <= 0n) continue;
        const amount = toWhole(units, assetBy.get(asset)?.decimals ?? 9);
        const px = await usdOf(asset);
        reserve.push({ asset, amount, usd: px === null ? null : Number(amount) * px });
      }
      const reserveUsd = reserve.length && reserve.every((r) => r.usd !== null) ? reserve.reduce((s, r) => s + (r.usd || 0), 0) : null;

      return {
        listingId: l.public_id,
        priceUsd,
        change24h,
        volume24hUsd,
        totalSupply,
        marketCapUsd: priceUsd !== null && totalSupply !== null ? priceUsd * totalSupply : null,
        reserve,
        reserveUsd,
      };
    }),
  );
  cache = { at: Date.now(), rows };
  return rows;
}
