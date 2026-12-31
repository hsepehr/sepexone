import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { CalendarClock, CheckCircle2, Coins, Lock, Sparkles, Unlock, Zap } from 'lucide-react';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { authedGet, authedPost } from '../../firebase';
import { tr as L } from '../../i18n';
import { formatUnits, parseUnits, toInput } from '../../lib/units';
import { AmountBox, DetailRows } from '../portfolio/AssetChips';
import { useAssetMeta } from '../portfolio/assetMeta';
import { Notice, PrimaryButton } from '../portfolio/Sheet';
import { TokenIcon } from '../swap/TokenIcon';
import type { Stake, StakeReward, StakingPlanView, StakingPoolView } from './types';

export const card = 'p-2 bg-[#0d1424]/90 border border-slate-800/90 rounded-[28px]';
export const inner = 'p-4 sm:p-5 bg-[#0B0F19] rounded-[22px]';
const num = (units: string | bigint, decimals: number) => Number(units) / 10 ** decimals;
const fmt = (n: number, max: number) => (Number.isFinite(n) ? n : 0).toLocaleString('en-US', { maximumFractionDigits: max });
export const lockText = (days: number) => (days ? L('{0} روز', '{0} days', days) : L('بدون قفل', 'No lock'));

/** Pools of all tokens, and the signed-in user's stakes, rewards and exchange balances. */
export function useStaking() {
  const { user, stakeLedger } = useAuthBridge();
  const uid = user?.uid;
  const [pools, setPools] = useState<StakingPoolView[] | null>(null);
  const [oldAsset, setOldAsset] = useState('');
  const [failed, setFailed] = useState(false);
  const [mine, setMine] = useState<{ stakes: Stake[]; rewards: StakeReward[] }>({ stakes: [], rewards: [] });
  const [balances, setBalances] = useState<Record<string, bigint>>({});

  const load = useCallback(async () => {
    const [all, me, bal] = await Promise.all([
      fetch('/api/staking/pools').then(async (r) => (r.ok ? ((await r.json()) as { pools: StakingPoolView[]; oldPositionsAsset: string }) : null)).catch(() => null),
      uid ? authedGet<{ stakes: Stake[]; rewards: StakeReward[] }>('/api/staking/me').catch(() => null) : null,
      uid ? authedGet<{ balances: Array<{ asset: string; kind: string; sub: string; balance: string }> }>('/api/ledger/balances').catch(() => null) : null,
    ]);
    setFailed(!all);
    if (all) {
      setPools(all.pools);
      setOldAsset(all.oldPositionsAsset);
    }
    if (!uid) {
      setMine({ stakes: [], rewards: [] });
      setBalances({});
    }
    if (me?.ok) setMine(me.data);
    if (bal?.ok) setBalances(Object.fromEntries(bal.data.balances.filter((b) => b.kind === 'available' && !b.sub).map((b) => [b.asset, BigInt(b.balance)])));
  }, [uid]);
  useEffect(() => void load(), [load]);

  /** Everything staked in a pool, in tokens, with the old on-chain PAISA positions. */
  const oldStaked = useMemo(() => stakeLedger.reduce((s, i) => s + (i.status === 'active' ? Number(i.amountPaisa || 0) : 0), 0), [stakeLedger]);
  const stakedIn = (p: StakingPoolView) => num(p.staked, p.decimals) + (p.asset === oldAsset ? oldStaked : 0);

  return { pools, oldAsset, failed, load, ...mine, balances, stakedIn };
}

export const rateText = (rate: number) => `${fmt(rate, 2)}%`;
/** The largest stake whose whole reward the pool can still set aside; null = no limit. */
const roomFor = (p: StakingPoolView, plan: StakingPlanView): bigint | null => {
  const perToken = BigInt(Math.round(plan.rate * 100)) * BigInt(plan.lockDays);
  return perToken > 0n ? (BigInt(p.rewardsPool) * 10_000n * 365n) / perToken : null;
};

