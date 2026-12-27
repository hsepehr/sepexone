import React, { useEffect, useState } from 'react';
import { ChevronDown, Coins } from 'lucide-react';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { authedGet } from '../../firebase';
import { tr as L } from '../../i18n';
import type { StakeReward, StakeSummary } from '../staking/types';
import { TokenIcon } from '../swap/TokenIcon';
import { useAssetMeta } from './assetMeta';
import type { ExchangeFunds } from './useExchangeFunds';

/** The token of the old positions, which were deposited from a wallet and live in Firestore. */
const OLD_ASSET = 'PAISA';

interface Day {
  date: string;
  amount: number;
  /** what earned it, for the day's rate */
  staked: number;
}
interface TokenRewards {
  asset: string;
  staked: number;
  earned: number;
  credited: number;
  pending: number;
  /** newest first */
  days: Day[];
}

/** Every token the user has staked: stakes from the exchange balance, plus the old PAISA positions. */
function useStakingRewards(funds: ExchangeFunds): TokenRewards[] {
  const { user, stakingPositions, stakingWithdrawals, stakingRewardLogs } = useAuthBridge();
  const uid = user?.uid;
  const [mine, setMine] = useState<{ summary: StakeSummary[]; rewards: StakeReward[] }>({ summary: [], rewards: [] });

  // Again whenever the balances were read again, so the refresh button covers this card too.
  useEffect(() => {
    if (!uid || !funds.loaded) return;
    let live = true;
    authedGet<{ summary: StakeSummary[]; rewards: StakeReward[] }>('/api/staking/me')
      .then((r) => live && r.ok && setMine(r.data))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [uid, funds.loaded, funds.balances]);

  const tokens: TokenRewards[] = mine.summary.map((s) => {
    const num = (units: string) => Number(units) / 10 ** s.decimals;
    return {
      asset: s.asset,
      staked: num(s.staked),
      earned: num(s.earned),
      credited: num(s.paid),
      pending: num((BigInt(s.earned) - BigInt(s.paid)).toString()),
      days: mine.rewards.filter((r) => r.asset === s.asset).map((r) => ({ date: r.date, amount: num(r.amount), staked: num(r.staked) })),
    };
  });

  const positions = stakingPositions.filter((p) => p.uid === uid);
  const logs = stakingRewardLogs.filter((l) => l.uid === uid);
  if (positions.length || logs.length) {
    let t = tokens.find((x) => x.asset === OLD_ASSET);
    if (!t) tokens.unshift((t = { asset: OLD_ASSET, staked: 0, earned: 0, credited: 0, pending: 0, days: [] }));
    for (const p of positions) {
      if (p.status === 'active') t.staked += Number(p.amountPaisa || 0);
      t.earned += Number(p.accruedRewardPaisa || 0);
      t.credited += Number(p.claimedRewardPaisa || 0);
    }
    for (const w of stakingWithdrawals) {
      if (w.uid === uid && w.kind === 'reward' && w.status === 'pending') t.pending += Number(w.grossAmountPaisa ?? w.amountPaisa ?? 0);
    }
    for (const l of logs) {
      const staked = l.dailyRatePercent > 0 ? l.amountPaisa / (l.dailyRatePercent / 100) : 0;
      const day = t.days.find((d) => d.date === l.epochDate);
      if (day) {
        day.amount += l.amountPaisa;
        day.staked += staked;
      } else t.days.push({ date: l.epochDate, amount: l.amountPaisa, staked });
    }
    t.days.sort((a, b) => b.date.localeCompare(a.date));
  }
  return tokens.filter((t) => t.staked > 0 || t.earned > 0 || t.days.length > 0);
}

/** `show` formats an amount, or hides it while the user hides balances. */
export function StakingRewardsCard({ funds, show }: { funds: ExchangeFunds; show: (n: number) => string }) {
  const tokens = useStakingRewards(funds);
  if (!tokens.length) return null;
  return (
    <section className="p-2 bg-[#0d1424]/90 border border-slate-800/90 rounded-[28px]">
      <div className="p-4 bg-[#0B0F19] rounded-[22px]">
        <div className="flex items-center gap-2">
          <span className="w-8 h-8 rounded-full bg-emerald-500/15 flex items-center justify-center">
            <Coins className="w-4 h-4 text-emerald-400" />
          </span>
          <h2 className="text-sm font-bold text-white">{L('سود استیکینگ', 'Staking rewards')}</h2>
        </div>
        <p className="mt-2 text-[11px] text-slate-400">
          {L('هر روز ساعت ۰۰:۰۵ UTC خودکار به حساب صرافی واریز می‌شود.', 'Credited to your exchange account daily at 00:05 UTC.')}
        </p>
        <div className="divide-y divide-white/[0.06]">
          {tokens.map((t) => (
            <React.Fragment key={t.asset}>
              <TokenBlock token={t} show={show} />
            </React.Fragment>
          ))}
        </div>
      </div>
    </section>
  );
}

function TokenBlock({ token: t, show }: { token: TokenRewards; show: (n: number) => string }) {
  const meta = useAssetMeta();
  const [open, setOpen] = useState(false);
  const stats: Array<[string, number, string]> = [
    [L('در استیک', 'Staked'), t.staked, 'text-amber-300'],
    [L('آخرین سود', 'Last reward'), t.days[0]?.amount ?? 0, 'text-sky-300'],
    [L('واریزشده', 'Credited'), t.credited, 'text-emerald-400'],
  ];
  return (
    <div className="py-4 last:pb-0 space-y-3">
      <div className="flex items-center gap-2.5">
        <TokenIcon symbol={t.asset} logoUrl={meta.logo(t.asset)} size={32} />
        <span className="flex-1 text-sm font-bold text-white">{t.asset}</span>
        <div className="text-end">
          <div className="text-[11px] text-slate-500">{L('کل سود دریافتی', 'Total earned')}</div>
          <div dir="ltr" className="text-lg leading-tight font-bold text-emerald-400 font-mono-num">{show(t.earned)}</div>
        </div>
      </div>
      <div className="grid grid-cols-3 gap-2 text-center">
        {stats.map(([label, value, color]) => (
          <div key={label} className="py-2.5 rounded-2xl bg-white/[0.03]">
            <div className="text-[11px] text-slate-500">{label}</div>
            <div dir="ltr" className={`text-sm font-semibold font-mono-num ${color}`}>{show(value)}</div>
          </div>
        ))}
      </div>
      {t.pending > 0 && (
        <div className="text-[11px] text-amber-300">
          {L('در انتظار پرداخت: ', 'Pending payout: ')}
          <span dir="ltr" className="font-mono-num">{show(t.pending)} {t.asset}</span>
        </div>
      )}
      {t.days.length === 0 ? (
        <p className="text-[11px] text-slate-500">{L('بعد از اولین توزیع روزانه، سودها اینجا نمایش داده می‌شوند.', 'Rewards show up here after the first daily distribution.')}</p>
      ) : (
        <div>
          <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="w-full flex items-center justify-between text-xs text-slate-400 hover:text-white cursor-pointer">
            {L('سودهای روزانه', 'Daily rewards')}
            <ChevronDown className={`w-4 h-4 transition-transform ${open ? 'rotate-180' : ''}`} />
          </button>
          {open && (
            <div className="mt-2 max-h-[220px] overflow-y-auto divide-y divide-white/[0.04]">
              {t.days.slice(0, 30).map((d) => (
                <div key={d.date} dir="ltr" className="flex items-center justify-between py-2 pe-2 text-xs font-mono-num">
                  <span className="text-slate-400">{d.date}</span>
                  <span className="text-sky-300">{d.staked > 0 ? `${((d.amount / d.staked) * 100).toFixed(3)}%` : '—'}</span>
                  <span className="text-emerald-400 font-semibold">+{show(d.amount)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
