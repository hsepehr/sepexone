/**
 * TON tokens: the jettons an admin chose, with their market and what the chain says about them.
 *
 * Where it comes from, all without a paid plan:
 *   market   DexScreener: price, changes, volume, liquidity, pools. One request answers for 30 tokens. Its dollar price stands
 *            still since the last trade, so for pools against GRAM it is worked out from GRAM's price now (Binance), as in the chart.
 *   facts    Toncenter: supply, can the admin still mint, the biggest holders, who holds the liquidity (LP) tokens.
 *            TonAPI: how many holders, and if it is on the verified list. GeckoTerminal counts holders when TonAPI can't.
 *            STON.fi: picture, and warning tags (fake, honeypot, blacklisted, tax).
 *   GRAM     the coin of the network has no contract, owner or list of holders, so it has no facts and no risk. Its price is
 *            Binance's; its market cap, supply, liquidity and pools on TON are GeckoTerminal's.
 *   trades   Toncenter: the swaps of the main pool as the chain has them, for every exchange and however old. GeckoTerminal was
 *            used before; its free API answers with an empty list for small pools.
 *   small    DexScreener forgets a pool after a day without trades. STON.fi still knows it, so the price comes from its reserves.
 * The chart is read by the visitor's browser (src/components/spot/chartData.ts), not here.
 *
 * Everybody gets the same answer from memory, so more visitors do not mean more requests: the market is asked at most once a
 * minute and facts every FACTS_MS. The list itself is read from the database once and again after an admin changes it.
 *
 * The risk is worked out by `riskOf` alone and shown in the admin panel; visitors see the plain facts. An admin cannot soften it
 * for one token, ours included. The one exception is a token whose value comes from a known issuer, see ISSUED.
 */
import { Address } from '@ton/core';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';

const MARKET_MS = 60_000;
/** A market that could not be read again is still shown this long, then it is left empty. */
const MARKET_KEEP_MS = 30 * 60_000;
export const FACTS_MS = 6 * 60 * 60_000;
/** After a failed check, wait this long before asking again. */
const RETRY_MS = 2 * 60_000;
const ROWS_MS = 60 * 60_000;
const MAX_TOKENS = 200;
const DEX_BATCH = 30;
const GRAM = 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c';

type Db = pg.Pool | pg.PoolClient;

export class TokenError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type HolderKind = 'pool' | 'burned' | 'contract' | 'wallet';
export interface Facts {
  /** whole tokens */
  totalSupply: number;
  mintable: boolean;
  admin: string | null;
  /** share of the supply in the admin's wallet, when it is among the biggest holders */
  adminPct: number | null;
  holders: number | null;
  verified: boolean | null;
  top: Array<{ address: string; name: string | null; pct: number; kind: HolderKind }>;
  /** share of the ten biggest holders, pools and burned tokens left out */
  top10Pct: number;
  /** who holds the liquidity of the main pool, in percent. null = could not be read */
  lp: { wallets: number; contracts: number; burned: number } | null;
  tags: string[];
  /* not in facts that were kept before 2027-01-02 */
  codeHash?: string | null;
  /** where the name and picture are kept: null = on the chain itself */
  metadataUrl?: string | null;
  /** the wallet that put the contract on the chain */
  creator?: string | null;
  /** when the main pool was made */
  poolSince?: string | null;
}
export interface Pool {
  address: string;
  dex: string;
  quote: string;
  priceUsd: number | null;
  volume24h: number | null;
  liquidityUsd: number | null;
}
export interface Market extends Pool {
  /** only for GRAM; a jetton's supply is in its facts */
  supply?: number | null;
  priceGram: number | null;
  change: { m5: number | null; h1: number | null; h6: number | null; h24: number | null };
  marketCap: number | null;
  fdv: number | null;
  buys24h: number | null;
  sells24h: number | null;
  createdAt: string | null;
}

export interface Trade {
  id: string;
  buy: boolean;
  amount: number;
  /** null when what it was traded for has no known dollar price */
  price: number | null;
  usd: number | null;
  at: string;
  tx: string;
}

export type RiskCode = 'blacklisted' | 'fake' | 'honeypot' | 'suspicious' | 'taxable' | 'mintable' | 'top10' | 'liquidity' | 'no_market' | 'lp_wallets' | 'new';
export interface Risk {
  /** unknown: the chain has not been checked yet */
  level: 'low' | 'medium' | 'high' | 'unknown';
  flags: Array<{ code: RiskCode; serious: boolean; value?: number }>;
  /** the known company behind this token, whose powers were not counted as warnings */
  issuer?: string;
}

interface Row {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  imageUrl: string;
  aboutFa: string;
  aboutEn: string;
  website: string;
  telegram: string;
  twitter: string;
  visible: boolean;
  facts: Facts | null;
  factsAt: Date | null;
  spotMarket: string | null;
  /** one number a day, the oldest first */
  history: Array<{ day: string; holders: number }>;
}

/* ------------------------------------------------------------------ */
/* outside sources                                                      */
/* ------------------------------------------------------------------ */

export interface TokenDeps {
  /** the JSON at an address; throws when it does not answer with one. 404 gives null. */
  json(url: string): Promise<unknown>;
  now(): number;
}

const keyFor = (host: string): Record<string, string> => {
  const toncenter = (process.env.TONCENTER_API_KEY || '').trim();
  const tonapi = (process.env.TONAPI_KEY || '').trim();
  if (host === 'toncenter.com' && toncenter) return { 'X-API-Key': toncenter };
  if (host === 'tonapi.io' && tonapi) return { Authorization: `Bearer ${tonapi}` };
  return {};
};
/** Toncenter answers one request a second without a key. */
let toncenterNext = 0;
export const defaultTokenDeps: TokenDeps = {
  now: Date.now,
  async json(url) {
    const { hostname } = new URL(url);
    if (hostname === 'toncenter.com' && !process.env.TONCENTER_API_KEY) {
      const at = Math.max(Date.now(), toncenterNext);
      toncenterNext = at + 1100;
      await new Promise((r) => setTimeout(r, at - Date.now()));
    }
    const r = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { accept: 'application/json', ...keyFor(hostname) } });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`${hostname} answered ${r.status}`);
    return r.json();
  },
};

