import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { authedGet } from '../../firebase';
import type { Words } from '../../lib/charity';

export interface AssetInfo {
  code: string;
  decimals: number;
  fee?: string;
  min?: string;
  minDeposit?: string;
}
export interface BscAssetInfo {
  code: string;
  decimals: number;
  contract: string | null;
  onchainDecimals: number;
  depositsEnabled: boolean;
  withdrawalsEnabled: boolean;
  minDeposit: string;
  min: string;
  fee: string;
  dailyCap: string;
}
export interface BscInfo {
  depositAddress: string | null;
  confirmations: number;
  assets: BscAssetInfo[];
}
export interface LinkedWallet {
  address: string;
  raw: string;
  chain: string;
  /** payouts to it are instant from this time on (24 h after it was linked) */
  readyAt?: string;
}
export interface Withdrawal {
  id: string;
  asset: string;
  network?: 'TON' | 'BSC';
  amount: string;
  netAmount: string;
  toAddress: string;
  toVerified: boolean;
  status: string;
  availableAt: string;
  txHash: string | null;
  createdAt: string;
}
export interface BalanceRow {
  asset: string;
  kind: string;
  sub: string;
  balance: string;
}
export type RecipientType = 'account' | 'email' | 'telegram' | 'wallet';
export interface TransferAsset {
  code: string;
  decimals: number;
  minAmount: string;
  dailyCap: string;
}
export interface TransferMe {
  accountNo: string;
  enabled: boolean;
  maxPerDay: number;
  assets: TransferAsset[];
  usedToday: { count: number; byAsset: Record<string, string> };
}
export interface TransferRow {
  id: string;
  direction: 'in' | 'out';
  asset: string;
  decimals: number;
  amount: string;
  counterparty: { label: string; accountNo: string };
  via: RecipientType;
  note: string | null;
  /** Only on transfers to a project, which can still be on their way. */
  status?: 'pending' | 'completed';
  createdAt: string;
}

/** Leema Gift: a share received, a gift sent, or what came back of it. */
export interface GiftMove {
  id: string;
  what: 'received' | 'sent' | 'returned';
  asset: string;
  decimals: number;
  amount: string;
  from: string | null;
  title: string;
  at: string;
}

/** Charity: a donation (or one an admin deleted, whose money came back), or a payout and what came back of it when this account does the buying. */
export interface CharityMove {
  id: string;
  what: 'given' | 'refund' | 'payout' | 'return';
  asset: string;
  decimals: number;
  amount: string;
  title: Words;
  at: string;
}

