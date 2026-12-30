import React, { useEffect, useState } from 'react';
import { CandlestickChart } from 'lucide-react';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { tr } from '../../i18n';
import { futuresPoints, futuresStage, type FuturesPoints } from '../../lib/orderlyPoints';
import { card, inner } from '../staking/PoolStaking';

const fmt = (n: number) => (n > 0 && n < 0.01 ? '<0.01' : n.toLocaleString('en-US', { maximumFractionDigits: 2 }));

/** Orderly's own points for futures, kept apart from Sepex points. Nothing is shown while Orderly runs no campaign. */
export function FuturesPointsCard({ onTrade }: { onTrade: () => void }) {
  const { evmAddress, setAuthModalOpen } = useAuthBridge();
  const [stage, setStage] = useState<{ id: number; name: string } | null>(null);
  const [mine, setMine] = useState<{ wallet: string; points: FuturesPoints | null } | null>(null);

  useEffect(() => {
    futuresStage().then(setStage).catch(() => {});
  }, []);
  useEffect(() => {
    if (!stage || !evmAddress) return;
    let gone = false;
    futuresPoints(stage.id, evmAddress)
      .catch(() => null)
      .then((points) => !gone && setMine({ wallet: evmAddress, points }));
    return () => {
      gone = true;
    };
  }, [stage, evmAddress]);

  if (!stage) return null;
  const loaded = mine && mine.wallet === evmAddress ? mine : null;
  const p = loaded?.points;
  const value = (v: string) => (!loaded ? '…' : p ? v : '—');
  return (
    <section className={card}>
      <h2 className="flex items-center gap-2 px-3 pb-2 pt-2 text-base font-semibold text-white">
        <CandlestickChart className="h-5 w-5 text-violet-300" />
        {tr('پوینت فیوچرز', 'Futures points')}
      </h2>
      <div className={`${inner} space-y-3`}>
        <div className="text-xs text-slate-400" dir="auto">{stage.name}</div>
        {evmAddress && (
          <dl className="grid grid-cols-3 gap-2">
            {[
              [tr('مجموع', 'Total'), value(p ? fmt(p.total) : '')],
              [tr('این هفته', 'This week'), value(p ? fmt(p.week) : '')],
              [tr('رتبه', 'Rank'), value(p?.rank ? `#${p.rank}` : '—')],
            ].map(([label, v]) => (
              <div key={label} className="rounded-xl bg-slate-800/50 p-2.5">
                <dt className="text-xs text-slate-400">{label}</dt>
                <dd dir="ltr" className="mt-0.5 font-mono-num text-base font-bold text-violet-200 rtl:text-right">{v}</dd>
              </div>
            ))}
          </dl>
        )}
        <p className="text-xs leading-6 text-slate-400">
          {tr(
            'این پوینت‌ها را Orderly، ارائه‌دهندهٔ فیوچرز، با قواعد خودش می‌دهد. از پوینت سیپیکس جدا است و در رتبه‌بندی این صفحه حساب نمی‌شود.',
            'Orderly, the futures provider, gives these points by its own rules. They are separate from Sepex points and do not count in the ranking on this page.',
          )}
        </p>
        <button
          type="button"
          onClick={() => (evmAddress ? onTrade() : setAuthModalOpen(true))}
          className="inline-flex min-h-[38px] w-full cursor-pointer items-center justify-center rounded-full bg-white/[0.07] px-4 text-sm font-semibold text-white hover:bg-white/[0.12]"
        >
          {evmAddress ? tr('معاملهٔ فیوچرز', 'Trade futures') : tr('وصل کردن کیف پول فیوچرز', 'Connect your futures wallet')}
        </button>
      </div>
    </section>
  );
}