const num = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() === '' ? NaN : Number(v ?? NaN);
  return Number.isFinite(n) ? n : null;
};
const friendly = (a: unknown): string | null => {
  try {
    return Address.parse(String(a)).toString({ bounceable: true, urlSafe: true });
  } catch {
    return null;
  }
};
/** The way wallets show a person's address (UQ…). */
const walletForm = (a: string) => Address.parse(a).toString({ bounceable: false, urlSafe: true });

interface DexPair {
  chainId?: string;
  dexId?: string;
  pairAddress?: string;
  baseToken?: { address?: string };
  quoteToken?: { address?: string; symbol?: string };
  priceNative?: string;
  priceUsd?: string;
  txns?: Record<string, { buys?: number; sells?: number }>;
  volume?: Record<string, number>;
  priceChange?: Record<string, number>;
  liquidity?: { usd?: number };
  fdv?: number;
  marketCap?: number;
  pairCreatedAt?: number;
}

const toPool = (p: DexPair): Pool => ({
  address: friendly(p.pairAddress) ?? String(p.pairAddress),
  dex: String(p.dexId ?? ''),
  quote: String(p.quoteToken?.symbol ?? ''),
  priceUsd: num(p.priceUsd),
  volume24h: num(p.volume?.h24) ?? 0,
  liquidityUsd: num(p.liquidity?.usd) ?? 0,
});
function toMarket(p: DexPair, gramUsd: number | null): Market {
  // DexScreener leaves a change out when it does not know it. With no trades in that time the price did not move.
  const change = (k: string) => num(p.priceChange?.[k]) ?? ((p.txns?.[k]?.buys ?? 0) + (p.txns?.[k]?.sells ?? 0) === 0 ? 0 : null);
  const pool = toPool(p);
  const priceGram = friendly(p.quoteToken?.address) === GRAM ? num(p.priceNative) : null;
  const k = priceGram && gramUsd && pool.priceUsd ? (priceGram * gramUsd) / pool.priceUsd : 1;
  const today = (n: number | null) => n === null ? null : n * k;
  return {
    ...pool,
    priceUsd: today(pool.priceUsd),
    liquidityUsd: today(pool.liquidityUsd),
    priceGram,
    change: { m5: change('m5'), h1: change('h1'), h6: change('h6'), h24: change('h24') },
    // of a token that lives on other networks too (USD₮), only what is on TON: never more than the price times the supply here
    marketCap: today(p.fdv && p.marketCap ? Math.min(p.marketCap, p.fdv) : num(p.marketCap)),
    fdv: today(num(p.fdv)),
    buys24h: p.txns?.h24?.buys ?? 0,
    sells24h: p.txns?.h24?.sells ?? 0,
    createdAt: p.pairCreatedAt ? new Date(p.pairCreatedAt).toISOString() : null,
  };
}

const BINANCE = 'https://data-api.binance.vision/api/v3/ticker';
const GECKO_GRAM = `https://api.geckoterminal.com/api/v2/networks/ton/tokens/${GRAM}`;
/** GRAM's own market. What GeckoTerminal did not answer now stays as in `old`. Throws when nobody knows the price. */
async function gramMarket(deps: TokenDeps, old: Market | null | undefined): Promise<Market> {
  const soft = (url: string) => deps.json(url).catch((e: Error) => (console.warn(`[tokens] GRAM: ${e.message}`), null));
  const [day, h6, h1, m5, gecko] = (await Promise.all([
    soft(`${BINANCE}/24hr?symbol=GRAMUSDT`),
    ...['6h', '1h', '5m'].map((w) => soft(`${BINANCE}?symbol=GRAMUSDT&windowSize=${w}`)),
    soft(GECKO_GRAM),
  ])) as Array<{ lastPrice?: string; priceChangePercent?: string; data?: unknown } | null>;
  const g = gecko?.data as { attributes?: Record<string, unknown> & { volume_usd?: { h24?: string } }; relationships?: { top_pools?: { data?: Array<{ id?: string }> } } } | undefined;
  const a = g?.attributes;
  const priceUsd = num(day?.lastPrice) || num(a?.price_usd);
  if (!priceUsd) throw new Error('no price for GRAM');
  return {
    address: g?.relationships?.top_pools?.data?.[0]?.id?.replace(/^ton_/, '') ?? old?.address ?? '',
    dex: '', quote: 'USD', priceUsd, priceGram: null,
    volume24h: num(a?.volume_usd?.h24) ?? old?.volume24h ?? null,
    liquidityUsd: num(a?.total_reserve_in_usd) ?? old?.liquidityUsd ?? null,
    marketCap: num(a?.market_cap_usd) ?? old?.marketCap ?? null,
    fdv: num(a?.fdv_usd) ?? old?.fdv ?? null,
    supply: num(a?.normalized_total_supply) ?? old?.supply ?? null,
    change: { m5: num(m5?.priceChangePercent), h1: num(h1?.priceChangePercent), h6: num(h6?.priceChangePercent), h24: num(day?.priceChangePercent) },
    buys24h: null, sells24h: null, createdAt: null,
  };
}
/** The deepest pools with GRAM on either side; `quote` is the other token. */
function gramPools(d: unknown): Pool[] {
  const all = (d as { data?: Array<{ attributes?: Record<string, unknown> & { volume_usd?: { h24?: string } }; relationships?: Record<string, { data?: { id?: string } }> }> } | null)?.data ?? [];
  return all.flatMap(({ attributes: a, relationships: r }) => {
    // "USD₮ / TON 0.1%"
    const names = String(a?.name ?? '').replace(/ [\d.]+%$/, '').split(' / ');
    if (!a?.address || names.length !== 2) return [];
    const first = r?.base_token?.data?.id === `ton_${GRAM}`;
    return [{
      address: String(a.address), dex: String(r?.dex?.data?.id ?? '').replace(/-v2$/, ''), quote: names[first ? 1 : 0],
      priceUsd: num(first ? a.base_token_price_usd : a.quote_token_price_usd), volume24h: num(a.volume_usd?.h24), liquidityUsd: num(a.reserve_in_usd),
    }];
  }).sort((x, y) => (y.liquidityUsd ?? 0) - (x.liquidityUsd ?? 0)).slice(0, 10);
}
/** The pools where this token is the one being priced, the deepest first. */
const pairsOf = (all: unknown, address: string): DexPair[] =>
  (Array.isArray(all) ? (all as DexPair[]) : [])
    .filter((p) => p.chainId === 'ton' && p.pairAddress && friendly(p.baseToken?.address) === address)
    .sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));

