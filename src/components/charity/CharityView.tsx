/** Charity page. Everyone can read it, also without an account: funds, totals and every step of the money. */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { BadgeCheck, BookOpen, Check, HandHeart, HeartPulse, LifeBuoy, Share2, TriangleAlert, Wheat } from 'lucide-react';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { tr } from '../../i18n';
import { charityLink, tokens, usdText, words, type CharityToken, type Fund, type FundKind } from '../../lib/charity';
import type { NavSection } from '../../types/exchange';
import { Notice } from '../portfolio/Sheet';
import { card, inner } from '../staking/PoolStaking';
import { DonateSheet } from './DonateSheet';
import { MoneyFlow } from './MoneyFlow';

const ICONS: Record<FundKind, React.ComponentType<{ className?: string }>> = { food: Wheat, education: BookOpen, health: HeartPulse, emergency: LifeBuoy, general: HandHeart };
interface Data {
  enabled: boolean;
  assets: CharityToken[];
  funds: Fund[];
}

export function CharityView({ onNavigate }: { onNavigate: (s: NavSection) => void }) {
  const { user, accountKind, isAdmin, setAuthModalOpen } = useAuthBridge();
  const uid = accountKind === 'member' ? user?.uid : undefined;
  const [data, setData] = useState<Data | null>(null);
  const [failed, setFailed] = useState(false);
  const [giving, setGiving] = useState<Fund | null>(null);
  /** goes up after a donation, so the list loads again */
  const [version, setVersion] = useState(0);

  const load = useCallback(async () => {
    const r = await fetch('/api/charity').then(async (x) => (x.ok ? ((await x.json()) as Data) : null)).catch(() => null);
    setFailed(!r);
    if (r) setData(r);
  }, []);
  useEffect(() => void load(), [load, version]);

  return (
    <div className="mx-auto max-w-5xl space-y-5 px-3 py-6 pb-28 sm:px-6 md:pb-10">
      {failed && <Notice kind="error">{tr('صفحه بارگذاری نشد. کمی بعد دوباره امتحان کنید.', 'The page could not be loaded. Please try again later.')}</Notice>}
      {data && !data.enabled && (
        <Notice kind="warn">
          {tr('خیریه هنوز باز نشده است. به‌زودی فعال می‌شود.', 'Charity is not open yet. It starts soon.')}
          {isAdmin && ` ${tr('ادمین: از پنل مدیریت، بخش خیریه آن را روشن کنید.', 'Admin: turn it on in the admin panel under Charity.')}`}
        </Notice>
      )}
      <Summary funds={data?.funds ?? []} />
      {data && data.funds.length > 0 && (
        <section aria-label={tr('صندوق‌ها', 'Funds')} className="grid items-stretch gap-5 md:grid-cols-2">
          {data.funds.map((f) => (
            <FundCard key={f.id} fund={f} canGive={data.enabled} onGive={() => setGiving(f)} />
          ))}
        </section>
      )}
      {data && <MoneyFlow key={uid ?? 'guest'} funds={data.funds} signedIn={Boolean(uid)} version={version} />}
      {giving && data && (
        <DonateSheet
          fund={giving}
          assets={data.assets}
          signedIn={Boolean(uid)}
          onSignIn={() => { setGiving(null); setAuthModalOpen(true); }}
          onDeposit={() => onNavigate('portfolio')}
          onGiven={() => setVersion((v) => v + 1)}
          onClose={() => setGiving(null)}
        />
      )}
    </div>
  );
}

