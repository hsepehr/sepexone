/** Points page: the tasks an admin wrote, with free tokens or points. Token rewards go straight to the exchange balance. */
import React, { useEffect, useState } from 'react';
import { CheckCircle2, Clock, Gift, Hourglass, Repeat, Users } from 'lucide-react';
import { authedPost } from '../../firebase';
import { currentLanguage, tr } from '../../i18n';
import { useAssetMeta } from '../portfolio/assetMeta';
import { Notice } from '../portfolio/Sheet';
import { card } from '../staking/PoolStaking';
import { TokenIcon } from '../swap/TokenIcon';

export interface CustomTask {
  id: number;
  title: string;
  text: string;
  titleEn: string | null;
  textEn: string | null;
  url: string | null;
  button: string | null;
  repeatHours: number | null;
  verify: 'click' | 'manual';
  points: number | null;
  token: { asset: string; amount: string } | null;
  left: number | null;
  empty: boolean;
}
export interface ClaimState {
  id: number;
  state: 'open' | 'started' | 'pending' | 'wait' | 'done';
  nextAt?: string;
  refused?: string;
  joined: boolean;
}

const amount = (v: string) => { const [int, frac] = v.split('.'); return int.replace(/\B(?=(\d{3})+$)/g, ',') + (frac ? `.${frac}` : ''); };
/** What an admin wrote: the Persian text on the Persian site, the English one elsewhere when there is one. */
export const written = (fa: string, en: string | null) => (currentLanguage() === 'fa' ? fa : en || fa);

function every(hours: number | null): string {
  if (hours === null) return tr('یک بار', 'Once');
  if (hours === 24) return tr('هر روز', 'Every day');
  return hours % 24 === 0 ? tr('هر {0} روز', 'Every {0} days', hours / 24) : tr('هر {0} ساعت', 'Every {0} hours', hours);
}
function until(at: string): string {
  const min = Math.max(1, Math.ceil((Date.parse(at) - Date.now()) / 60_000));
  if (min < 60) return tr('{0} دقیقه دیگر', 'in {0} min', min);
  if (min < 48 * 60) return tr('{0} ساعت و {1} دقیقه دیگر', 'in {0} h {1} min', Math.floor(min / 60), min % 60);
  return tr('{0} روز دیگر', 'in {0} days', Math.ceil(min / 1440));
}
/** The server's reasons, in the page language. */
function reason(error: string | undefined): string {
  switch (error) {
    case 'Verify your identity first':
      return tr('برای گرفتن جایزه اول هویت خود را تأیید کنید.', 'Verify your identity to collect rewards.');
    case 'Open the link and finish the task first':
      return tr('اول لینک را باز کنید و تسک را انجام دهید، بعد دوباره بزنید.', 'Open the link and finish the task first, then try again.');
    case 'The rewards of this task are finished':
    case 'The rewards of this task are finished for now':
    case 'This task is closed':
      return tr('جایزه‌های این تسک تمام شد.', 'The rewards of this task are finished.');
    case 'This reward is paid from your own account, so you cannot collect it':
      return tr('این جایزه از حساب خود شما پرداخت می‌شود، پس خودتان نمی‌توانید آن را بگیرید. با حساب دیگری امتحان کنید.', 'This reward is paid from your own account, so you cannot collect it.');
    case 'Write your username or a link, so we can check it':
      return tr('نام کاربری یا لینک خود را بنویسید تا بررسی کنیم.', 'Write your username or a link, so we can check it.');
    default:
      return error || tr('انجام نشد. کمی بعد دوباره امتحان کنید.', 'It did not work. Please try again later.');
  }
}

interface Props {
  tasks: CustomTask[];
  states: ClaimState[];
  signedIn: boolean;
  verified: boolean;
  /** points can be collected now */
  running: boolean;
  onSignIn: () => void;
  onVerify: () => void;
  onChange: () => Promise<void>;
}

