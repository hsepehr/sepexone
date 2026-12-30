/**
 * Points for swaps. The swap is made by the user's own wallet, so nothing the browser says is trusted: the server finds the
 * transaction on the chain and counts only the fee that reached the Sepex fee wallet in it. A swap without such a fee
 * gives nothing. The tables are explained in db/migrations/039_points_swaps.sql.
 *
 * There is no background job: a swap is checked right after it is sent, and again when its user opens the points page.
 */
import { Address, Cell } from '@ton/core';
import type pg from 'pg';
import { createPublicClient, erc20Abi, fallback, http, type Hex } from 'viem';
import { arbitrum, avalanche, base, bsc, mainnet, optimism, polygon, type Chain } from 'viem/chains';
import { DEFAULT_EVM_ASSETS_BY_CHAIN, EVM_NATIVE, TON_NATIVE, XCHAIN_CHAINS } from '../../src/components/swap/tokens.ts';
import { ERC20_TRANSFER_TOPIC } from '../chain/bscClient.ts';
import { TonClient } from '../chain/tonClient.ts';
import { getPool } from '../ledger/db.ts';
import { getSwapFeeConfig } from '../swap/config.ts';
import { ZEROX_CHAINS, zeroXGaslessStatus } from '../swap/evmZeroX.ts';
import { addEvent, assetUsd, getSettings, PointsError } from './points.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
/** Clocks of the server and the chain can differ a little. */
const CLOCK_SLACK = MIN;
/** The wallet may ask for a while before it signs. */
const SIGN_TIME = HOUR;
/** Not on the chain, or no fee, after this long: it will not come. */
const GIVE_UP = 2 * HOUR;
/** An outside service that does not answer, or a token without a price, is tried longer. */
const GIVE_UP_LATER = 3 * 24 * HOUR;
/** More wallets than this in a day are not one person's own swaps. */
const WALLETS_PER_DAY = 5;
/** No route charges this much; more means it was a plain payment to the fee wallet. */
const MAX_FEE_SHARE = 0.05;
/** A token that Sepex does not list is only worth its DEX price when that price is hard to invent. */
const MIN_LIQUIDITY_USD = 200_000;
const MIN_PAIR_AGE = 30 * 24 * HOUR;

/* ------------------------------------------------------------------ */
/* what is read from outside (tests replace it)                         */
/* ------------------------------------------------------------------ */

export interface EvmTx {
  success: boolean;
  from: string;
  value: bigint;
  block: bigint;
  at: Date;
  transfers: Array<{ token: string; from: string; to: string; amount: bigint }>;
}
export interface TonTx {
  account: string;
  hash: string;
  at: Date;
  success: boolean;
}
/** One fee that STON.fi booked for our wallet. */
export interface Accrual {
  pool_tx_hash: string;
  /** the transaction of the user's wallet that began the swap; hex written as hex once more */
  wallet_tx_hash: string;
  success: boolean;
  fee_asset_address: string | null;
  referral_fee_amount: string;
  asset0_address: string;
  asset0_delta: string;
  asset1_delta: string;
}
export interface DexToken {
  usd: number;
  decimals: number;
}
export interface Sources {
  evmTx(chainId: number, hash: string): Promise<EvmTx | null>;
  /** what the address got in that block, in the coin of the chain */
  evmReceived(chainId: number, address: string, block: bigint): Promise<bigint>;
  /** the transaction of a gasless trade */
  gasless(chainId: number, tradeHash: string): Promise<string | null>;
  evmToken(chainId: number, token: string): Promise<DexToken | null>;
  evmDecimals(chainId: number, token: string): Promise<number>;
  tonTx(messageHash: string): Promise<TonTx | null>;
  tonFees(feeWallet: string, since: Date, until: Date): Promise<Accrual[]>;
  tonToken(address: string): Promise<DexToken | null>;
}

const getJson = async (url: string): Promise<unknown> => {
  const r = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
  return r.json();
};

