import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  ExternalLink,
  Layers,
  Lock,
  RefreshCw,
  ShieldCheck,
  TrendingUp,
  Unlock,
} from 'lucide-react';
import { doc, serverTimestamp, setDoc, Timestamp, writeBatch } from 'firebase/firestore';
import { useTonConnectUI } from '@tonconnect/ui-react';
import { useAuthBridge } from '../context/AuthBridgeContext';
import { db, handleFirestoreError, OperationType } from '../firebase';
import { t } from '../i18n/translations';
import type { StakingPlan, StakingPosition } from '../types/exchange';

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
    refreshBalances,
    logTransaction,
    setAuthModalOpen,
    stakingConfig,
    stakingPlans,
    stakeLedger,
    stakingEpochs,
    stakingPositions,
    stakingWithdrawals,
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
      const buildRes = await fetch('/api/staking/paisa/build-transfer', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          senderAddress: tonAddress,
          recipientAddress: treasuryAddress,
          masterAddress: paisaMaster,
          amountHuman: String(amountNum),
          decimals: paisaDecimals,
        }),
      });
      const built = (await buildRes.json()) as {
        message?: { address: string; amount: string; payload: string };
        error?: string;
      };
      if (!buildRes.ok || !built.message) {
        throw new Error(built.error || 'Failed to prepare PAISA transfer');
      }

      setVaultStepMsg(
        language === 'fa'
          ? '۲/۳ لطفاً انتقال PAISA به خزانه را در کیف پول TON امضا کنید...'
          : '2/3 Confirm the PAISA transfer to Treasury in your TON wallet...',
      );
      const tx = await tonConnectUI.sendTransaction({
        validUntil: Math.floor(Date.now() / 1000) + 300,
        messages: [built.message],
      });

      setVaultStepMsg(
        language === 'fa'
          ? '۳/۳ در حال استعلام و ثبت سپرده روی بلاکچین TON و فایرستور...'
          : '3/3 Verifying on-chain transfer and recording vault position...',
      );
      const verifyRes = await fetch('/api/staking/paisa/verify-deposit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          boc: tx.boc,
          senderAddress: tonAddress,
          treasuryAddress,
        }),
      });
      const verified = (await verifyRes.json()) as {
        verified?: boolean;
        msgHash?: string;
        txHash?: string;
      };

      const txHash = (verified.txHash || verified.msgHash || tx.boc.slice(0, 64)).slice(0, 150);
      const posId = `pos_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const effectivePower = Number((amountNum * activePlan.multiplier).toFixed(6));
      const unlockAt = Timestamp.fromMillis(Date.now() + activePlan.lockDays * 86400 * 1000);

      const batch = writeBatch(db);
      batch.set(doc(db, 'staking_positions', posId), {
        id: posId,
        uid: user.uid,
        walletAddress: tonAddress,
        planId: activePlan.id,
        planLabel: activePlan.label.slice(0, 64),
        amountPaisa: amountNum,
        multiplier: activePlan.multiplier,
        effectivePower,
        lockDays: activePlan.lockDays,
        unlockAt,
        accruedRewardPaisa: 0,
        claimedRewardPaisa: 0,
        depositTxHash: txHash,
        status: 'active',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      batch.set(doc(db, 'stake_ledger', posId), {
        id: posId,
        planId: activePlan.id,
        amountPaisa: amountNum,
        effectivePower,
        status: 'active',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      try {
        await batch.commit();
      } catch (err) {
        handleFirestoreError(err, OperationType.WRITE, `staking_positions/${posId}`);
      }

      await logTransaction({
        type: 'STAKE',
        chain: 'TON',
        assetIn: 'PAISA',
        assetOut: `POWER (${activePlan.multiplier}x)`,
        amountIn: String(amountNum),
        amountOut: String(effectivePower),
        txHash,
        status: 'confirmed',
      });

      setVaultStepMsg(
        language === 'fa'
          ? verified.verified
            ? `سپرده ${fmtNum(amountNum)} PAISA روی بلاکچین تایید و در صندوق مضاربتی ثبت شد.`
            : `سپرده ${fmtNum(amountNum)} PAISA ثبت شد (در حال ایندکس نهایی روی شبکه TON).`
          : verified.verified
            ? `Deposited ${fmtNum(amountNum)} PAISA. Verified on TON and recorded in vault.`
            : `Deposited ${fmtNum(amountNum)} PAISA. Recorded in vault (indexing on TON).`,
      );
      refreshBalances();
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

    const wId = `wd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    setActionBusyId(`${pos.id}_${kind}`);
    try {
      await setDoc(doc(db, 'staking_withdrawals', wId), {
        id: wId,
        uid: user.uid,
        positionId: pos.id,
        walletAddress: wallet,
        kind,
        grossAmountPaisa: grossAmount,
        feePaisa: feeAmount,
        amountPaisa: netAmount,
        status: 'pending',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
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
      handleFirestoreError(err, OperationType.CREATE, `staking_withdrawals/${wId}`);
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
        refreshBalances();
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

  return (
    <div className="max-w-[1440px] mx-auto px-4 lg:px-6 py-6 sm:py-8 pb-24 md:pb-12 space-y-6">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 border-b border-slate-800/80 pb-5">
        <div>
          <h1 className="text-xl sm:text-2xl font-semibold text-white tracking-tight">{labels.title}</h1>
          <p className="text-xs sm:text-sm text-slate-400 mt-1 max-w-3xl">{labels.subtitle}</p>
        </div>
        <div className="flex items-center gap-3 text-xs font-mono-num text-slate-400" dir="ltr">
          <span>Epoch: {stakingConfig?.lastEpochDate || 'Pending'}</span>
          <span>·</span>
          <span className="text-emerald-400">
            Emission: {fmtNum(dailyEmission)} PAISA/d
          </span>
        </div>
      </div>

      {/* Dual-Model Main Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* ================= MODEL 1: PAISA PROFIT-SHARE VAULT ================= */}
        <div className="lg:col-span-7 space-y-5">
          {/* Card 1A: Estimated ROI (Matching User Reference) */}
          <div className="bg-[#111827] border border-slate-800 rounded-xl p-5 sm:p-6 space-y-5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <TrendingUp className="w-4 h-4 text-amber-400" />
                <h2 className="text-base font-semibold text-white">
                  {language === 'fa' ? 'بازده تخمینی مضاربت (Estimated ROI)' : 'Estimated ROI'}
                </h2>
              </div>
              <span className="text-xs text-slate-400">
                {language === 'fa' ? 'بر پایه قدرت شبکه' : 'Network based'}
              </span>
            </div>

            <div className="grid grid-cols-3 divide-x divide-slate-800/80 border border-slate-800/70 rounded-lg bg-[#0B0F19]/60 p-4" dir="ltr">
              <div className="px-2 sm:px-3">
                <div className="text-[11px] text-slate-400">Daily</div>
                <div className="text-lg sm:text-xl font-bold text-white font-mono-num tabular-nums mt-1">
                  {dailyPct.toFixed(4)}%
                </div>
                <div className="text-[11px] text-slate-500 font-mono-num tabular-nums mt-0.5">
                  ≈ {fmtNum(safeYourDailyEstimate, 3)} PAISA
                </div>
              </div>
              <div className="px-3 sm:px-4">
                <div className="text-[11px] text-slate-400">Monthly</div>
                <div className="text-lg sm:text-xl font-bold text-white font-mono-num tabular-nums mt-1">
                  {monthlyPct.toFixed(3)}%
                </div>
                <div className="text-[11px] text-slate-500 font-mono-num tabular-nums mt-0.5">
                  ≈ {fmtNum(safeYourDailyEstimate * 30, 2)} PAISA
                </div>
              </div>
              <div className="px-3 sm:px-4">
                <div className="text-[11px] text-slate-400">Annual</div>
                <div className="text-lg sm:text-xl font-bold text-white font-mono-num tabular-nums mt-1">
                  {annualPct.toFixed(3)}%
                </div>
                <div className="text-[11px] text-slate-500 font-mono-num tabular-nums mt-0.5">
                  ≈ {fmtNum(safeYourDailyEstimate * 365, 2)} PAISA
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3" dir="ltr">
              <div className="bg-[#0B0F19] border border-slate-800 rounded-lg px-4 py-3">
                <div className="text-[11px] text-slate-400">Network Effective Power</div>
                <div className="text-sm sm:text-base font-semibold text-white font-mono-num tabular-nums mt-1">
                  {fmtNum(networkEffectivePower, 2)}{' '}
                  <span className="text-sky-400 text-xs font-medium">PAISA</span>
                </div>
              </div>
              <div className="bg-[#0B0F19] border border-slate-800 rounded-lg px-4 py-3">
                <div className="text-[11px] text-slate-400">Daily Emission</div>
                <div className="text-sm sm:text-base font-semibold text-white font-mono-num tabular-nums mt-1">
                  {fmtNum(dailyEmission, 2)}{' '}
                  <span className="text-sky-400 text-xs font-medium">PAISA</span>
                </div>
              </div>
            </div>

            <p className="text-[11px] text-slate-500 leading-relaxed">
              {language === 'fa'
                ? 'محاسبه سود بر اساس فرمول مضاربتی: (قدرت موثر شما ÷ کل قدرت موثر شبکه) × بودجه سود روزانه. این درصد ثابت یا تضمینی نیست و با ورود یا خروج سرمایه‌ها تغییر می‌کند.'
                : 'Estimated ROI uses live Network Effective Power and Daily Emission: (Your Effective Power / Network Effective Power) × Daily Emission. Returns are variable and not guaranteed.'}
            </p>
          </div>

          {/* Card 1B: ROI Overview Progress Bars */}
          <div className="bg-[#111827] border border-slate-800 rounded-xl p-5 sm:p-6 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <TrendingUp className="w-4 h-4 text-amber-400" />
                <h3 className="text-sm sm:text-base font-semibold text-white">ROI Overview</h3>
              </div>
              <span className="text-xs text-slate-400">Current network estimate</span>
            </div>

            <div className="space-y-3" dir="ltr">
              {[
                { label: 'Daily', pct: dailyPct, maxScale: 1 },
                { label: 'Monthly', pct: monthlyPct, maxScale: 30 },
                { label: 'Annual', pct: annualPct, maxScale: 100 },
              ].map((bar) => {
                const widthPct = Math.max(2, Math.min(100, (bar.pct / bar.maxScale) * 100));
                return (
                  <div key={bar.label} className="space-y-1">
                    <div className="flex justify-between text-xs">
                      <span className="text-slate-400">{bar.label}</span>
                      <span className="font-mono-num tabular-nums font-semibold text-white">
                        {bar.pct.toFixed(4)}%
                      </span>
                    </div>
                    <div className="h-2 w-full bg-[#0B0F19] border border-slate-800/80 rounded-full overflow-hidden">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-emerald-500 to-sky-400 transition-all duration-300"
                        style={{ width: `${bar.pct > 0 ? widthPct : 0}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1" dir="ltr">
              <div className="bg-[#0B0F19] border border-slate-800 rounded-lg px-4 py-3">
                <div className="text-[11px] text-slate-400">Your Daily Estimate</div>
                <div className="text-sm sm:text-base font-semibold text-white font-mono-num tabular-nums mt-1">
                  ≈ {fmtNum(safeYourDailyEstimate, 3)}{' '}
                  <span className="text-sky-400 text-xs font-medium">PAISA</span>
                </div>
              </div>
              <div className="bg-[#0B0F19] border border-slate-800 rounded-lg px-4 py-3">
                <div className="text-[11px] text-slate-400">Your Active Effective Power</div>
                <div className="text-sm sm:text-base font-semibold text-white font-mono-num tabular-nums mt-1">
                  {fmtNum(myActivePower, 2)}{' '}
                  <span className="text-emerald-400 text-xs font-medium">PAISA</span>
                </div>
              </div>
            </div>
          </div>

          {/* Card 1C: Deposit & Stake Form (PAISA -> Treasury Cold Wallet) */}
          <form
            onSubmit={handlePaisaStake}
            className="bg-[#111827] border border-slate-800 rounded-xl p-5 sm:p-6 space-y-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-base font-semibold text-white">
                  {language === 'fa' ? 'مدل ۱: واریز به صندوق مضاربتی PAISA' : 'Model 1: PAISA Profit-Share Vault'}
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  {language === 'fa'
                    ? 'انتقال مستقیم جیتون PAISA به خزانه عمومی · سود روزانه متغیر · تسویه امن از کیف پول سرد'
                    : 'Direct TEP-74 PAISA deposit to verified Treasury · Variable daily emission · Cold-wallet payout'}
                </p>
              </div>
              <ShieldCheck className="w-5 h-5 text-emerald-400 shrink-0" />
            </div>

            {/* Plan Selection */}
            <div className="space-y-2">
              <div className="text-xs font-medium text-slate-300">
                {language === 'fa' ? 'انتخاب دوره قفل و ضریب قدرت (Multiplier)' : 'Select Lock Plan & Power Multiplier'}
              </div>
              {activePlans.length === 0 ? (
                <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-amber-300">
                  {language === 'fa'
                    ? 'هنوز پلنی در فایرستور ثبت نشده است. ادمین باید از تب مدیریت استیکینگ پلن‌ها (مثلاً ۳۰ روز ×1.0 و ۹۰ روز ×1.5) را بسازد.'
                    : 'No staking plans active yet. Admin can seed default plans (30d ×1.0 & 90d ×1.5) in Admin Console.'}
                </div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  {activePlans.map((plan) => {
                    const isSelected = activePlan?.id === plan.id;
                    const planDaily =
                      dailyEmission > 0 ? (dailyEmission / roiDenominator) * plan.multiplier * 100 : 0;
                    return (
                      <button
                        key={plan.id}
                        type="button"
                        onClick={() => setSelectedPlanId(plan.id)}
                        className={`text-start p-4 rounded-lg border transition-colors cursor-pointer space-y-2 ${
                          isSelected
                            ? 'bg-[#0B0F19] border-emerald-500'
                            : 'bg-[#0B0F19] border-slate-800 hover:border-slate-700'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-sm font-semibold text-white">{plan.label}</span>
                          <span className="font-mono-num tabular-nums text-xs font-semibold text-emerald-400">
                            ×{plan.multiplier.toFixed(2)} Power
                          </span>
                        </div>
                        <div className="flex items-center justify-between text-[11px] text-slate-400 font-mono-num tabular-nums">
                          <span>
                            {plan.lockDays === 0 ? labels.flexible : `${plan.lockDays} ${labels.days}`} · Min{' '}
                            {plan.minStake}
                          </span>
                          <span className="text-sky-400">~{planDaily.toFixed(3)}%/d</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Amount Input */}
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
                <span>{labels.amount} (PAISA)</span>
                <div className="flex items-center gap-2 font-mono-num tabular-nums" dir="ltr">
                  <span>
                    Bal: <strong className="text-white">{fmtNum(paisaWalletBal, 4)}</strong> PAISA
                  </span>
                  {paisaWalletBal > 0 && (
                    <>
                      <button
                        type="button"
                        onClick={() => setStakeAmount((paisaWalletBal * 0.5).toFixed(2))}
                        className="px-2 py-0.5 text-[10px] bg-slate-800 hover:bg-slate-700 text-slate-200 rounded cursor-pointer"
                      >
                        50%
                      </button>
                      <button
                        type="button"
                        onClick={() => setStakeAmount(String(Math.floor(paisaWalletBal * 10000) / 10000))}
                        className="px-2 py-0.5 text-[10px] bg-emerald-950 border border-emerald-700/60 hover:bg-emerald-900 text-emerald-300 rounded cursor-pointer"
                      >
                        MAX
                      </button>
                    </>
                  )}
                </div>
              </div>
              <input
                dir="ltr"
                type="number"
                step="any"
                min={activePlan?.minStake ?? 0.0001}
                value={stakeAmount}
                onChange={(e) => setStakeAmount(e.target.value)}
                className="w-full px-3.5 py-2.5 bg-[#0B0F19] border border-slate-800 rounded-lg text-lg font-semibold text-white font-mono-num tabular-nums focus:outline-none focus:border-emerald-500"
              />
            </div>

            {/* Transaction Breakdown */}
            <div className="p-3.5 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs space-y-2 font-mono-num tabular-nums" dir="ltr">
              <div className="flex justify-between gap-2">
                <span className="text-slate-400">Effective Power Added:</span>
                <span className="text-emerald-400 font-semibold">
                  {fmtNum(previewAddedPower, 2)} PAISA ({selectedMultiplier}x)
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-400">Lock Duration:</span>
                <span className="text-white">
                  {activePlan ? `${activePlan.lockDays} Days` : '—'}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-slate-400">Treasury Address:</span>
                {treasuryAddress ? (
                  <a
                    href={`https://tonviewer.com/${encodeURIComponent(treasuryAddress)}`}
                    target="_blank"
                    rel="noreferrer"
                    className="text-sky-400 hover:underline inline-flex items-center gap-1"
                  >
                    {shortAddr(treasuryAddress)}
                    <ExternalLink className="w-3 h-3" />
                  </a>
                ) : (
                  <span className="text-amber-400">Not configured</span>
                )}
              </div>
            </div>

            {vaultError && (
              <div className="p-3 bg-rose-950/60 border border-rose-800 rounded-lg text-xs text-rose-200">
                {vaultError}
              </div>
            )}
            {vaultStepMsg && (
              <div className="p-3 bg-emerald-950/50 border border-emerald-800/80 rounded-lg text-xs text-emerald-200">
                {vaultStepMsg}
              </div>
            )}

            <button
              type="submit"
              disabled={vaultSubmitting || !activePlan || !treasuryAddress}
              className="w-full py-3 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs sm:text-sm font-semibold rounded-lg cursor-pointer transition-colors"
            >
              {vaultSubmitting
                ? language === 'fa'
                  ? 'در حال پردازش و تایید آن‌چین...'
                  : 'Processing On-Chain Deposit...'
                : !user || !tonAddress
                  ? language === 'fa'
                    ? 'ابتدا حساب و کیف پول TON را متصل کنید'
                    : 'Connect Account & TON Wallet to Stake'
                  : labels.stakeNow}
            </button>
          </form>

          {/* Card 1D: My Positions & Withdrawal Queue */}
          <div className="bg-[#111827] border border-slate-800 rounded-xl p-5 sm:p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm sm:text-base font-semibold text-white">
                  {language === 'fa' ? 'سپرده‌ها و برداشت‌های من (PAISA)' : 'My PAISA Positions & Withdrawals'}
                </h3>
                <p className="text-[11px] text-slate-400 mt-0.5 font-mono-num" dir="ltr">
                  Min Reward Withdrawal: {fmtNum(minWithdrawal)} PAISA · Network Gas Fee: {fmtNum(withdrawalFee)} PAISA
                </p>
              </div>
              <span className="text-xs font-mono-num text-slate-400">
                {myPositions.length} {language === 'fa' ? 'پوزیشن' : 'Positions'}
              </span>
            </div>

            {!user ? (
              <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-slate-400 flex items-center justify-between gap-3">
                <span>
                  {language === 'fa'
                    ? 'برای مشاهده سپرده‌های استیکینگ و درخواست برداشت سود وارد حساب خود شوید.'
                    : 'Sign in to view your PAISA vault positions and request profit or principal payouts.'}
                </span>
                <button
                  type="button"
                  onClick={() => setAuthModalOpen(true)}
                  className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-md font-semibold cursor-pointer shrink-0"
                >
                  {language === 'fa' ? 'ورود' : 'Sign In'}
                </button>
              </div>
            ) : myPositions.length === 0 ? (
              <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-slate-400">
                {language === 'fa'
                  ? 'هنوز هیچ سپرده‌ای در صندوق مضاربتی PAISA ثبت نکرده‌اید.'
                  : 'You do not have any PAISA Profit-Share positions yet.'}
              </div>
            ) : (
              <div className="space-y-3">
                {myPositions.map((pos) => {
                  const availReward = Math.floor(Math.max(0, pos.accruedRewardPaisa - pos.claimedRewardPaisa) * 1e6) / 1e6;
                  const unlockMs = toMillis(pos.unlockAt);
                  const unlocked = nowMs >= unlockMs;
                  const daysLeft = Math.max(0, Math.ceil((unlockMs - nowMs) / 86400_000));
                  const pendingRewardReq = myWithdrawals.some(
                    (w) => w.positionId === pos.id && w.kind === 'reward' && w.status === 'pending',
                  );
                  const pendingPrincipalReq = myWithdrawals.some(
                    (w) => w.positionId === pos.id && w.kind === 'principal' && w.status === 'pending',
                  );
                  const canWithdrawReward =
                    availReward >= minWithdrawal && availReward > withdrawalFee && !pendingRewardReq;
                  const estNetReward = Math.max(0, Number((availReward - withdrawalFee).toFixed(6)));

                  return (
                    <div
                      key={pos.id}
                      className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 text-xs">
                          {pos.status === 'withdrawn' ? (
                            <CheckCircle2 className="w-4 h-4 text-slate-400" />
                          ) : unlocked ? (
                            <Unlock className="w-4 h-4 text-emerald-400" />
                          ) : (
                            <Lock className="w-4 h-4 text-amber-400" />
                          )}
                          <span className="font-semibold text-white">
                            {pos.planLabel} · {pos.multiplier}x
                          </span>
                          <span className="text-slate-400">·</span>
                          <span
                            className={`font-medium ${
                              pos.status === 'withdrawn'
                                ? 'text-slate-400'
                                : unlocked
                                  ? 'text-emerald-400'
                                  : 'text-amber-300'
                            }`}
                          >
                            {pos.status === 'withdrawn'
                              ? language === 'fa'
                                ? 'تسویه‌شده'
                                : 'Withdrawn'
                              : unlocked
                                ? language === 'fa'
                                  ? 'آزاد برای برداشت اصل سرمایه'
                                  : 'Unlocked'
                                : `${daysLeft}d left`}
                          </span>
                        </div>
                        <a
                          href={`https://tonviewer.com/transaction/${encodeURIComponent(pos.depositTxHash)}`}
                          target="_blank"
                          rel="noreferrer"
                          className="text-[11px] font-mono-num text-sky-400 hover:underline inline-flex items-center gap-1"
                        >
                          Deposit Tx <ExternalLink className="w-3 h-3" />
                        </a>
                      </div>

                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs font-mono-num tabular-nums" dir="ltr">
                        <div>
                          <div className="text-slate-500">Principal</div>
                          <div className="text-white font-semibold mt-0.5">{fmtNum(pos.amountPaisa, 2)} PAISA</div>
                        </div>
                        <div>
                          <div className="text-slate-500">Eff. Power</div>
                          <div className="text-sky-400 font-semibold mt-0.5">{fmtNum(pos.effectivePower, 2)}</div>
                        </div>
                        <div>
                          <div className="text-slate-500">Accrued / Claimed</div>
                          <div className="text-slate-200 mt-0.5">
                            {fmtNum(pos.accruedRewardPaisa, 4)} / {fmtNum(pos.claimedRewardPaisa, 4)}
                          </div>
                        </div>
                        <div>
                          <div className="text-slate-500">Internal Reward Bal</div>
                          <div className="text-emerald-400 font-semibold mt-0.5">
                            {fmtNum(availReward, 4)} PAISA
                          </div>
                        </div>
                      </div>

                      {pos.status === 'active' && (
                        <div className="flex flex-wrap items-center gap-2 pt-1">
                          <button
                            type="button"
                            disabled={!canWithdrawReward || actionBusyId === `${pos.id}_reward`}
                            onClick={() => handleRequestWithdrawal(pos, 'reward')}
                            className="px-3 py-1.5 bg-emerald-600/20 hover:bg-emerald-600/30 disabled:opacity-40 disabled:cursor-not-allowed border border-emerald-500/40 text-emerald-300 text-xs font-semibold rounded-md cursor-pointer"
                          >
                            {pendingRewardReq
                              ? language === 'fa'
                                ? 'سود در صف پرداخت'
                                : 'Reward Pending'
                              : availReward < minWithdrawal
                                ? language === 'fa'
                                  ? `حداقل برداشت ${fmtNum(minWithdrawal)} PAISA`
                                  : `Min ${fmtNum(minWithdrawal)} PAISA to Withdraw`
                                : language === 'fa'
                                  ? `برداشت سود (خالص ${fmtNum(estNetReward, 2)} PAISA پس از کسر ${fmtNum(withdrawalFee)} کارمزد)`
                                  : `Withdraw ${fmtNum(estNetReward, 2)} PAISA Net (Fee ${fmtNum(withdrawalFee)})`}
                          </button>
                          <button
                            type="button"
                            disabled={!unlocked || pendingPrincipalReq || actionBusyId === `${pos.id}_principal`}
                            onClick={() => handleRequestWithdrawal(pos, 'principal')}
                            className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 disabled:cursor-not-allowed border border-slate-700 text-slate-200 text-xs font-semibold rounded-md cursor-pointer"
                          >
                            {pendingPrincipalReq
                              ? language === 'fa'
                                ? 'اصل سرمایه در صف تسویه'
                                : 'Unstake Pending'
                              : unlocked
                                ? language === 'fa'
                                  ? 'برداشت اصل سرمایه'
                                  : 'Unstake Principal'
                                : language === 'fa'
                                  ? `قفل تا ${daysLeft} روز دیگر`
                                  : `Locked (${daysLeft}d left)`}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {/* User Withdrawal Requests Table */}
            {myWithdrawals.length > 0 && (
              <div className="pt-2 border-t border-slate-800 space-y-2">
                <div className="text-xs font-medium text-slate-300">
                  {language === 'fa' ? 'تاریخچه درخواست‌های برداشت' : 'Withdrawal Requests'}
                </div>
                <div className="space-y-2">
                  {myWithdrawals.slice(0, 8).map((w) => (
                    <div
                      key={w.id}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs"
                    >
                      <div className="flex flex-wrap items-center gap-2 font-mono-num tabular-nums" dir="ltr">
                        <span className="uppercase text-slate-300 font-semibold">{w.kind}</span>
                        <span className="text-slate-600">·</span>
                        <span className="text-white">{fmtNum(w.amountPaisa, 4)} PAISA Net</span>
                        {Number(w.feePaisa || 0) > 0 && (
                          <span className="text-[11px] text-slate-400">
                            (Gross {fmtNum(Number(w.grossAmountPaisa ?? w.amountPaisa), 4)} − Fee {fmtNum(Number(w.feePaisa), 2)})
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 text-[11px]">
                        {w.status === 'pending' && (
                          <span className="text-amber-400 inline-flex items-center gap-1">
                            <Clock className="w-3 h-3" /> Pending Cold-Wallet Payout
                          </span>
                        )}
                        {w.status === 'paid' && (
                          <span className="text-emerald-400 inline-flex items-center gap-1">
                            <CheckCircle2 className="w-3 h-3" /> Paid
                            {w.payoutTxHash && (
                              <a
                                href={`https://tonviewer.com/transaction/${encodeURIComponent(w.payoutTxHash)}`}
                                target="_blank"
                                rel="noreferrer"
                                className="text-sky-400 hover:underline ms-1"
                              >
                                Tx
                              </a>
                            )}
                          </span>
                        )}
                        {w.status === 'rejected' && (
                          <span className="text-rose-400">
                            Rejected{w.adminNote ? ` (${w.adminNote})` : ''}
                          </span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Recent Global Epochs Feed */}
            {stakingEpochs.length > 0 && (
              <div className="pt-2 border-t border-slate-800 space-y-2">
                <div className="text-xs font-medium text-slate-300">
                  {language === 'fa' ? 'تاریخچه توزیع سود روزانه شبکه' : 'Recent Network Profit Epochs'}
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-[11px] font-mono-num tabular-nums" dir="ltr">
                    <thead>
                      <tr className="text-slate-500 border-b border-slate-800">
                        <th className="py-1.5 text-start">Date</th>
                        <th className="py-1.5 text-end">Emission</th>
                        <th className="py-1.5 text-end">Network Power</th>
                        <th className="py-1.5 text-end">Base Rate</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60">
                      {stakingEpochs.slice(0, 5).map((ep) => (
                        <tr key={ep.id}>
                          <td className="py-1.5 text-slate-300">{ep.epochDate}</td>
                          <td className="py-1.5 text-end text-white">{fmtNum(ep.dailyEmissionPaisa, 2)}</td>
                          <td className="py-1.5 text-end text-slate-400">{fmtNum(ep.networkEffectivePower, 2)}</td>
                          <td className="py-1.5 text-end text-emerald-400">{ep.dailyRatePercent.toFixed(4)}%</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* ================= MODEL 2: DECENTRALIZED JVAULT SMART CONTRACT POOL ================= */}
        <div className="lg:col-span-5 space-y-5">
          <div className="bg-[#111827] border border-slate-800 rounded-xl p-5 sm:p-6 space-y-5">
            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="flex items-center gap-2">
                  <Layers className="w-4 h-4 text-sky-400" />
                  <h2 className="text-base font-semibold text-white">
                    {language === 'fa' ? 'مدل ۲: استخر غیرمتمرکز JVault' : 'Model 2: JVault On-Chain Pool'}
                  </h2>
                </div>
                <p className="text-xs text-slate-400 mt-1">
                  {language === 'fa'
                    ? 'استیکینگ تمام‌غیرمتمرکز روی قرارداد هوشمند JVault V2 در شبکه TON با قفل و برداشت مستقیم توسط کاربر'
                    : 'Non-custodial smart contract staking powered by @jvault/sdk on TON'}
                </p>
              </div>
              <button
                type="button"
                onClick={loadJvaultPool}
                className="p-2 bg-[#0B0F19] border border-slate-800 hover:border-slate-700 rounded-lg text-slate-300 cursor-pointer"
                title="Refresh JVault Contract State"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${jvaultLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>

            {/* Pool Picker */}
            <div className="space-y-2">
              <label className="text-xs text-slate-400 block">
                {language === 'fa' ? 'انتخاب قرارداد استخر JVault' : 'Active JVault Pool Contract'}
              </label>
              <select
                dir="ltr"
                value={selectedJvaultAddr}
                onChange={(e) => setSelectedJvaultAddr(e.target.value)}
                className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white font-mono-num"
              >
                {configuredJvaultPool && (
                  <option value={configuredJvaultPool}>
                    Sepex Configured Pool · {shortAddr(configuredJvaultPool)}
                  </option>
                )}
                {jvaultDirectory
                  .filter((p) => p.address !== configuredJvaultPool)
                  .map((p) => (
                    <option key={p.address} value={p.address}>
                      {p.name} ({p.stakedJetton.symbol || 'TON'}) ·{' '}
                      {p.baseAprPercent != null ? `${p.baseAprPercent}% APR` : 'Live Pool'}
                    </option>
                  ))}
              </select>

              <div className="flex gap-2">
                <input
                  dir="ltr"
                  type="text"
                  value={customJvaultInput}
                  onChange={(e) => setCustomJvaultInput(e.target.value)}
                  placeholder="Or paste JVault pool EQ... address"
                  className="flex-1 px-3 py-1.5 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-white font-mono-num"
                />
                <button
                  type="button"
                  onClick={() => {
                    if (customJvaultInput.trim().length > 10) {
                      setSelectedJvaultAddr(customJvaultInput.trim());
                    }
                  }}
                  className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 rounded-lg cursor-pointer"
                >
                  Load
                </button>
              </div>
            </div>

            {jvaultErr && (
              <div className="p-3 bg-rose-950/60 border border-rose-800 rounded-lg text-xs text-rose-200">
                {jvaultErr}
              </div>
            )}

            {jvaultDetail ? (
              <div className="space-y-4">
                {/* Pool Summary */}
                <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="text-sm font-semibold text-white">{jvaultDetail.name}</div>
                      <div className="text-[11px] text-slate-400 font-mono-num mt-0.5" dir="ltr">
                        {jvaultDetail.stakedJetton.symbol || 'JETTON'} · Min{' '}
                        {jvaultDetail.minDepositHuman} ·{' '}
                        <a
                          href={jvaultDetail.url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-sky-400 hover:underline inline-flex items-center gap-0.5"
                        >
                          Contract <ExternalLink className="w-3 h-3" />
                        </a>
                      </div>
                    </div>
                    <div className="text-end font-mono-num tabular-nums" dir="ltr">
                      <div className="text-[11px] text-slate-400">Contract TVL</div>
                      <div className="text-sm font-semibold text-emerald-400">
                        {fmtNum(Number(jvaultDetail.tvlHuman), 2)} {jvaultDetail.stakedJetton.symbol || ''}
                      </div>
                    </div>
                  </div>

                  {jvaultDetail.rewardTokens.length > 0 && (
                    <div className="text-[11px] text-slate-400 border-t border-slate-800 pt-2">
                      Reward Streams:{' '}
                      <span className="text-slate-200 font-mono-num">
                        {jvaultDetail.rewardTokens.map((r) => r.symbol).join(' · ')}
                      </span>
                    </div>
                  )}
                </div>

                {/* Lock Period Tiers */}
                <div className="space-y-2">
                  <div className="text-xs font-medium text-slate-300">
                    {language === 'fa' ? 'دوره‌های قرارداد JVault' : 'On-Chain Lock Tiers'}
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {jvaultDetail.lockPeriods.map((lp) => {
                      const active = selectedJvaultTier?.days === lp.days;
                      return (
                        <button
                          key={lp.days}
                          type="button"
                          onClick={() => setJvaultSelectedLockDays(lp.days)}
                          className={`p-3 rounded-lg border text-start cursor-pointer transition-colors ${
                            active
                              ? 'bg-[#0B0F19] border-sky-500'
                              : 'bg-[#0B0F19] border-slate-800 hover:border-slate-700'
                          }`}
                        >
                          <div className="flex items-center justify-between text-xs font-mono-num tabular-nums" dir="ltr">
                            <span className="font-semibold text-white">
                              {lp.days === 0 ? 'Flexible' : `${lp.days} Days`}
                            </span>
                            <span className="text-sky-400">×{lp.multiplier}</span>
                          </div>
                          <div className="text-[11px] text-slate-400 font-mono-num mt-1" dir="ltr">
                            {lp.aprPercent != null ? `${lp.aprPercent}% APR` : `TVL ${fmtNum(Number(lp.curTvlHuman), 1)}`}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Stake Input & Button */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-xs text-slate-400">
                    <span>
                      Stake {jvaultDetail.stakedJetton.symbol || 'Token'}
                    </span>
                    <span className="font-mono-num tabular-nums" dir="ltr">
                      Bal: <strong className="text-white">{fmtNum(jvaultJettonBal, 4)}</strong>
                    </span>
                  </div>
                  <input
                    dir="ltr"
                    type="number"
                    step="any"
                    value={jvaultAmount}
                    onChange={(e) => setJvaultAmount(e.target.value)}
                    className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-800 rounded-lg text-base font-semibold text-white font-mono-num tabular-nums focus:outline-none focus:border-sky-500"
                  />
                  {selectedJvaultTier && (
                    <div className="flex justify-between text-[11px] text-slate-400 font-mono-num" dir="ltr">
                      <span>Deposit Fee: {selectedJvaultTier.depositCommissionPercent}%</span>
                      <span>Unstake Fee: {selectedJvaultTier.unstakeCommissionPercent}%</span>
                    </div>
                  )}
                </div>

                {jvaultMsg && (
                  <div className="p-3 bg-emerald-950/50 border border-emerald-800 rounded-lg text-xs text-emerald-200">
                    {jvaultMsg}
                  </div>
                )}

                <button
                  type="button"
                  disabled={jvaultSubmitting || !selectedJvaultTier}
                  onClick={() =>
                    executeJvaultAction('stake', selectedJvaultTier?.days ?? 0)
                  }
                  className="w-full py-2.5 bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white text-xs font-semibold rounded-lg cursor-pointer"
                >
                  {jvaultSubmitting
                    ? language === 'fa'
                      ? 'در حال ارسال تراکنش...'
                      : 'Sending Contract Tx...'
                    : !tonAddress
                      ? language === 'fa'
                        ? 'اتصال کیف پول TON برای استیک JVault'
                        : 'Connect TON Wallet for JVault'
                      : language === 'fa'
                        ? 'استیک مستقیم در قرارداد JVault'
                        : 'Stake in JVault Contract'}
                </button>

                {/* User's On-Chain JVault Positions */}
                <div className="pt-3 border-t border-slate-800 space-y-2.5">
                  <div className="text-xs font-medium text-slate-300">
                    {language === 'fa' ? 'پوزیشن‌های آن‌چین شما در JVault' : 'Your On-Chain JVault Positions'}
                  </div>
                  {!tonAddress ? (
                    <div className="text-xs text-slate-500">
                      {language === 'fa'
                        ? 'کیف پول TON خود را وصل کنید تا موجودی استیک‌شده در قرارداد خوانده شود.'
                        : 'Connect TON wallet to read live on-chain positions.'}
                    </div>
                  ) : jvaultPositions.length === 0 ? (
                    <div className="text-xs text-slate-500">
                      {language === 'fa'
                        ? 'هیچ موجودی فعالی در این استخر JVault ندارید.'
                        : 'No active on-chain positions found in this JVault pool.'}
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {jvaultPositions.map((pos) => (
                        <div
                          key={`${pos.stakeWalletAddress}_${pos.lockPeriodDays}`}
                          className="p-3 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-2 text-xs"
                        >
                          <div className="flex justify-between font-mono-num tabular-nums" dir="ltr">
                            <span className="text-white font-semibold">{pos.lockPeriodDays}d Tier</span>
                            <span className="text-emerald-400">
                              Staked: {pos.stakedHuman} · Matured: {pos.maturedHuman}
                            </span>
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            <button
                              type="button"
                              disabled={jvaultSubmitting}
                              onClick={() => executeJvaultAction('claimRewards', pos.lockPeriodDays)}
                              className="px-2.5 py-1 bg-emerald-600/20 border border-emerald-500/40 text-emerald-300 rounded cursor-pointer"
                            >
                              Claim Rewards
                            </button>
                            {Number(pos.stakedHuman) > 0 && (
                              <button
                                type="button"
                                disabled={jvaultSubmitting}
                                onClick={() =>
                                  executeJvaultAction('requestUnstake', pos.lockPeriodDays, pos.stakedHuman)
                                }
                                className="px-2.5 py-1 bg-slate-800 border border-slate-700 text-slate-200 rounded cursor-pointer"
                              >
                                Request Unstake
                              </button>
                            )}
                            {Number(pos.maturedHuman) > 0 && (
                              <button
                                type="button"
                                disabled={jvaultSubmitting}
                                onClick={() =>
                                  executeJvaultAction('withdrawUnstaked', pos.lockPeriodDays, pos.maturedHuman)
                                }
                                className="px-2.5 py-1 bg-sky-600 text-white rounded cursor-pointer"
                              >
                                Withdraw Matured
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg text-xs text-slate-400">
                {jvaultLoading ? 'Loading live JVault smart contract data...' : 'Select or paste a JVault pool address.'}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
