import React, { useCallback, useEffect, useState } from 'react';
import { ArrowRightLeft, ExternalLink, Globe, Layers, Plus, Rocket, Send, ShieldCheck, Wallet, X } from 'lucide-react';
import { useAuthBridge } from '../context/AuthBridgeContext';
import { authedGet, authedPost } from '../firebase';
import { t } from '../i18n/translations';
import type { CustomPool } from '../types/exchange';
import { checkText, fmtUsd, shortAddr } from './listings/labels';
import { LiquidityModal, phaseText } from './listings/LiquidityModal';
import { ProjectApplyModal } from './listings/ProjectApplyModal';

/** An approved project (GET /api/listings). */
interface ListedProject {
  id: string;
  symbol: string;
  name: string;
  imageUrl: string | null;
  tokenAddress: string;
  poolAddress: string;
  quote: string;
  assetCode: string | null;
  market: string | null;
  marketStatus: string | null;
  website: string | null;
  telegram: string | null;
  twitter: string | null;
  description: string | null;
  liquidityUsd: number | null;
  warnings: string[];
}

/** The signed-in user's own application (GET /api/listings/mine). */
interface MyApplication extends ListedProject {
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  fee: string;
  feeAsset: string;
  reviewNote: string | null;
  createdAt: string;
}

interface StonPoolRow {
  address: string;
  token0_address: string;
  token1_address: string;
  lp_total_supply_usd?: string;
  apy_7d?: string;
  lp_fee?: string;
  volume_24h_usd?: string;
}