/** Two public nodes for each chain; the second one is asked when the first fails or no longer has the block. */
const NODES: Record<number, { chain: Chain; urls: string[]; dex: string }> = {
  1: { chain: mainnet, urls: ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org'], dex: 'ethereum' },
  10: { chain: optimism, urls: ['https://mainnet.optimism.io', 'https://optimism.drpc.org'], dex: 'optimism' },
  56: { chain: bsc, urls: ['https://bsc-dataseed.bnbchain.org', 'https://bsc.drpc.org'], dex: 'bsc' },
  137: { chain: polygon, urls: ['https://polygon-bor-rpc.publicnode.com', 'https://polygon.drpc.org'], dex: 'polygon' },
  8453: { chain: base, urls: ['https://mainnet.base.org', 'https://base.drpc.org'], dex: 'base' },
  42161: { chain: arbitrum, urls: ['https://arb1.arbitrum.io/rpc', 'https://arbitrum.drpc.org'], dex: 'arbitrum' },
  43114: { chain: avalanche, urls: ['https://api.avax.network/ext/bc/C/rpc', 'https://avalanche.drpc.org'], dex: 'avalanche' },
};
const makeNode = (chainId: number) => {
  const n = NODES[chainId];
  const own = chainId === 56 ? (process.env.BSC_RPC_URL || '').split(',').map((u) => u.trim()).filter(Boolean) : [];
  return createPublicClient({ chain: n.chain, transport: fallback([...own, ...n.urls].map((u) => http(u, { retryCount: 1, timeout: 7000 }))) });
};
const nodes = new Map<number, ReturnType<typeof makeNode>>();
function node(chainId: number) {
  let c = nodes.get(chainId);
  if (!c) nodes.set(chainId, (c = makeNode(chainId)));
  return c;
}
const orNull = (e: unknown): null => {
  if (/NotFound/i.test((e as { name?: string }).name ?? '')) return null;
  throw e;
};

const live: Sources = {
  async evmTx(chainId, hash) {
    const c = node(chainId);
    const [r, t] = await Promise.all([c.getTransactionReceipt({ hash: hash as Hex }).catch(orNull), c.getTransaction({ hash: hash as Hex }).catch(orNull)]);
    if (!r || !t) return null;
    const b = await c.getBlock({ blockNumber: r.blockNumber });
    return {
      success: r.status === 'success',
      from: r.from.toLowerCase(),
      value: t.value,
      block: r.blockNumber,
      at: new Date(Number(b.timestamp) * 1000),
      transfers: r.logs
        .filter((l) => l.topics[0] === ERC20_TRANSFER_TOPIC && l.topics.length === 3 && /^0x[0-9a-f]{64}$/i.test(l.data))
        .map((l) => ({
          token: l.address.toLowerCase(),
          from: `0x${l.topics[1]!.slice(26)}`.toLowerCase(),
          to: `0x${l.topics[2]!.slice(26)}`.toLowerCase(),
          amount: BigInt(l.data),
        })),
    };
  },
  async evmReceived(chainId, address, block) {
    const c = node(chainId);
    const [after, before] = await Promise.all([block, block - 1n].map((blockNumber) => c.getBalance({ address: address as Hex, blockNumber })));
    return after - before;
  },
  async gasless(chainId, tradeHash) {
    if (!ZEROX_CHAINS.has(chainId) || !getSwapFeeConfig().zeroXApiKey) return null;
    const s = await zeroXGaslessStatus(tradeHash, chainId).catch(() => null);
    return s?.transactions?.[0]?.hash ?? null;
  },
  evmDecimals: (chainId, token) => node(chainId).readContract({ address: token as Hex, abi: erc20Abi, functionName: 'decimals' }).then(Number),
  async evmToken(chainId, token) {
    const pairs = (await getJson(`https://api.dexscreener.com/tokens/v1/${NODES[chainId].dex}/${token}`)) as Array<{
      baseToken?: { address?: string }; priceUsd?: string; liquidity?: { usd?: number }; pairCreatedAt?: number;
    }>;
    const best = (Array.isArray(pairs) ? pairs : [])
      .filter((p) => p.baseToken?.address?.toLowerCase() === token && Number(p.priceUsd) > 0)
      .sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0))[0];
    if (!best || (best.liquidity?.usd ?? 0) < MIN_LIQUIDITY_USD || !best.pairCreatedAt || Date.now() - best.pairCreatedAt < MIN_PAIR_AGE) return null;
    return { usd: Number(best.priceUsd), decimals: await live.evmDecimals(chainId, token) };
  },
  async tonTx(messageHash) {
    const t = await new TonClient({ apiKey: process.env.TONCENTER_API_KEY || undefined }).findTransactionByMessageHash(messageHash);
    if (!t) return null;
    const d = t.description;
    return {
      account: Address.parse(t.account).toRawString(),
      hash: Buffer.from(t.hash, 'base64').toString('hex'),
      at: new Date(t.now * 1000),
      success: !d?.aborted && d?.compute_ph?.success !== false,
    };
  },
  async tonFees(feeWallet, since, until) {
    const t = (d: Date) => d.toISOString().slice(0, 19);
    const r = (await getJson(`https://api.ston.fi/v1/stats/fee_accruals?since=${t(since)}&until=${t(until)}&referrer_address=${encodeURIComponent(feeWallet)}`)) as { operations?: Accrual[] };
    return r.operations ?? [];
  },
  async tonToken(address) {
    const r = (await getJson(`https://api.ston.fi/v1/assets/${encodeURIComponent(address)}`)) as {
      asset?: { decimals?: number; dex_usd_price?: string; dex_price_usd?: string; tags?: string[] };
    };
    const usd = Number(r.asset?.dex_usd_price || r.asset?.dex_price_usd || 0);
    // STON.fi's own list of known tokens
    if (!(usd > 0) || !r.asset?.tags?.some((x) => x === 'asset:essential' || x === 'asset:popular')) return null;
    return { usd, decimals: r.asset.decimals ?? 9 };
  },
};
let src: Sources = live;
/** Tests replace the outside world. */
export function setSwapSources(s: Partial<Sources> | null) {
  src = s ? { ...live, ...s } : live;
}

