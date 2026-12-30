// Cross-chain swaps through the 0x Cross-Chain API (https://docs.0x.org/cross-chain).
// The user sells a token on one EVM chain and receives a token on another; 0x picks the swap +
// bridge route. The platform (integrator) fee is added here on the server from the admin settings,
// so the browser never chooses it.
import type { Express, Request, Response } from 'express';
import { fail, requireAdmin } from '../payments/routes.ts';
import type { SecureRouteDeps } from '../secureRoutes.ts';
import { getSwapFeeConfig } from './config.ts';
import { toZeroXToken } from './evmZeroX.ts';

const ZEROX_XCHAIN_BASE = 'https://api.0x.org/cross-chain';

/** EVM chains offered for cross-chain swaps (all are supported by 0x Cross-Chain and our wallet config). */
export const XCHAIN_CHAIN_IDS = [56, 42161, 8453, 10, 1, 137, 43114] as const;
const XCHAIN_SET = new Set<number>(XCHAIN_CHAIN_IDS);

/** 0x accepts 0..1000 bps; we keep the integrator fee at most 1% so routes stay competitive. */
const MAX_FEE_BPS = 100;
const DEFAULT_FEE_BPS = 20; // 0.2%
const CONFIG_DOC = 'platformConfig/crossChainSwap';
const isEvmAddr = (a: unknown): a is string => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a);
// Quotes need an origin address; before a wallet is connected we quote for a neutral address.
const QUOTE_PLACEHOLDER_ADDRESS = '0x000000000000000000000000000000000000dEaD';

export interface CrossChainConfig {
  enabled: boolean;
  feeBps: number;
  feeWallet: string;
  updatedBy: string | null;
  updatedAt: string | null;
}

function envDefaults(): CrossChainConfig {
  const raw = Number(process.env.CROSSCHAIN_FEE_BPS);
  const feeBps = Number.isFinite(raw) && process.env.CROSSCHAIN_FEE_BPS !== '' && process.env.CROSSCHAIN_FEE_BPS !== undefined
    ? Math.max(0, Math.min(MAX_FEE_BPS, Math.round(raw)))
    : DEFAULT_FEE_BPS;
  const envWallet = (process.env.CROSSCHAIN_FEE_WALLET || '').trim();
  return {
    enabled: process.env.CROSSCHAIN_ENABLED !== 'false',
    feeBps,
    feeWallet: isEvmAddr(envWallet) ? envWallet : getSwapFeeConfig().evmFeeWallet,
    updatedBy: null,
    updatedAt: null,
  };
}

let cached: { cfg: CrossChainConfig; at: number } | null = null;
const CACHE_MS = 30_000;

/** Admin settings (Firestore) on top of env defaults; cached for 30 s. */
export async function getCrossChainConfig(deps: SecureRouteDeps, fresh = false): Promise<CrossChainConfig> {
  if (!fresh && cached && Date.now() - cached.at < CACHE_MS) return cached.cfg;
  const base = envDefaults();
  let cfg = base;
  try {
    const snap = await deps.getAdminFirestoreDb().doc(CONFIG_DOC).get();
    if (snap.exists) {
      const d = snap.data() as Partial<CrossChainConfig>;
      cfg = {
        enabled: typeof d.enabled === 'boolean' ? d.enabled : base.enabled,
        feeBps:
          typeof d.feeBps === 'number' && Number.isFinite(d.feeBps)
            ? Math.max(0, Math.min(MAX_FEE_BPS, Math.round(d.feeBps)))
            : base.feeBps,
        feeWallet: isEvmAddr(d.feeWallet) ? d.feeWallet : base.feeWallet,
        updatedBy: typeof d.updatedBy === 'string' ? d.updatedBy : null,
        updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : null,
      };
    }
  } catch (err) {
    // Firestore not configured (local dev): env defaults still work.
    if (!cached) console.warn('[xchain] using env defaults:', err instanceof Error ? err.message : err);
  }
  cached = { cfg, at: Date.now() };
  return cfg;
}