export function PoolsView({ onNavigate }: { onNavigate?: (section: 'spot') => void } = {}) {
  const { language, customPools, user, setAuthModalOpen } = useAuthBridge();
  const labels = t(language).pools;
  const fa = language === 'fa';

  const [projects, setProjects] = useState<ListedProject[]>([]);
  const [mine, setMine] = useState<MyApplication[]>([]);
  const [feeInfo, setFeeInfo] = useState<{ defaultFee: string; feeAsset: string }>({ defaultFee: '0', feeAsset: 'USDT' });
  const [applyOpen, setApplyOpen] = useState(false);
  // projects that keep their liquidity on the exchange (listing id -> phase)
  const [liquidity, setLiquidity] = useState<Record<string, 'active' | 'sell_only' | 'exited'>>({});
  const [liqModal, setLiqModal] = useState<{ id: string; owner: boolean } | null>(null);

  const loadProjects = useCallback(() => {
    fetch('/api/listings')
      .then((r) => (r.ok ? r.json() : { listings: [] }))
      .then((d: { listings?: ListedProject[] }) => setProjects(d.listings || []))
      .catch(() => {});
    fetch('/api/listings/liquidity')
      .then((r) => (r.ok ? r.json() : { accounts: [] }))
      .then((d: { accounts?: { listingId: string; phase: 'active' | 'sell_only' | 'exited' }[] }) =>
        setLiquidity(Object.fromEntries((d.accounts || []).map((a) => [a.listingId, a.phase]))),
      )
      .catch(() => {});
    fetch('/api/listings/settings')
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setFeeInfo({ defaultFee: String(d.defaultFee ?? '0'), feeAsset: String(d.feeAsset || 'USDT') }))
      .catch(() => {});
  }, []);

  const loadMine = useCallback(() => {
    if (!user) {
      setMine([]);
      return;
    }
    authedGet<{ listings: MyApplication[] }>('/api/listings/mine')
      .then((r) => r.ok && setMine(r.data.listings || []))
      .catch(() => {});
  }, [user]);

  useEffect(loadProjects, [loadProjects]);
  useEffect(loadMine, [loadMine]);

  const openApply = () => {
    if (!user) {
      setAuthModalOpen(true);
      return;
    }
    setApplyOpen(true);
  };

  const cancelApplication = async (id: string) => {
    await authedPost(`/api/listings/${encodeURIComponent(id)}/cancel`, {}).catch(() => null);
    loadMine();
  };

  const curatedCount = projects.length + customPools.length;

  const [tab, setTab] = useState<'curated' | 'stonfi'>('curated');
  const [stonPools, setStonPools] = useState<StonPoolRow[]>([]);
  const [loadingSton, setLoadingSton] = useState(false);

  const [lpModalPool, setLpModalPool] = useState<{
    address: string;
    label: string;
  } | null>(null);
  const [lpStatus, setLpStatus] = useState('');

  useEffect(() => {
    setLoadingSton(true);
    fetch('/api/swap/stonfi/pools')
      .then((r) => r.json())
      .then((d: { pools?: StonPoolRow[] }) => {
        setStonPools(d.pools || []);
      })
      .catch(() => {})
      .finally(() => setLoadingSton(false));
  }, []);

  // Sending bare TON to a pool contract does NOT add liquidity (funds bounce or are lost).
  // Until a proper STON.fi SDK provide-liquidity flow is built, send users to STON.fi's own UI.
  const handleProvideLiquidity = (e: React.FormEvent) => {
    e.preventDefault();
    if (!lpModalPool) return;
    window.open(
      `https://app.ston.fi/pools/${encodeURIComponent(lpModalPool.address)}`,
      '_blank',
      'noopener,noreferrer',
    );
    setLpStatus(
      language === 'fa'
        ? 'افزودن نقدینگی در صفحه رسمی STON.fi باز شد.'
        : 'Opened the official STON.fi page to add liquidity safely.',
    );
  };


  return (
    <div className="max-w-[1440px] mx-auto px-4 lg:px-6 py-8 pb-24 md:pb-10 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-white">{labels.title}</h1>
          <p className="text-xs text-slate-400 mt-1">{labels.subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={openApply}
          className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white cursor-pointer"
        >
          <Rocket className="w-4 h-4" />
          {fa ? 'ثبت پروژه / لیست توکن' : 'Register your project'}
        </button>
        <div className="flex items-center gap-1 p-1 bg-[#111827] border border-slate-800 rounded-lg">
          <button
            type="button"
            onClick={() => setTab('curated')}
            className={`px-3.5 py-1.5 text-xs font-semibold rounded-md cursor-pointer ${
              tab === 'curated' ? 'bg-emerald-600 text-white' : 'text-slate-400 hover:text-white'
            }`}
          >
            {labels.tabCurated} ({curatedCount})
          </button>
          <button
            type="button"
            onClick={() => setTab('stonfi')}
            className={`px-3.5 py-1.5 text-xs font-semibold rounded-md cursor-pointer ${
              tab === 'stonfi' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-white'
            }`}
          >
            {labels.tabStonfi}
          </button>
        </div>
        </div>
      </div>

      {tab === 'curated' && mine.length > 0 && (
        <MyApplications
          fa={fa}
          items={mine}
          liquidity={liquidity}
          onCancel={cancelApplication}
          onManage={(id) => setLiqModal({ id, owner: true })}
        />
      )}

      {tab === 'curated' && projects.length > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {projects.map((p) => (
            <ProjectCard
              key={p.id}
              p={p}
              fa={fa}
              liquidityPhase={liquidity[p.id]}
              onLiquidity={() => setLiqModal({ id: p.id, owner: false })}
              onTrade={onNavigate ? () => onNavigate('spot') : undefined}
            />
          ))}
        </div>
      )}

      {tab === 'curated' ? (
        customPools.length === 0 ? (
          projects.length > 0 ? null : (
          <div className="bg-[#111827] border border-slate-800 rounded-xl p-8 text-center space-y-3">
            <Layers className="w-8 h-8 text-slate-500 mx-auto" />
            <p className="text-sm text-slate-300">
              {fa
                ? 'هنوز پروژه‌ای لیست نشده است. اگر توکن TON دارید و استخر آن در STON.fi ساخته شده، پروژه‌تان را ثبت کنید.'
                : 'No projects listed yet. If you have a TON token with a STON.fi pool, register your project.'}
            </p>
            <button
              type="button"
              onClick={openApply}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white cursor-pointer"
            >
              <Rocket className="w-4 h-4" />
              {fa ? 'ثبت پروژه / لیست توکن' : 'Register your project'}
            </button>
          </div>
          )
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {customPools.map((pool: CustomPool) => (
              <div
                key={pool.id}
                className="bg-[#111827] border border-slate-800 rounded-xl p-5 flex flex-col justify-between space-y-4"
              >
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-base font-semibold text-white">
                      {pool.token0Symbol} / {pool.token1Symbol}
                    </span>
                    <span className="text-xs text-emerald-400 font-mono-num">{pool.dexProtocol}</span>
                  </div>
                  <p className="text-xs text-slate-400 font-mono-num truncate">{pool.poolAddress}</p>
                </div>

                <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-800 text-xs">
                  <div>
                    <div className="text-slate-400">{labels.tvl}</div>
                    <div className="font-mono-num text-white font-semibold">
                      ${Number(pool.initialTvlUsd || 0).toLocaleString()}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-400">{labels.apr}</div>
                    <div className="font-mono-num text-emerald-400 font-semibold">{pool.aprEstimate}%</div>
                  </div>
                  <div>
                    <div className="text-slate-400">{labels.fee}</div>
                    <div className="font-mono-num text-slate-200">{(pool.feeBps / 100).toFixed(2)}%</div>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setLpStatus('');
                    setLpModalPool({
                      address: pool.poolAddress,
                      label: `${pool.token0Symbol}/${pool.token1Symbol}`,
                    });
                  }}
                  className="w-full flex items-center justify-center gap-1.5 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-lg cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  <span>{labels.addLiquidity}</span>
                </button>
              </div>
            ))}
          </div>
        )
      ) : (
        <div className="bg-[#111827] border border-slate-800 rounded-xl overflow-hidden">
          {loadingSton ? (
            <div className="p-8 text-center text-xs text-slate-400">Loading STON.fi live pools...</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400">
                    <th className="py-3 px-4 text-start font-medium">Pool Contract</th>
                    <th className="py-3 px-4 text-end font-medium">{labels.tvl}</th>
                    <th className="py-3 px-4 text-end font-medium">24h Volume</th>
                    <th className="py-3 px-4 text-end font-medium">7d APY</th>
                    <th className="py-3 px-4 text-end font-medium">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70 font-mono-num">
                  {stonPools.map((p) => (
                    <tr key={p.address} className="hover:bg-slate-900/40">
                      <td className="py-3 px-4 text-slate-200">
                        <a
                          href={`https://app.ston.fi/pools/${p.address}`}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1.5 hover:text-sky-400"
                        >
                          <span>
                            {p.address.slice(0, 8)}...{p.address.slice(-6)}
                          </span>
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      </td>
                      <td className="py-3 px-4 text-end text-white">
                        ${Math.round(Number(p.lp_total_supply_usd || 0)).toLocaleString()}
                      </td>
                      <td className="py-3 px-4 text-end text-slate-300">
                        ${Math.round(Number(p.volume_24h_usd || 0)).toLocaleString()}
                      </td>
                      <td className="py-3 px-4 text-end text-emerald-400">
                        {p.apy_7d ? `${(Number(p.apy_7d) * 100).toFixed(2)}%` : '--'}
                      </td>
                      <td className="py-3 px-4 text-end">
                        <button
                          type="button"
                          onClick={() => {
                            setLpStatus('');
                            setLpModalPool({
                              address: p.address,
                              label: `STON Pool ${p.address.slice(0, 6)}`,
                            });
                          }}
                          className="px-3 py-1.5 bg-sky-600/20 text-sky-300 border border-sky-500/40 rounded hover:bg-sky-600/30 cursor-pointer"
                        >
                          {labels.addLiquidity}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {applyOpen && (
        <ProjectApplyModal
          fa={fa}
          defaultFee={feeInfo.defaultFee}
          feeAsset={feeInfo.feeAsset}
          onClose={() => setApplyOpen(false)}
          onSubmitted={loadMine}
        />
      )}
      {liqModal && (
        <LiquidityModal
          fa={fa}
          listingId={liqModal.id}
          owner={liqModal.owner}
          onClose={() => {
            setLiqModal(null);
            loadProjects();
          }}
        />
      )}

      {lpModalPool && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <form
            onSubmit={handleProvideLiquidity}
            className="w-full max-w-md bg-[#111827] border border-slate-800 rounded-xl p-6 space-y-4"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold text-white">
                {labels.addLiquidity} · {lpModalPool.label}
              </h3>
              <button
                type="button"
                onClick={() => setLpModalPool(null)}
                className="text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {lpStatus && (
              <div className="p-3 bg-slate-900 border border-slate-700 rounded-lg text-xs text-slate-200">
                {lpStatus}
              </div>
            )}

            <button
              type="submit"
              className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-lg cursor-pointer"
            >
              {labels.addLiquidity}
            </button>
          </form>
        </div>
      )}
    </div>
  );
}

const STATUS_FA: Record<MyApplication['status'], string> = {
  pending: 'در انتظار بررسی',
  approved: 'تأیید شد',
  rejected: 'رد شد',
  cancelled: 'لغو شد',
};
const STATUS_EN: Record<MyApplication['status'], string> = {
  pending: 'Waiting for review',
  approved: 'Approved',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
};
const STATUS_CLS: Record<MyApplication['status'], string> = {
  pending: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  approved: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  rejected: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
  cancelled: 'bg-slate-700/40 text-slate-400 border-slate-600',
};

function TokenIcon({ url, symbol }: { url: string | null; symbol: string }) {
  return url ? (
    <img src={url} alt="" className="w-10 h-10 rounded-full bg-slate-800 object-cover" />
  ) : (
    <div className="w-10 h-10 rounded-full bg-slate-800 flex items-center justify-center text-xs font-bold text-slate-300">
      {symbol.slice(0, 3)}
    </div>
  );
}

function ProjectCard({
  p,
  fa,
  liquidityPhase,
  onLiquidity,
  onTrade,
}: {
  p: ListedProject;
  fa: boolean;
  liquidityPhase?: 'active' | 'sell_only' | 'exited';
  onLiquidity: () => void;
  onTrade?: () => void;
}) {
  const open = p.marketStatus === 'active';
  return (
    <div className="bg-[#111827] border border-slate-800 rounded-xl p-5 flex flex-col gap-4">
      <div className="flex items-start gap-3">
        <TokenIcon url={p.imageUrl} symbol={p.symbol} />
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-base font-semibold text-white truncate">
              {p.symbol} / {p.quote}
            </span>
            <span
              className={`shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                open ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-300' : 'border-slate-600 bg-slate-800 text-slate-300'
              }`}
            >
              {open ? (fa ? 'بازار باز است' : 'Market open') : fa ? 'به‌زودی در اسپات' : 'Spot soon'}
            </span>
          </div>
          <p className="text-xs text-slate-400 truncate">{p.name}</p>
        </div>
      </div>

      {p.description && <p className="text-xs leading-6 text-slate-300 line-clamp-3">{p.description}</p>}

      <div className="grid grid-cols-2 gap-2 pt-2 border-t border-slate-800 text-xs">
        <div>
          <div className="text-slate-400">{fa ? 'نقدینگی STON.fi' : 'STON.fi liquidity'}</div>
          <div className="font-mono-num text-white font-semibold">{fmtUsd(p.liquidityUsd)}</div>
        </div>
        <div>
          <div className="text-slate-400">{fa ? 'قرارداد' : 'Contract'}</div>
          <a
            href={`https://tonviewer.com/${p.tokenAddress}`}
            target="_blank"
            rel="noreferrer"
            dir="ltr"
            className="font-mono-num text-sky-300 hover:text-sky-200 inline-flex items-center gap-1"
          >
            {shortAddr(p.tokenAddress)} <ExternalLink className="w-3 h-3" />
          </a>
        </div>
      </div>

      {p.warnings.length > 0 && (
        <ul className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] leading-5 text-amber-100 list-disc ps-5">
          {p.warnings.map((w) => (
            <li key={w}>{checkText(w, fa)}</li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-3 text-xs text-slate-400">
        <a href={`https://app.ston.fi/pools/${p.poolAddress}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-white">
          <Layers className="w-3.5 h-3.5" /> STON.fi
        </a>
        {p.website && (
          <a href={p.website} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-white">
            <Globe className="w-3.5 h-3.5" /> {fa ? 'سایت' : 'Website'}
          </a>
        )}
        {p.telegram && (
          <a href={p.telegram} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-white">
            <Send className="w-3.5 h-3.5" /> Telegram
          </a>
        )}
        {p.twitter && (
          <a href={p.twitter} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:text-white">
            <X className="w-3.5 h-3.5" /> X
          </a>
        )}
      </div>

      {liquidityPhase && (
        <button
          type="button"
          onClick={onLiquidity}
          className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs cursor-pointer ${
            liquidityPhase === 'active'
              ? 'border-emerald-500/30 bg-emerald-500/5 text-emerald-200 hover:bg-emerald-500/10'
              : 'border-amber-500/30 bg-amber-500/10 text-amber-100 hover:bg-amber-500/15'
          }`}
        >
          <span className="inline-flex items-center gap-1.5">
            <ShieldCheck className="w-4 h-4" />
            {fa ? 'نقدینگی در صرافی · شفافیت' : 'Liquidity on the exchange · transparency'}
          </span>
          <span className="text-[11px] opacity-80">{phaseText(liquidityPhase, fa)}</span>
        </button>
      )}

      <p className="text-[11px] leading-5 text-slate-500">
        {fa
          ? 'پروژه مستقل است و SepexOne آن را تضمین نمی‌کند. قبل از خرید خودتان بررسی کنید (DYOR).'
          : 'Independent project, not guaranteed by SepexOne. Do your own research (DYOR).'}
      </p>

      {open && onTrade && (
        <button
          type="button"
          onClick={onTrade}
          className="w-full flex items-center justify-center gap-1.5 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold rounded-lg cursor-pointer"
        >
          <ArrowRightLeft className="w-4 h-4" />
          {fa ? `معامله ${p.symbol} در اسپات` : `Trade ${p.symbol} on Spot`}
        </button>
      )}
    </div>
  );
}

function MyApplications({
  fa,
  items,
  liquidity,
  onCancel,
  onManage,
}: {
  fa: boolean;
  items: MyApplication[];
  liquidity: Record<string, string>;
  onCancel: (id: string) => void;
  onManage: (id: string) => void;
}) {
  return (
    <div className="bg-[#111827] border border-slate-800 rounded-xl p-4 space-y-3">
      <h2 className="text-sm font-semibold text-white">{fa ? 'درخواست‌های من' : 'My applications'}</h2>
      <div className="divide-y divide-slate-800">
        {items.map((a) => (
          <div key={a.id} className="py-3 flex flex-wrap items-center gap-3 text-xs">
            <TokenIcon url={a.imageUrl} symbol={a.symbol} />
            <div className="min-w-0 flex-1">
              <div className="font-semibold text-white">
                {a.symbol} <span className="text-slate-500 font-normal font-mono-num">· {a.id}</span>
              </div>
              <div className="text-slate-400">
                {Number(a.fee) > 0
                  ? fa
                    ? `هزینه لیست: ${a.fee} ${a.feeAsset} (هنگام تأیید از موجودی شما کم می‌شود)`
                    : `Listing fee: ${a.fee} ${a.feeAsset} (taken from your balance on approval)`
                  : fa
                    ? 'لیست رایگان'
                    : 'Free listing'}
              </div>
              {a.reviewNote && <div className="text-slate-300 mt-0.5">{fa ? 'یادداشت ادمین: ' : 'Admin note: '}{a.reviewNote}</div>}
              {a.status === 'approved' && a.market && a.marketStatus !== 'active' && !liquidity[a.id] && (
                <div className="text-sky-300 mt-0.5">
                  {fa
                    ? `بازار ${a.market} ساخته شد. برای باز شدن، توکن و ${a.market.split('/')[1] || 'USDT'} نقدینگی را در صرافی بگذارید و با ادمین هماهنگ کنید.`
                    : `Market ${a.market} was created. To open it, put token and ${a.market.split('/')[1] || 'USDT'} liquidity on the exchange and contact the admin.`}
                </div>
              )}
            </div>
            <span className={`rounded-full border px-2 py-0.5 font-semibold ${STATUS_CLS[a.status]}`}>
              {(fa ? STATUS_FA : STATUS_EN)[a.status]}
            </span>
            {liquidity[a.id] && (
              <button
                type="button"
                onClick={() => onManage(a.id)}
                className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 px-2.5 py-1 font-semibold text-white cursor-pointer"
              >
                <Wallet className="w-3.5 h-3.5" />
                {fa ? 'مدیریت نقدینگی' : 'Manage liquidity'}
              </button>
            )}
            {a.status === 'pending' && (
              <button type="button" onClick={() => onCancel(a.id)} className="text-slate-400 hover:text-rose-300 cursor-pointer">
                {fa ? 'لغو' : 'Cancel'}
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