export function RewardTasks({ tasks, states, signedIn, verified, running, onSignIn, onVerify, onChange }: Props) {
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);
  if (!tasks.length) return null;
  const of = (id: number) => states.find((s) => s.id === id);
  // what can be done now comes first
  const order = (t: CustomTask) => ({ open: 0, started: 0, pending: 1, wait: 2, done: 3 })[of(t.id)?.state ?? 'open'] + (gone(t, of(t.id)) ? 4 : 0);
  const sorted = [...tasks].sort((a, b) => order(a) - order(b));
  const tokens = tasks.some((t) => t.token);

  return (
    <section className={card}>
      <div className="px-3 pb-3 pt-2">
        <h2 className="flex items-center gap-2 text-lg font-bold text-white">
          <Gift className="h-5 w-5 text-amber-300" />
          {tokens ? tr('توکن رایگان بگیرید', 'Get free tokens') : tr('تسک‌های ویژه', 'Special tasks')}
        </h2>
        {tokens && <p className="mt-0.5 text-sm text-slate-400">{tr('تسک را انجام دهید؛ توکن مستقیم به موجودی شما می‌آید.', 'Finish a task and the tokens go straight to your balance.')}</p>}
      </div>
      {signedIn && !verified && (
        <div className="px-1 pb-2">
          <Notice kind="warn">
            {tr('برای گرفتن جایزه اول هویت خود را تأیید کنید.', 'Verify your identity to collect rewards.')}{' '}
            <button type="button" onClick={onVerify} className="cursor-pointer font-semibold underline">
              {tr('تأیید هویت', 'Verify your identity')}
            </button>
          </Notice>
        </div>
      )}
      <ul className="grid gap-2 md:grid-cols-2">
        {sorted.map((t) => (
          <RewardTask key={t.id} t={t} s={of(t.id)} signedIn={signedIn} running={running} onSignIn={onSignIn} onChange={onChange} />
        ))}
      </ul>
    </section>
  );
}

const gone = (t: CustomTask, s: ClaimState | undefined) => t.empty || (t.left === 0 && !s?.joined);

