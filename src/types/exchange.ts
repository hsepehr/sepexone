export type { Language } from '../i18n';

export type NavSection = 'swap' | 'tokens' | 'spot' | 'futures' | 'pools' | 'staking' | 'points' | 'gifts' | 'charity' | 'portfolio' | 'profile' | 'admin';

export interface UserProfile {
  uid: string;
  displayName: string;
  role: 'user' | 'admin';
  evmAddress?: string;
  tonAddress?: string;
  orderlyAccountId?: string;
  telegramId?: string;
  authProviders?: string[];
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface ListedToken {
  id: string;
  symbol: string;
  name: string;
  chain: 'TON' | 'EVM';
  chainId: number;
  contractAddress: string;
  decimals: number;
  logoUrl?: string;
  verified: boolean;
  isCustomLiquidity?: boolean;
  poolAddress?: string;
  feeBps?: number;
  isActive: boolean;
  listedBy: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface CustomPool {
  id: string;
  chain: 'TON' | 'EVM';
  dexProtocol: 'STONFI' | 'OMNISTON' | 'UNISWAP_V3';
  poolAddress: string;
  token0Symbol: string;
  token0Address: string;
  token1Symbol: string;
  token1Address: string;
  feeBps: number;
  aprEstimate: number;
  initialTvlUsd?: number;
  farmingEnabled: boolean;
  txHash?: string;
  createdBy: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface StakingPool {
  id: string;
  title: string;
  assetSymbol: string;
  rewardSymbol: string;
  chain: 'TON' | 'EVM';
  protocolName: string;
  contractAddress: string;
  apyPercent: number;
  lockDays: number;
  minStake: number;
  isActive: boolean;
  createdBy: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type TxType =
  | 'SWAP'
  | 'FUTURES_DEPOSIT'
  | 'FUTURES_WITHDRAW'
  | 'ADD_LP'
  | 'CREATE_POOL'
  | 'STAKE'
  | 'UNSTAKE';

export interface TxHistoryItem {
  id: string;
  uid: string;
  type: TxType;
  chain: 'TON' | 'EVM' | 'ORDERLY';
  assetIn: string;
  assetOut?: string;
  amountIn: string;
  amountOut?: string;
  txHash: string;
  status: 'pending' | 'confirmed' | 'failed';
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface OrderlyMarketRow {
  symbol: string;
  index_price?: number;
  mark_price?: number;
  '24h_open'?: number;
  '24h_close'?: number;
  '24h_high'?: number;
  '24h_low'?: number;
  '24h_volume'?: number;
  '24h_amount'?: number;
  est_funding_rate?: number;
  open_interest?: number;
}

export interface TonBalanceInfo {
  symbol: string;
  name: string;
  balance: string;
  rawBalance: string;
  usdPrice: number;
  usdValue: number;
}

export interface JettonBalanceItem {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  balance: string;
  rawBalance: string;
  usdPrice: number;
  usdValue: number;
  logoUrl: string;
}

export interface EvmBalanceItem {
  chainId: number;
  chainName: string;
  symbol: string;
  address: string;
  balance: string;
}

export interface OrderlyHoldingItem {
  token: string;
  holding: number;
  frozen: number;
  pending_short?: number;
}

export interface OrderlyPositionItem {
  symbol: string;
  position_qty: number;
  average_open_price: number;
  mark_price: number;
  unsettled_pnl: number;
  est_liq_price: number | null;
  cost_position: number;
}

export interface OrderlyOrderItem {
  order_id: number;
  symbol: string;
  side: 'BUY' | 'SELL';
  type: string;
  price: number | null;
  quantity: number;
  executed: number;
  status: string;
  created_time: number;
}

export interface StakingConfig {
  id: string;
  dailyEmissionPaisa: number;
  treasuryAddress: string;
  jvaultPoolAddress: string;
  paisaMasterAddress: string;
  minWithdrawalPaisa?: number;
  withdrawalFeePaisa?: number;
  lastEpochDate?: string;
  lastEpochRatePercent?: number;
  updatedBy: string;
  updatedAt?: unknown;
}

export interface StakingPlan {
  id: string;
  label: string;
  lockDays: number;
  multiplier: number;
  minStake: number;
  isActive: boolean;
  createdBy: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface StakingPosition {
  id: string;
  uid: string;
  walletAddress: string;
  planId: string;
  planLabel: string;
  amountPaisa: number;
  multiplier: number;
  effectivePower: number;
  lockDays: number;
  unlockAt: unknown;
  accruedRewardPaisa: number;
  claimedRewardPaisa: number;
  depositTxHash: string;
  lastEpochDate?: string;
  status: 'active' | 'withdrawn';
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface StakeLedgerItem {
  id: string;
  planId: string;
  amountPaisa: number;
  effectivePower: number;
  status: 'active' | 'withdrawn';
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface StakingEpoch {
  id: string;
  epochDate: string;
  dailyEmissionPaisa: number;
  networkEffectivePower: number;
  dailyRatePercent: number;
  positionsCredited: number;
  executedBy: string;
  createdAt?: unknown;
}

export interface StakingWithdrawal {
  id: string;
  uid: string;
  positionId: string;
  walletAddress: string;
  kind: 'reward' | 'principal';
  grossAmountPaisa?: number;
  feePaisa?: number;
  amountPaisa: number;
  status: 'pending' | 'paid' | 'rejected';
  payoutTxHash?: string;
  adminNote?: string;
  processedBy?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface StakingRewardLog {
  id: string;
  uid: string;
  positionId: string;
  epochDate: string;
  amountPaisa: number;
  effectivePower: number;
  dailyRatePercent: number;
  source: 'cron' | 'admin';
  createdAt?: unknown;
}