/** Everything the exchange account needs: balances, deposit/withdraw config, transfers, history. */
export function useExchangeFunds() {
  const { user } = useAuthBridge();
  const [depositInfo, setDepositInfo] = useState<{
    address: string;
    assets: AssetInfo[];
  } | null>(null);
  const [depositUnavailable, setDepositUnavailable] = useState('');
  const [wdAssets, setWdAssets] = useState<AssetInfo[]>([]);
  /** an admin checks this account's next withdrawal (its first one) */
  const [needsApproval, setNeedsApproval] = useState(false);
  const [balances, setBalances] = useState<BalanceRow[]>([]);
  const [wallets, setWallets] = useState<LinkedWallet[]>([]);
  const [bscInfo, setBscInfo] = useState<BscInfo | null>(null);
  const [withdrawals, setWithdrawals] = useState<Withdrawal[]>([]);
  const [transferMe, setTransferMe] = useState<TransferMe | null>(null);
  const [transferUnavailable, setTransferUnavailable] = useState('');
  const [transfers, setTransfers] = useState<TransferRow[]>([]);
  const [gifts, setGifts] = useState<GiftMove[]>([]);
  const [charity, setCharity] = useState<CharityMove[]>([]);
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(async () => {
    if (!user) return;
    const [dep, cfg, bal, wl, wds, me, trs, bsc] = await Promise.all([
      authedGet<{ address: string; assets: AssetInfo[] }>('/api/deposit/info'),
      authedGet<{ assets: AssetInfo[]; needsApproval?: boolean }>('/api/withdrawal/config'),
      authedGet<{ balances: BalanceRow[] }>('/api/ledger/balances'),
      authedGet<{ wallets: LinkedWallet[] }>('/api/wallet/links'),
      authedGet<{ withdrawals: Withdrawal[] }>('/api/withdrawals'),
      authedGet<TransferMe>('/api/transfers/me'),
      authedGet<{ transfers: TransferRow[]; gifts?: GiftMove[]; charity?: CharityMove[] }>('/api/transfers'),
      authedGet<BscInfo>('/api/bsc/info'),
    ]).catch(() => [] as never);
    if (!dep) return;
    if (dep.status === 503) setDepositUnavailable(dep.data.error || 'Deposits are not available yet');
    else if (dep.ok) {
      setDepositInfo(dep.data);
      setDepositUnavailable('');
    }
    if (cfg.ok) {
      setWdAssets(cfg.data.assets || []);
      setNeedsApproval(Boolean(cfg.data.needsApproval));
    }
    if (bal.ok) setBalances(bal.data.balances || []);
    if (wl.ok) setWallets(wl.data.wallets || []);
    if (wds.ok) setWithdrawals(wds.data.withdrawals || []);
    if (me.ok) {
      setTransferMe(me.data);
      setTransferUnavailable('');
    } else if (me.status === 503) setTransferUnavailable(me.data.error || 'Not available yet');
    if (trs.ok) {
      setTransfers(trs.data.transfers || []);
      setGifts(trs.data.gifts || []);
      setCharity(trs.data.charity || []);
    }
    if (bsc?.ok) setBscInfo(bsc.data);
    setLoaded(true);
  }, [user]);

  useEffect(() => {
    void load();
  }, [load]);

  const decimalsOf = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of [...(bscInfo?.assets || []), ...(depositInfo?.assets || []), ...wdAssets, ...(transferMe?.assets || [])]) {
      m.set(a.code, a.decimals);
    }
    return (code: string) => m.get(code) ?? 9;
  }, [depositInfo, wdAssets, transferMe, bscInfo]);

  /** Available (spendable) balance per asset, in smallest units. */
  const available = useMemo(() => {
    const m: Record<string, bigint> = {};
    for (const b of balances) if (b.kind === 'available') m[b.asset] = (m[b.asset] || 0n) + BigInt(b.balance);
    return m;
  }, [balances]);

  /** Held, not spendable: open orders, withdrawals, P2P and staking. */
  const locked = useMemo(() => {
    const m: Record<string, bigint> = {};
    for (const b of balances) if (b.kind === 'locked' || b.kind === 'staked') m[b.asset] = (m[b.asset] || 0n) + BigInt(b.balance);
    return m;
  }, [balances]);

  /** Part of `locked` held in P2P escrow (sell ads and open P2P orders). */
  const p2pLocked = useMemo(() => {
    const m: Record<string, bigint> = {};
    for (const b of balances) if (b.kind === 'locked' && b.sub.startsWith('p2p_')) m[b.asset] = (m[b.asset] || 0n) + BigInt(b.balance);
    return m;
  }, [balances]);

  /** Part of `locked` that is in open Leema Gifts. */
  const giftLocked = useMemo(() => {
    const m: Record<string, bigint> = {};
    for (const b of balances) if (b.kind === 'locked' && b.sub.startsWith('gift:')) m[b.asset] = (m[b.asset] || 0n) + BigInt(b.balance);
    return m;
  }, [balances]);

  /** Part of `locked` that is in staking pools. */
  const staked = useMemo(() => {
    const m: Record<string, bigint> = {};
    for (const b of balances) if (b.kind === 'staked') m[b.asset] = (m[b.asset] || 0n) + BigInt(b.balance);
    return m;
  }, [balances]);

  return {
    loaded,
    load,
    depositInfo,
    depositUnavailable,
    wdAssets,
    needsApproval,
    balances,
    available,
    locked,
    p2pLocked,
    giftLocked,
    staked,
    wallets,
    bscInfo,
    withdrawals,
    transferMe,
    transferUnavailable,
    transfers,
    gifts,
    charity,
    decimalsOf,
  };
}

export type ExchangeFunds = ReturnType<typeof useExchangeFunds>;