interface StonPool {
  address?: string;
  reserve0?: string;
  reserve1?: string;
  token0_address?: string;
  lp_total_supply_usd?: string;
  volume_24h_usd?: string;
  deprecated?: boolean;
  tags?: string[];
}
/** The market of a token that DexScreener does not list, from its deepest plain STON.fi pool against GRAM. null = it has none. */
async function quietMarket(r: { address: string; decimals: number; facts: Facts | null }, gramUsd: number | null, deps: TokenDeps): Promise<Market | null> {
  const d = (await deps.json(`https://api.ston.fi/v1/pools/by_market/${GRAM}/${r.address}`)) as { pool_list?: StonPool[] } | null;
  const usd = (p: StonPool) => num(p.lp_total_supply_usd) ?? 0;
  const p = (d?.pool_list ?? []).filter((x) => x.address && !x.deprecated && x.tags?.includes('pool:type:constant_product')).sort((a, b) => usd(b) - usd(a))[0];
  if (!p) return null;
  const [gram, token] = friendly(p.token0_address) === GRAM ? [p.reserve0, p.reserve1] : [p.reserve1, p.reserve0];
  const priceGram = Number(gram) / 1e9 / (Number(token) / 10 ** r.decimals);
  if (!Number.isFinite(priceGram) || priceGram <= 0) return null;
  const priceUsd = gramUsd && priceGram * gramUsd;
  const volume24h = num(p.volume_24h_usd) ?? 0;
  const still = volume24h === 0 ? 0 : null;
  const cap = priceUsd && r.facts ? priceUsd * r.facts.totalSupply : null;
  return {
    address: friendly(p.address) ?? p.address!, dex: 'stonfi', quote: 'GRAM', priceUsd, priceGram, volume24h, liquidityUsd: usd(p),
    change: { m5: still, h1: still, h6: still, h24: still }, marketCap: cap, fdv: cap, buys24h: still, sells24h: still, createdAt: null,
  };
}

interface Swap {
  success?: boolean;
  start_utime?: number;
  action_id?: string;
  transactions?: string[];
  details?: {
    asset_in?: string | null;
    asset_out?: string | null;
    dex_incoming_transfer?: { amount?: string };
    dex_outgoing_transfer?: { amount?: string };
    /** the steps of a swap through several pools */
    peer_swaps?: Array<{ asset_in?: string | null; amount_in?: string; asset_out?: string | null; amount_out?: string }>;
  };
}
/** Coins with a known dollar price, and their decimals. */
const PRICED: Record<string, number> = { [GRAM]: 9, EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs: 6 };
/** STON.fi's wrapped GRAM (pTON 1 and 2). */
const WRAPPED = new Set(['EQCM3B12QK1e4yZSf8GtBRT0aLMNyEsBc_DhVfRRtOEffLez', 'EQBnGWMCf3-FZZq1W4IWcWiGAc3PHuZ0_H-7sad2oY00o83S']);
/** The swaps of a pool as trades of one token, the newest first. */
export function tradesOf(d: unknown, token: string, decimals: number, gramAt: (sec: number) => number | null): Trade[] {
  const coin = (a: string | null | undefined) => {
    const at = a ? friendly(a) : GRAM;
    return at && WRAPPED.has(at) ? GRAM : at;
  };
  return ((d as { actions?: Swap[] } | null)?.actions ?? []).flatMap((s) => {
    const x = s.details;
    if (!s.success || !x || !s.start_utime) return [];
    const steps = x.peer_swaps?.length ? x.peer_swaps : [{ asset_in: x.asset_in, amount_in: x.dex_incoming_transfer?.amount, asset_out: x.asset_out, amount_out: x.dex_outgoing_transfer?.amount }];
    const step = steps.find((p) => coin(p.asset_in) === token || coin(p.asset_out) === token);
    if (!step) return [];
    const buy = coin(step.asset_out) === token;
    const other = coin(buy ? step.asset_in : step.asset_out) ?? '';
    const amount = Number(buy ? step.amount_out : step.amount_in) / 10 ** decimals;
    const paid = Number(buy ? step.amount_in : step.amount_out) / 10 ** (PRICED[other] ?? 0);
    if (!(amount > 0) || !(paid > 0)) return [];
    const rate = other === GRAM ? gramAt(s.start_utime) : other in PRICED ? 1 : null;
    const usd = rate && paid * rate;
    return [{ id: String(s.action_id), buy, amount, usd, price: usd && usd / amount, at: new Date(s.start_utime * 1000).toISOString(), tx: Buffer.from(s.transactions?.[0] ?? '', 'base64').toString('hex') }];
  });
}

/* ------------------------------------------------------------------ */
/* facts from the chain                                                 */
/* ------------------------------------------------------------------ */

interface JettonWallets {
  jetton_wallets?: Array<{ owner?: string; balance?: string }>;
  address_book?: Record<string, { interfaces?: string[] | null; domain?: string | null }>;
}
interface JettonMasters {
  jetton_masters?: Array<{ address?: string; total_supply?: string; mintable?: boolean; admin_address?: string | null; code_hash?: string; jetton_content?: Record<string, string> }>;
  metadata?: Record<string, { token_info?: Array<{ symbol?: string; name?: string; image?: string; description?: string; extra?: { decimals?: string } }> }>;
}