const RewardTask: React.FC<{ t: CustomTask; s?: ClaimState; signedIn: boolean; running: boolean; onSignIn: () => void; onChange: () => Promise<void> }> = ({ t, s, signedIn, running, onSignIn, onChange }) => {
  const meta = useAssetMeta();
  const [busy, setBusy] = useState(false);
  const [proof, setProof] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const state = s?.state ?? 'open';
  const finished = gone(t, s) && (state === 'open' || state === 'started');
  const inside = t.url?.startsWith('/');
  const ready = state === 'started' || (state === 'open' && !t.url);

  // a Persian button makes no sense next to the English text
  const button = t.button && (currentLanguage() === 'fa' || !t.titleEn || !/[\u0600-\u06ff]/.test(t.button)) ? t.button : tr('انجام', 'Start');

  const post = async (path: 'start' | 'claim', body: Record<string, unknown>) => {
    const r = await authedPost<{ status?: string; error?: string }>(`/api/points/custom/${path}`, body).catch((e: Error) => ({ ok: false, data: { error: e.message, status: undefined } }));
    if (!r.ok) setMsg({ ok: false, text: reason(r.data.error) });
    return r;
  };
  const start = async () => {
    setMsg(null);
    const r = await post('start', { id: t.id });
    if (r.ok && inside) window.location.assign(t.url!);
    else if (r.ok) await onChange();
  };
  const claim = async () => {
    if (!signedIn) return onSignIn();
    setBusy(true);
    setMsg(null);
    const r = await post('claim', { id: t.id, proof });
    if (r.ok) {
      await onChange();
      if (r.data.status === 'paid')
        setMsg({ ok: true, text: t.token ? tr('{0} به موجودی شما اضافه شد.', '{0} was added to your balance.', `${amount(t.token.amount)} ${t.token.asset}`) : tr('{0} پوینت گرفتید.', 'You got {0} points.', t.points) });
    }
    setBusy(false);
  };

  return (
    <li className={`flex flex-col gap-3 rounded-[22px] border p-4 ${t.token ? 'border-amber-400/20 bg-[radial-gradient(circle_at_100%_0%,rgba(251,191,36,0.10),transparent_55%)] bg-[#0B0F19]' : 'border-transparent bg-[#0B0F19]'} ${finished ? 'opacity-60' : ''}`}>
      <div className="flex items-start gap-3">
        {t.token ? (
          <TokenIcon symbol={t.token.asset} logoUrl={meta.logo(t.token.asset)} size={40} />
        ) : (
          <span className="grid h-10 w-10 flex-none place-items-center rounded-xl bg-slate-800 text-emerald-300">
            <Gift className="h-5 w-5" />
          </span>
        )}
        <div className="min-w-0 flex-1">
          {t.token ? (
            <div dir="ltr" className="font-mono-num text-lg font-bold leading-6 text-amber-300 rtl:text-right">+{amount(t.token.amount)} {t.token.asset}</div>
          ) : (
            <div className="text-lg font-bold leading-6 text-emerald-300">{tr('{0} پوینت', '{0} points', t.points)}</div>
          )}
          <div dir="auto" className="mt-0.5 break-words text-start text-sm font-semibold text-white">{written(t.title, t.titleEn)}</div>
          {t.text && <p dir="auto" className="mt-0.5 break-words text-start text-xs leading-5 text-slate-400">{written(t.text, t.textEn)}</p>}
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5 text-xs text-slate-300">
        <span className={chip}><Repeat className="h-3.5 w-3.5" />{every(t.repeatHours)}</span>
        {t.left !== null && !finished && !s?.joined && <span className={chip}><Users className="h-3.5 w-3.5" />{tr('{0} نفر جا مانده', '{0} places left', t.left.toLocaleString('en-US'))}</span>}
      </div>

      {state === 'started' && t.verify === 'manual' && !finished && proofInput(proof, setProof)}
      {state === 'open' && !t.url && t.verify === 'manual' && !finished && proofInput(proof, setProof)}

      <div className="mt-auto">
        {finished ? (
          <span className={status}>{tr('جایزه‌ها تمام شد', 'Rewards finished')}</span>
        ) : state === 'done' ? (
          <span className={`${status} !text-emerald-400`}><CheckCircle2 className="h-4 w-4" />{tr('جایزه را گرفتید', 'Reward collected')}</span>
        ) : state === 'pending' ? (
          <span className={`${status} !text-amber-300`}><Hourglass className="h-4 w-4" />{tr('در حال بررسی توسط سیپیکس', 'Being checked by Sepex')}</span>
        ) : state === 'wait' ? (
          <span className={status}><Clock className="h-4 w-4" />{tr('دوباره:', 'Again:')} {until(s!.nextAt!)}</span>
        ) : t.points !== null && !running ? (
          <span className={status}><Clock className="h-4 w-4" />{tr('با شروع فصل باز می‌شود', 'Opens when the season starts')}</span>
        ) : (
          <div className="flex gap-2">
            {t.url &&
              (!signedIn || inside ? (
                <button type="button" onClick={() => (signedIn ? void start() : onSignIn())} className={ready ? second : first}>
                  {button}
                </button>
              ) : (
                <a href={t.url} target="_blank" rel="noopener noreferrer" onClick={() => void start()} className={ready ? second : first}>
                  {button}
                </a>
              ))}
            {ready && (
              <button type="button" disabled={busy} onClick={() => void claim()} className={first}>
                {busy ? '…' : t.verify === 'manual' ? tr('فرستادن برای بررسی', 'Send for checking') : t.url ? tr('بررسی و دریافت', 'Check and collect') : tr('دریافت جایزه', 'Collect')}
              </button>
            )}
          </div>
        )}
      </div>
      {s?.refused !== undefined && state === 'open' && !msg && (
        <p className="text-xs text-rose-300">{tr('بار قبل تأیید نشد.', 'It was not accepted last time.')} <bdi>{s.refused}</bdi></p>
      )}
      {msg && <p role="status" className={`text-xs ${msg.ok ? 'text-emerald-300' : 'text-rose-300'}`}>{msg.text}</p>}
    </li>
  );
};

const proofInput = (value: string, set: (v: string) => void) => (
  <input
    dir="auto"
    maxLength={300}
    value={value}
    onChange={(e) => set(e.target.value)}
    placeholder={tr('نام کاربری یا لینک شما', 'Your username or link')}
    className="w-full rounded-xl border border-slate-700 bg-[#0d1424] px-3 py-2.5 text-base text-white outline-none placeholder:text-slate-500 focus:border-emerald-500 sm:text-sm"
  />
);
const chip = 'inline-flex items-center gap-1 rounded-full bg-white/[0.05] px-2.5 py-1';
const status = 'inline-flex min-h-[42px] items-center gap-1.5 text-sm text-slate-400';
const btn = 'inline-flex min-h-[42px] flex-1 cursor-pointer items-center justify-center rounded-full px-4 text-center text-sm font-bold disabled:opacity-50';
const first = `${btn} bg-emerald-500 text-slate-950 hover:bg-emerald-400`;
const second = `${btn} bg-white/[0.07] text-white hover:bg-white/[0.12]`;
