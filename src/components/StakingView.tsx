import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, Clock, ExternalLink, Layers, Lock, RefreshCw, Unlock } from 'lucide-react';
import { useTonConnectUI } from '@tonconnect/ui-react';
import { useAuthBridge } from '../context/AuthBridgeContext';
import { authedPost } from '../firebase';
import type { StakingPosition } from '../types/exchange';
import { formatUnits } from '../lib/units';
import { card, inner, PoolFacts, PoolPicker, rateText, RewardList, StakeForm, StakeRow, useStaking, type RewardLine } from './staking/PoolStaking';
import { TokenIcon } from './swap/TokenIcon';
import { DetailRows } from './portfolio/AssetChips';
import { useAssetMeta } from './portfolio/assetMeta';
import { Notice, PrimaryButton, Segmented } from './portfolio/Sheet';
import { tr } from '../i18n';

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

export function StakingView({ onDeposit }: { onDeposit: () => void }) {
  const {
    user,
    tonAddress,
    jettonBalances,
    refreshBalancesAfterTx,
    logTransaction,
    setAuthModalOpen,
    stakingConfig,
    stakingPositions,
    stakingWithdrawals,
    stakingRewardLogs,
  } = useAuthBridge();
  const [tonConnectUI] = useTonConnectUI();

  // --- Pools of all tokens, staked from the exchange balance ---
  const staking = useStaking();
  const meta = useAssetMeta();
  const [picked, setPicked] = useState('');
  const pools = (staking.pools ?? []).filter((p) => p.active || staking.stakes.some((s) => s.asset === p.asset && s.status === 'active'));
  const pool = pools.find((p) => p.asset === picked) ?? pools[0];

  // --- Old PAISA positions, paid in from a wallet; they run until their owner takes them out ---
  const configuredJvaultPool =
    stakingConfig?.jvaultPoolAddress?.trim() ||
    (import.meta.env.VITE_JVAULT_POOL_ADDRESS as string | undefined)?.trim() ||
    '';
  const [vaultStepMsg, setVaultStepMsg] = useState('');
  const [vaultError, setVaultError] = useState('');
  const [actionBusyId, setActionBusyId] = useState('');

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

  // --- Transfers sent before the old way closed: still turned into positions ---
  const PENDING_INTENTS_KEY = 'sepex_pending_deposit_intents';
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

  const handleRequestPrincipal = async (pos: StakingPosition) => {
    setVaultError('');
    setVaultStepMsg('');
    setActionBusyId(pos.id);
    try {
      const wdRes = await authedPost('/api/staking/paisa/request-withdrawal', { positionId: pos.id, kind: 'principal' });
      if (!wdRes.ok) throw new Error(wdRes.data.error || tr('درخواست برداشت ثبت نشد.', 'The withdrawal request failed.'));
      setVaultStepMsg(
        tr('درخواست بازپرداخت اصل سرمایه ({0} PAISA) در صف تایید ادمین قرار گرفت.', 'Principal unstake request ({0} PAISA) queued for cold-wallet settlement.', fmtNum(pos.amountPaisa, 4)),
      );
    } catch (err) {
      setVaultError(err instanceof Error ? err.message : tr('درخواست برداشت ثبت نشد.', 'The withdrawal request failed.'));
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
      setJvaultErr(err instanceof Error ? err.message : tr('اطلاعات استخر JVault دریافت نشد.', 'Could not load the JVault pool.'));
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
        tr('تراکنش {0} با موفقیت در قرارداد هوشمند JVault ارسال شد.', 'JVault {0} transaction sent on TON.', action),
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
  const L = tr;
  const [tab, setTab] = useState<'vault' | 'jvault'>('vault');
  const decimalsOf = (asset: string) => staking.pools?.find((p) => p.asset === asset)?.decimals ?? 9;
  const isOld = pool !== undefined && pool.asset === staking.oldAsset;
  const oldRunning = myPositions.filter((p) => p.status === 'active');
  const oldLogs = useMemo(() => (user ? stakingRewardLogs.filter((l) => l.uid === user.uid) : []), [stakingRewardLogs, user]);
  const legacyPending = myWithdrawals.filter((w) => w.kind === 'reward' && w.status === 'pending');
  const principalRequests = myWithdrawals.filter((w) => w.kind === 'principal' || w.status !== 'pending');

  // The hero shows the chosen token; old positions belong to PAISA.
  /** Old positions earn the rate of the plan with the same lock; the server does the same (server/staking/epoch.ts). */
  const oldRate = (lockDays: number) => {
    const plans = staking.pools?.find((p) => p.asset === staking.oldAsset)?.plans.filter((p) => p.lockDays === lockDays) ?? [];
    return (plans.filter((p) => p.active).at(-1) ?? plans.at(-1))?.rate ?? 0;
  };
  const rates = pool?.active ? pool.plans.filter((p) => p.active).map((p) => p.rate) : [];
  const mine = pool ? staking.stakes.filter((s) => s.asset === pool.asset) : [];
  const total = (units: bigint, old: number) => (pool ? fmtNum(Number(units) / 10 ** pool.decimals + (isOld ? old : 0), 2) : '0');
  const myStaked = total(mine.reduce((s, x) => s + (x.status === 'active' ? BigInt(x.amount) : 0n), 0n), oldRunning.reduce((s, p) => s + Number(p.amountPaisa || 0), 0));
  const myEarned = total(mine.reduce((s, x) => s + BigInt(x.earned), 0n), myPositions.reduce((s, p) => s + Number(p.accruedRewardPaisa || 0), 0));
  const rewards: RewardLine[] = [
    ...staking.rewards.map((r) => ({ key: `${r.asset}-${r.date}`, date: r.date, asset: r.asset, amount: formatUnits(r.amount, decimalsOf(r.asset), 6), paid: r.paid })),
    ...oldLogs.map((l) => ({ key: l.id, date: l.epochDate, asset: 'PAISA', amount: fmtNum(l.amountPaisa, 6), paid: true })),
  ]
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 14);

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
                {tab === 'vault' && pool && <TokenIcon symbol={pool.asset} logoUrl={meta.logo(pool.asset)} size={44} />}
                <div>
                  <h1 className="text-xl font-bold text-white">{tab === 'vault' && pool ? L('استیکینگ {0}', '{0} Staking', pool.asset) : L('استیکینگ', 'Staking')}</h1>
                  <p className="text-xs text-slate-400">{L('از حساب صرافی استیک کنید و هر روز سود بگیرید', 'Stake from your exchange account and earn every day')}</p>
                </div>
              </div>
              <div className="w-[260px] max-w-full">
                <Segmented
                  value={tab}
                  onChange={setTab}
                  options={[
                    { id: 'vault', label: L('استخرها', 'Pools') },
                    { id: 'jvault', label: 'JVault' },
                  ]}
                />
              </div>
            </div>

            {tab === 'vault' && pools.length > 1 && (
              <div className="relative mt-5">
                <PoolPicker pools={pools} value={pool?.asset ?? ''} onChange={setPicked} />
              </div>
            )}
            {tab === 'vault' && pool && (
              <>
                <div className="relative mt-5 grid grid-cols-2 sm:grid-cols-4 gap-3">
                  {[
                    { k: L('بازده سالانه تا', 'APR up to'), v: rates.length ? rateText(Math.max(...rates)) : '—', cls: 'text-emerald-400' },
                    { k: L('کل استیک‌شده', 'Total staked'), v: fmtNum(staking.stakedIn(pool), 0), cls: 'text-white' },
                    { k: L('در استیک شما', 'Your stake'), v: myStaked, cls: 'text-white' },
                    { k: L('کل سود شما', 'Total earned'), v: myEarned, cls: 'text-emerald-300' },
                  ].map((x) => (
                    <div key={x.k} className="px-4 py-3 rounded-2xl bg-white/[0.03] border border-white/[0.05]">
                      <div className="text-[11px] text-slate-400">{x.k}</div>
                      <div className={`mt-1 text-xl font-bold font-mono-num ${x.cls}`}>
                        <bdi>{x.v}</bdi>
                      </div>
                    </div>
                  ))}
                </div>
                <div className="relative mt-4">
                  <PoolFacts />
                </div>
              </>
            )}
          </div>
        </section>

        {tab === 'vault' ? (
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2 items-start">
            {pool ? (
              <StakeForm key={pool.asset} pool={pool} balance={staking.balances[pool.asset] ?? 0n} onDone={staking.load} onDeposit={onDeposit} />
            ) : (
              <section className={card}>
                <div className="px-6 py-10 text-center text-sm text-slate-400">
                  {staking.failed
                    ? L('اطلاعات استیکینگ دریافت نشد. صفحه را دوباره باز کنید.', 'Staking could not be loaded. Please reload the page.')
                    : staking.pools
                      ? L('هنوز استخری باز نشده است.', 'No pool is open yet.')
                      : L('در حال بارگذاری…', 'Loading…')}
                </div>
              </section>
            )}

            <div className="space-y-5">
              {/* ---------- Positions ---------- */}
              <section className={card}>
                <div className="flex items-center justify-between px-3 pt-3 pb-2">
                  <h2 className="text-base font-bold text-white">{L('سپرده‌های من', 'My positions')}</h2>
                  <span className="text-xs text-slate-500 font-mono-num">{staking.stakes.length + myPositions.length}</span>
                </div>
                <div className="px-2 pb-2 space-y-2">
                  {!user ? (
                    <div className="flex flex-col items-center text-center px-6 py-8">
                      <p className="text-sm text-slate-400">{L('برای دیدن سپرده‌ها وارد شوید.', 'Sign in to see your positions.')}</p>
                      <button type="button" onClick={() => setAuthModalOpen(true)} className="mt-3 px-5 py-2.5 rounded-full bg-gradient-to-r from-emerald-500 to-teal-500 text-white text-sm font-semibold cursor-pointer">
                        {L('ورود', 'Sign in')}
                      </button>
                    </div>
                  ) : staking.stakes.length + myPositions.length === 0 ? (
                    <div className="px-6 py-8 text-center text-sm text-slate-500">{L('هنوز سپرده‌ای ندارید.', 'No positions yet.')}</div>
                  ) : (
                    <>
                    {staking.stakes.map((x) => <StakeRow key={x.id} stake={x} decimals={decimalsOf(x.asset)} onDone={staking.load} />)}
                    {myPositions.map((pos) => {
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
                                  <bdi>{pos.planLabel}</bdi>
                                </div>
                                <div className="text-[11px] text-slate-500">
                                  {pos.status === 'active' && <><bdi className="text-emerald-300 font-mono-num">{rateText(oldRate(Number(pos.lockDays)))} APR</bdi> · </>}
                                  {pos.status === 'withdrawn'
                                    ? L('تسویه‌شده', 'Withdrawn')
                                    : unlocked
                                      ? L('آزاد شده', 'Unlocked')
                                      : L('{0} روز تا آزادسازی', '{0}d until unlock', daysLeft)}
                                </div>
                              </div>
                            </div>
                            <div className="text-end" dir="ltr">
                              <div className="text-base font-bold text-white font-mono-num whitespace-nowrap">{fmtNum(pos.amountPaisa, 4)} PAISA</div>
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
                                disabled={!unlocked || pendingPrincipalReq || actionBusyId === pos.id}
                                onClick={() => handleRequestPrincipal(pos)}
                                className="px-3 py-1.5 rounded-full bg-white/[0.06] hover:bg-white/10 disabled:opacity-40 disabled:cursor-not-allowed text-slate-200 font-semibold cursor-pointer"
                              >
                                {pendingPrincipalReq
                                  ? L('در صف تسویه', 'Unstake pending')
                                  : unlocked
                                    ? L('برداشت اصل سرمایه', 'Unstake')
                                    : L('قفل · {0} روز', 'Locked · {0}d', daysLeft)}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                    </>
                  )}
                  {vaultError && <Notice kind="error">{vaultError}</Notice>}
                  {vaultStepMsg && <Notice kind="ok">{vaultStepMsg}</Notice>}
                  {legacyPending.length > 0 && (
                    <Notice kind="warn">
                      {L('درخواست برداشت سود قبلی شما هنوز توسط ادمین پرداخت می‌شود؛ بقیه سودها خودکار به حساب صرافی می‌آیند.', 'Your earlier reward withdrawal request is still paid by an admin; all other rewards arrive automatically.')}
                    </Notice>
                  )}
                </div>
              </section>

              {user && <RewardList rows={rewards} />}

              {/* ---------- Withdrawal requests of old positions ---------- */}
              {principalRequests.length > 0 && (
                <section className={card}>
                    <div className="p-2 space-y-1.5">
                      <div className="px-2 py-1 text-base font-bold text-white">{L('درخواست‌های برداشت', 'Withdrawal requests')}</div>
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
                </section>
              )}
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
                <button type="button" onClick={loadJvaultPool} className="w-8 h-8 rounded-full flex items-center justify-center bg-white/[0.05] text-slate-300 hover:text-white cursor-pointer" aria-label={L('تازه‌سازی', 'Refresh')}>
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
                  {configuredJvaultPool && <option value={configuredJvaultPool}>{L('استخر سیپیکس', 'Sepex pool')} · {shortAddr(configuredJvaultPool)}</option>}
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
                          {L('استیک‌شده', 'Staked')} <bdi>{pos.stakedHuman}</bdi> · {L('سررسیدشده', 'matured')} <bdi>{pos.maturedHuman}</bdi>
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