const TC = 'https://toncenter.com/api/v3/jetton';
/** Addresses nobody has a key for. */
const BURNED = new Set(['0'.repeat(64), 'f'.repeat(64), `${'0'.repeat(60)}dead`]);

function kindOf(owner: string, interfaces: string[]): HolderKind {
  if (BURNED.has(owner.split(':')[1]?.toLowerCase() ?? '')) return 'burned';
  if (interfaces.some((i) => /router|vault|pool/.test(i))) return 'pool';
  // an address with no contract on it yet is a wallet that never sent anything
  return !interfaces.length || interfaces.some((i) => i.startsWith('wallet')) ? 'wallet' : 'contract';
}
/** Percent with two decimals, from big whole numbers. */
const pctOf = (part: bigint, whole: bigint) => (whole > 0n ? Number((part * 1_000_000n) / whole) / 10_000 : 0);

async function holdersOf(jetton: string, limit: number, deps: TokenDeps) {
  const d = (await deps.json(`${TC}/wallets?jetton_address=${jetton}&exclude_zero_balance=true&limit=${limit}&sort=desc`)) as JettonWallets | null;
  if (!d?.jetton_wallets) throw new Error('no holders in the answer');
  return d.jetton_wallets.filter((w) => w.owner && /^\d+$/.test(w.balance ?? '') && w.balance !== '0').map((w) => {
    const book = d.address_book?.[w.owner!];
    return { owner: w.owner!, balance: BigInt(w.balance!), name: book?.domain ?? null, kind: kindOf(w.owner!, book?.interfaces ?? []) };
  });
}

async function masterOf(address: string, deps: TokenDeps) {
  const d = (await deps.json(`${TC}/masters?address=${address}&limit=1`)) as JettonMasters | null;
  const m = d?.jetton_masters?.[0];
  if (!m) return null;
  const meta = Object.values(d?.metadata ?? {})[0]?.token_info?.[0];
  const decimals = Number(m.jetton_content?.decimals ?? meta?.extra?.decimals ?? 9);
  return {
    supply: BigInt(/^\d+$/.test(m.total_supply ?? '') ? m.total_supply! : '0'),
    // without an owner nobody can use the mint function
    admin: m.admin_address && !BURNED.has(m.admin_address.split(':')[1]?.toLowerCase()) ? m.admin_address : null,
    mintable: m.mintable !== false,
    symbol: String(m.jetton_content?.symbol || meta?.symbol || ''),
    name: String(m.jetton_content?.name || meta?.name || ''),
    image: String(m.jetton_content?.image || meta?.image || ''),
    codeHash: m.code_hash ?? null,
    metadataUrl: m.jetton_content?.uri ? String(m.jetton_content.uri).slice(0, 500) : null,
    about: String(m.jetton_content?.description || meta?.description || ''),
    decimals: Number.isInteger(decimals) && decimals >= 0 && decimals <= 30 ? decimals : 9,
  };
}

/** The first thing that happened at an address: when, and who sent it. */
async function firstOf(address: string, deps: TokenDeps) {
  const d = (await deps.json(`https://toncenter.com/api/v3/transactions?account=${address}&limit=1&sort=asc`)) as { transactions?: Array<{ now?: number; in_msg?: { source?: string | null } | null }> } | null;
  const t = d?.transactions?.[0];
  return t?.now ? { at: new Date(t.now * 1000).toISOString(), from: t.in_msg?.source ?? null } : null;
}

interface Checked {
  facts: Facts;
  symbol: string;
  name: string;
  decimals: number;
  imageUrl: string;
  about: string;
}
/**
 * null when there is no jetton at this address. What a side source did not answer now stays as in `old`.
 * Throws when the chain could not be read, or STON.fi's warnings never were: a token must not look safer than it was checked.
 */
export async function checkOnChain(address: string, pool: string | null, deps: TokenDeps, old: Facts | null = null): Promise<Checked | null> {
  const soft = <T,>(p: Promise<T>) => p.catch((e: Error) => (console.warn(`[tokens] ${address}: ${e.message}`), null));
  const [master, holders, ston, tonapi, lpHolders, born, poolBorn] = await Promise.all([
    masterOf(address, deps),
    holdersOf(address, 30, deps),
    (old ? soft(deps.json(`https://api.ston.fi/v1/assets/${address}`)) : deps.json(`https://api.ston.fi/v1/assets/${address}`)) as Promise<{ asset?: { symbol?: string; display_name?: string; image_url?: string; decimals?: number; tags?: string[]; blacklisted?: boolean; taxable?: boolean } } | null>,
    soft(deps.json(`https://tonapi.io/v2/jettons/${address}`)) as Promise<{ holders_count?: number; verification?: string } | null>,
    pool ? soft(holdersOf(pool, 100, deps)) : null,
    // these two never change
    old?.creator ? null : soft(firstOf(address, deps)),
    old?.poolSince || !pool ? null : soft(firstOf(pool, deps)),
  ]);
  if (!master) return null;
  let count = num(tonapi?.holders_count);
  if (count === null) {
    const g = (await soft(deps.json(`https://api.geckoterminal.com/api/v2/networks/ton/tokens/${address}/info`))) as { data?: { attributes?: { holders?: { count?: number } } } } | null;
    count = num(g?.data?.attributes?.holders?.count);
  }

  const people = holders.filter((h) => h.kind !== 'pool' && h.kind !== 'burned');
  const sum = (list: Array<{ balance: bigint }>) => list.reduce((s, h) => s + h.balance, 0n);
  let lp: Facts['lp'] = null;
  if (lpHolders?.length) {
    const all = sum(lpHolders);
    const share = (kinds: HolderKind[]) => pctOf(sum(lpHolders.filter((h) => kinds.includes(h.kind))), all);
    lp = { wallets: share(['wallet']), contracts: share(['contract', 'pool']), burned: share(['burned']) };
  }
  const a = ston?.asset;
  const tags = new Set((a?.tags ?? old?.tags ?? []).map((t) => String(t).replace(/^asset:/, '')));
  if (a?.blacklisted || tonapi?.verification === 'blacklist') tags.add('blacklisted');
  if (a?.taxable) tags.add('taxable');
  return {
    symbol: (a?.symbol || master.symbol).slice(0, 32),
    name: (a?.display_name || master.name || a?.symbol || master.symbol).slice(0, 64),
    decimals: master.decimals,
    imageUrl: [a?.image_url, master.image].find((u) => u && /^https:\/\/\S{1,500}$/.test(u)) ?? '',
    about: master.about.slice(0, 1000),
    facts: {
      totalSupply: Number(master.supply) / 10 ** master.decimals,
      mintable: master.mintable && master.admin !== null,
      admin: master.admin && walletForm(master.admin),
      adminPct: master.admin ? pctOf(sum(holders.filter((h) => h.owner === master.admin)), master.supply) || null : null,
      holders: count ?? old?.holders ?? null,
      verified: tonapi?.verification ? tonapi.verification === 'whitelist' : old?.verified ?? null,
      top: holders.slice(0, 10).map((h) => ({ address: h.kind === 'wallet' ? walletForm(h.owner) : friendly(h.owner)!, name: h.name, pct: pctOf(h.balance, master.supply), kind: h.kind })),
      top10Pct: pctOf(sum(people.slice(0, 10)), master.supply),
      lp: lp ?? old?.lp ?? null,
      tags: [...tags].filter((t) => ['blacklisted', 'fake', 'honeypot', 'suspicious', 'taxable'].includes(t)),
      codeHash: master.codeHash,
      metadataUrl: master.metadataUrl,
      creator: old?.creator ?? (born?.from ? walletForm(born.from) : null),
      poolSince: old?.poolSince ?? poolBorn?.at ?? null,
    },
  };
}

