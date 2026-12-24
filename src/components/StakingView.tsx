import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CalendarClock,
  CheckCircle2,
  Clock,
  Coins,
  ExternalLink,
  Layers,
  Lock,
  RefreshCw,
  Sparkles,
  TrendingUp,
  Unlock,
  Zap,
} from 'lucide-react';
import { useTonConnectUI } from '@tonconnect/ui-react';
import { useAuthBridge } from '../context/AuthBridgeContext';
import { authedPost } from '../firebase';
import { t } from '../i18n/translations';
import type { StakingPlan, StakingPosition } from '../types/exchange';
import { TokenIcon } from './swap/TokenIcon';
import { guessLogo } from './swap/tokens';
import { DetailRows } from './portfolio/AssetChips';
import { Notice, PrimaryButton, Segmented } from './portfolio/Sheet';

const DEFAULT_PAISA_MASTER = 'EQAu7zBy4Th0fZ5qe8jRZhFn0bh_XV1CFEdUQqEhUfwKy9LY';

interface JVaultDirectoryPool {
  address: string;
  name: string;
  url?: string;
  image?: string | null;
  stakedJetton: {
    address: string;
    symbol?: string;
    name?: string;
    decimals?: number;
    image?: string;
  };
  tvlHuman: string;
  tvlUsd?: number | null;
  baseAprPercent?: number | null;
  hasActiveRewards?: boolean;
  lockPeriods: Array<{ days: number; multiplier: number }>;
}

interface JVaultPoolDetail {
  address: string;
  name: string;
  url: string;
  image: string | null;
  inited: boolean;
  stakedJetton: {
    address: string;
    symbol?: string;
    name?: string;
    decimals?: number;
    image?: string;
  };
  tvlHuman: string;
  tvlWeightedHuman: string;
  minDepositHuman: string;
  tvlUsd: number | null;
  baseAprPercent: number | null;
  lockPeriods: Array<{
    days: number;
    seconds: number;
    multiplier: number;
    curTvlHuman: string;
    depositCommissionPercent: number;
    unstakeCommissionPercent: number;
    aprPercent: number | null;
  }>;
  rewardTokens: Array<{
    address: string;
    symbol: string;
    decimals: number;
  }>;
}

interface JVaultPosition {
  stakeWalletAddress: string;
  lockPeriodDays: number;
  totalHuman: string;
  stakedHuman: string;
  requestedHuman: string;
  maturedHuman: string;
  maturingHuman: string;
  availableHuman: string;
}

function toMillis(ts: unknown): number {
  if (!ts) return 0;
  if (typeof ts === 'number') return ts;
  if (ts instanceof Date) return ts.getTime();
  if (typeof ts === 'object' && ts !== null && 'toMillis' in ts && typeof (ts as { toMillis: () => number }).toMillis === 'function') {
    return (ts as { toMillis: () => number }).toMillis();
  }
  if (typeof ts === 'object' && ts !== null && 'seconds' in ts) {
    return Number((ts as { seconds: number }).seconds) * 1000;
  }
  return 0;
}

function shortAddr(addr: string): string {
  if (!addr || addr.length < 14) return addr;
  return `${addr.slice(0, 6)}...${addr.slice(-6)}`;
}

function fmtNum(val: number, maxDecimals = 4): string {
  if (!Number.isFinite(val)) return '0';
  return val.toLocaleString('en-US', {
    minimumFractionDigits: 0,
    maximumFractionDigits: maxDecimals,
  });
}