/* ------------------------------------------------------------------ */
/* prices                                                               */
/* ------------------------------------------------------------------ */

type Db = pg.Pool | pg.PoolClient;
/** Tokens that are another coin under a different name. */
const SAME_AS: Record<string, string> = { BTCB: 'BTC', WBTC: 'BTC', WETH: 'ETH', 'WETH.e': 'ETH' };

/** STON.fi pools hold TON as these proxy tokens (versions 2 and 1), and its fee list names them. */
const PTON = ['EQBnGWMCf3-FZZq1W4IWcWiGAc3PHuZ0_H-7sad2oY00o83S', 'EQCM3B12QK1e4yZSf8GtBRT0aLMNyEsBc_DhVfRRtOEffLez'];
/** The coin of each chain as a token; a route can pay the fee in it when the coin itself is sold. */
const WRAPPED: Record<string, string> = {
  1: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
  10: '0x4200000000000000000000000000000000000006',
  56: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
  137: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270',
  8453: '0x4200000000000000000000000000000000000006',
  42161: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1',
  43114: '0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7',
};

/** Dollars of one whole token, only for tokens whose price can be trusted; null = this fee is not counted. */
async function tokenPrice(db: Db, network: string, token: string): Promise<DexToken | null> {
  const ton = network === 'ton';
  const same = (a: string) => {
    if (!ton) return a.toLowerCase() === token;
    try {
      return Address.parse(a).equals(Address.parse(token));
    } catch {
      return false;
    }
  };
  if (ton && [TON_NATIVE, ...PTON].some(same)) return priced({ code: 'TON', chain: 'TON', decimals: 9, contract_address: null });
  if (!ton) {
    const coin = WRAPPED[network] === token ? EVM_NATIVE : token;
    const known = DEFAULT_EVM_ASSETS_BY_CHAIN[Number(network)]?.find((a) => a.address.toLowerCase() === coin);
    if (known) return priced({ code: SAME_AS[known.symbol] ?? known.symbol, chain: 'EVM', decimals: known.decimals, contract_address: null });
  }
  if (ton || network === '56') {
    const listed = await db.query<{ code: string; chain: string; decimals: number; contract_address: string }>(
      'SELECT code, chain, decimals, contract_address FROM assets WHERE chain = $1 AND contract_address IS NOT NULL', [ton ? 'TON' : 'BSC'],
    );
    const a = listed.rows.find((x) => same(x.contract_address.trim()));
    if (a) return priced(a);
  }
  return ton ? src.tonToken(Address.parse(token).toString()) : src.evmToken(Number(network), token);
}
async function priced(a: { code: string; chain: string; decimals: number; contract_address: string | null }): Promise<DexToken> {
  const usd = await assetUsd(a);
  if (usd === null) throw new Wait('The price could not be read');
  return { usd, decimals: a.decimals };
}

/* ------------------------------------------------------------------ */
/* looking at the chain                                                 */
/* ------------------------------------------------------------------ */