/* ------------------------------------------------------------------ */
/* risk                                                                 */
/* ------------------------------------------------------------------ */

/**
 * Tokens that a known company issues and redeems for real money. Creating new ones, very large wallets and liquidity that can be
 * taken out are how such a token works: it is not worth what its pool on TON says. They are shown but do not count as warnings;
 * every other rule does. Matched by contract address, never by name or symbol, so a copy gets nothing from it.
 */
const ISSUED: Record<string, string> = {
  EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs: 'Tether', // USD₮, the address in TON's own documentation
};
const ISSUER_POWERS: RiskCode[] = ['mintable', 'top10', 'lp_wallets'];

/** `market`: null = it has no pool, undefined = the market could not be read, which says nothing about the token. */
export function riskOf(facts: Facts | null, market: Market | null | undefined, now = Date.now(), address = ''): Risk {
  const issuer = Object.hasOwn(ISSUED, address) ? ISSUED[address] : undefined;
  const flags: Risk['flags'] = [];
  const add = (code: RiskCode, serious: boolean, value?: number) => !(issuer && ISSUER_POWERS.includes(code)) && flags.push({ code, serious, ...(value !== undefined && { value }) });
  const has = (t: string) => facts?.tags.includes(t) ?? false;
  for (const t of ['blacklisted', 'fake', 'honeypot', 'suspicious', 'taxable'] as const) if (has(t)) add(t, true);
  if (facts?.mintable) add('mintable', true);
  if (facts && facts.top10Pct >= 50) add('top10', facts.top10Pct >= 80, facts.top10Pct);
  if (market === null) add('no_market', true);
  if (market && market.liquidityUsd !== null && market.liquidityUsd < 20_000) add('liquidity', market.liquidityUsd < 5_000, market.liquidityUsd);
  if (facts?.lp && facts.lp.wallets >= 50) add('lp_wallets', false, facts.lp.wallets);
  if (market?.createdAt && now - Date.parse(market.createdAt) < 7 * 86_400_000) add('new', false);
  const serious = flags.filter((f) => f.serious).length;
  const level = has('blacklisted') || has('fake') || has('honeypot') || serious >= 2 ? 'high' : !facts || market === undefined ? 'unknown' : flags.length ? 'medium' : 'low';
  return { level, flags, ...(issuer && { issuer }) };
}

/* ------------------------------------------------------------------ */
/* the service                                                          */
/* ------------------------------------------------------------------ */

const COLUMNS = `t.address, t.symbol, t.name, t.decimals, t.image_url AS "imageUrl", t.about_fa AS "aboutFa", t.about_en AS "aboutEn", t.website, t.telegram, t.twitter,
  t.visible, t.facts, t.facts_at AS "factsAt",
  coalesce((SELECT json_agg(json_build_object('day', h.day, 'holders', h.holders) ORDER BY h.day) FROM ton_token_holders h WHERE h.address = t.address AND h.day > now() - interval '90 days'), '[]') AS history`;
const SPOT = `SELECT m.symbol, coalesce(a.contract_address, '${GRAM}') AS address FROM markets m JOIN assets a ON a.code = m.base_asset
  WHERE a.chain = 'TON' AND (a.contract_address IS NOT NULL OR a.code = 'GRAM') AND a.is_active AND a.delisted_at IS NULL AND m.status = 'active'
  ORDER BY m.quote_asset <> 'USDT', m.symbol`;

const LINKS = {
  website: { hosts: null, base: 'https://' },
  telegram: { hosts: ['t.me', 'telegram.me'], base: 'https://t.me/' },
  twitter: { hosts: ['x.com', 'twitter.com', 'www.x.com', 'www.twitter.com'], base: 'https://x.com/' },
} as const;
/** A whole link, or for Telegram and X also just the @name. Only https links to the right place get through. */
export function linkOf(kind: keyof typeof LINKS, v: unknown): string {
  const s = String(v ?? '').trim();
  if (!s) return '';
  const { hosts, base } = LINKS[kind];
  const bad = () => new TokenError(400, `The ${kind} link is not right`);
  const name = /^@?(\w{3,40})$/.exec(s);
  let u: URL;
  try {
    u = new URL(hosts && name ? base + name[1] : /^[a-z][a-z\d+.-]*:/i.test(s) ? s.replace(/^http:/i, 'https:') : `https://${s}`);
  } catch {
    throw bad();
  }
  if (u.protocol !== 'https:' || u.username || !u.hostname.includes('.') || (hosts && !(hosts as readonly string[]).includes(u.hostname)) || u.href.length > 200) throw bad();
  return u.href;
}
const textOf = (v: unknown, max: number) => {
  const s = String(v ?? '').replace(/[^\P{C}\n\u200c\u200d]/gu, '').trim();
  if (s.length > max) throw new TokenError(400, `At most ${max} characters`);
  return s;
};