export function StakingView() {
  const {
    language,
    user,
    tonAddress,
    jettonBalances,
    refreshBalancesAfterTx,
    logTransaction,
    setAuthModalOpen,
    stakingConfig,
    stakingPlans,
    stakeLedger,
    stakingEpochs,
    stakingPositions,
    stakingWithdrawals,
    stakingRewardLogs,
  } = useAuthBridge();
  const labels = t(language).staking;
  const [tonConnectUI] = useTonConnectUI();

  // --- Model 1: PAISA Profit-Share Vault State ---
  const treasuryAddress =
    stakingConfig?.treasuryAddress?.trim() ||
    (import.meta.env.VITE_PAISA_TREASURY_ADDRESS as string | undefined)?.trim() ||
    '';
  const paisaMaster = stakingConfig?.paisaMasterAddress?.trim() || DEFAULT_PAISA_MASTER;
  const configuredJvaultPool =
    stakingConfig?.jvaultPoolAddress?.trim() ||
    (import.meta.env.VITE_JVAULT_POOL_ADDRESS as string | undefined)?.trim() ||
    '';
  const dailyEmission = Number(stakingConfig?.dailyEmissionPaisa ?? 0);
  const minWithdrawal = Number(stakingConfig?.minWithdrawalPaisa ?? 1500);
  const withdrawalFee = Number(stakingConfig?.withdrawalFeePaisa ?? 150);

  const activePlans = useMemo(
    () => stakingPlans.filter((p) => p.isActive),
    [stakingPlans],
  );
  const [selectedPlanId, setSelectedPlanId] = useState<string>('');
  const activePlan: StakingPlan | null = useMemo(
    () => activePlans.find((p) => p.id === selectedPlanId) || activePlans[0] || null,
    [activePlans, selectedPlanId],
  );

  const [stakeAmount, setStakeAmount] = useState('100');
  const [vaultStepMsg, setVaultStepMsg] = useState('');
  const [vaultError, setVaultError] = useState('');
  const [vaultSubmitting, setVaultSubmitting] = useState(false);
  const [actionBusyId, setActionBusyId] = useState('');

  // Find user's PAISA jetton balance from TON wallet
  const paisaJetton = useMemo(() => {
    return (
      jettonBalances.find(
        (j) =>
          j.address === paisaMaster ||
          j.symbol.toUpperCase() === 'PAISA',
      ) || null
    );
  }, [jettonBalances, paisaMaster]);

  const paisaWalletBal = Number(paisaJetton?.balance || 0);
  const paisaDecimals = paisaJetton?.decimals ?? 9;

  // Network Effective Power from public non-PII stake_ledger
  const activeLedgerItems = useMemo(
    () => stakeLedger.filter((item) => item.status === 'active'),
    [stakeLedger],
  );
  const networkEffectivePower = useMemo(
    () => activeLedgerItems.reduce((sum, item) => sum + Number(item.effectivePower || 0), 0),
    [activeLedgerItems],
  );

  const myPositions = useMemo(() => {
    if (!user) return [];
    return stakingPositions
      .filter((p) => p.uid === user.uid)
      .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
  }, [stakingPositions, user]);

  const myWithdrawals = useMemo(() => {
    if (!user) return [];
    return stakingWithdrawals
      .filter((w) => w.uid === user.uid)
      .sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
  }, [stakingWithdrawals, user]);

  const myActivePower = useMemo(
    () =>
      myPositions
        .filter((p) => p.status === 'active')
        .reduce((sum, p) => sum + Number(p.effectivePower || 0), 0),
    [myPositions],
  );

  // Live ROI computations matching Mining / Mudarabah emission formula
  const numericInput = Math.max(0, Number(stakeAmount || 0));
  const selectedMultiplier = activePlan?.multiplier ?? 1;
  const previewAddedPower = numericInput * selectedMultiplier;
  const effectiveSimPower = myActivePower > 0 ? myActivePower + previewAddedPower : previewAddedPower;
  const roiDenominator = networkEffectivePower > 0 ? networkEffectivePower : Math.max(effectiveSimPower, 1);

  const dailyPct = dailyEmission > 0 ? (dailyEmission / roiDenominator) * selectedMultiplier * 100 : 0;
  const monthlyPct = dailyPct * 30;
  const annualPct = dailyPct * 365;

  const estShareDenominator = Math.max(networkEffectivePower + (myActivePower > 0 ? previewAddedPower : previewAddedPower), 1);
  const yourDailyEstimate =
    dailyEmission > 0 && effectiveSimPower > 0
      ? (effectiveSimPower / (networkEffectivePower + previewAddedPower > 0 ? networkEffectivePower + previewAddedPower : 1)) *
        dailyEmission
      : 0;
  const safeYourDailyEstimate = Number.isFinite(yourDailyEstimate) ? yourDailyEstimate : 0;
  void estShareDenominator;

  // --- Server-verified deposits: pending intents survive page reloads ---
  const PENDING_INTENTS_KEY = 'sepex_pending_deposit_intents';
  const rememberPendingIntent = (intentId: string) => {
    const list = JSON.parse(localStorage.getItem(PENDING_INTENTS_KEY) || '[]') as string[];
    if (!list.includes(intentId)) list.push(intentId);
    localStorage.setItem(PENDING_INTENTS_KEY, JSON.stringify(list.slice(-20)));
  };
  const forgetPendingIntent = (intentId: string) => {
    const list = JSON.parse(localStorage.getItem(PENDING_INTENTS_KEY) || '[]') as string[];
    localStorage.setItem(PENDING_INTENTS_KEY, JSON.stringify(list.filter((id) => id !== intentId)));
  };
  const confirmIntentWithRetry = async (intentId: string, tries: number): Promise<'confirmed' | 'pending' | 'failed'> => {
    for (let i = 0; i < tries; i++) {
      const r = await authedPost<{ status?: string }>('/api/staking/paisa/confirm-deposit', { intentId });
      if (r.ok && r.data.status === 'confirmed') {
        forgetPendingIntent(intentId);
        return 'confirmed';
      }
      if (!r.ok && r.status !== 202) {
        if (r.status === 404 || r.status === 409 || r.status === 410) forgetPendingIntent(intentId);
        return 'failed';
      }
      await new Promise((res) => setTimeout(res, 7000));
    }
    return 'pending';
  };

  useEffect(() => {
    if (!user) return;
    const list = JSON.parse(localStorage.getItem(PENDING_INTENTS_KEY) || '[]') as string[];
    list.forEach((id) => {
      void confirmIntentWithRetry(id, 1);
    });
  }, [user]);

  const handlePaisaStake = async (e: React.FormEvent) => {
    e.preventDefault();
    setVaultError('');
    setVaultStepMsg('');

    if (!user) {
      setAuthModalOpen(true);
      return;
    }
    if (!tonAddress) {
      setAuthModalOpen(true);
      return;
    }
    if (!treasuryAddress) {
      setVaultError(
        language === 'fa'
          ? 'آدرس خزانه (Treasury Address) هنوز توسط ادمین تنظیم نشده است.'
          : 'Treasury Address has not been configured by the admin yet.',
      );
      return;
    }
    if (!activePlan) {
      setVaultError(
        language === 'fa'
          ? 'هیچ پلن استیکینگ فعالی تعریف نشده است. ادمین باید پلن‌ها را ثبت کند.'
          : 'No active staking plan available yet.',
      );
      return;
    }

    const amountNum = Number(stakeAmount);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      setVaultError(language === 'fa' ? 'مقدار معتبر وارد کنید.' : 'Enter a valid stake amount.');
      return;
    }
    if (amountNum < activePlan.minStake) {
      setVaultError(
        language === 'fa'
          ? `حداقل مقدار برای این پلن ${activePlan.minStake} PAISA است.`
          : `Minimum stake for ${activePlan.label} is ${activePlan.minStake} PAISA.`,
      );
      return;
    }
    if (paisaWalletBal > 0 && amountNum > paisaWalletBal) {
      setVaultError(
        language === 'fa'
          ? `موجودی PAISA کیف پول کافی نیست (موجودی: ${fmtNum(paisaWalletBal)} PAISA).`
          : `Insufficient PAISA wallet balance (${fmtNum(paisaWalletBal)} PAISA).`,
      );
      return;
    }

    setVaultSubmitting(true);
    try {
      setVaultStepMsg(
        language === 'fa'
          ? '۱/۳ در حال ساخت تراکنش استاندارد Jetton Transfer (TEP-74)...'
          : '1/3 Building TEP-74 Jetton transfer payload...',
      );
      const intentRes = await authedPost<{
        intentId?: string;
        validUntil?: number;
        message?: { address: string; amount: string; payload: string };
      }>('/api/staking/paisa/deposit-intent', {
        planId: activePlan.id,
        amountHuman: String(amountNum),
        walletAddress: tonAddress,
      });
      const built = intentRes.data;
      if (!intentRes.ok || !built.message || !built.intentId) {
        throw new Error(built.error || 'Failed to prepare PAISA transfer');
      }

      setVaultStepMsg(
        language === 'fa'
          ? '۲/۳ لطفاً انتقال PAISA به خزانه را در کیف پول TON امضا کنید...'
          : '2/3 Confirm the PAISA transfer to Treasury in your TON wallet...',
      );
      await tonConnectUI.sendTransaction({
        validUntil: built.validUntil || Math.floor(Date.now() / 1000) + 300,
        messages: [built.message],
      });
      rememberPendingIntent(built.intentId);

      setVaultStepMsg(
        language === 'fa'
          ? '۳/۳ سرور در حال تأیید انتقال روی بلاکچین TON است (تا یک دقیقه)...'
          : '3/3 Server is verifying the transfer on TON (up to a minute)...',
      );
      const outcome = await confirmIntentWithRetry(built.intentId, 8);

      setVaultStepMsg(
        language === 'fa'
          ? outcome === 'confirmed'
            ? `سپرده ${fmtNum(amountNum)} PAISA روی بلاکچین تأیید و پوزیشن شما باز شد.`
            : `انتقال امضا شد. به محض ثبت روی شبکه TON، پوزیشن خودکار باز می‌شود (این صفحه را بعداً دوباره باز کنید).`
          : outcome === 'confirmed'
            ? `Deposited ${fmtNum(amountNum)} PAISA. Verified on TON and your position is open.`
            : `Transfer signed. Your position opens automatically once TON indexes it (revisit this page later).`,
      );
      refreshBalancesAfterTx();
    } catch (err) {
      setVaultError(err instanceof Error ? err.message : 'Deposit cancelled or failed');
      setVaultStepMsg('');
    } finally {
      setVaultSubmitting(false);
    }
  };

  const handleRequestWithdrawal = async (pos: StakingPosition, kind: 'reward' | 'principal') => {
    setVaultError('');
    setVaultStepMsg('');
    if (!user) {
      setAuthModalOpen(true);
      return;
    }

    const wallet = tonAddress || pos.walletAddress;
    if (!wallet) {
      setAuthModalOpen(true);
      return;
    }

    const alreadyPending = myWithdrawals.some(
      (w) => w.positionId === pos.id && w.kind === kind && w.status === 'pending',
    );
    if (alreadyPending) {
      setVaultError(
        language === 'fa'
          ? 'شما هم‌اکنون یک درخواست در انتظار تایید برای این پوزیشن دارید.'
          : 'You already have a pending withdrawal request for this position.',
      );
      return;
    }

    const availReward = Math.floor(Math.max(0, pos.accruedRewardPaisa - pos.claimedRewardPaisa) * 1e6) / 1e6;
    if (kind === 'reward') {
      if (availReward < minWithdrawal) {
        setVaultError(
          language === 'fa'
            ? `حداقل موجودی برای ثبت درخواست برداشت سود ${fmtNum(minWithdrawal, 2)} PAISA است (موجودی فعلی: ${fmtNum(availReward, 4)} PAISA).`
            : `Minimum profit withdrawal is ${fmtNum(minWithdrawal, 2)} PAISA (current: ${fmtNum(availReward, 4)} PAISA).`,
        );
        return;
      }
      if (availReward <= withdrawalFee) {
        setVaultError(
          language === 'fa'
            ? `موجودی سود باید بیشتر از کارمزد شبکه (${fmtNum(withdrawalFee, 2)} PAISA) باشد.`
            : `Reward balance must exceed the network fee (${fmtNum(withdrawalFee, 2)} PAISA).`,
        );
        return;
      }
    }

    const grossAmount = kind === 'reward' ? availReward : pos.amountPaisa;
    const feeAmount = kind === 'reward' ? withdrawalFee : 0;
    const netAmount = Number((grossAmount - feeAmount).toFixed(6));
    if (netAmount <= 0) return;

    setActionBusyId(`${pos.id}_${kind}`);
    try {
      const wdRes = await authedPost<{ net?: number; fee?: number; gross?: number }>(
        '/api/staking/paisa/request-withdrawal',
        { positionId: pos.id, kind },
      );
      if (!wdRes.ok) throw new Error(wdRes.data.error || 'Withdrawal request failed');
      setVaultStepMsg(
        language === 'fa'
          ? kind === 'reward'
            ? `درخواست برداشت سود ثبت شد (خالص قابل واریز: ${fmtNum(netAmount, 4)} PAISA پس از کسر ${fmtNum(feeAmount, 2)} کارمزد شبکه).`
            : `درخواست بازپرداخت اصل سرمایه (${fmtNum(netAmount, 4)} PAISA) در صف تایید ادمین قرار گرفت.`
          : kind === 'reward'
            ? `Profit withdrawal queued: ${fmtNum(netAmount, 4)} PAISA net payout (Gross ${fmtNum(grossAmount, 4)} − ${fmtNum(feeAmount, 2)} network fee).`
            : `Principal unstake request (${fmtNum(netAmount, 4)} PAISA) queued for cold-wallet settlement.`,
      );
    } catch (err) {
      setVaultError(err instanceof Error ? err.message : 'Withdrawal request failed');
    } finally {
      setActionBusyId('');
    }
  };

  // --- Model 2: JVault On-Chain Pool State ---
  const [jvaultDirectory, setJvaultDirectory] = useState<JVaultDirectoryPool[]>([]);
  const [selectedJvaultAddr, setSelectedJvaultAddr] = useState<string>(configuredJvaultPool);
  const [customJvaultInput, setCustomJvaultInput] = useState<string>('');
  const [jvaultDetail, setJvaultDetail] = useState<JVaultPoolDetail | null>(null);
  const [jvaultPositions, setJvaultPositions] = useState<JVaultPosition[]>([]);
  const [jvaultSelectedLockDays, setJvaultSelectedLockDays] = useState<number>(0);
  const [jvaultAmount, setJvaultAmount] = useState('10');
  const [jvaultLoading, setJvaultLoading] = useState(false);
  const [jvaultSubmitting, setJvaultSubmitting] = useState(false);
  const [jvaultMsg, setJvaultMsg] = useState('');
  const [jvaultErr, setJvaultErr] = useState('');

  useEffect(() => {
    if (configuredJvaultPool && !selectedJvaultAddr) {
      setSelectedJvaultAddr(configuredJvaultPool);
    }
  }, [configuredJvaultPool, selectedJvaultAddr]);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/staking/jvault/pools')
      .then((r) => r.json())
      .then((d: { pools?: JVaultDirectoryPool[] }) => {
        if (cancelled || !Array.isArray(d.pools)) return;
        setJvaultDirectory(d.pools);
        setSelectedJvaultAddr((prev) => prev || configuredJvaultPool || d.pools?.[0]?.address || '');
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [configuredJvaultPool]);

  const loadJvaultPool = useCallback(async () => {
    const target = selectedJvaultAddr.trim();
    if (!target) {
      setJvaultDetail(null);
      setJvaultPositions([]);
      return;
    }
    setJvaultLoading(true);
    setJvaultErr('');
    try {
      const url = `/api/staking/jvault/pool?poolAddress=${encodeURIComponent(target)}${
        tonAddress ? `&owner=${encodeURIComponent(tonAddress)}` : ''
      }`;
      const res = await fetch(url);
      const data = (await res.json()) as {
        pool?: JVaultPoolDetail;
        positions?: JVaultPosition[];
        error?: string;
      };
      if (!res.ok || !data.pool) throw new Error(data.error || 'Failed to inspect JVault pool');
      setJvaultDetail(data.pool);
      setJvaultPositions(data.positions || []);
      if (data.pool.lockPeriods.length > 0) {
        setJvaultSelectedLockDays((prev) => {
          const exists = data.pool!.lockPeriods.some((lp) => lp.days === prev);
          return exists ? prev : data.pool!.lockPeriods[0].days;
        });
      }
    } catch (err) {
      setJvaultErr(err instanceof Error ? err.message : 'Unable to fetch JVault pool');
    } finally {
      setJvaultLoading(false);
    }
  }, [selectedJvaultAddr, tonAddress]);

  useEffect(() => {
    loadJvaultPool();
  }, [loadJvaultPool]);

  const jvaultJettonBal = useMemo(() => {
    if (!jvaultDetail?.stakedJetton?.address) return 0;
    const match = jettonBalances.find(
      (j) =>
        j.address === jvaultDetail.stakedJetton.address ||
        (jvaultDetail.stakedJetton.symbol &&
          j.symbol.toUpperCase() === jvaultDetail.stakedJetton.symbol.toUpperCase()),
    );
    return Number(match?.balance || 0);
  }, [jettonBalances, jvaultDetail]);

  const executeJvaultAction = async (
    action: 'stake' | 'requestUnstake' | 'withdrawUnstaked' | 'unstakeInstantly' | 'claimRewards',
    lockDays: number,
    amountOverride?: string,
  ) => {
    setJvaultErr('');
    setJvaultMsg('');
    if (!tonAddress) {
      setAuthModalOpen(true);
      return;
    }
    if (!jvaultDetail) return;

    const amt = amountOverride ?? jvaultAmount;
    const dec = jvaultDetail.stakedJetton.decimals ?? 9;

    setJvaultSubmitting(true);
    try {
      const prepRes = await fetch('/api/staking/jvault/prepare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          poolAddress: jvaultDetail.address,
          ownerAddress: tonAddress,
          amountHuman: action === 'claimRewards' ? undefined : amt,
          decimals: dec,
          lockPeriodDays: lockDays,
        }),
      });
      const prep = (await prepRes.json()) as {
        validUntil?: number;
        messages?: Array<{ address: string; amount: string; payload?: string }>;
        error?: string;
      };
      if (!prepRes.ok || !prep.messages?.length) {
        throw new Error(prep.error || 'Failed to build JVault transaction');
      }

      const tx = await tonConnectUI.sendTransaction({
        validUntil: prep.validUntil || Math.floor(Date.now() / 1000) + 300,
        messages: prep.messages,
      });

      if (user) {
        await logTransaction({
          type: action === 'stake' ? 'STAKE' : 'UNSTAKE',
          chain: 'TON',
          assetIn: jvaultDetail.stakedJetton.symbol || 'JETTON',
          assetOut: action === 'claimRewards' ? 'REWARD' : 'JVAULT',
          amountIn: action === 'claimRewards' ? '0' : String(amt),
          txHash: tx.boc.slice(0, 64),
          status: 'confirmed',
        });
      }

      setJvaultMsg(
        language === 'fa'
          ? `تراکنش ${action} با موفقیت در قرارداد هوشمند JVault ارسال شد.`
          : `JVault ${action} transaction sent on TON.`,
      );
      setTimeout(() => {
        loadJvaultPool();
        refreshBalancesAfterTx();
      }, 3000);
    } catch (err) {
      setJvaultErr(err instanceof Error ? err.message : 'JVault action failed or cancelled');
    } finally {
      setJvaultSubmitting(false);
    }
  };

  const selectedJvaultTier = useMemo(
    () => jvaultDetail?.lockPeriods.find((lp) => lp.days === jvaultSelectedLockDays) || jvaultDetail?.lockPeriods[0] || null,
    [jvaultDetail, jvaultSelectedLockDays],
  );

  const nowMs = Date.now();
  const fa = language === 'fa';
  const L = (f: string, e: string) => (fa ? f : e);
  const [tab, setTab] = useState<'vault' | 'jvault'>('vault');
  const paisaLogo = paisaJetton?.logoUrl || guessLogo('TON', paisaMaster);

  const myStaked = myPositions.filter((p) => p.status === 'active').reduce((s, p) => s + Number(p.amountPaisa || 0), 0);
  const myEarned = myPositions.reduce((s, p) => s + Number(p.accruedRewardPaisa || 0), 0);
  const myRewardLogs = useMemo(
    () => (user ? stakingRewardLogs.filter((l) => l.uid === user.uid).slice(0, 14) : []),
    [stakingRewardLogs, user],
  );
  const lastReward = myRewardLogs[0];
  const legacyPending = myWithdrawals.filter((w) => w.kind === 'reward' && w.status === 'pending');
  const principalRequests = myWithdrawals.filter((w) => w.kind === 'principal' || w.status !== 'pending');
  void minWithdrawal;
  void withdrawalFee;

  const card = 'p-2 bg-[#0d1424]/90 border border-slate-800/90 rounded-[28px]';
  const inner = 'p-4 sm:p-5 bg-[#0B0F19] rounded-[22px]';

  return (
    <div className="relative min-h-[calc(100vh-64px)] px-4 py-6 sm:py-10 pb-28 md:pb-12 overflow-hidden">
      <div
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-0 -translate-x-1/2 w-[900px] h-[460px] rounded-full opacity-40 blur-3xl"
        style={{ background: 'radial-gradient(closest-side, rgba(16,185,129,0.22), rgba(14,165,233,0.10), transparent)' }}
      />
      <div className="relative mx-auto w-full max-w-[1080px] space-y-5">
        {/* ---------- Hero ---------- */}
        <section className="p-2 bg-[#0d1424]/90 backdrop-blur border border-slate-800/90 rounded-[28px] shadow-2xl shadow-black/40">
          <div className="relative overflow-hidden px-5 pt-5 pb-6 sm:px-8 sm:pt-7 bg-[#0B0F19] rounded-[22px]">
            <div
              aria-hidden
              className="pointer-events-none absolute -top-24 end-[-60px] w-[320px] h-[320px] rounded-full opacity-50 blur-3xl"
              style={{ background: 'radial-gradient(closest-side, rgba(16,185,129,0.25), transparent)' }}
            />
            <div className="relative flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <TokenIcon symbol="PAISA" logoUrl={paisaLogo} size={44} />
                <div>
                  <h1 className="text-xl font-bold text-white">{L('استیکینگ PAISA', 'PAISA Staking')}</h1>
                  <p className="text-xs text-slate-400">{L('سود روزانه، خودکار به حساب صرافی', 'Daily rewards, credited automatically')}</p>
                </div>
              </div>
              <div className="w-[260px] max-w-full">
                <Segmented
                  value={tab}
                  onChange={setTab}
                  options={[
                    { id: 'vault', label: L('صندوق PAISA', 'PAISA Vault') },
                    { id: 'jvault', label: 'JVault' },
                  ]}
                />
              </div>
            </div>

            <div className="relative mt-6 grid grid-cols-2 sm:grid-cols-4 gap-3">
              {[
                { k: L('بازده سالانه', 'Annual APR'), v: `${annualPct.toFixed(2)}%`, cls: 'text-emerald-400' },
                { k: L('بازده روزانه', 'Daily'), v: `${dailyPct.toFixed(3)}%`, cls: 'text-white' },
                { k: L('در استیک شما', 'Your stake'), v: fmtNum(myStaked, 2), cls: 'text-white' },
                { k: L('کل سود شما', 'Total earned'), v: fmtNum(myEarned, 2), cls: 'text-emerald-300' },
              ].map((x) => (
                <div key={x.k} className="px-4 py-3 rounded-2xl bg-white/[0.03] border border-white/[0.05]">
                  <div className="text-[11px] text-slate-400">{x.k}</div>
                  <div className={`mt-1 text-xl font-bold font-mono-num ${x.cls}`}>
                    <bdi>{x.v}</bdi>
                  </div>
                </div>
              ))}
            </div>

            <div className="relative mt-4 flex flex-wrap items-center gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-500/10 text-emerald-300">
                <CalendarClock className="w-3.5 h-3.5" />
                {L('واریز سود هر روز ساعت ۰۰:۰۵ UTC', 'Rewards paid daily at 00:05 UTC')}
              </span>
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-sky-500/10 text-sky-300">
                <Zap className="w-3.5 h-3.5" />
                {L('بدون کارمزد و بدون حداقل', 'No fee, no minimum')}
              </span>
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/[0.05] text-slate-300" dir="ltr">
                Emission {fmtNum(dailyEmission)} PAISA/d · Epoch {stakingConfig?.lastEpochDate || '—'}
              </span>
            </div>
          </div>
        </section>

        {tab === 'vault' ? (
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2 items-start">
            {/* ---------- Stake ---------- */}
            <form onSubmit={handlePaisaStake} className={card}>
              <div className="flex items-center justify-between px-3 pt-3 pb-2">
                <h2 className="text-base font-bold text-white">{L('استیک PAISA', 'Stake PAISA')}</h2>
                <span className="text-xs text-slate-500">{L('قدرت × ضریب پلن', 'Power × plan multiplier')}</span>
              </div>
              <div className="px-2 pb-2 space-y-3">
                {activePlans.length === 0 ? (
                  <Notice kind="warn">{L('هنوز پلن فعالی تعریف نشده است.', 'No staking plans are active yet.')}</Notice>
                ) : (
                  <div className="grid grid-cols-2 gap-2">
                    {activePlans.map((plan) => {
                      const sel = activePlan?.id === plan.id;
                      const planDaily = dailyEmission > 0 ? (dailyEmission / roiDenominator) * plan.multiplier * 100 : 0;
                      return (
                        <button
                          key={plan.id}
                          type="button"
                          onClick={() => setSelectedPlanId(plan.id)}
                          className={`text-start p-3.5 rounded-2xl border transition-colors cursor-pointer ${
                            sel ? 'border-emerald-500/60 bg-emerald-500/10' : 'border-slate-800 bg-[#0B0F19] hover:border-slate-600'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-sm font-semibold text-white truncate"><bdi>{plan.label}</bdi></span>
                            <span dir="ltr" className="px-1.5 py-0.5 rounded-md bg-emerald-500/15 text-emerald-300 text-[11px] font-bold font-mono-num">
                              ×{plan.multiplier.toFixed(1)}
                            </span>
                          </div>
                          <div className="mt-1.5 flex items-center justify-between text-[11px] text-slate-400 font-mono-num" dir="ltr">
                            <span>{plan.lockDays === 0 ? labels.flexible : `${plan.lockDays}d`} · min {plan.minStake}</span>
                            <span className="text-sky-300">{(planDaily * 365).toFixed(1)}% APR</span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}

                <div className="p-4 bg-[#0B0F19] rounded-[22px] border border-slate-800/80 focus-within:border-slate-600 transition-colors">
                  <div className="flex items-center justify-between text-xs text-slate-400 mb-2">
                    <span>{L('مقدار', 'Amount')}</span>
                    <span className="flex items-center gap-2" dir="ltr">
                      <span className="font-mono-num">
                        {L('کیف پول', 'Wallet')} {fmtNum(paisaWalletBal, 2)}
                      </span>
                      {paisaWalletBal > 0 && (
                        <button
                          type="button"
                          onClick={() => setStakeAmount(String(Math.floor(paisaWalletBal * 10000) / 10000))}
                          className="px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 font-semibold hover:bg-emerald-500/25 cursor-pointer"
                        >
                          MAX
                        </button>
                      )}
                    </span>
                  </div>
                  <div className="flex items-center gap-3" dir="ltr">
                    <input
                      value={stakeAmount}
                      onChange={(e) => setStakeAmount(e.target.value.replace(/[^\d.]/g, ''))}
                      inputMode="decimal"
                      placeholder="0"
                      className="flex-1 min-w-0 bg-transparent text-3xl font-semibold text-white placeholder:text-slate-600 focus:outline-none font-mono-num"
                    />
                    <span className="flex items-center gap-2 shrink-0 ps-1.5 pe-3 py-1.5 rounded-full bg-white/[0.06]">
                      <TokenIcon symbol="PAISA" logoUrl={paisaLogo} size={24} />
                      <span className="text-base font-semibold text-white">PAISA</span>
                    </span>
                  </div>
                </div>

                <DetailRows
                  rows={[
                    [L('قدرت اضافه‌شده', 'Power added'), <span className="font-mono-num text-emerald-300" dir="ltr">{fmtNum(previewAddedPower, 2)} ({selectedMultiplier}x)</span>],
                    [L('سود روزانه تخمینی', 'Est. daily reward'), <span className="font-mono-num" dir="ltr">≈ {fmtNum(safeYourDailyEstimate, 3)} PAISA</span>],
                    [L('سود ماهانه تخمینی', 'Est. monthly'), <span className="font-mono-num" dir="ltr">≈ {fmtNum(safeYourDailyEstimate * 30, 2)} PAISA</span>],
                    [L('دوره قفل', 'Lock'), activePlan ? (activePlan.lockDays === 0 ? labels.flexible : L(`${activePlan.lockDays} روز`, `${activePlan.lockDays} days`)) : '—'],
                    [
                      L('خزانه', 'Treasury'),
                      treasuryAddress ? (
                        <a href={`https://tonviewer.com/${encodeURIComponent(treasuryAddress)}`} target="_blank" rel="noreferrer" className="text-sky-300 hover:underline inline-flex items-center gap-1 font-mono-num" dir="ltr">
                          {shortAddr(treasuryAddress)} <ExternalLink className="w-3 h-3" />
                        </a>
                      ) : (
                        <span className="text-amber-300">{L('تنظیم نشده', 'Not configured')}</span>
                      ),
                    ],
                  ]}
                />

                {vaultError && <Notice kind="error">{vaultError}</Notice>}
                {vaultStepMsg && <Notice kind="ok">{vaultStepMsg}</Notice>}

                <PrimaryButton disabled={vaultSubmitting || !activePlan || !treasuryAddress}>
                  {vaultSubmitting
                    ? L('در حال تأیید روی شبکه…', 'Confirming on-chain…')
                    : !user || !tonAddress
                      ? L('اتصال حساب و کیف پول TON', 'Connect account & TON wallet')
                      : L('استیک', 'Stake')}
                </PrimaryButton>
                <p className="px-2 text-[11px] text-slate-500 leading-relaxed">
                  {L(
                    'سود = (قدرت شما ÷ قدرت کل شبکه) × بودجه روزانه. درصدها تضمینی نیستند و با ورود و خروج سرمایه تغییر می‌کنند.',
                    'Reward = (your power ÷ network power) × daily emission. Rates are variable, not guaranteed.',
                  )}
                </p>
              </div>
            </form>

            <div className="space-y-5">
              {/* ---------- Positions ---------- */}
              <section className={card}>
                <div className="flex items-center justify-between px-3 pt-3 pb-2">
                  <h2 className="text-base font-bold text-white">{L('سپرده‌های من', 'My positions')}</h2>
                  <span className="text-xs text-slate-500 font-mono-num">{myPositions.length}</span>
                </div>
                <div className="px-2 pb-2 space-y-2">
                  {!user ? (
                    <div className="flex flex-col items-center text-center px-6 py-8">
                      <p className="text-sm text-slate-400">{L('برای دیدن سپرده‌ها وارد شوید.', 'Sign in to see your positions.')}</p>
                      <button type="button" onClick={() => setAuthModalOpen(true)} className="mt-3 px-5 py-2.5 rounded-full bg-gradient-to-r from-emerald-500 to-teal-500 text-white text-sm font-semibold cursor-pointer">
                        {L('ورود', 'Sign in')}
                      </button>
                    </div>
                  ) : myPositions.length === 0 ? (
                    <div className="px-6 py-8 text-center text-sm text-slate-500">{L('هنوز سپرده‌ای ندارید.', 'No positions yet.')}</div>
                  ) : (
                    myPositions.map((pos) => {
                      const unlockMs = toMillis(pos.unlockAt);
                      const unlocked = nowMs >= unlockMs;
                      const daysLeft = Math.max(0, Math.ceil((unlockMs - nowMs) / 86400_000));
                      const totalDays = Math.max(1, Number(pos.lockDays || 0));
                      const progress = pos.status === 'withdrawn' || unlocked ? 100 : Math.min(100, ((totalDays - daysLeft) / totalDays) * 100);
                      const pendingPrincipalReq = myWithdrawals.some((w) => w.positionId === pos.id && w.kind === 'principal' && w.status === 'pending');
                      return (
                        <div key={pos.id} className={`${inner} space-y-3`}>
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span
                                className={`w-8 h-8 shrink-0 rounded-full flex items-center justify-center ${
                                  pos.status === 'withdrawn' ? 'bg-white/[0.05] text-slate-400' : unlocked ? 'bg-emerald-500/15 text-emerald-400' : 'bg-amber-500/15 text-amber-300'
                                }`}
                              >
                                {pos.status === 'withdrawn' ? <CheckCircle2 className="w-4 h-4" /> : unlocked ? <Unlock className="w-4 h-4" /> : <Lock className="w-4 h-4" />}
                              </span>
                              <div className="min-w-0">
                                <div className="text-sm font-semibold text-white truncate">
                                  <bdi>{pos.planLabel}</bdi> <bdi className="text-emerald-300 font-mono-num">×{pos.multiplier}</bdi>
                                </div>
                                <div className="text-[11px] text-slate-500">
                                  {pos.status === 'withdrawn'
                                    ? L('تسویه‌شده', 'Withdrawn')
                                    : unlocked
                                      ? L('آزاد شده', 'Unlocked')
                                      : L(`${daysLeft} روز تا آزادسازی`, `${daysLeft}d until unlock`)}
                                </div>
                              </div>
                            </div>
                            <div className="text-end" dir="ltr">
                              <div className="text-base font-bold text-white font-mono-num">{fmtNum(pos.amountPaisa, 2)}</div>
                              <div className="text-[11px] text-emerald-400 font-mono-num">+{fmtNum(pos.accruedRewardPaisa, 2)} {L('سود', 'earned')}</div>
                            </div>
                          </div>
                          <div className="h-1.5 w-full bg-white/[0.06] rounded-full overflow-hidden">
                            <div className="h-full bg-gradient-to-r from-emerald-500 to-teal-400" style={{ width: `${progress}%` }} />
                          </div>
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <a href={`https://tonviewer.com/transaction/${encodeURIComponent(pos.depositTxHash)}`} target="_blank" rel="noreferrer" className="text-slate-500 hover:text-sky-300 inline-flex items-center gap-1">
                              {L('تراکنش واریز', 'Deposit tx')} <ExternalLink className="w-3 h-3" />
                            </a>
                            {pos.status === 'active' && (
                              <button
                                type="button"
                                disabled={!unlocked || pendingPrincipalReq || actionBusyId === `${pos.id}_principal`}
                                onClick={() => handleRequestWithdrawal(pos, 'principal')}
                                className="px-3 py-1.5 rounded-full bg-white/[0.06] hover:bg-white/10 disabled:opacity-40 disabled:cursor-not-allowed text-slate-200 font-semibold cursor-pointer"
                              >
                                {pendingPrincipalReq
                                  ? L('در صف تسویه', 'Unstake pending')
                                  : unlocked
                                    ? L('برداشت اصل سرمایه', 'Unstake')
                                    : L(`قفل · ${daysLeft} روز`, `Locked · ${daysLeft}d`)}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )}
                  {legacyPending.length > 0 && (
                    <Notice kind="warn">
                      {L(
                        'درخواست برداشت سود قبلی شما هنوز توسط ادمین پرداخت می‌شود؛ بقیه سودها خودکار به حساب صرافی می‌آیند.',
                        'Your earlier reward withdrawal request is still paid by an admin; all other rewards arrive automatically.',
                      )}
                    </Notice>
                  )}
                </div>
              </section>

              {/* ---------- Reward history ---------- */}
              {user && (
                <section className={card}>
                  <div className="flex items-center justify-between px-3 pt-3 pb-2">
                    <h2 className="text-base font-bold text-white flex items-center gap-2">
                      <Sparkles className="w-4 h-4 text-emerald-400" />
                      {L('سودهای روزانه', 'Daily rewards')}
                    </h2>
                    {lastReward && (
                      <span className="text-xs text-slate-500" dir="ltr">
                        {L('آخرین', 'Last')} {lastReward.epochDate}
                      </span>
                    )}
                  </div>
                  <div className="px-1 pb-2">
                    {myRewardLogs.length === 0 ? (
                      <div className="px-6 py-8 text-center text-sm text-slate-500">
                        {L('بعد از اولین توزیع روزانه، سودها اینجا نمایش داده می‌شوند.', 'Rewards show up here after the first daily distribution.')}
                      </div>
                    ) : (
                      myRewardLogs.map((log) => (
                        <div key={log.id} className="flex items-center gap-3 px-3 py-2.5 rounded-2xl hover:bg-white/[0.02]">
                          <span className="w-9 h-9 shrink-0 rounded-full bg-emerald-500/12 text-emerald-400 flex items-center justify-center">
                            <Coins className="w-4 h-4" />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="text-sm font-semibold text-white">{L('واریز به حساب صرافی', 'Credited to exchange')}</div>
                            <div className="text-[11px] text-slate-500 font-mono-num" dir="ltr">
                              {log.epochDate} · {log.dailyRatePercent.toFixed(3)}%
                            </div>
                          </div>
                          <div className="text-sm font-semibold text-emerald-400 font-mono-num" dir="ltr">
                            +{fmtNum(log.amountPaisa, 4)}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </section>
              )}

              {/* ---------- Network ---------- */}
              <section className={card}>
                <div className="flex items-center justify-between px-3 pt-3 pb-2">
                  <h2 className="text-base font-bold text-white flex items-center gap-2">
                    <TrendingUp className="w-4 h-4 text-sky-400" />
                    {L('شبکه', 'Network')}
                  </h2>
                </div>
                <div className="px-2 pb-2 space-y-2">
                  <div className="grid grid-cols-2 gap-2">
                    <div className={inner}>
                      <div className="text-[11px] text-slate-400">{L('قدرت کل شبکه', 'Network power')}</div>
                      <div className="mt-1 text-base font-bold text-white font-mono-num" dir="ltr">{fmtNum(networkEffectivePower, 0)}</div>
                    </div>
                    <div className={inner}>
                      <div className="text-[11px] text-slate-400">{L('بودجه روزانه', 'Daily emission')}</div>
                      <div className="mt-1 text-base font-bold text-white font-mono-num" dir="ltr">{fmtNum(dailyEmission, 0)} PAISA</div>
                    </div>
                  </div>
                  {stakingEpochs.length > 0 && (
                    <div className="divide-y divide-white/[0.04] px-2">
                      {stakingEpochs.slice(0, 5).map((ep) => (
                        <div key={ep.id} className="flex items-center justify-between py-2 text-xs font-mono-num" dir="ltr">
                          <span className="text-slate-400">{ep.epochDate}</span>
                          <span className="text-slate-300">{fmtNum(ep.dailyEmissionPaisa, 0)} PAISA</span>
                          <span className="text-emerald-400">{ep.dailyRatePercent.toFixed(3)}%</span>
                        </div>
                      ))}
                    </div>
                  )}
                  {principalRequests.length > 0 && (
                    <div className="pt-1 space-y-1.5">
                      <div className="px-2 text-xs text-slate-400">{L('درخواست‌های برداشت', 'Withdrawal requests')}</div>
                      {principalRequests.slice(0, 6).map((w) => (
                        <div key={w.id} className="flex items-center justify-between gap-2 px-3 py-2 rounded-2xl bg-white/[0.02] text-xs">
                          <span className="text-slate-300">
                            {w.kind === 'principal' ? L('اصل سرمایه', 'Principal') : L('سود', 'Reward')}{' '}
                            <bdi className="font-mono-num text-white">{fmtNum(w.amountPaisa, 2)} PAISA</bdi>
                          </span>
                          {w.status === 'pending' ? (
                            <span className="text-amber-300 inline-flex items-center gap-1">
                              <Clock className="w-3 h-3" /> {L('در انتظار', 'Pending')}
                            </span>
                          ) : w.status === 'paid' ? (
                            <span className="text-emerald-400 inline-flex items-center gap-1">
                              <CheckCircle2 className="w-3 h-3" /> {L('پرداخت شد', 'Paid')}
                              {w.payoutTxHash && (
                                <a href={`https://tonviewer.com/transaction/${encodeURIComponent(w.payoutTxHash)}`} target="_blank" rel="noreferrer" className="text-sky-300">
                                  <ExternalLink className="w-3 h-3" />
                                </a>
                              )}
                            </span>
                          ) : (
                            <span className="text-rose-300">{L('رد شد', 'Rejected')}</span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </section>
            </div>
          </div>
        ) : (
          /* ---------- JVault (non-custodial) ---------- */
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2 items-start">
            <section className={card}>
              <div className="flex items-center justify-between px-3 pt-3 pb-2">
                <h2 className="text-base font-bold text-white flex items-center gap-2">
                  <Layers className="w-4 h-4 text-sky-400" />
                  {L('استخر غیرمتمرکز JVault', 'JVault on-chain pool')}
                </h2>
                <button type="button" onClick={loadJvaultPool} className="w-8 h-8 rounded-full flex items-center justify-center bg-white/[0.05] text-slate-300 hover:text-white cursor-pointer" aria-label="Refresh">
                  <RefreshCw className={`w-4 h-4 ${jvaultLoading ? 'animate-spin' : ''}`} />
                </button>
              </div>
              <div className="px-2 pb-2 space-y-3">
                <p className="px-2 text-xs text-slate-400">
                  {L('استیکینگ مستقیم در قرارداد هوشمند روی شبکه TON؛ دارایی در کنترل خود شماست.', 'Stake directly in a TON smart contract; you keep custody.')}
                </p>
                <select
                  dir="ltr"
                  value={selectedJvaultAddr}
                  onChange={(e) => setSelectedJvaultAddr(e.target.value)}
                  className="w-full px-4 py-3 bg-[#0B0F19] border border-slate-800 rounded-2xl text-sm text-white font-mono-num"
                >
                  {configuredJvaultPool && <option value={configuredJvaultPool}>Sepex pool · {shortAddr(configuredJvaultPool)}</option>}
                  {jvaultDirectory
                    .filter((p) => p.address !== configuredJvaultPool)
                    .map((p) => (
                      <option key={p.address} value={p.address}>
                        {p.name} ({p.stakedJetton.symbol || 'TON'}) · {p.baseAprPercent != null ? `${p.baseAprPercent}% APR` : 'Live'}
                      </option>
                    ))}
                </select>
                <div className="flex gap-2">
                  <input
                    dir="ltr"
                    value={customJvaultInput}
                    onChange={(e) => setCustomJvaultInput(e.target.value)}
                    placeholder="EQ… pool address"
                    className="flex-1 min-w-0 px-4 py-2.5 bg-[#0B0F19] border border-slate-800 rounded-2xl text-xs text-white font-mono-num"
                  />
                  <button
                    type="button"
                    onClick={() => customJvaultInput.trim().length > 10 && setSelectedJvaultAddr(customJvaultInput.trim())}
                    className="px-4 py-2.5 rounded-2xl bg-white/[0.06] hover:bg-white/10 text-xs text-slate-200 font-semibold cursor-pointer"
                  >
                    {L('بارگذاری', 'Load')}
                  </button>
                </div>
                {jvaultErr && <Notice kind="error">{jvaultErr}</Notice>}

                {jvaultDetail ? (
                  <>
                    <div className={`${inner} flex items-center justify-between gap-3`}>
                      <div className="flex items-center gap-3 min-w-0">
                        <TokenIcon symbol={jvaultDetail.stakedJetton.symbol || 'J'} logoUrl={jvaultDetail.stakedJetton.image || jvaultDetail.image || undefined} size={36} />
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-white truncate">{jvaultDetail.name}</div>
                          <a href={jvaultDetail.url} target="_blank" rel="noreferrer" className="text-[11px] text-sky-300 hover:underline inline-flex items-center gap-1">
                            {L('قرارداد', 'Contract')} <ExternalLink className="w-3 h-3" />
                          </a>
                        </div>
                      </div>
                      <div className="text-end" dir="ltr">
                        <div className="text-[11px] text-slate-400">TVL</div>
                        <div className="text-sm font-bold text-emerald-400 font-mono-num">
                          {fmtNum(Number(jvaultDetail.tvlHuman), 2)} {jvaultDetail.stakedJetton.symbol || ''}
                        </div>
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      {jvaultDetail.lockPeriods.map((lp) => {
                        const active = selectedJvaultTier?.days === lp.days;
                        return (
                          <button
                            key={lp.days}
                            type="button"
                            onClick={() => setJvaultSelectedLockDays(lp.days)}
                            className={`p-3 rounded-2xl border text-start cursor-pointer transition-colors ${active ? 'border-sky-500/60 bg-sky-500/10' : 'border-slate-800 bg-[#0B0F19] hover:border-slate-600'}`}
                          >
                            <div className="flex items-center justify-between text-xs font-mono-num" dir="ltr">
                              <span className="font-semibold text-white">{lp.days === 0 ? 'Flexible' : `${lp.days}d`}</span>
                              <span className="text-sky-300">×{lp.multiplier}</span>
                            </div>
                            <div className="text-[11px] text-slate-400 font-mono-num mt-1" dir="ltr">
                              {lp.aprPercent != null ? `${lp.aprPercent}% APR` : `TVL ${fmtNum(Number(lp.curTvlHuman), 1)}`}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                    <div className="p-4 bg-[#0B0F19] rounded-[22px] border border-slate-800/80 focus-within:border-slate-600">
                      <div className="flex items-center justify-between text-xs text-slate-400 mb-2">
                        <span>{L('مقدار', 'Amount')}</span>
                        <span className="font-mono-num" dir="ltr">
                          {L('کیف پول', 'Wallet')} {fmtNum(jvaultJettonBal, 4)}
                        </span>
                      </div>
                      <div className="flex items-center gap-3" dir="ltr">
                        <input
                          value={jvaultAmount}
                          onChange={(e) => setJvaultAmount(e.target.value.replace(/[^\d.]/g, ''))}
                          inputMode="decimal"
                          className="flex-1 min-w-0 bg-transparent text-3xl font-semibold text-white focus:outline-none font-mono-num"
                        />
                        <span className="px-3 py-1.5 rounded-full bg-white/[0.06] text-base font-semibold text-white">{jvaultDetail.stakedJetton.symbol || 'TOKEN'}</span>
                      </div>
                    </div>
                    {selectedJvaultTier && (
                      <DetailRows
                        rows={[
                          [L('کارمزد واریز', 'Deposit fee'), `${selectedJvaultTier.depositCommissionPercent}%`],
                          [L('کارمزد خروج', 'Unstake fee'), `${selectedJvaultTier.unstakeCommissionPercent}%`],
                          [L('حداقل', 'Minimum'), <span className="font-mono-num">{jvaultDetail.minDepositHuman}</span>],
                        ]}
                      />
                    )}
                    {jvaultMsg && <Notice kind="ok">{jvaultMsg}</Notice>}
                    <PrimaryButton type="button" tone="sky" disabled={jvaultSubmitting || !selectedJvaultTier} onClick={() => executeJvaultAction('stake', selectedJvaultTier?.days ?? 0)}>
                      {jvaultSubmitting ? L('در حال ارسال…', 'Sending…') : !tonAddress ? L('اتصال کیف پول TON', 'Connect TON wallet') : L('استیک در JVault', 'Stake in JVault')}
                    </PrimaryButton>
                  </>
                ) : (
                  <div className="px-6 py-8 text-center text-sm text-slate-500">
                    {jvaultLoading ? L('در حال بارگذاری…', 'Loading…') : L('یک استخر انتخاب کنید.', 'Pick a pool.')}
                  </div>
                )}
              </div>
            </section>

            <section className={card}>
              <div className="px-3 pt-3 pb-2">
                <h2 className="text-base font-bold text-white">{L('پوزیشن‌های JVault من', 'My JVault positions')}</h2>
              </div>
              <div className="px-2 pb-2 space-y-2">
                {!tonAddress ? (
                  <div className="px-6 py-8 text-center text-sm text-slate-500">{L('کیف پول TON را وصل کنید.', 'Connect your TON wallet.')}</div>
                ) : jvaultPositions.length === 0 ? (
                  <div className="px-6 py-8 text-center text-sm text-slate-500">{L('پوزیشنی در این استخر ندارید.', 'No positions in this pool.')}</div>
                ) : (
                  jvaultPositions.map((pos) => (
                    <div key={`${pos.stakeWalletAddress}_${pos.lockPeriodDays}`} className={`${inner} space-y-3`}>
                      <div className="flex items-center justify-between text-sm font-mono-num" dir="ltr">
                        <span className="font-semibold text-white">{pos.lockPeriodDays}d</span>
                        <span className="text-emerald-400">
                          {pos.stakedHuman} staked · {pos.maturedHuman} matured
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-2 text-xs">
                        <button type="button" disabled={jvaultSubmitting} onClick={() => executeJvaultAction('claimRewards', pos.lockPeriodDays)} className="px-3 py-1.5 rounded-full bg-emerald-500/15 text-emerald-300 font-semibold cursor-pointer">
                          {L('دریافت پاداش', 'Claim rewards')}
                        </button>
                        {Number(pos.stakedHuman) > 0 && (
                          <button type="button" disabled={jvaultSubmitting} onClick={() => executeJvaultAction('requestUnstake', pos.lockPeriodDays, pos.stakedHuman)} className="px-3 py-1.5 rounded-full bg-white/[0.06] text-slate-200 font-semibold cursor-pointer">
                            {L('درخواست خروج', 'Request unstake')}
                          </button>
                        )}
                        {Number(pos.maturedHuman) > 0 && (
                          <button type="button" disabled={jvaultSubmitting} onClick={() => executeJvaultAction('withdrawUnstaked', pos.lockPeriodDays, pos.maturedHuman)} className="px-3 py-1.5 rounded-full bg-sky-500 text-white font-semibold cursor-pointer">
                            {L('برداشت', 'Withdraw')}
                          </button>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
