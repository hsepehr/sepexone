/** Points page: the season, how points are earned, tasks and the ranking. Trading fees are only named here, never on Swap. */
import React, { useCallback, useEffect, useState } from 'react';
import {
  BadgeCheck, CalendarCheck, Check, CheckCircle2, ChevronDown, Coins, Clock, Gift, Handshake, KeyRound, LineChart, ListChecks, Send, Sparkles, Trophy, Wallet, Zap,
} from 'lucide-react';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { authedGet, authedPost } from '../../firebase';
import { dateLocale, tr } from '../../i18n';
import { sendOldSwaps } from '../../lib/swapPoints';
import type { NavSection } from '../../types/exchange';
import { Notice, PrimaryButton } from '../portfolio/Sheet';
import { card, inner } from '../staking/PoolStaking';
import { FuturesPointsCard } from './FuturesPointsCard';
import { RewardTasks, written, type ClaimState, type CustomTask } from './RewardTasks';

interface Shared {
  season: { number: number; startsAt: string; endsAt: string; running: boolean } | null;
  rates: { taker: number; maker: number; p2pMax: number; swap: { ton: number; evm: number; cross: number } };
  tasks: Array<{ code: string; points: number }>;
  channel: string | null;
  custom: CustomTask[];
  top: Array<{ rank: number; nickname: string | null; number: string; points: string }>;
}
interface TaskState {
  code: string;
  points: number;
  state: 'done' | 'claim' | 'ready' | 'soon' | 'open';
  progress?: { done: number; of: number };
  times?: number;
}
interface Mine {
  mine: {
    total: string;
    rank: number | null;
    spot: string;
    p2p: string;
    swap: string;
    tasks: string;
    recent: Array<{ id: string; kind: 'spot' | 'p2p' | 'swap' | 'task' | 'adjust'; task: string | null; title: string | null; title_en: string | null; points: string; note: string | null; at: string }>;
  } | null;
  tasks: TaskState[];
  custom: ClaimState[];
  /** tokens from tasks so far */
  tokens: Array<{ asset: string; amount: string }>;
  verified: boolean;
  /** swaps that the server is still looking for on the chain */
  swapsWaiting: number;
  /** the number of this user's own row in the ranking */
  place: string | null;
}

const fmt = (n: string | number, max = 2) => Number(n).toLocaleString('en-US', { maximumFractionDigits: max });
const DAY = 86_400_000;
const FIRST_ROWS = 10;

type Icon = React.ComponentType<{ className?: string }>;
/** What a task is called, and where it is done. */
function taskInfo(code: string): { title: string; text: string; icon: Icon; go?: NavSection | '/p2p' } {
  switch (code) {
    case 'kyc':
      return { title: tr('تأیید هویت', 'Verify your identity'), text: tr('یک بار؛ برای گرفتن پوینت همهٔ تسک‌ها لازم است', 'Once; needed to collect points for any task'), icon: BadgeCheck, go: 'profile' };
    case 'authenticator':
      return { title: tr('روشن کردن Google Authenticator', 'Turn on Google Authenticator'), text: tr('حساب شما را هم امن‌تر می‌کند', 'Also keeps your account safer'), icon: KeyRound, go: 'profile' };
    case 'first_deposit':
      return { title: tr('اولین واریز', 'First deposit'), text: tr('حداقل ۱۰ دالر در حساب صرافی', 'At least $10 in your exchange account'), icon: Wallet, go: 'portfolio' };
    case 'first_spot':
      return { title: tr('اولین معاملهٔ اسپات', 'First Spot trade'), text: tr('حداقل ۱۰ دالر در یک روز', 'At least $10 in one day'), icon: LineChart, go: 'spot' };
    case 'first_p2p':
      return { title: tr('اولین معاملهٔ P2P', 'First P2P order'), text: tr('یک سفارش کامل، حداقل ۱۰ دالر', 'One completed order of at least $10'), icon: Handshake, go: '/p2p' };
    case 'telegram':
      return { title: tr('عضویت در کانال تلگرام', 'Join our Telegram channel'), text: tr('عضو شوید و بعد «بررسی» را بزنید', 'Join, then press Check'), icon: Send };
    case 'weekly_trader':
      return { title: tr('معامله‌گر هفته', 'Trader of the week'), text: tr('۳ روز مختلف هفته، هر روز حداقل ۱۰ دالر اسپات', 'Spot on 3 different days of a week, at least $10 each day'), icon: CalendarCheck, go: 'spot' };
    case 'staking_30d':
      return { title: tr('۳۰ روز استیک', 'Stake for 30 days'), text: tr('حداقل ۱۰ دالر، برای هر ۳۰ روز کامل', 'At least $10, for every full 30 days'), icon: Coins, go: 'staking' };
    default:
      return { title: code, text: '', icon: ListChecks };
  }
}