export class TokenBoard {
  private readonly pool: () => pg.Pool;
  private readonly deps: TokenDeps;
  private rows: { at: number; value: Promise<Row[]> } | null = null;
  private marketOf = new Map<string, { at: number; market: Market | null }>();
  private marketsAt = 0;
  private marketsBusy: Promise<void> | null = null;
  private poolsOf = new Map<string, { at: number; value: Promise<Pool[]> }>();
  private tradesAt = new Map<string, { at: number; value: Promise<Trade[]> }>();
  private gramPast: { at: number; value: Promise<Array<[number, number]>> } | null = null;
  private checking = new Map<string, Promise<void>>();
  private failedAt = new Map<string, number>();

  constructor(pool: () => pg.Pool = getPool, deps: TokenDeps = defaultTokenDeps) {
    this.pool = pool;
    this.deps = deps;
  }

  private load(): Promise<Row[]> {
    const now = this.deps.now();
    if (this.rows && now - this.rows.at < ROWS_MS) return this.rows.value;
    const value = (async () => {
      const { rows } = await this.pool().query<Row>(`SELECT ${COLUMNS} FROM ton_tokens t ORDER BY t.position, t.created_at, t.address`);
      const spot = (await this.pool().query<{ symbol: string; address: string }>(SPOT)).rows;
      return rows.map((r) => ({ ...r, spotMarket: spot.find((s) => friendly(s.address) === r.address)?.symbol ?? null }));
    })();
    const mine = { at: now, value };
    this.rows = mine;
    value.catch(() => { if (this.rows === mine) this.rows = null; });
    return value;
  }

  /** Brings every token's market up to date, at most once a minute for everybody together. */
  private async refreshMarkets(rows: Row[]): Promise<void> {
    const now = this.deps.now();
    const fresh = now - this.marketsAt < MARKET_MS && rows.every((r) => this.marketOf.has(r.address) || this.failedAt.has(`m:${r.address}`));
    if (fresh) return;
    this.marketsBusy ??= (async () => {
      this.marketsAt = now;
      const gram = (await this.deps.json('https://data-api.binance.vision/api/v3/ticker/price?symbol=GRAMUSDT').catch(() => null)) as { price?: string } | null;
      const gramUsd = num(gram?.price) || null;
      if (rows.some((r) => r.address === GRAM)) {
        try {
          this.marketOf.set(GRAM, { at: now, market: await gramMarket(this.deps, this.marketOf.get(GRAM)?.market) });
          this.failedAt.delete(`m:${GRAM}`);
        } catch (e) {
          console.warn(`[tokens] markets: ${(e as Error).message}`);
          this.failedAt.set(`m:${GRAM}`, now);
        }
      }
      const jettons = rows.map((r) => r.address).filter((a) => a !== GRAM);
      for (let i = 0; i < jettons.length; i += DEX_BATCH) {
        const part = jettons.slice(i, i + DEX_BATCH);
        try {
          const all = await this.deps.json(`https://api.dexscreener.com/tokens/v1/ton/${part.join(',')}`);
          if (!Array.isArray(all)) throw new Error('unexpected answer');
          for (const a of part) {
            const best = pairsOf(all, a)[0];
            try {
              this.marketOf.set(a, { at: now, market: best ? toMarket(best, gramUsd) : await quietMarket(rows.find((r) => r.address === a)!, gramUsd, this.deps) });
              this.failedAt.delete(`m:${a}`);
            } catch (e) {
              console.warn(`[tokens] ${a}: ${(e as Error).message}`);
              this.failedAt.set(`m:${a}`, now);
            }
          }
        } catch (e) {
          console.warn(`[tokens] markets: ${(e as Error).message}`);
          for (const a of part) this.failedAt.set(`m:${a}`, now);
        }
      }
    })().finally(() => { this.marketsBusy = null; });
    await this.marketsBusy;
  }
  /** undefined = not known */
  private market(address: string): Market | null | undefined {
    const m = this.marketOf.get(address);
    return m && this.deps.now() - m.at < MARKET_KEEP_MS ? m.market : undefined;
  }

  /** A number of holders that nobody could give is asked for again sooner. */
  private isOld = (r: Row, age: number) => r.address !== GRAM && (!r.facts || !r.factsAt || r.facts.codeHash === undefined || this.deps.now() - r.factsAt.getTime() >= (r.facts.holders === null ? age / 12 : age));

  /** Reads the chain again and keeps the answer. One check at a time for each token. */
  private check(r: Row): Promise<void> {
    const running = this.checking.get(r.address);
    if (running) return running;
    const p = (async () => {
      try {
        await this.refreshMarkets([r, ...(await this.load()).filter((x) => x.address !== r.address)]);
        const c = await checkOnChain(r.address, this.market(r.address)?.address ?? null, this.deps, r.facts);
        if (!c) throw new Error('no jetton at this address');
        const at = new Date(this.deps.now());
        await this.pool().query(`UPDATE ton_tokens SET facts = $2, facts_at = $3, image_url = CASE WHEN $4 <> '' THEN $4 ELSE image_url END WHERE address = $1`, [r.address, JSON.stringify(c.facts), at, c.imageUrl]);
        if (c.facts.holders !== null) {
          const day = at.toISOString().slice(0, 10);
          await this.pool().query('INSERT INTO ton_token_holders (address, day, holders) VALUES ($1, $2, $3) ON CONFLICT (address, day) DO UPDATE SET holders = excluded.holders', [r.address, day, c.facts.holders]);
          r.history = [...r.history.filter((h) => h.day !== day), { day, holders: c.facts.holders }];
        }
        Object.assign(r, { facts: c.facts, factsAt: at, imageUrl: c.imageUrl || r.imageUrl });
        this.failedAt.delete(r.address);
      } catch (e) {
        this.failedAt.set(r.address, this.deps.now());
        console.warn(`[tokens] ${r.symbol}: ${(e as Error).message}`);
        throw e;
      }
    })().finally(() => this.checking.delete(r.address));
    this.checking.set(r.address, p);
    return p;
  }
  private mayCheck = (r: Row) => this.deps.now() - (this.failedAt.get(r.address) ?? -Infinity) >= RETRY_MS;