interface Row {
  id: string;
  uid: string;
  network: string;
  wallet: string;
  ref: string;
  created_at: Date;
  sent_at: Date;
}
interface Found {
  key: string;
  at: Date;
  token: string;
  units: bigint;
  volume: bigint;
  block: string | null;
}
/** Not known yet: try again later. `short` = it should have been there by now. */
class Wait extends Error {
  short: boolean;
  constructor(message: string, short = false) {
    super(message);
    this.short = short;
  }
}
class Refused extends Error {}

/** The transaction must be of this very swap: made after the user pressed Swap on the site. */
function checkTime(s: Row, at: Date) {
  const start = s.created_at.getTime();
  if (at.getTime() < start - CLOCK_SLACK || at.getTime() > start + SIGN_TIME) throw new Refused('The transaction is not from this swap');
}

async function lookEvm(s: Row, feeWallets: string[], maxFeeBps: number, db: Db): Promise<Found[]> {
  const chainId = Number(s.network);
  let hash = s.ref;
  let tx = await src.evmTx(chainId, hash);
  if (!tx) {
    const real = await src.gasless(chainId, hash);
    if (real) tx = await src.evmTx(chainId, (hash = real.toLowerCase()));
  }
  if (!tx) throw new Wait('The transaction is not on the chain yet', true);
  if (!tx.success) throw new Refused('The transaction failed');
  checkTime(s, tx.at);
  // a gasless trade and a smart wallet are sent by someone else, but the tokens still leave the user's wallet
  if (feeWallets.includes(s.wallet) || (tx.from !== s.wallet && !tx.transfers.some((t) => t.from === s.wallet))) throw new Refused('The transaction is not from this wallet');

  const found = { key: `swap:${chainId}:${hash}`, at: tx.at, block: String(tx.block) };
  const fees = tx.transfers.filter((t) => feeWallets.includes(t.to) && !feeWallets.includes(t.from) && t.amount > 0n);
  if (fees.length) {
    const token = fees[0].token;
    const units = fees.filter((t) => t.token === token).reduce((n, t) => n + t.amount, 0n);
    const volume = tx.transfers.filter((t) => t.token === token).reduce((n, t) => (t.amount > n ? t.amount : n), 0n);
    if (Number(units) > Number(volume) * MAX_FEE_SHARE) throw new Refused('This is a payment, not a swap');
    return [{ ...found, token, units, volume }];
  }
  if (tx.value === 0n) throw new Refused('No fee reached Sepex in this swap');
  // The coin of the chain leaves no log, so the balance of the fee wallet before and after the block is compared.
  const counted = await db.query<{ units: string }>(
    `SELECT coalesce(sum(fee_units), 0)::text AS units FROM points_swaps WHERE network = $1 AND block = $2 AND fee_token = $3 AND status = 'counted'`,
    [s.network, String(tx.block), EVM_NATIVE],
  );
  const got = (await Promise.all(feeWallets.map((w) => src.evmReceived(chainId, w, tx!.block)))).reduce((n, x) => (x > 0n ? n + x : n), 0n);
  const left = got - BigInt(counted.rows[0].units);
  const most = (tx.value * BigInt(maxFeeBps)) / 10_000n;
  const units = left < most ? left : most;
  if (units <= 0n) throw new Refused('No fee reached Sepex in this swap');
  return [{ ...found, token: EVM_NATIVE, units, volume: tx.value }];
}

async function lookTon(s: Row): Promise<Found[]> {
  const tx = await src.tonTx(s.ref);
  if (!tx) throw new Wait('The transaction is not on the chain yet', true);
  if (tx.account !== s.wallet) throw new Refused('The transaction is not from this wallet');
  if (!tx.success) throw new Refused('The transaction failed');
  checkTime(s, tx.at);
  // A TON swap is a chain of messages. STON.fi lists each fee it booked for our wallet, with the transaction that began it.
  const until = new Date(Math.min(Date.now() + MIN, tx.at.getTime() + 10 * MIN));
  const all = await src.tonFees(getSwapFeeConfig().tonFeeWallet, new Date(tx.at.getTime() - MIN), until);
  const mine = all.filter(
    (a) => a.success && a.fee_asset_address && BigInt(a.referral_fee_amount || 0) > 0n && [a.wallet_tx_hash, Buffer.from(a.wallet_tx_hash, 'hex').toString()].includes(tx.hash),
  );
  if (!mine.length) throw new Wait('No fee reached Sepex in this swap', true);
  return mine.map((a) => {
    const delta = BigInt(a.fee_asset_address === a.asset0_address ? a.asset0_delta : a.asset1_delta);
    return {
      key: `swap:ton:${a.pool_tx_hash}`,
      at: tx.at,
      token: Address.parse(a.fee_asset_address!).toRawString(),
      units: BigInt(a.referral_fee_amount),
      volume: delta < 0n ? -delta : delta,
      block: null,
    };
  });
}

