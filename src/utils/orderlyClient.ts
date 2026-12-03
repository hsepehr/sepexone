import { etc, keygenAsync, signAsync } from '@noble/ed25519';
import { keccak256, encodeAbiParameters, parseAbiParameters } from 'viem';
import type {
  OrderlyHoldingItem,
  OrderlyOrderItem,
  OrderlyPositionItem,
} from '../types/exchange';

const ORDERLY_API_URL = 'https://api-evm.orderly.org';
export const DEFAULT_BROKER_ID = (import.meta.env.VITE_ORDERLY_BROKER_ID || 'orderly').trim();
const SECRET_STORAGE_KEY = 'sepex_orderly_secret_hex';
const BROKER_STORAGE_KEY = 'sepex_orderly_broker_id';

export const ORDERLY_VAULT_ADDRESS = '0x816f722424B49Cf1275cc86DA9840Fbd5a6167e9' as const;

export interface OrderlyChainSpec {
  chainId: number;
  name: string;
  shortName: string;
  vaultAddress: `0x${string}`;
  tokens: Array<{
    symbol: 'USDC' | 'USDT';
    address: `0x${string}`;
    decimals: number;
  }>;
}

export const ORDERLY_SUPPORTED_CHAINS: OrderlyChainSpec[] = [
  {
    chainId: 42161,
    name: 'Arbitrum',
    shortName: 'ARB',
    vaultAddress: ORDERLY_VAULT_ADDRESS,
    tokens: [
      { symbol: 'USDC', address: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', decimals: 6 },
      { symbol: 'USDT', address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', decimals: 6 },
    ],
  },
  {
    chainId: 8453,
    name: 'Base',
    shortName: 'BASE',
    vaultAddress: ORDERLY_VAULT_ADDRESS,
    tokens: [
      { symbol: 'USDC', address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6 },
    ],
  },
  {
    chainId: 10,
    name: 'Optimism',
    shortName: 'OP',
    vaultAddress: ORDERLY_VAULT_ADDRESS,
    tokens: [
      { symbol: 'USDC', address: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', decimals: 6 },
    ],
  },
  {
    chainId: 56,
    name: 'BNB Chain',
    shortName: 'BSC',
    vaultAddress: ORDERLY_VAULT_ADDRESS,
    tokens: [
      { symbol: 'USDC', address: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', decimals: 18 },
      { symbol: 'USDT', address: '0x55d398326f99059fF775485246999027B3197955', decimals: 18 },
    ],
  },
  {
    chainId: 1,
    name: 'Ethereum',
    shortName: 'ETH',
    vaultAddress: ORDERLY_VAULT_ADDRESS,
    tokens: [
      { symbol: 'USDC', address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', decimals: 6 },
      { symbol: 'USDT', address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 },
    ],
  },
];

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function getStoredBrokerId(): string {
  if (typeof window === 'undefined') return DEFAULT_BROKER_ID;
  return localStorage.getItem(BROKER_STORAGE_KEY) || DEFAULT_BROKER_ID;
}

export function setStoredBrokerId(brokerId: string): void {
  if (typeof window === 'undefined') return;
  localStorage.setItem(BROKER_STORAGE_KEY, brokerId.trim() || DEFAULT_BROKER_ID);
}

export function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  const digits = [0];
  for (let i = 0; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let res = '';
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) res += BASE58_ALPHABET[0];
  for (let i = digits.length - 1; i >= 0; i--) res += BASE58_ALPHABET[digits[i]];
  return res;
}

export function deriveOrderlyAccountId(evmAddress: string, brokerId = DEFAULT_BROKER_ID): string {
  const encoded = encodeAbiParameters(parseAbiParameters('address, bytes32'), [
    evmAddress as `0x${string}`,
    keccak256(new TextEncoder().encode(brokerId)),
  ]);
  return keccak256(encoded);
}

export function hashOrderlyIdentifier(value: string): `0x${string}` {
  return keccak256(new TextEncoder().encode(value));
}

export function hasStoredOrderlySecret(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(
    localStorage.getItem(SECRET_STORAGE_KEY) || sessionStorage.getItem(SECRET_STORAGE_KEY),
  );
}

export function clearStoredOrderlySession(): void {
  if (typeof window === 'undefined') return;
  localStorage.removeItem(SECRET_STORAGE_KEY);
  localStorage.removeItem('sepex_orderly_account_id');
  localStorage.removeItem('sepex_orderly_public_key');
  sessionStorage.removeItem(SECRET_STORAGE_KEY);
}

export async function generateOrderlyTradingKeyPair(): Promise<{
  publicKeyBase58: string;
  orderlyKey: string;
  secretHex: string;
}> {
  const { secretKey, publicKey } = await keygenAsync();
  const publicKeyBase58 = encodeBase58(publicKey);
  const secretHex = etc.bytesToHex(secretKey);
  if (typeof window !== 'undefined') {
    localStorage.setItem(SECRET_STORAGE_KEY, secretHex);
    sessionStorage.setItem(SECRET_STORAGE_KEY, secretHex);
  }
  return {
    publicKeyBase58,
    orderlyKey: `ed25519:${publicKeyBase58}`,
    secretHex,
  };
}

export async function getOrderlyRegistrationNonce(): Promise<string> {
  const res = await fetch(`${ORDERLY_API_URL}/v1/registration_nonce`);
  const json = (await res.json()) as { data?: { registration_nonce?: string } };
  return json.data?.registration_nonce || String(Date.now());
}

export async function fetchOrderlyAccount(
  evmAddress: string,
  brokerId = DEFAULT_BROKER_ID,
): Promise<{ exists: boolean; accountId?: string }> {
  try {
    const res = await fetch(
      `${ORDERLY_API_URL}/v1/get_account?address=${encodeURIComponent(evmAddress)}&broker_id=${encodeURIComponent(brokerId)}`,
    );
    const json = (await res.json()) as { success?: boolean; data?: { account_id?: string } };
    if (json.success && json.data?.account_id) {
      return { exists: true, accountId: json.data.account_id };
    }
  } catch {
    // fallback
  }
  return { exists: false };
}

export async function discoverOrderlyAccounts(
  evmAddress: string,
): Promise<Array<{ brokerId: string; accountId: string }>> {
  if (!evmAddress || !evmAddress.startsWith('0x')) return [];
  const candidates = Array.from(
    new Set([getStoredBrokerId(), 'paisa', 'orderly', 'woofi_pro'].filter(Boolean)),
  );
  const found: Array<{ brokerId: string; accountId: string }> = [];
  await Promise.all(
    candidates.map(async (brokerId) => {
      const res = await fetchOrderlyAccount(evmAddress, brokerId);
      if (res.exists && res.accountId) {
        found.push({ brokerId, accountId: res.accountId });
      }
    }),
  );
  return found;
}

export async function submitOrderlyRegisterAccount(payload: {
  message: {
    brokerId: string;
    chainId: number;
    timestamp: number;
    registrationNonce: number | string;
    chainType: 'EVM';
  };
  signature: string;
  userAddress: string;
}): Promise<string> {
  const res = await fetch(`${ORDERLY_API_URL}/v1/register_account`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const json = (await res.json()) as {
    success?: boolean;
    message?: string;
    data?: { account_id?: string };
  };
  if (!res.ok || !json.success || !json.data?.account_id) {
    throw new Error(json.message || 'Futures account registration failed');
  }
  return json.data.account_id;
}

export async function submitOrderlyAddKey(payload: {
  message: {
    brokerId: string;
    chainId: number;
    orderlyKey: string;
    scope: string;
    timestamp: number;
    expiration: number;
    chainType: 'EVM';
  };
  signature: string;
  userAddress: string;
}): Promise<void> {
  const res = await fetch(`${ORDERLY_API_URL}/v1/orderly_key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const json = (await res.json()) as { success?: boolean; message?: string };
  if (!res.ok || !json.success) {
    throw new Error(json.message || 'Futures trading key registration failed');
  }
}

export function buildOrderlySignHeaders(params: {
  accountId: string;
  orderlyKey: string;
  method: string;
  path: string;
  body?: string;
}) {
  const timestamp = Date.now();
  const message = `${timestamp}${params.method.toUpperCase()}${params.path}${params.body || ''}`;
  return { timestamp, message };
}

export async function signOrderlyRequest(params: {
  accountId: string;
  orderlyKey: string;
  method: string;
  path: string;
  body?: string;
}): Promise<Record<string, string>> {
  const secretHex =
    typeof window !== 'undefined'
      ? localStorage.getItem(SECRET_STORAGE_KEY) || sessionStorage.getItem(SECRET_STORAGE_KEY)
      : null;
  if (!secretHex) {
    throw new Error('Futures trading key not active. Please re-activate it in your profile.');
  }
  const { timestamp, message } = buildOrderlySignHeaders(params);
  const sigBytes = await signAsync(new TextEncoder().encode(message), etc.hexToBytes(secretHex));
  const base64Url = btoa(String.fromCharCode(...sigBytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return {
    'orderly-account-id': params.accountId,
    'orderly-key': params.orderlyKey,
    'orderly-timestamp': String(timestamp),
    'orderly-signature': base64Url,
  };
}

export async function fetchOrderlyHoldings(
  accountId: string,
  publicKeyBase58: string,
): Promise<{ holdings: OrderlyHoldingItem[]; authValid: boolean; errorMessage?: string }> {
  if (!accountId || !publicKeyBase58 || !hasStoredOrderlySecret()) {
    return { holdings: [], authValid: false, errorMessage: 'Futures trading key not active in this browser.' };
  }
  const path = '/v1/client/holding';
  const headers = await signOrderlyRequest({
    accountId,
    orderlyKey: `ed25519:${publicKeyBase58}`,
    method: 'GET',
    path,
  });
  const res = await fetch(`${ORDERLY_API_URL}${path}`, { headers });
  const json = (await res.json()) as {
    success?: boolean;
    message?: string;
    data?: { holding?: OrderlyHoldingItem[] };
  };
  if (!res.ok || !json.success) {
    return {
      holdings: [],
      authValid: false,
      errorMessage: json.message || `Futures account auth rejected (${res.status})`,
    };
  }
  return { holdings: json.data?.holding || [], authValid: true };
}

export async function fetchOrderlyPositions(
  accountId: string,
  publicKeyBase58: string,
): Promise<OrderlyPositionItem[]> {
  if (!accountId || !publicKeyBase58 || !hasStoredOrderlySecret()) return [];
  const path = '/v1/positions';
  const headers = await signOrderlyRequest({
    accountId,
    orderlyKey: `ed25519:${publicKeyBase58}`,
    method: 'GET',
    path,
  });
  const res = await fetch(`${ORDERLY_API_URL}${path}`, { headers });
  const json = (await res.json()) as { success?: boolean; data?: { rows?: OrderlyPositionItem[] } };
  if (!res.ok || !json.success) return [];
  return (json.data?.rows || []).filter((p) => Number(p.position_qty) !== 0);
}

export async function fetchOrderlyOpenOrders(
  accountId: string,
  publicKeyBase58: string,
): Promise<OrderlyOrderItem[]> {
  if (!accountId || !publicKeyBase58 || !hasStoredOrderlySecret()) return [];
  const path = '/v1/orders?status=INCOMPLETE';
  const headers = await signOrderlyRequest({
    accountId,
    orderlyKey: `ed25519:${publicKeyBase58}`,
    method: 'GET',
    path,
  });
  const res = await fetch(`${ORDERLY_API_URL}${path}`, { headers });
  const json = (await res.json()) as { success?: boolean; data?: { rows?: OrderlyOrderItem[] } };
  if (!res.ok || !json.success) return [];
  return json.data?.rows || [];
}