  private brief(r: Row) {
    const market = this.market(r.address);
    return {
      address: r.address, symbol: r.symbol, name: r.name, decimals: r.decimals, imageUrl: r.imageUrl, spotMarket: r.spotMarket,
      /** GRAM, the coin of the network: there is no contract to check, so no risk is shown */
      native: r.address === GRAM,
      holders: r.facts?.holders ?? null, verified: r.facts?.verified ?? null,
      market: market ? { ...market, createdAt: market.createdAt ?? r.facts?.poolSince ?? null } : null,
      risk: r.address === GRAM ? null : riskOf(r.facts, market, this.deps.now(), r.address),
    };
  }

  /** The list for everyone. */
  async list() {
    const rows = (await this.load()).filter((r) => r.visible);
    if (rows.length) await this.refreshMarkets(rows);
    // one old token at a time, and nobody waits for it
    const old = rows.filter((r) => this.isOld(r, 4 * FACTS_MS) && this.mayCheck(r));
    if (old.length && !this.checking.size) void this.check(old[0]).catch(() => {});
    return { tokens: rows.map((r) => this.brief(r)), updatedAt: new Date(this.marketsAt || this.deps.now()).toISOString() };
  }

  /** One token's page. A first check is waited for; an older one is shown while it is being renewed. */
  async one(value: unknown) {
    const address = friendly(value);
    const all = await this.load();
    const r = all.find((x) => x.address === address && x.visible);
    if (!r) throw new TokenError(404, 'This token is not on Sepex');
    await this.refreshMarkets(all.filter((x) => x.visible));
    if (this.isOld(r, FACTS_MS) && this.mayCheck(r)) {
      const check = this.check(r).catch(() => {});
      if (!r.facts) await check;
    }
    const brief = this.brief(r);
    const pools = await this.pools(r.address).catch(() => []);
    return {
      ...brief,
      about: { fa: r.aboutFa, en: r.aboutEn },
      links: { website: r.website, telegram: r.telegram, twitter: r.twitter },
      facts: r.facts,
      checkedAt: r.factsAt?.toISOString() ?? null,
      history: r.history,
      pools: pools.length || !brief.market || brief.native ? pools : [{ address: brief.market.address, dex: brief.market.dex, quote: brief.market.quote, priceUsd: brief.market.priceUsd, volume24h: brief.market.volume24h, liquidityUsd: brief.market.liquidityUsd }],
    };
  }

  /** The last trades of one token, at most one request a minute for everybody. */
  async trades(value: unknown): Promise<{ trades: Trade[] }> {
    const address = friendly(value);
    const all = await this.load();
    const r = all.find((x) => x.address === address && x.visible);
    if (!r) throw new TokenError(404, 'This token is not on Sepex');
    const now = this.deps.now();
    const hit = this.tradesAt.get(r.address);
    if (hit && now - hit.at < MARKET_MS) return { trades: await hit.value };
    const list = (async () => {
      await this.refreshMarkets(all.filter((x) => x.visible));
      const m = this.market(r.address);
      if (m === undefined) throw new TokenError(503, 'The trades could not be read');
      if (!m) return [];
      // a pool against GRAM or USD₮, whose trades have a dollar price, when there is one
      const priced = (q: string) => /^(GRAM|TON|USD₮|USDT|USD)$/.test(q);
      const pool = priced(m.quote) && m.address ? m.address : ((await this.pools(r.address).catch(() => [])).find((p) => priced(p.quote))?.address ?? m.address);
      if (!pool) throw new TokenError(503, 'The trades could not be read');
      const d = await this.deps.json(`https://toncenter.com/api/v3/actions?account=${pool}&action_type=jetton_swap&limit=60&sort=desc`);
      const past = (await this.gramHistory().catch((): Array<[number, number]> => [])).slice().reverse();
      return tradesOf(d, r.address, r.decimals, (sec) => past.find(([at]) => at <= sec)?.[1] ?? null).slice(0, 50);
    })();
    const mine = { at: now, value: list };
    this.tradesAt.set(r.address, mine);
    list.catch(() => { if (this.tradesAt.get(r.address) === mine) this.tradesAt.delete(r.address); });
    return { trades: await list };
  }
  /** GRAM's dollar price over time, [from second, price]: by the hour for the last weeks, by the day before. */
  private gramHistory(): Promise<Array<[number, number]>> {
    const now = this.deps.now();
    if (this.gramPast && now - this.gramPast.at < 5 * MARKET_MS) return this.gramPast.value;
    const read = async (interval: string) =>
      ((await this.deps.json(`https://data-api.binance.vision/api/v3/klines?symbol=GRAMUSDT&interval=${interval}&limit=1000`)) as unknown[][]).map((k): [number, number] => [Number(k[0]) / 1000, Number(k[4])]);
    const value = Promise.all([read('1d'), read('1h')]).then(([days, hours]) => [...days.filter(([at]) => at < (hours[0]?.[0] ?? Infinity)), ...hours]);
    const mine = { at: now, value };
    this.gramPast = mine;
    value.catch(() => { if (this.gramPast === mine) this.gramPast = null; });
    return value;
  }

  private pools(address: string): Promise<Pool[]> {
    const now = this.deps.now();
    const hit = this.poolsOf.get(address);
    if (hit && now - hit.at < 5 * MARKET_MS) return hit.value;
    const value = address === GRAM
      ? this.deps.json(`${GECKO_GRAM}/pools?page=1`).then(gramPools)
      : this.deps.json(`https://api.dexscreener.com/token-pairs/v1/ton/${address}`).then((d) => pairsOf(d, address).slice(0, 10).map(toPool));
    const mine = { at: now, value };
    this.poolsOf.set(address, mine);
    value.catch(() => { if (this.poolsOf.get(address) === mine) this.poolsOf.delete(address); });
    return value;
  }