/* ------------------------------------------------------------------ */
/* counting                                                             */
/* ------------------------------------------------------------------ */

let crossFee: () => Promise<{ feeBps: number; feeWallet: string }> = async () => ({ feeBps: 0, feeWallet: '' });
/** The cross-chain fee is set by an admin, so the routes tell where to read it. */
export function setCrossFee(f: typeof crossFee) {
  crossFee = f;
}

/** Looks at one swap; gives its points, refuses it, or leaves it for later. */
async function check(s: Row, pool: pg.Pool): Promise<'counted' | 'rejected' | 'pending'> {
  try {
    let found: Found[];
    if (s.network === 'ton') found = await lookTon(s);
    else {
      const [own, cross] = [getSwapFeeConfig(), await crossFee()];
      const wallets = [...new Set([own.evmFeeWallet, cross.feeWallet].filter(Boolean).map((a) => a.toLowerCase()))];
      found = await lookEvm(s, wallets, Math.max(own.evmFeeBps, cross.feeBps), pool);
    }
    const season = (await pool.query<{ id: number }>('SELECT id FROM points_seasons WHERE starts_at <= $1 AND ends_at > $1 ORDER BY id DESC LIMIT 1', [found[0].at])).rows[0];
    if (!season) throw new Refused('No season was running');
    const { pointsPerUsd } = await getSettings(pool);
    for (const f of found) {
      const price = await tokenPrice(pool, s.network, f.token);
      if (!price) throw new Refused('The fee came in a token without a reliable price');
      const usd = (units: bigint) => (Number(units) / 10 ** price.decimals) * price.usd;
      if (await save(s, season.id, f, usd(f.units), usd(f.volume), pointsPerUsd, pool)) return 'counted';
    }
    throw new Refused('This swap was already counted');
  } catch (e) {
    const age = Date.now() - s.sent_at.getTime();
    const over = e instanceof Refused || age > (e instanceof Wait && e.short ? GIVE_UP : GIVE_UP_LATER);
    const reason = e instanceof Refused || e instanceof Wait ? e.message : 'The network could not be read';
    if (!(e instanceof Refused || e instanceof Wait)) console.error(`[points] swap ${s.id} on ${s.network} could not be checked`, e);
    await pool.query("UPDATE points_swaps SET status = $2, reason = $3, checked_at = now() WHERE id = $1 AND status = 'pending'", [s.id, over ? 'rejected' : 'pending', reason]);
    return over ? 'rejected' : 'pending';
  }
}

/** The points and the swap are saved together; false when this fee already belongs to another swap. */
async function save(s: Row, seasonId: number, f: Found, feeUsd: number, volumeUsd: number, perUsd: number, pool: pg.Pool): Promise<boolean> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await c.query(
      `UPDATE points_swaps SET status = 'counted', reason = NULL, fee_token = $2, fee_units = $3, block = $4, tx_at = $5, checked_at = now() WHERE id = $1 AND status = 'pending'`,
      [s.id, f.token, f.units.toString(), f.block, f.at],
    );
    // someone else just finished this row
    const ok = !r.rowCount || (await addEvent(c, seasonId, { uid: s.uid, kind: 'swap', points: feeUsd * perUsd, feeUsd, volumeUsd, key: f.key, at: f.at }));
    await c.query(ok ? 'COMMIT' : 'ROLLBACK');
    return ok;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

/* ------------------------------------------------------------------ */
/* what the site calls                                                  */
/* ------------------------------------------------------------------ */

function cleanWallet(network: string, wallet: unknown): string {
  try {
    if (network === 'ton') return Address.parse(String(wallet)).toRawString();
    if (/^0x[0-9a-fA-F]{40}$/.test(String(wallet))) return String(wallet).toLowerCase();
  } catch {
    /* below */
  }
  throw new PointsError(400, 'This wallet address is not valid');
}

