/** Answers of /api/staking/* (server/staking/pools.ts). Amounts are in the token's smallest units. */
export interface StakingPlanView {
  id: string;
  label: string;
  lockDays: number;
  multiplier: number;
  minStake: string;
  active: boolean;
}
export interface StakingPoolView {
  asset: string;
  name: string;
  decimals: number;
  networks: string[];
  /** takes new stakes */
  active: boolean;
  dailyReward: string;
  staked: string;
  /** staked amounts x plan multipliers, without the old on-chain PAISA positions */
  power: string;
  stakers: number;
  lastEpoch: string | null;
  plans: StakingPlanView[];
}
export interface Stake {
  id: string;
  asset: string;
  planLabel: string;
  amount: string;
  multiplier: number;
  lockDays: number;
  unlockAt: string;
  earned: string;
  status: 'active' | 'closed';
  createdAt: string;
}
export interface StakeReward {
  asset: string;
  date: string;
  amount: string;
  paid: boolean;
  /** what earned it */
  staked: string;
}
/** One user's stakes in one token, added up. */
export interface StakeSummary {
  asset: string;
  decimals: number;
  staked: string;
  earned: string;
  /** part of `earned` that reached the exchange balance */
  paid: string;
}