  /* ---------- admin ---------- */

  async adminList() {
    const rows = await this.load();
    if (rows.length) await this.refreshMarkets(rows);
    return {
      tokens: rows.map((r) => ({
        ...this.brief(r), visible: r.visible, aboutFa: r.aboutFa, aboutEn: r.aboutEn, website: r.website, telegram: r.telegram, twitter: r.twitter,
        checkedAt: r.factsAt?.toISOString() ?? null,
      })),
    };
  }
  private async mustHave(db: Db, value: unknown): Promise<string> {
    const address = friendly(value);
    if (!address || !(await db.query('SELECT 1 FROM ton_tokens WHERE address = $1', [address])).rowCount) throw new TokenError(404, 'This token is not in the list');
    return address;
  }
  /** After a change: the next reader gets the new list. */
  private changed() {
    this.rows = null;
  }

  private async gram() {
    const d = (await this.deps.json(`https://api.ston.fi/v1/assets/${GRAM}`).catch(() => null)) as { asset?: { image_url?: string } } | null;
    return {
      symbol: 'GRAM', name: 'Gram', decimals: 9, facts: null,
      imageUrl: /^https:\/\/\S{1,500}$/.test(d?.asset?.image_url ?? '') ? d!.asset!.image_url! : '',
      about: 'The coin of the TON network. Every fee on the network is paid with it.',
      aboutFa: 'سکهٔ اصلی شبکهٔ TON. تمام کارمزدهای شبکه با آن پرداخت می‌شود.',
    };
  }
  async add(value: unknown, adminUid: string): Promise<void> {
    const address = friendly(String(value ?? '').trim());
    if (!address) throw new TokenError(400, 'This is not a TON address');
    const n = await this.pool().query<{ n: number; here: boolean }>('SELECT count(*)::int AS n, coalesce(bool_or(address = $1), false) AS here FROM ton_tokens', [address]);
    if (n.rows[0].here) throw new TokenError(409, 'This token is already in the list');
    if (n.rows[0].n >= MAX_TOKENS) throw new TokenError(409, `At most ${MAX_TOKENS} tokens`);
    let c: (Omit<Checked, 'facts'> & { facts: Facts | null; aboutFa?: string }) | null;
    if (address === GRAM) c = await this.gram();
    else try {
      const pairs = pairsOf(await this.deps.json(`https://api.dexscreener.com/tokens/v1/ton/${address}`).catch(() => []), address);
      c = await checkOnChain(address, pairs[0] ? friendly(pairs[0].pairAddress) : null, this.deps);
    } catch {
      throw new TokenError(503, 'The TON network did not answer. Try again in a minute.');
    }
    if (!c) throw new TokenError(404, 'There is no token (jetton) at this address');
    if (!c.symbol || !c.name) throw new TokenError(422, 'This token has no name on the network');
    await this.pool().query(
      `INSERT INTO ton_tokens (address, symbol, name, decimals, image_url, about_en, about_fa, facts, facts_at, position, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, (SELECT coalesce(max(position), 0) + 1 FROM ton_tokens), $10) ON CONFLICT (address) DO NOTHING`,
      [address, c.symbol, c.name, c.decimals, c.imageUrl, c.about, c.aboutFa ?? '', c.facts && JSON.stringify(c.facts), c.facts && new Date(this.deps.now()), adminUid],
    );
    this.changed();
  }

  async save(b: Record<string, unknown>, adminUid: string): Promise<void> {
    const address = await this.mustHave(this.pool(), b.address);
    await this.pool().query(
      `UPDATE ton_tokens SET about_fa = $2, about_en = $3, website = $4, telegram = $5, twitter = $6, updated_by = $7, updated_at = now() WHERE address = $1`,
      [address, textOf(b.aboutFa, 1000), textOf(b.aboutEn, 1000), linkOf('website', b.website), linkOf('telegram', b.telegram), linkOf('twitter', b.twitter), adminUid],
    );
    this.changed();
  }
  async setVisible(value: unknown, visible: unknown, adminUid: string): Promise<void> {
    if (typeof visible !== 'boolean') throw new TokenError(400, 'visible must be true or false');
    const address = await this.mustHave(this.pool(), value);
    await this.pool().query('UPDATE ton_tokens SET visible = $2, updated_by = $3, updated_at = now() WHERE address = $1', [address, visible, adminUid]);
    this.changed();
  }
  async remove(value: unknown): Promise<void> {
    await this.pool().query('DELETE FROM ton_tokens WHERE address = $1', [await this.mustHave(this.pool(), value)]);
    this.changed();
  }
  /** One place up or down in the list. */
  async move(value: unknown, up: unknown, adminUid: string): Promise<void> {
    const address = await this.mustHave(this.pool(), value);
    const order = (await this.pool().query<{ address: string }>('SELECT address FROM ton_tokens ORDER BY position, created_at, address')).rows.map((r) => r.address);
    const i = order.indexOf(address);
    const j = up === true ? i - 1 : i + 1;
    if (j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j], order[i]];
    await this.pool().query(
      `UPDATE ton_tokens t SET position = o.n, updated_by = $2, updated_at = now() FROM unnest($1::text[]) WITH ORDINALITY AS o(address, n) WHERE o.address = t.address AND t.position <> o.n`,
      [order, adminUid],
    );
    this.changed();
  }
  /** Reads the chain again now. */
  async recheck(value: unknown): Promise<void> {
    const address = await this.mustHave(this.pool(), value);
    const r = (await this.load()).find((x) => x.address === address);
    if (!r) throw new TokenError(404, 'This token is not in the list');
    if (address === GRAM) return; // nothing on the chain to check
    await this.check(r).catch(() => {
      throw new TokenError(503, 'The TON network did not answer. Try again in a minute.');
    });
  }
}
