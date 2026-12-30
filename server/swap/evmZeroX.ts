// EVM swaps through the 0x Swap API v2 (AllowanceHolder flow). The platform fee is added by the
// server (swapFeeRecipient / swapFeeBps), so the browser can never remove or change it.
import { getSwapFeeConfig } from './config.ts';

const ZEROX_BASE = 'https://api.0x.org/swap/allowance-holder';
export const ZEROX_NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';

export const ZEROX_CHAINS = new Set([1, 10, 56, 8453, 42161]);

export function toZeroXToken(addr: string): string {
  return addr.toLowerCase() === ZERO_ADDR ? ZEROX_NATIVE : addr;
}

export interface ZeroXResponse {
  liquidityAvailable?: boolean;
  buyAmount?: string;
  minBuyAmount?: string;
  totalNetworkFee?: string | null;
  issues?: { allowance?: { actual?: string; spender?: string } | null } | null;
  route?: { fills?: Array<{ source?: string }> };
  transaction?: { to?: string; data?: string; value?: string; gas?: string | null };
  name?: string;
  message?: string;
}

async function call(kind: 'price' | 'quote', params: Record<string, string>, timeoutMs = 8000): Promise<ZeroXResponse> {
  const fee = getSwapFeeConfig();
  if (!fee.zeroXApiKey) throw new Error('ZEROX_API_KEY is not set');
  const qs = new URLSearchParams(params);
  if (fee.evmFeeWallet && fee.evmFeeBps > 0) {
    qs.set('swapFeeRecipient', fee.evmFeeWallet);
    qs.set('swapFeeBps', String(fee.evmFeeBps));
    qs.set('swapFeeToken', params.sellToken);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${ZEROX_BASE}/${kind}?${qs.toString()}`, {
      headers: { '0x-api-key': fee.zeroXApiKey, '0x-version': 'v2', Accept: 'application/json' },
      signal: controller.signal,
    });
    const text = await res.text();
    const json = (text ? JSON.parse(text) : {}) as ZeroXResponse;
    if (!res.ok) throw new Error(json.message || json.name || `The swap service answered ${res.status}`);
    return json;
  } finally {
    clearTimeout(timer);
  }
}

export function zeroXPrice(p: { chainId: number; sellToken: string; buyToken: string; sellAmount: string; taker?: string }) {
  const params: Record<string, string> = {
    chainId: String(p.chainId),
    sellToken: toZeroXToken(p.sellToken),
    buyToken: toZeroXToken(p.buyToken),
    sellAmount: p.sellAmount,
  };
  if (p.taker) params.taker = p.taker;
  return call('price', params);
}

export function zeroXQuote(p: {
  chainId: number;
  sellToken: string;
  buyToken: string;
  sellAmount: string;
  taker: string;
  slippageBps: number;
}) {
  return call('quote', {
    chainId: String(p.chainId),
    sellToken: toZeroXToken(p.sellToken),
    buyToken: toZeroXToken(p.buyToken),
    sellAmount: p.sellAmount,
    taker: p.taker,
    slippageBps: String(Math.max(10, Math.min(2000, Math.round(p.slippageBps)))),
  });
}

export function zeroXSources(r: ZeroXResponse): string {
  const names = Array.from(new Set((r.route?.fills || []).map((f) => (f.source || '').replace(/_/g, ' ')).filter(Boolean)));
  return names.slice(0, 3).join(' + ') || '0x';
}

// ---------------------------------------------------------------------------------------------
// Gasless API v2: the user signs EIP-712 messages and 0x's relayer pays the gas, taking the
// equivalent from the sell token. Only non-native sell tokens. Our fee is added here as well.

export interface Eip712Payload {
  types: Record<string, Array<{ name: string; type: string }>>;
  domain: Record<string, unknown>;
  message: Record<string, unknown>;
  primaryType: string;
}
export interface GaslessQuote {
  liquidityAvailable?: boolean;
  buyAmount?: string;
  minBuyAmount?: string;
  sellAmount?: string;
  fees?: { gasFee?: { amount?: string; token?: string } | null } | null;
  issues?: { allowance?: { actual?: string; spender?: string } | null; balance?: unknown } | null;
  approval?: { type: string; hash: string; eip712: Eip712Payload } | null;
  trade?: { type: string; hash: string; eip712: Eip712Payload } | null;
  name?: string;
  message?: string;
}

async function gaslessFetch<T>(path: string, init?: RequestInit, timeoutMs = 10000): Promise<T> {
  const fee = getSwapFeeConfig();
  if (!fee.zeroXApiKey) throw new Error('ZEROX_API_KEY is not set');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`https://api.0x.org/gasless/${path}`, {
      ...init,
      headers: {
        '0x-api-key': fee.zeroXApiKey,
        '0x-version': 'v2',
        Accept: 'application/json',
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      },
      signal: controller.signal,
    });
    const text = await res.text();
    const json = (text ? JSON.parse(text) : {}) as T & { name?: string; message?: string };
    if (!res.ok) throw new Error(json.name || json.message || `The swap service answered ${res.status}`);
    return json;
  } finally {
    clearTimeout(timer);
  }
}

export function zeroXGaslessQuote(p: {
  chainId: number;
  sellToken: string;
  buyToken: string;
  sellAmount: string;
  taker: string;
  slippageBps: number;
}) {
  const fee = getSwapFeeConfig();
  const qs = new URLSearchParams({
    chainId: String(p.chainId),
    sellToken: p.sellToken,
    buyToken: toZeroXToken(p.buyToken),
    sellAmount: p.sellAmount,
    taker: p.taker,
    slippageBps: String(Math.max(10, Math.min(2000, Math.round(p.slippageBps)))),
  });
  if (fee.evmFeeWallet && fee.evmFeeBps > 0) {
    qs.set('swapFeeRecipient', fee.evmFeeWallet);
    qs.set('swapFeeBps', String(fee.evmFeeBps));
    qs.set('swapFeeToken', p.sellToken);
  }
  return gaslessFetch<GaslessQuote>(`quote?${qs.toString()}`);
}

export function zeroXGaslessSubmit(body: unknown) {
  return gaslessFetch<{ tradeHash?: string }>('submit', { method: 'POST', body: JSON.stringify(body) });
}

export function zeroXGaslessStatus(tradeHash: string, chainId: number) {
  return gaslessFetch<{
    status?: string;
    reason?: string;
    transactions?: Array<{ hash?: string }>;
  }>(`status/${encodeURIComponent(tradeHash)}?chainId=${chainId}`);
}
