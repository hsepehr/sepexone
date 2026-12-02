import { getAddress } from 'viem';

export interface SwapAsset {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  logoUrl?: string;
  usdPrice?: number | null;
  verified?: boolean;
  isCustomListed?: boolean;
  chainId?: number;
  /** Address as the admin listing spells it, when STON.fi uses another format. */
  alias?: string;
}

export const TON_NATIVE = 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c';
export const EVM_NATIVE = '0x0000000000000000000000000000000000000000';

const TW = 'https://raw.githubusercontent.com/trustwallet/assets/master/blockchains';

export const EVM_SWAP_CHAINS = [
  { id: 56, name: 'BNB Chain', short: 'BSC', tw: 'smartchain' },
  { id: 42161, name: 'Arbitrum', short: 'ARB', tw: 'arbitrum' },
  { id: 8453, name: 'Base', short: 'BASE', tw: 'base' },
  { id: 10, name: 'Optimism', short: 'OP', tw: 'optimism' },
  { id: 1, name: 'Ethereum', short: 'ETH', tw: 'ethereum' },
] as const;

export function chainLogo(chainId: number | 'TON'): string {
  if (chainId === 'TON') return `${TW}/ton/info/logo.png`;
  const c = EVM_SWAP_CHAINS.find((x) => x.id === chainId);
  return c ? `${TW}/${c.tw}/info/logo.png` : '';
}

/** Trust Wallet's public asset repo has logos for almost every listed token. */
export function guessLogo(chain: 'TON' | 'EVM', address: string, chainId?: number): string {
  if (chain === 'TON') {
    if (address === TON_NATIVE) return `${TW}/ton/info/logo.png`;
    return `${TW}/ton/assets/${address}/logo.png`;
  }
  const c = EVM_SWAP_CHAINS.find((x) => x.id === chainId);
  if (!c) return '';
  if (address.toLowerCase() === EVM_NATIVE) {
    // L2s use ETH as their native coin.
    return c.id === 56 ? `${TW}/smartchain/info/logo.png` : `${TW}/ethereum/info/logo.png`;
  }
  try {
    return `${TW}/${c.tw}/assets/${getAddress(address)}/logo.png`;
  } catch {
    return '';
  }
}

export const DEFAULT_TON_ASSETS: SwapAsset[] = [
  { address: TON_NATIVE, symbol: 'TON', name: 'Toncoin', decimals: 9, verified: true },
  {
    address: 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs',
    symbol: 'USD₮',
    name: 'Tether USD',
    decimals: 6,
    verified: true,
  },
  {
    address: 'EQAvlWFDxGF2lXm67y4yzC17wYKD9A0guwPkMs1gOsM__NOT',
    symbol: 'NOT',
    name: 'Notcoin',
    decimals: 9,
    verified: true,
  },
];

const evm = (chainId: number, address: string, symbol: string, name: string, decimals: number): SwapAsset => ({
  address,
  symbol,
  name,
  decimals,
  verified: true,
  chainId,
});

export const DEFAULT_EVM_ASSETS_BY_CHAIN: Record<number, SwapAsset[]> = {
  56: [
    evm(56, EVM_NATIVE, 'BNB', 'BNB', 18),
    evm(56, '0x55d398326f99059fF775485246999027B3197955', 'USDT', 'Tether USD', 18),
    evm(56, '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d', 'USDC', 'USD Coin', 18),
    evm(56, '0x2170Ed0880ac9A755fd29B2688956BD959F933F8', 'ETH', 'Binance-Peg Ethereum', 18),
    evm(56, '0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c', 'BTCB', 'Bitcoin BEP2', 18),
    evm(56, '0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82', 'CAKE', 'PancakeSwap', 18),
  ],
  42161: [
    evm(42161, EVM_NATIVE, 'ETH', 'Ether', 18),
    evm(42161, '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', 'USDC', 'USD Coin', 6),
    evm(42161, '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', 'USDT', 'Tether USD', 6),
    evm(42161, '0x912CE59144191C1204E64559FE8253a0e49E6548', 'ARB', 'Arbitrum', 18),
    evm(42161, '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f', 'WBTC', 'Wrapped BTC', 8),
  ],
  8453: [
    evm(8453, EVM_NATIVE, 'ETH', 'Ether', 18),
    evm(8453, '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', 'USDC', 'USD Coin', 6),
    evm(8453, '0x4200000000000000000000000000000000000006', 'WETH', 'Wrapped Ether', 18),
  ],
  10: [
    evm(10, EVM_NATIVE, 'ETH', 'Ether', 18),
    evm(10, '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', 'USDC', 'USD Coin', 6),
    evm(10, '0x94b008aA00579c1307B0EF2c499aD98a8ce58e58', 'USDT', 'Tether USD', 6),
    evm(10, '0x4200000000000000000000000000000000000042', 'OP', 'Optimism', 18),
  ],
  1: [
    evm(1, EVM_NATIVE, 'ETH', 'Ether', 18),
    evm(1, '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 'USDC', 'USD Coin', 6),
    evm(1, '0xdAC17F958D2ee523a2206206994597C13D831ec7', 'USDT', 'Tether USD', 6),
    evm(1, '0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599', 'WBTC', 'Wrapped BTC', 8),
  ],
};

export function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function formatAmount(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n === 0) return '0';
  const abs = Math.abs(n);
  if (abs < 0.000001) return n.toPrecision(2);
  if (abs < 1) return Number(n.toPrecision(6)).toString();
  return n.toLocaleString('en-US', { maximumFractionDigits: abs >= 1000 ? 2 : 6 });
}

export function formatUsd(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n <= 0) return '';
  if (n < 0.01) return '<$0.01';
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