/** Before the wallet signs. Returns null when a swap earns nothing now. */
export async function startSwap(uid: string, input: { network?: unknown; wallet?: unknown }, pool: pg.Pool = getPool()): Promise<number | null> {
  const network = String(input.network ?? '');
  if (network !== 'ton' && !XCHAIN_CHAINS.some((c) => String(c.id) === network)) throw new PointsError(400, 'This network is not supported');
  const wallet = cleanWallet(network, input.wallet);
  const r = await pool.query<{ running: boolean; theirs: boolean; wallets: number }>(
    `SELECT EXISTS (SELECT 1 FROM points_seasons WHERE ends_at > now()) AS running,
            EXISTS (SELECT 1 FROM wallet_links WHERE chain = $2 AND lower(address) = lower($3) AND uid <> $1) AS theirs,
            (SELECT count(DISTINCT wallet) FROM points_swaps WHERE uid = $1 AND wallet <> $3 AND created_at > now() - interval '1 day')::int AS wallets`,
    [uid, network === 'ton' ? 'TON' : 'BSC', wallet],
  );
  const { running, theirs, wallets } = r.rows[0];
  if (!running || theirs || wallets >= WALLETS_PER_DAY) return null;
  return Number((await pool.query<{ id: string }>('INSERT INTO points_swaps (uid, network, wallet) VALUES ($1, $2, $3) RETURNING id::text', [uid, network, wallet])).rows[0].id);
}

/** After the wallet sent it: the transaction hash, or the signed TON message. */
export async function sentSwap(uid: string, input: { id?: unknown; tx?: unknown }, pool: pg.Pool = getPool()): Promise<void> {
  const raw = String(input.tx ?? '');
  const row = /^\d{1,18}$/.test(String(input.id ?? ''))
    ? (await pool.query<{ network: string; status: string }>('SELECT network, status FROM points_swaps WHERE id = $1 AND uid = $2', [String(input.id), uid])).rows[0]
    : undefined;
  if (!row) throw new PointsError(404, 'This swap does not exist');
  if (row.status !== 'open') return;
  let ref = '';
  if (row.network !== 'ton') ref = /^0x[0-9a-fA-F]{64}$/.test(raw) ? raw.toLowerCase() : '';
  else if (raw.length < 20_000) {
    try {
      ref = Cell.fromBase64(raw).hash().toString('hex');
    } catch {
      /* below */
    }
  }
  if (!ref) throw new PointsError(400, 'This transaction is not valid');
  await pool
    .query("UPDATE points_swaps SET status = 'pending', ref = $3, sent_at = now() WHERE id = $1 AND uid = $2 AND status = 'open'", [String(input.id), uid, ref])
    .catch((e: { code?: string }) => {
      throw e.code === '23505' ? new PointsError(409, 'This swap was already counted') : e;
    });
}

/** Checks the waiting swaps of a user. Returns how many are still waiting. */
export async function checkSwaps(uid: string, pool: pg.Pool = getPool(), restSeconds = 15): Promise<number> {
  // marked first, so two pages that are open do not both ask the chain
  const r = await pool.query<Row>(
    `UPDATE points_swaps SET checked_at = now() WHERE id IN (
       SELECT id FROM points_swaps WHERE uid = $1 AND status = 'pending' AND (checked_at IS NULL OR checked_at <= now() - make_interval(secs => $2)) ORDER BY checked_at NULLS FIRST, id LIMIT 5 FOR UPDATE SKIP LOCKED)
     RETURNING id::text, uid, network, wallet, ref, created_at, sent_at`,
    [uid, restSeconds],
  );
  for (const s of r.rows.sort((a, b) => Number(a.id) - Number(b.id))) await check(s, pool);
  return waitingSwaps(uid, pool);
}
export async function waitingSwaps(uid: string, pool: pg.Pool = getPool()): Promise<number> {
  return (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM points_swaps WHERE uid = $1 AND status = 'pending'", [uid])).rows[0].n;
}

/** Points for each 100 dollars swapped, from today's fees. */
export async function swapRates(pool: pg.Pool = getPool()): Promise<{ ton: number; evm: number; cross: number }> {
  const [{ pointsPerUsd }, cross] = await Promise.all([getSettings(pool), crossFee()]);
  const f = getSwapFeeConfig();
  const per100 = (bps: number) => (bps * pointsPerUsd) / 100;
  return { ton: f.tonFeeWallet ? per100(f.tonFeeBps) : 0, evm: f.evmFeeWallet ? per100(f.evmFeeBps) : 0, cross: cross.feeWallet ? per100(cross.feeBps) : 0 };
}