function Summary({ funds }: { funds: Fund[] }) {
  const sum = (pick: (f: Fund) => number) => funds.reduce((s, f) => s + pick(f), 0);
  const left = useMemo(() => {
    const m = new Map<string, { decimals: number; units: bigint }>();
    for (const a of funds.flatMap((f) => f.assets)) m.set(a.asset, { decimals: a.decimals, units: (m.get(a.asset)?.units ?? 0n) + BigInt(a.left) });
    return [...m].filter(([, v]) => v.units > 0n).map(([asset, v]) => tokens(v.units.toString(), v.decimals, asset));
  }, [funds]);
  const families = sum((f) => f.families);
  const [copied, setCopied] = useState(false);
  const share = async () => {
    const url = charityLink();
    if (navigator.share) return void navigator.share({ title: tr('خیریهٔ Sepex', 'Sepex Charity'), url }).catch(() => {});
    await navigator.clipboard?.writeText(url).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  const given = funds.some((f) => f.donations > 0);

  return (
    <section className={card}>
      <div className={`${inner} bg-[radial-gradient(circle_at_15%_0%,rgba(16,185,129,0.2),transparent_55%)]`}>
        <div className="flex items-start gap-3">
          <span className="grid h-12 w-12 flex-none place-items-center rounded-2xl bg-emerald-400/15 text-emerald-300"><HandHeart className="h-6 w-6" /></span>
          <div className="min-w-0 flex-1">
            <h1 className="text-xl font-bold text-white">{tr('خیریه', 'Charity')}</h1>
            <p className="mt-0.5 text-sm leading-6 text-slate-400">
              {tr('کمک شما در صندوقی جدا از پول صرافی می‌ماند تا به نیازمندان برسد. هر کمک و هر پرداخت را همه می‌بینند.', 'Your donation stays in a fund apart from the exchange’s money until it reaches people in need. Everyone sees every donation and every payout.')}
            </p>
          </div>
          <button type="button" onClick={() => void share()} aria-label={tr('شریک کردن', 'Share')} className="grid h-10 w-10 flex-none cursor-pointer place-items-center rounded-full bg-white/[0.07] text-slate-300 hover:bg-white/[0.12] hover:text-white">
            {copied ? <Check className="h-4 w-4 text-emerald-300" /> : <Share2 className="h-4 w-4" />}
          </button>
        </div>
        <dl className="mt-5 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          <Stat label={tr('جمع شده', 'Raised')} value={usdText(sum((f) => f.raisedUsd))} />
          <Stat label={tr('پرداخت شده', 'Paid out')} value={usdText(sum((f) => f.paidUsd))} />
          <Stat label={tr('فعلاً در صندوق', 'In the funds now')} value={left.length ? left : '0'} />
          <Stat label={tr('فامیل کمک‌شده', 'Families helped')} value={families.toLocaleString('en-US')} />
        </dl>
        {given && (
          funds.every((f) => f.matches) ? (
            <p className="mt-3 flex items-start gap-1.5 text-xs leading-5 text-emerald-300">
              <BadgeCheck className="mt-0.5 h-4 w-4 flex-none" />
              {tr('حساب درست است: جمع کمک‌ها منهای پرداخت‌ها برابر با موجودی صندوق در دفتر حساب Sepex است.', 'The sums are right: donations minus payouts equal what the funds hold in the Sepex ledger.')}
            </p>
          ) : (
            <p className="mt-3 flex items-start gap-1.5 text-xs leading-5 text-amber-300">
              <TriangleAlert className="mt-0.5 h-4 w-4 flex-none" />
              {tr('جمع کمک‌ها و پرداخت‌ها با موجودی صندوق برابر نیست. ما آن را بررسی می‌کنیم.', 'Donations and payouts do not add up to what the funds hold. We are looking into it.')}
            </p>
          )
        )}
      </div>
    </section>
  );
}

function Stat({ label, value }: { label: string; value: string | string[] }) {
  return (
    <div className="min-w-0 rounded-2xl border border-slate-800/80 bg-[#0d1424] p-3">
      <dt className="text-xs text-slate-400">{label}</dt>
      <dd dir="ltr" className="mt-1 break-words font-mono-num text-lg font-bold text-white rtl:text-right">
        {Array.isArray(value) ? value.map((v) => <span key={v} className={`block ${value.length > 1 ? 'text-sm' : ''}`}>{v}</span>) : value}
      </dd>
    </div>
  );
}

function FundCard({ fund: f, canGive, onGive }: { fund: Fund; canGive: boolean; onGive: () => void }) {
  const Icon = ICONS[f.kind];
  const about = words(f.about);
  const share = f.goalUsd ? Math.min(100, (f.raisedUsd / f.goalUsd) * 100) : null;
  return (
    <article className={card}>
      <div className={`${inner} flex h-full flex-col`}>
        <div className="flex items-start gap-3">
          <span className="grid h-10 w-10 flex-none place-items-center rounded-xl bg-emerald-400/10 text-emerald-300"><Icon className="h-5 w-5" /></span>
          <div className="min-w-0">
            <h2 className="break-words text-lg font-bold leading-snug text-white"><bdi>{words(f.title)}</bdi></h2>
            <div className="flex flex-wrap gap-1.5 text-[11px]">
              {f.zakat && <span className="rounded-full bg-amber-400/15 px-2 py-0.5 text-amber-300">{tr('فقط زکات', 'Zakat only')}</span>}
              {f.status === 'closed' && <span className="rounded-full bg-white/[0.07] px-2 py-0.5 text-slate-300">{tr('بسته', 'Closed')}</span>}
            </div>
          </div>
        </div>
        {about && <p dir="auto" className="mt-3 whitespace-pre-line break-words text-sm leading-6 text-slate-300">{about}</p>}
        {f.unitUsd !== null && (
          <p className="mt-2 text-sm text-emerald-200">
            <bdi className="font-mono-num font-bold">{usdText(f.unitUsd)}</bdi> = <bdi>{words(f.unit)}</bdi>
          </p>
        )}
        <div className="mt-auto pt-4">
          {share !== null && (
            <div className="mb-3">
              <div className="mb-1.5 flex justify-between gap-2 text-xs text-slate-400">
                <span><bdi className="font-mono-num font-bold text-white">{usdText(f.raisedUsd)}</bdi> {tr('جمع شده', 'Raised')}</span>
                <span>{tr('هدف', 'Goal')} <bdi className="font-mono-num">{usdText(f.goalUsd!)}</bdi></span>
              </div>
              <div role="progressbar" aria-valuenow={Math.round(share)} aria-valuemin={0} aria-valuemax={100} aria-label={tr('جمع شده', 'Raised')} className="h-2 overflow-hidden rounded-full bg-slate-800">
                <div className="h-full rounded-full bg-gradient-to-r from-emerald-500 to-teal-400" style={{ width: `${share}%` }} />
              </div>
            </div>
          )}
          {f.assets.length > 0 && (
            <table className="mb-3 w-full text-xs">
              <thead>
                <tr className="text-slate-500">
                  <th className="pb-1 text-start font-normal">{tr('توکن', 'Token')}</th>
                  <th className="pb-1 text-end font-normal">{tr('جمع شده', 'Raised')}</th>
                  <th className="pb-1 text-end font-normal">{tr('پرداخت شده', 'Paid out')}</th>
                  <th className="pb-1 text-end font-normal">{tr('مانده', 'Left')}</th>
                </tr>
              </thead>
              <tbody className="font-mono-num text-slate-200">
                {f.assets.map((a) => (
                  <tr key={a.asset} className="border-t border-slate-800/80">
                    <td className="py-1.5">{a.asset}</td>
                    {[a.raised, a.paid, a.left].map((v, i) => <td key={i} className="py-1.5 text-end"><bdi>{tokens(v, a.decimals, '').trim()}</bdi></td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p className="mb-3 text-xs text-slate-400">
            {tr('{0} کمک‌کننده · {1} پرداخت', 'Donors: {0} · Payouts: {1}', f.donors, f.payouts)}
            {f.families > 0 && ` · ${tr('{0} فامیل', '{0} families', f.families.toLocaleString('en-US'))}`}
            {f.people > 0 && ` · ${tr('{0} نفر', '{0} people', f.people.toLocaleString('en-US'))}`}
          </p>
          {f.status === 'open' && (
            <button type="button" disabled={!canGive} onClick={onGive} className="w-full cursor-pointer rounded-[20px] bg-gradient-to-r from-emerald-500 to-teal-500 py-3.5 font-semibold text-white hover:brightness-110 disabled:cursor-not-allowed disabled:from-slate-800 disabled:to-slate-800 disabled:text-slate-500">
              {canGive ? tr('کمک می‌کنم', 'Donate') : tr('به‌زودی', 'Soon')}
            </button>
          )}
        </div>
      </div>
    </article>
  );
}