/** One button per token that has a pool. */
export function PoolPicker({ pools, value, onChange }: { pools: StakingPoolView[]; value: string; onChange: (asset: string) => void }) {
  const meta = useAssetMeta();
  return (
    <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1">
      {pools.map((p) => (
        <button
          key={p.asset}
          type="button"
          aria-pressed={p.asset === value}
          onClick={() => onChange(p.asset)}
          className={`flex shrink-0 items-center gap-2.5 ps-2 pe-4 py-2 rounded-2xl border text-start cursor-pointer transition-colors ${
            p.asset === value ? 'border-emerald-500/60 bg-emerald-500/10' : 'border-slate-800 bg-white/[0.03] hover:border-slate-600'
          }`}
        >
          <TokenIcon symbol={p.asset} logoUrl={meta.logo(p.asset)} size={30} />
          <span>
            <span className="block text-sm font-bold text-white">{p.asset}</span>
            <span className="block text-[11px] text-slate-400">{p.active ? p.networks.join(' · ') : L('بسته', 'Closed')}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

export function PoolFacts() {
  const chip = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full';
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span className={`${chip} bg-emerald-500/10 text-emerald-300`}>
        <CalendarClock className="w-3.5 h-3.5" />
        {L('واریز سود هر روز ساعت ۰۰:۰۵ UTC', 'Rewards paid daily at 00:05 UTC')}
      </span>
      <span className={`${chip} bg-sky-500/10 text-sky-300`}>
        <Zap className="w-3.5 h-3.5" />
        {L('بدون کارمزد', 'No fee')}
      </span>
    </div>
  );
}

export function StakeForm({ pool, balance, onDone, onDeposit }: {
  pool: StakingPoolView;
  balance: bigint;
  onDone: () => Promise<void>;
  onDeposit: () => void;
}) {
  const { user, setAuthModalOpen } = useAuthBridge();
  const plans = pool.active ? pool.plans.filter((p) => p.active) : [];
  const [planId, setPlanId] = useState('');
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  // Kept until the stake succeeds, so sending the same form again after a lost answer cannot stake twice.
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const plan: StakingPlanView | undefined = plans.find((p) => p.id === planId) ?? plans[0];
  const units = parseUnits(amount, pool.decimals);
  const daily = units && plan ? (num(units, pool.decimals) * plan.rate) / 100 / 365 : 0;
  const change = (fn: () => void) => {
    fn();
    setMsg(null);
    setRequestId(crypto.randomUUID());
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return setAuthModalOpen(true);
    if (!plan) return;
    const say = (text: string) => setMsg({ kind: 'error', text });
    if (!units || units <= 0n) return say(L('مقدار معتبر وارد کنید.', 'Enter a valid stake amount.'));
    if (units < BigInt(plan.minStake)) return say(L('حداقل مقدار این پلن {0} {1} است.', 'The minimum of this plan is {0} {1}.', formatUnits(plan.minStake, pool.decimals), pool.asset));
    if (units > balance) return say(L('موجودی حساب صرافی کافی نیست.', 'Your exchange balance is too low.'));
    const room = roomFor(pool, plan);
    if (room !== null && units > room) return say(L('صندوق سود این پلن الان حداکثر برای {0} {1} جا دارد.', 'The rewards left for this plan cover at most {0} {1} now.', formatUnits(room, pool.decimals, 2), pool.asset));
    setBusy(true);
    setMsg(null);
    try {
      const r = await authedPost('/api/staking/stake', { planId: plan.id, amount: toInput(units, pool.decimals), requestId, lockDays: plan.lockDays, rate: plan.rate });
      if (!r.ok) {
        say(r.data.error || L('استیک انجام نشد.', 'The stake was not made.'));
        // the plan was changed or closed meanwhile: show what it is now
        if (r.status === 409 || r.status === 404) await onDone();
        return;
      }
      setMsg({ kind: 'ok', text: L('{0} {1} استیک شد.', '{0} {1} staked.', formatUnits(units, pool.decimals), pool.asset) });
      setAmount('');
      setRequestId(crypto.randomUUID());
      await onDone();
    } catch {
      say(L('ارتباط قطع شد. دوباره بزنید؛ مبلغ دو بار استیک نمی‌شود.', 'The connection was lost. Try again; the amount will not be staked twice.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className={card}>
      <div className="px-3 pt-3 pb-2">
        <h2 className="text-base font-bold text-white">{L('استیک {0}', 'Stake {0}', pool.asset)}</h2>
      </div>
      <div className="px-2 pb-2 space-y-3">
        {!plan ? (
          <Notice kind="warn">{L('این استخر فعلاً استیک جدید نمی‌پذیرد. سپرده‌های فعلی همچنان سود می‌گیرند.', 'This pool takes no new stakes now. Running stakes keep earning.')}</Notice>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-2">
              {plans.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  aria-pressed={p.id === plan.id}
                  onClick={() => change(() => setPlanId(p.id))}
                  className={`text-start p-3.5 rounded-2xl border transition-colors cursor-pointer ${
                    p.id === plan.id ? 'border-emerald-500/60 bg-emerald-500/10' : 'border-slate-800 bg-[#0B0F19] hover:border-slate-600'
                  }`}
                >
                  <div className="text-sm font-semibold text-white truncate"><bdi>{p.label}</bdi></div>
                  <div className="mt-1.5 flex flex-wrap items-center justify-between gap-x-2 text-[11px] text-slate-400">
                    <span>{lockText(p.lockDays)}</span>
                    <span dir="ltr" className="px-1.5 py-0.5 rounded-md bg-emerald-500/15 text-emerald-300 font-bold font-mono-num">{rateText(p.rate)} APR</span>
                  </div>
                </button>
              ))}
            </div>
            <AmountBox
              label={L('مقدار', 'Amount')}
              value={amount}
              onChange={(v) => change(() => setAmount(v))}
              symbol={pool.asset}
              balanceLabel={user ? `${L('حساب صرافی', 'Exchange')} ${formatUnits(balance, pool.decimals, 4)}` : undefined}
              onMax={balance > 0n ? () => change(() => setAmount(toInput(balance, pool.decimals))) : undefined}
            />
            {user && balance === 0n && (
              <Notice kind="warn">
                {L('در حساب صرافی {0} ندارید.', 'You have no {0} in your exchange account.', pool.asset)}{' '}
                <button type="button" onClick={onDeposit} className="font-bold underline cursor-pointer">{L('واریز از کیف پول', 'Deposit from the wallet')}</button>
              </Notice>
            )}
            <DetailRows
              rows={[
                ...(plan.rate > 0
                  ? ([
                      [L('سود روزانه', 'Daily reward'), <span className="font-mono-num" dir="ltr">≈ {fmt(daily, 4)} {pool.asset}</span>],
                      [L('کل سود تا پایان قفل با نرخ امروز', "Total by the end of the lock, at today's rate"), <span className="font-mono-num text-emerald-300" dir="ltr">≈ {fmt(daily * plan.lockDays, 4)} {pool.asset}</span>],
                    ] as Array<[string, React.ReactNode]>)
                  : []),
                [L('دوره قفل', 'Lock'), lockText(plan.lockDays)],
                [L('حداقل', 'Minimum'), <span className="font-mono-num" dir="ltr">{formatUnits(plan.minStake, pool.decimals)} {pool.asset}</span>],
                [
                  L('برگشت اصل سرمایه', 'Your tokens come back'),
                  plan.lockDays ? L('خودکار در پایان قفل', 'By themselves when the lock ends') : L('هر وقت بخواهید', 'Whenever you want'),
                ],
              ]}
            />
            {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
            <PrimaryButton disabled={busy}>{busy ? L('در حال ارسال…', 'Sending…') : user ? L('استیک', 'Stake') : L('ورود', 'Sign in')}</PrimaryButton>
            <p className="px-2 text-[11px] text-slate-500 leading-relaxed">
              {plan.rate > 0
                ? L('نرخ ثابت نیست. اگر زیاد یا کم شود، از پخش روزانه بعدی برای استیک فعلی شما هم حساب می‌شود. سودی که گرفته‌اید تغییر نمی‌کند. روز اول به اندازه ساعت‌های گذشته حساب می‌شود.', 'The rate is not fixed. When it goes up or down, that counts for your running stake too, from the next daily payout. Rewards you already received do not change. The first day counts by the hour.')
                : L('این پلن فعلاً سود توکنی ندارد.', 'This plan pays no token reward now.')}
            </p>
          </>
        )}
      </div>
    </form>
  );
}

/** One of the user's stakes of any token. */
export function StakeRow({ stake, decimals, onDone }: { stake: Stake; decimals: number; onDone: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const start = Date.parse(stake.createdAt);
  const end = Date.parse(stake.unlockAt);
  const left = end - Date.now();
  const closed = stake.status === 'closed';
  const free = !closed && left <= 0;
  const days = Math.max(0, Math.ceil(left / 86_400_000));
  const progress = closed || free ? 100 : Math.min(100, Math.max(0, ((Date.now() - start) / (end - start)) * 100));
  const take = async () => {
    setBusy(true);
    setError('');
    try {
      const r = await authedPost('/api/staking/unstake', { id: stake.id });
      if (r.ok) await onDone();
      else setError(r.data.error || L('برداشت انجام نشد.', 'It was not unstaked.'));
    } catch {
      setError(L('ارتباط قطع شد. دوباره امتحان کنید.', 'The connection was lost. Please try again.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={`${inner} space-y-3`}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className={`w-8 h-8 shrink-0 rounded-full flex items-center justify-center ${closed ? 'bg-white/[0.05] text-slate-400' : free ? 'bg-emerald-500/15 text-emerald-400' : 'bg-amber-500/15 text-amber-300'}`}>
            {closed ? <CheckCircle2 className="w-4 h-4" /> : free ? <Unlock className="w-4 h-4" /> : <Lock className="w-4 h-4" />}
          </span>
          <div className="min-w-0">
            <div className="text-sm font-semibold text-white truncate"><bdi>{stake.planLabel}</bdi></div>
            <div className="text-[11px] text-slate-500">
              {stake.rate !== null && <><bdi className="text-emerald-300 font-mono-num">{rateText(stake.rate)} APR</bdi> · </>}
              {closed ? L('به حساب صرافی برگشت', 'Returned to the exchange account') : free ? L('آزاد شده', 'Unlocked') : L('{0} روز تا آزادسازی', '{0}d until unlock', days)}
            </div>
          </div>
        </div>
        <div className="text-end">
          <div dir="ltr" className="text-base font-bold text-white font-mono-num whitespace-nowrap">{formatUnits(stake.amount, decimals, 4)} {stake.asset}</div>
          <div className="text-[11px] text-emerald-400"><bdi className="font-mono-num">+{formatUnits(stake.earned, decimals, 4)}</bdi> {L('سود', 'earned')}</div>
        </div>
      </div>
      {!closed && stake.lockDays > 0 && (
        <div className="h-1.5 w-full bg-white/[0.06] rounded-full overflow-hidden">
          <div className="h-full bg-gradient-to-r from-emerald-500 to-teal-400" style={{ width: `${progress}%` }} />
        </div>
      )}
      {free && (
        <button type="button" disabled={busy} onClick={() => void take()} className="w-full py-2 rounded-full bg-white/[0.06] hover:bg-white/10 disabled:opacity-40 text-xs text-slate-200 font-semibold cursor-pointer">
          {busy ? L('در حال ارسال…', 'Sending…') : L('برداشت به حساب صرافی', 'Unstake to the exchange account')}
        </button>
      )}
      {error && <Notice kind="error">{error}</Notice>}
    </div>
  );
}

export interface RewardLine {
  key: string;
  date: string;
  amount: string;
  asset: string;
  paid: boolean;
}
export function RewardList({ rows }: { rows: RewardLine[] }) {
  return (
    <section className={card}>
      <h2 className="px-3 pt-3 pb-2 text-base font-bold text-white flex items-center gap-2">
        <Sparkles className="w-4 h-4 text-emerald-400" />
        {L('سودهای روزانه', 'Daily rewards')}
      </h2>
      <div className="px-1 pb-2">
        {rows.length === 0 ? (
          <div className="px-6 py-8 text-center text-sm text-slate-500">{L('بعد از اولین توزیع روزانه، سودها اینجا نمایش داده می‌شوند.', 'Rewards show up here after the first daily distribution.')}</div>
        ) : (
          rows.map((r) => (
            <div key={r.key} className="flex items-center gap-3 px-3 py-2.5">
              <span className="w-9 h-9 shrink-0 rounded-full bg-emerald-500/12 text-emerald-400 flex items-center justify-center"><Coins className="w-4 h-4" /></span>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold text-white">{r.paid ? L('واریز به حساب صرافی', 'Credited to exchange') : L('در انتظار واریز', 'Waiting to be paid')}</div>
                <div className="text-[11px] text-slate-500 font-mono-num" dir="ltr">{r.date}</div>
              </div>
              <div className="text-sm font-semibold text-emerald-400 font-mono-num" dir="ltr">+{r.amount} {r.asset}</div>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
