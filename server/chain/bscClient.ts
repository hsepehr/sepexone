/**
 * BNB Smart Chain (BSC, chain id 56) access over plain JSON-RPC, by ADDRESS only. No keys here.
 * The interface is small on purpose so tests can replace it with a fake.
 */
import {
  createPublicClient,
  erc20Abi,
  fallback,
  getAddress,
  http,
  isAddress,
  type Hex,
  type PublicClient,
} from 'viem';
import { bsc } from 'viem/chains';

export const BSC_CHAIN_ID = 56;
/** keccak256("Transfer(address,address,uint256)") */
export const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

export interface BscLog {
  address: string; // lowercase
  topics: string[];
  data: string;
  logIndex: number;
}

export interface BscReceipt {
  status: 'success' | 'reverted';
  blockNumber: bigint;
  from: string; // lowercase
  to: string | null; // lowercase
  logs: BscLog[];
}

export interface BscTx {
  from: string; // lowercase
  to: string | null; // lowercase
  value: bigint;
  blockNumber: bigint | null;
}

export interface BscClient {
  getBalance(address: string): Promise<bigint>;
  getTokenBalance(token: string, address: string): Promise<bigint>;
  /** Nonce of the next transaction ('latest' block). */
  getTransactionCount(address: string): Promise<number>;
  getGasPrice(): Promise<bigint>;
  estimateGas(tx: { from: string; to: string; value?: bigint; data?: string }): Promise<bigint>;
  sendRawTransaction(raw: string): Promise<string>;
  getTransactionReceipt(hash: string): Promise<BscReceipt | null>;
  getTransaction(hash: string): Promise<BscTx | null>;
  getBlockNumber(): Promise<bigint>;
  tokenMeta(token: string): Promise<{ decimals: number; symbol: string }>;
  /** EOA signatures and smart-contract wallets (ERC-1271 / ERC-6492). */
  verifyMessage(address: string, message: string, signature: string): Promise<boolean>;
}

/** "0xAbC..." -> "0xabc..." or null if it is not a valid 20-byte address (bad checksum included). */
export function normalizeEvmAddress(input: string): string | null {
  const s = String(input || '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(s)) return null;
  // Mixed case must be a valid EIP-55 checksum; all-lower / all-upper is accepted as is.
  const body = s.slice(2);
  const mixed = body !== body.toLowerCase() && body !== body.toUpperCase();
  if (mixed && !isAddress(s, { strict: true })) return null;
  return s.toLowerCase();
}

export const checksum = (lower: string) => getAddress(lower);

const lower = (a: string | null | undefined) => (a ? a.toLowerCase() : null);

function isNotFound(err: unknown): boolean {
  const name = (err as { name?: string }).name || '';
  return /NotFound/i.test(name);
}

export function rpcUrls(): string[] {
  const list = (process.env.BSC_RPC_URL || '').split(',').map((u) => u.trim()).filter(Boolean);
  return list.length ? list : ['https://bsc-dataseed.bnbchain.org', 'https://bsc-dataseed1.defibit.io'];
}

export function createBscClient(urls: string[] = rpcUrls()): BscClient {
  const transport = urls.length === 1 ? http(urls[0], { retryCount: 3 }) : fallback(urls.map((u) => http(u, { retryCount: 2 })));
  const pc = createPublicClient({ chain: bsc, transport }) as PublicClient;
  return {
    getBalance: (address) => pc.getBalance({ address: address as Hex }),
    getTokenBalance: (token, address) =>
      pc.readContract({ address: token as Hex, abi: erc20Abi, functionName: 'balanceOf', args: [address as Hex] }),
    getTransactionCount: (address) => pc.getTransactionCount({ address: address as Hex, blockTag: 'latest' }),
    getGasPrice: () => pc.getGasPrice(),
    estimateGas: (tx) =>
      pc.estimateGas({ account: tx.from as Hex, to: tx.to as Hex, value: tx.value, data: tx.data as Hex | undefined }),
    sendRawTransaction: (raw) => pc.sendRawTransaction({ serializedTransaction: raw as Hex }),
    getTransactionReceipt: async (hash) => {
      try {
        const r = await pc.getTransactionReceipt({ hash: hash as Hex });
        return {
          status: r.status,
          blockNumber: r.blockNumber,
          from: r.from.toLowerCase(),
          to: lower(r.to),
          logs: r.logs.map((l) => ({ address: l.address.toLowerCase(), topics: [...l.topics], data: l.data, logIndex: l.logIndex })),
        };
      } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
      }
    },
    getTransaction: async (hash) => {
      try {
        const t = await pc.getTransaction({ hash: hash as Hex });
        return { from: t.from.toLowerCase(), to: lower(t.to), value: t.value, blockNumber: t.blockNumber };
      } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
      }
    },
    getBlockNumber: () => pc.getBlockNumber(),
    tokenMeta: async (token) => {
      const [decimals, symbol] = await Promise.all([
        pc.readContract({ address: token as Hex, abi: erc20Abi, functionName: 'decimals' }),
        pc.readContract({ address: token as Hex, abi: erc20Abi, functionName: 'symbol' }),
      ]);
      return { decimals: Number(decimals), symbol: String(symbol) };
    },
    verifyMessage: (address, message, signature) =>
      pc.verifyMessage({ address: address as Hex, message, signature: signature as Hex }),
  };
}