const Points = ({ n }: { n: string | number }) => (
  <span dir="ltr" className="font-mono-num font-semibold text-emerald-300 whitespace-nowrap">
    {Number(n) >= 0 ? '+' : ''}
    {fmt(n)}
  </span>
);

export function PointsView({ onNavigate }: { onNavigate: (s: NavSection) => void }) {
  const { user, accountKind, setAuthModalOpen } = useAuthBridge();
  const uid = accountKind === 'member' ? user?.uid : undefined;
  const [all, setAll] = useState<Shared | null>(null);
  const [failed, setFailed] = useState(false);
  const [me, setMe] = useState<{ uid: string; data: Mine } | null>(null);
  const [meError, setMeError] = useState('');
  const [checking, setChecking] = useState(false);
  const [tgError, setTgError] = useState('');
  const [collecting, setCollecting] = useState('');
  const [collectError, setCollectError] = useState<{ code: string; text: string } | null>(null);
  const [showAll, setShowAll] = useState(false);

  const loadMe = useCallback(async () => {
    if (!uid) return;
    const r = await authedGet<Mine>('/api/points/me').catch((e: Error) => ({ ok: false as const, data: { error: e.message } }));
    if (r.ok) setMe({ uid, data: r.data as Mine });
    setMeError(r.ok ? '' : r.data.error || 'Could not load your points');
  }, [uid]);
  useEffect(() => {
    fetch('/api/points')
      .then(async (r) => (r.ok ? setAll((await r.json()) as Shared) : setFailed(true)))
      .catch(() => setFailed(true));
  }, []);
  useEffect(() => void loadMe(), [loadMe]);
  useEffect(() => {
    if (uid) void sendOldSwaps();
  }, [uid]);

  const mine = uid && me?.uid === uid ? me.data : null;
  const season = all?.season ?? null;
  const running = Boolean(season?.running);
  const totalDays = season ? Math.round((Date.parse(season.endsAt) - Date.parse(season.startsAt)) / DAY) : 90;
  const daysLeft = season ? Math.max(0, Math.ceil((Date.parse(season.endsAt) - Date.now()) / DAY)) : 0;
  const passed = season ? Math.min(100, Math.max(0, ((Date.now() - Date.parse(season.startsAt)) / (Date.parse(season.endsAt) - Date.parse(season.startsAt))) * 100)) : 0;
  const number = season?.number ?? 1;
  const tasks: TaskState[] = mine?.tasks ?? (all?.tasks ?? []).map((t) => ({ ...t, state: 'open' as const }));
  const waiting = tasks.filter((t) => t.state === 'ready');
  const traderName = (t: { nickname: string | null; number: string }) => t.nickname ?? tr('معامله‌گر {0}', 'Trader {0}', t.number);

  const checkTelegram = async () => {
    setChecking(true);
    setTgError('');
    const r = await authedPost('/api/points/telegram', {}).catch((e: Error) => ({ ok: false, data: { error: e.message } }));
    if (r.ok) await loadMe();
    else setTgError(r.data.error || 'Could not check Telegram');
    setChecking(false);
  };
  const collect = async (code: string) => {
    setCollecting(code);
    setCollectError(null);
    const r = await authedPost('/api/points/claim', { code }).catch((e: Error) => ({ ok: false, data: { error: e.message } }));
    if (!r.ok) setCollectError({ code, text: r.data.error || tr('انجام نشد. کمی بعد دوباره امتحان کنید.', 'It did not work. Please try again later.') });
    await loadMe();
    setCollecting('');
  };
  const open = (go: NavSection | '/p2p') => {
    if (!uid && go !== 'spot') setAuthModalOpen(true);
    else if (go === '/p2p') window.location.assign('/p2p');
    else onNavigate(go);
  };

  const rateRows = all
    ? [
        { name: tr('اسپات، سفارش فوری', 'Spot, order filled at once'), text: tr('Market یا سفارشی که همان لحظه انجام شود', 'Market, or a limit order that trades right away'), value: fmt(all.rates.taker) },
        { name: tr('اسپات، سفارش در دفتر', 'Spot, order waiting in the book'), text: tr('Limit که بعداً انجام شود', 'A limit order that is filled later'), value: fmt(all.rates.maker) },
        {
          name: tr('P2P، آگهی‌دهنده', 'P2P, advertiser'),
          text: tr('به اندازهٔ کارمزد کشور؛ کشور بدون کارمزد پوینت ندارد', 'Follows the fee of the country; free countries give none'),
          value: all.rates.p2pMax > 0 ? tr('تا {0}', 'up to {0}', fmt(all.rates.p2pMax)) : '0',
        },
        { name: tr('سواپ در شبکهٔ TON', 'Swap on TON'), text: '', value: fmt(all.rates.swap.ton) },
        { name: tr('سواپ در شبکه‌های EVM', 'Swap on EVM networks'), text: 'BNB Chain, Ethereum, Base, Arbitrum, Optimism', value: fmt(all.rates.swap.evm) },
        { name: tr('سواپ بین دو شبکه', 'Swap between two networks'), text: '', value: fmt(all.rates.swap.cross) },
      ]
    : [];

  return (
    <div className="mx-auto max-w-5xl space-y-5 px-3 py-6 pb-28 sm:px-6 md:pb-10">
      <section className={card}>
        <div className={`${inner} space-y-5 bg-[radial-gradient(circle_at_15%_0%,rgba(16,185,129,0.16),transparent_50%)]`}>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-center gap-3">
              <span className="grid h-12 w-12 flex-none place-items-center rounded-2xl bg-emerald-500/15 text-emerald-300">
                <Sparkles className="h-6 w-6" />
              </span>
              <div>
                <h1 className="text-xl font-bold text-white">{tr('پوینت سیپیکس', 'Sepex Points')}</h1>
                <p className="text-sm text-slate-400">{tr('از هر معامله پوینت بگیرید، چه سود کنید چه ضرر', 'Every trade earns points, whether it wins or loses')}</p>
              </div>
            </div>
            {all && (
              <span className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold ${running ? 'bg-emerald-500/10 text-emerald-300' : 'bg-slate-800 text-slate-300'}`}>
                <Clock className="h-3.5 w-3.5" />
                {running
                  ? tr('فصل {0} · {1} روز مانده', 'Season {0} · {1} days left', number, daysLeft)
                  : season
                    ? tr('فصل {0} تمام شد', 'Season {0} has ended', number)
                    : tr('فصل ۱ به‌زودی شروع می‌شود', 'Season 1 starts soon')}
              </span>
            )}
          </div>

          {uid ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Stat label={tr('پوینت شما', 'Your points')} value={mine ? fmt(mine.mine?.total ?? 0) : '…'} big />
              <Stat label={tr('رتبهٔ شما', 'Your rank')} value={mine ? (mine.mine?.rank ? `#${mine.mine.rank}` : '—') : '…'} big />
              <Stat label={tr('از معامله', 'From trading')} value={mine ? fmt(Number(mine.mine?.spot ?? 0) + Number(mine.mine?.p2p ?? 0) + Number(mine.mine?.swap ?? 0)) : '…'} />
              <Stat label={tr('از تسک‌ها', 'From tasks')} value={mine ? fmt(mine.mine?.tasks ?? 0) : '…'} />
            </div>
          ) : (
            <div className="sm:max-w-xs">
              <PrimaryButton type="button" onClick={() => setAuthModalOpen(true)}>
                {tr('ورود برای گرفتن پوینت', 'Sign in to earn points')}
              </PrimaryButton>
            </div>
          )}
          {mine && mine.tokens.length > 0 && (
            <button type="button" onClick={() => onNavigate('portfolio')} className="flex w-full cursor-pointer flex-wrap items-center gap-2 rounded-2xl border border-amber-400/20 bg-amber-400/[0.06] p-3.5 text-start text-sm text-slate-200">
              <Gift className="h-4 w-4 text-amber-300" />
              {tr('توکن‌هایی که از تسک‌ها گرفته‌اید:', 'Tokens you got from tasks:')}
              {mine.tokens.map((t) => (
                <span key={t.asset} dir="ltr" className="font-mono-num font-bold text-amber-300">{fmt(t.amount, 9)} {t.asset}</span>
              ))}
            </button>
          )}
          {mine && mine.swapsWaiting > 0 && (
            <Notice kind="ok">{tr('{0} سواپ شما در بلاکچین بررسی می‌شود. پوینت آن بعد از تأیید اضافه می‌شود.', 'Swaps being checked on the blockchain: {0}. Their points are added once they are confirmed.', mine.swapsWaiting)}</Notice>
          )}
          {meError && uid && <Notice kind="error">{meError}</Notice>}
          {failed && <Notice kind="error">{tr('پوینت‌ها بارگذاری نشد. کمی بعد دوباره امتحان کنید.', 'Points could not be loaded. Please try again later.')}</Notice>}

          {season && (
            <div>
              <div className="h-2 overflow-hidden rounded-full bg-slate-800">
                <div className="h-full rounded-full bg-gradient-to-r from-emerald-500 to-teal-400 rtl:bg-gradient-to-l" style={{ width: `${passed}%` }} />
              </div>
              <div className="mt-1.5 flex justify-between text-xs text-slate-500">
                {[season.startsAt, season.endsAt].map((d) => (
                  <span key={d}>{new Date(d).toLocaleDateString(dateLocale('fa-AF-u-ca-gregory', 'en-GB'), { day: 'numeric', month: 'long', year: 'numeric' })}</span>
                ))}
              </div>
            </div>
          )}

          <p className="rounded-2xl border border-emerald-500/20 bg-emerald-500/[0.06] p-3.5 text-sm leading-7 text-slate-200">
            {tr(
              'پوینت‌ها برای رتبه‌بندی فصل {0} ({1} روزه) جمع می‌شوند. در پایان فصل ممکن است بر اساس بخشی از کارمزدهای واقعی جمع‌شده، به تخفیف کارمزد (Fee Voucher) یا توکن PAISA تبدیل شوند. پوینت با تتر یا پول نقد عوض نمی‌شود.',
              'Points count for the ranking of season {0} ({1} days). When the season ends they may be turned into fee discounts (Fee Voucher) or PAISA tokens, based on a part of the fees really collected. Points are not exchanged for USDT or cash.',
              number,
              totalDays,
            )}
          </p>
        </div>
      </section>

      {all && (
        <RewardTasks
          tasks={all.custom}
          states={mine?.custom ?? []}
          signedIn={Boolean(uid)}
          verified={mine?.verified ?? true}
          running={running}
          onSignIn={() => setAuthModalOpen(true)}
          onVerify={() => onNavigate('profile')}
          onChange={loadMe}
        />
      )}

      <div className="grid items-start gap-5 lg:grid-cols-[1.25fr_1fr]">
        <section className={card}>
          <h2 className="flex items-center gap-2 px-3 pb-2 pt-2 text-base font-semibold text-white">
            <ListChecks className="h-5 w-5 text-emerald-400" />
            {tr('تسک‌ها', 'Tasks')}
          </h2>
          {waiting.length > 0 && (
            <div className="px-1 pb-2">
              <Notice kind="warn">
                {tr('پوینت تسک‌های تمام‌شده بعد از تأیید هویت به حساب شما می‌آید.', 'Points for finished tasks are added after your identity is verified.')}{' '}
                <button type="button" onClick={() => onNavigate('profile')} className="cursor-pointer font-semibold underline">
                  {tr('تأیید هویت', 'Verify your identity')}
                </button>
              </Notice>
            </div>
          )}
          {all && !running && (
            <div className="px-1 pb-2">
              <Notice kind="warn">{tr('فصل هنوز شروع نشده است. کارهای انجام‌شده حساب می‌شود و پوینت آن را با شروع فصل می‌گیرید.', 'The season has not started yet. What you finish counts, and you collect its points when the season starts.')}</Notice>
            </div>
          )}
          <ul className="space-y-2">
            {tasks.map((t) => {
              const info = taskInfo(t.code);
              const done = t.state === 'done' || t.state === 'claim' || t.state === 'soon';
              return (
                <li key={t.code} className="rounded-[22px] bg-[#0B0F19] p-3.5">
                  <div className="flex items-center gap-3">
                    <span className={`grid h-10 w-10 flex-none place-items-center rounded-xl ${done ? 'bg-emerald-500/15 text-emerald-300' : 'bg-slate-800 text-slate-300'}`}>
                      {done ? <Check className="h-5 w-5" /> : <info.icon className="h-5 w-5" />}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-semibold text-white">{info.title}</div>
                      <div className="text-xs leading-5 text-slate-400">{info.text}</div>
                    </div>
                    <div className="flex flex-none flex-col items-end gap-1.5">
                      <Points n={t.points} />
                      {t.state === 'claim' ? (
                        <button type="button" disabled={collecting !== ''} onClick={() => void collect(t.code)} className={collectBtn}>
                          {collecting === t.code ? '…' : tr('دریافت', 'Collect')}
                        </button>
                      ) : t.state === 'soon' ? (
                        <span className="text-xs text-emerald-400">{tr('انجام شد · منتظر فصل', 'Done · waits for the season')}</span>
                      ) : done ? (
                        <span className="inline-flex items-center gap-1 text-xs text-emerald-400">
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          {tr('انجام شد', 'Done')}
                        </span>
                      ) : t.state === 'ready' ? (
                        <span className="text-xs text-amber-300">{tr('منتظر تأیید هویت', 'Waiting for identity')}</span>
                      ) : t.code === 'telegram' ? (
                        <span className="flex gap-1.5">
                          <a href={`https://t.me/${(all?.channel ?? '').slice(1)}`} target="_blank" rel="noreferrer" className={smallBtn}>
                            {tr('عضویت', 'Join')}
                          </a>
                          <button type="button" disabled={checking} onClick={() => (uid ? void checkTelegram() : setAuthModalOpen(true))} className={smallBtn}>
                            {checking ? '…' : tr('بررسی', 'Check')}
                          </button>
                        </span>
                      ) : (
                        info.go && (
                          <button type="button" onClick={() => open(info.go!)} className={smallBtn}>
                            {tr('انجام', 'Start')}
                          </button>
                        )
                      )}
                    </div>
                  </div>
                  {t.progress && uid && running && (
                    <div className="mt-3 flex items-center gap-3">
                      <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-800">
                        <div className="h-full rounded-full bg-emerald-500" style={{ width: `${(t.progress.done / t.progress.of) * 100}%` }} />
                      </div>
                      <span className="text-xs text-slate-400">
                        {tr('{0} از {1} روز', '{0} of {1} days', t.progress.done, t.progress.of)}
                        {t.times ? ` · ${tr('{0} بار گرفته‌اید', 'collected {0}×', t.times)}` : ''}
                      </span>
                    </div>
                  )}
                  {collectError?.code === t.code && <p className="mt-2 text-xs text-rose-300">{collectError.text}</p>}
                  {t.code === 'telegram' && tgError && <p className="mt-2 text-xs text-rose-300">{tgError}</p>}
                </li>
              );
            })}
          </ul>
        </section>

        <div className="space-y-5">
          <section className={card}>
            <h2 className="flex items-center gap-2 px-3 pb-2 pt-2 text-base font-semibold text-white">
              <Zap className="h-5 w-5 text-emerald-400" />
              {tr('پوینت برای هر ۱۰۰ دالر معامله', 'Points for every $100 traded')}
            </h2>
            <div className={`${inner} divide-y divide-slate-800/80 !py-1`}>
              {rateRows.map((r) => (
                <div key={r.name} className="flex items-center justify-between gap-3 py-3">
                  <div>
                    <div className="text-sm font-medium text-white">{r.name}</div>
                    {r.text && <div className="text-xs leading-5 text-slate-400">{r.text}</div>}
                  </div>
                  <span className="whitespace-nowrap font-mono-num text-lg font-semibold text-emerald-300">{r.value}</span>
                </div>
              ))}
              {all && (
                <p className="py-3 text-xs leading-5 text-slate-400">
                  {tr(
                    'برای پوینت سواپ، قبل از سواپ وارد حساب شوید. هر سواپ در بلاکچین بررسی می‌شود و کارمزد آن باید به توکنی باشد که قیمت معتبر دارد.',
                    'Sign in before you swap to earn points. Each swap is checked on the blockchain, and its fee must be in a token with a reliable price.',
                  )}
                </p>
              )}
            </div>
          </section>

          <FuturesPointsCard onTrade={() => onNavigate('futures')} />

          <section className={card}>
            <h2 className="flex items-center gap-2 px-3 pb-2 pt-2 text-base font-semibold text-white">
              <Trophy className="h-5 w-5 text-amber-400" />
              {tr('برترین‌ها', 'Ranking')}
            </h2>
            <div className={`${inner} !p-2`}>
              {all && !all.top.length && <p className="p-3 text-sm text-slate-400">{tr('هنوز کسی پوینت نگرفته است.', 'Nobody has points yet.')}</p>}
              <ol>
                {(all?.top ?? []).slice(0, showAll ? undefined : FIRST_ROWS).map((t) => {
                  const self = Boolean(mine?.place) && mine!.place === t.number;
                  return (
                    <li key={t.number} className={`flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm ${self ? 'bg-emerald-500/10' : ''}`}>
                      <span className={`w-7 flex-none font-mono-num font-semibold ${t.rank <= 3 ? 'text-amber-300' : 'text-slate-500'}`}>{t.rank}</span>
                      <span className="min-w-0 flex-1 truncate text-start text-slate-100">
                        <bdi>{traderName(t)}</bdi>
                        {self && <span className="ms-2 text-xs text-emerald-300">{tr('شما', 'You')}</span>}
                      </span>
                      <span className="font-mono-num font-semibold text-white">{fmt(t.points)}</span>
                    </li>
                  );
                })}
              </ol>
              {(all?.top.length ?? 0) > FIRST_ROWS && !showAll && (
                <button type="button" onClick={() => setShowAll(true)} className="flex w-full cursor-pointer items-center justify-center gap-1 py-2 text-xs text-slate-400 hover:text-white">
                  {tr('نمایش همه', 'Show all')}
                  <ChevronDown className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </section>

          {mine?.mine && mine.mine.recent.length > 0 && (
            <section className={card}>
              <h2 className="px-3 pb-2 pt-2 text-base font-semibold text-white">{tr('آخرین پوینت‌های شما', 'Your latest points')}</h2>
              <ul className={`${inner} divide-y divide-slate-800/80 !py-1`}>
                {mine.mine.recent.map((e) => (
                  <li key={e.id} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                    <div className="min-w-0">
                      <div className="truncate text-slate-100">
                        {e.kind === 'spot' ? tr('معاملهٔ اسپات', 'Spot trade') : e.kind === 'p2p' ? tr('معاملهٔ P2P', 'P2P order') : e.kind === 'swap' ? tr('سواپ', 'Swap') : e.title ? written(e.title, e.title_en) : e.kind === 'task' ? taskInfo(e.task ?? '').title : tr('اصلاح پشتیبانی', 'Correction by support')}
                      </div>
                      <div className="text-xs text-slate-500">
                        {new Date(e.at).toLocaleDateString(dateLocale('fa-AF-u-ca-gregory', 'en-GB'), { day: 'numeric', month: 'long' })}
                        {e.note ? ` · ${e.note}` : ''}
                      </div>
                    </div>
                    <Points n={e.points} />
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

const collectBtn =
  'inline-flex min-h-[34px] cursor-pointer items-center rounded-full bg-emerald-500 px-4 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-50';
const smallBtn =
  'inline-flex min-h-[32px] cursor-pointer items-center rounded-full bg-white/[0.07] px-3.5 text-xs font-semibold text-white hover:bg-white/[0.12] disabled:opacity-50';

function Stat({ label, value, big }: { label: string; value: string; big?: boolean }) {
  return (
    <div className="rounded-2xl border border-slate-800 bg-[#0d1424]/80 p-3.5">
      <div className="text-xs text-slate-400">{label}</div>
      <div dir="ltr" className={`mt-1 font-mono-num text-xl font-bold rtl:text-right ${big ? 'text-emerald-300' : 'text-white'}`}>
        {value}
      </div>
    </div>
  );
}
