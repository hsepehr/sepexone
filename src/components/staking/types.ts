/** Answers of /api/staking/* (server/staking/pools.ts). Amounts are in the token's smallest units. */
export interface StakingPlanView {
  id: string;
  label: string;
  lockDays: number;
  /** percent a year, simple interest; an admin can change it, also for running stakes */
  rate: number;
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
  /** what new stakes can still be promised */
  rewardsPool: string;
  staked: string;
  stakers: number;
  lastEpoch: string | null;
  plans: StakingPlanView[];
}
export interface Stake {
  id: string;
  asset: string;
  planLabel: string;
  amount: string;
  /** the plan's percent a year now; null for a stake that ended before plans had rates */
  rate: number | null;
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