async function zeroXCrossChain<T>(path: string, params: URLSearchParams, timeoutMs = 15000): Promise<T> {
  const apiKey = getSwapFeeConfig().zeroXApiKey;
  if (!apiKey) throw Object.assign(new Error('ZEROX_API_KEY is not set'), { status: 503 });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${ZEROX_XCHAIN_BASE}/${path}?${params.toString()}`, {
      headers: { '0x-api-key': apiKey, Accept: 'application/json' },
      signal: controller.signal,
    });
    const text = await res.text();
    const json = (text ? JSON.parse(text) : {}) as T & {
      name?: string;
      message?: string;
      data?: { details?: Array<{ field?: string; reason?: string }> };
    };
    if (!res.ok) {
      const detail = json.data?.details?.map((d) => `${d.field}: ${d.reason}`).join('; ');
      throw Object.assign(new Error(detail || json.message || json.name || `The swap service answered ${res.status}`), {
        status: res.status >= 500 ? 502 : 422,
      });
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

interface FeeObj {
  amount?: string;
  token?: string;
  chainId?: number;
}
interface RawQuote {
  quoteId?: string;
  sellAmount?: string;
  buyAmount?: string;
  minBuyAmount?: string;
  estimatedTimeSeconds?: number | null;
  fees?: {
    integratorFee?: FeeObj | null;
    zeroExFee?: FeeObj | null;
    providerAppFee?: FeeObj | null;
    bridgeNativeFee?: FeeObj | null;
  } | null;
  gasCosts?: { evm?: { totalNetworkFee?: string | null } | null; totalNetworkFee?: string | null } | null;
  steps?: Array<{
    type?: string;
    chainId?: number;
    originChainId?: number;
    destinationChainId?: number;
    provider?: string;
    sellToken?: string;
    buyToken?: string;
  }>;
  transaction?: { details?: { to?: string; data?: string; value?: string; gas?: string | null } | null } | null;
  issues?: { allowance?: { actual?: string; spender?: string } | null; balance?: unknown; simulationIncomplete?: boolean } | null;
}
interface RawQuotes {
  liquidityAvailable?: boolean;
  allowanceTarget?: string | null;
  issues?: RawQuote['issues'];
  quotes?: RawQuote[];
  zid?: string;
}

function summarize(q: RawQuote, topIssues: RawQuote['issues'], allowanceTarget: string | null | undefined) {
  const bridges = Array.from(
    new Set((q.steps || []).filter((s) => s.type === 'bridge' && s.provider).map((s) => String(s.provider))),
  );
  const gas = q.gasCosts?.evm?.totalNetworkFee ?? q.gasCosts?.totalNetworkFee ?? null;
  const tx = q.transaction?.details || null;
  return {
    quoteId: q.quoteId || '',
    sellAmount: q.sellAmount || '0',
    buyAmount: q.buyAmount || '0',
    minBuyAmount: q.minBuyAmount || q.buyAmount || '0',
    estimatedTimeSeconds: q.estimatedTimeSeconds ?? null,
    bridges,
    steps: (q.steps || []).map((s) => ({
      type: s.type || '',
      chainId: s.chainId ?? null,
      originChainId: s.originChainId ?? null,
      destinationChainId: s.destinationChainId ?? null,
      provider: s.provider || null,
    })),
    // Network gas on the origin chain plus any native bridge fee (both in the origin chain's native coin, wei).
    networkFeeWei: gas,
    bridgeNativeFeeWei: q.fees?.bridgeNativeFee?.amount || null,
    // Fees the bridge/provider takes from the token itself (shown to the user as "bridge fee").
    providerFee: q.fees?.providerAppFee ? { amount: q.fees.providerAppFee.amount || '0', token: q.fees.providerAppFee.token || '' } : null,
    allowanceSpender: q.issues?.allowance?.spender || topIssues?.allowance?.spender || null,
    allowanceTarget: allowanceTarget || null,
    transaction: tx?.to && tx.data ? { to: tx.to, data: tx.data, value: tx.value || '0', gas: tx.gas || null } : null,
  };
}

export function registerCrossChainRoutes(app: Express, deps: SecureRouteDeps): void {
  // Public: is cross-chain on, and which chains. The fee itself is not exposed to the browser.
  app.get('/api/swap/xchain/config', async (_req: Request, res: Response) => {
    const cfg = await getCrossChainConfig(deps);
    res.json({ enabled: cfg.enabled && Boolean(getSwapFeeConfig().zeroXApiKey), chains: XCHAIN_CHAIN_IDS });
  });

  app.post('/api/swap/xchain/quote', async (req: Request, res: Response) => {
    const b = req.body as {
      originChain?: number;
      destinationChain?: number;
      sellToken?: string;
      buyToken?: string;
      sellAmount?: string;
      originAddress?: string;
      destinationAddress?: string;
      slippageBps?: number;
      sortBy?: string;
    };
    const originChain = Number(b.originChain);
    const destinationChain = Number(b.destinationChain);
    if (
      !XCHAIN_SET.has(originChain) ||
      !XCHAIN_SET.has(destinationChain) ||
      !isEvmAddr(b.sellToken) ||
      !isEvmAddr(b.buyToken) ||
      !/^\d+$/.test(String(b.sellAmount || '')) ||
      String(b.sellAmount) === '0'
    ) {
      res.status(400).json({ error: 'originChain, destinationChain, sellToken, buyToken and sellAmount are required' });
      return;
    }
    if (originChain === destinationChain) {
      res.status(400).json({ error: 'Choose two different networks' });
      return;
    }
    try {
      const cfg = await getCrossChainConfig(deps);
      if (!cfg.enabled) {
        res.status(503).json({ error: 'Cross-chain swaps are turned off' });
        return;
      }
      const sellToken = toZeroXToken(b.sellToken);
      const originAddress = isEvmAddr(b.originAddress) ? b.originAddress : QUOTE_PLACEHOLDER_ADDRESS;
      const params = new URLSearchParams({
        originChain: String(originChain),
        destinationChain: String(destinationChain),
        sellToken,
        buyToken: toZeroXToken(b.buyToken),
        sellAmount: String(b.sellAmount),
        originAddress,
        sortQuotesBy: b.sortBy === 'speed' ? 'speed' : 'price',
        slippageBps: String(Math.max(10, Math.min(1000, Math.round(Number(b.slippageBps) || 100)))),
        maxNumQuotes: '3',
      });
      if (isEvmAddr(b.destinationAddress)) params.set('destinationAddress', b.destinationAddress);
      if (cfg.feeWallet && cfg.feeBps > 0) {
        params.set('feeRecipient', cfg.feeWallet);
        params.set('feeBps', String(cfg.feeBps));
        params.set('feeToken', sellToken);
      }
      const r = await zeroXCrossChain<RawQuotes>('quotes', params);
      const quotes = (r.quotes || []).map((q) => summarize(q, r.issues, r.allowanceTarget)).filter((q) => q.buyAmount !== '0');
      if (!r.liquidityAvailable || quotes.length === 0) {
        res.status(422).json({ error: 'No cross-chain route for this pair and amount right now' });
        return;
      }
      res.json({
        originChain,
        destinationChain,
        quotes,
        forWallet: originAddress !== QUOTE_PLACEHOLDER_ADDRESS,
      });
    } catch (err) {
      const status = (err as { status?: number }).status;
      res.status(status && status < 600 ? status : 502).json({ error: err instanceof Error ? err.message : 'Failed to fetch cross-chain quote' });
    }
  });

  app.get('/api/swap/xchain/status', async (req: Request, res: Response) => {
    const originChain = Number(req.query.originChain);
    const originTxHash = String(req.query.originTxHash || '');
    const quoteId = String(req.query.quoteId || '');
    if (!XCHAIN_SET.has(originChain) || !/^0x[0-9a-fA-F]{64}$/.test(originTxHash)) {
      res.status(400).json({ error: 'originChain and originTxHash are required' });
      return;
    }
    try {
      const params = new URLSearchParams({ originChain: String(originChain), originTxHash });
      if (/^[\w-]{1,200}$/.test(quoteId)) params.set('quoteId', quoteId);
      const r = await zeroXCrossChain<{
        status?: string;
        bridge?: string;
        failure?: { status?: string; reason?: string; message?: string } | null;
        transactions?: Array<{ chainId?: number; txHash?: string; hash?: string; type?: string }>;
        steps?: Array<{ settledBuyAmount?: string; destinationChainId?: number }>;
      }>('status', params);
      const settled = (r.steps || []).map((s) => s.settledBuyAmount).filter(Boolean).pop() || null;
      res.json({
        status: r.status || 'unknown',
        bridge: r.bridge || null,
        failure: r.failure || null,
        settledBuyAmount: settled,
        transactions: (r.transactions || []).map((t) => ({ chainId: t.chainId ?? null, hash: t.txHash || t.hash || null, type: t.type || null })),
      });
    } catch (err) {
      const status = (err as { status?: number }).status;
      res.status(status && status < 600 ? status : 502).json({ error: err instanceof Error ? err.message : 'Failed to fetch status' });
    }
  });

  /* ---------- admin ---------- */
  app.get('/api/admin/swap/xchain', async (req, res) => {
    try {
      await requireAdmin(req, deps);
      const cfg = await getCrossChainConfig(deps, true);
      res.json({ ...cfg, maxFeeBps: MAX_FEE_BPS, apiKeySet: Boolean(getSwapFeeConfig().zeroXApiKey) });
    } catch (err) {
      fail(res, err, 'Could not load cross-chain settings');
    }
  });

  app.patch('/api/admin/swap/xchain', async (req, res) => {
    try {
      const admin = await requireAdmin(req, deps);
      const b = req.body as { enabled?: unknown; feeBps?: unknown; feeWallet?: unknown };
      const patch: Record<string, unknown> = {};
      if (b.enabled !== undefined) {
        if (typeof b.enabled !== 'boolean') throw Object.assign(new Error('enabled must be true or false'), { status: 400 });
        patch.enabled = b.enabled;
      }
      if (b.feeBps !== undefined) {
        const n = Number(b.feeBps);
        if (!Number.isInteger(n) || n < 0 || n > MAX_FEE_BPS) {
          throw Object.assign(new Error(`feeBps must be a whole number from 0 to ${MAX_FEE_BPS}`), { status: 400 });
        }
        patch.feeBps = n;
      }
      if (b.feeWallet !== undefined) {
        if (!isEvmAddr(b.feeWallet)) throw Object.assign(new Error('feeWallet must be an EVM address (0x…)'), { status: 400 });
        patch.feeWallet = b.feeWallet;
      }
      if (Object.keys(patch).length === 0) throw Object.assign(new Error('Nothing to update'), { status: 400 });
      patch.updatedBy = admin.email || admin.uid;
      patch.updatedAt = new Date().toISOString();
      await deps.getAdminFirestoreDb().doc(CONFIG_DOC).set(patch, { merge: true });
      cached = null;
      const cfg = await getCrossChainConfig(deps, true);
      res.json({ ...cfg, maxFeeBps: MAX_FEE_BPS, apiKeySet: Boolean(getSwapFeeConfig().zeroXApiKey) });
    } catch (err) {
      fail(res, err, 'Could not save cross-chain settings');
    }
  });
}
