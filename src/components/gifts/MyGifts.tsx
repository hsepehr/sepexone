/** The sender's own gifts: the code to share, how many people opened it, and what came back. */
import React, { useEffect, useState } from 'react';
import { Check, ChevronDown, Copy, RefreshCw, Send, ShieldCheck } from 'lucide-react';
import { authedGet } from '../../firebase';
import { dateLocale, tr } from '../../i18n';
import { giftLink, hoursText, showCode, telegramGiftLink } from '../../lib/gifts';
import { formatUnits } from '../../lib/units';
import { card } from '../staking/PoolStaking';

export interface MyGift {
  id: string;
  code: string;
  title: string;
  asset: string;
  decimals: number;
  kind: 'fixed' | 'random';
  people: number;
  total: string;
  min: string;
  max: string;
  kycOnly: boolean;
  claimed: number;
  claimedSum: string;
  refunded: string;
  status: 'open' | 'finished' | 'expired' | 'stopped';
  createdAt: string;
  expiresAt: string;
}

/** The bot whose t.me links open the site as a Mini App, when it has one. */
function useMiniAppBot() {
  const [bot, setBot] = useState<string | null>(null);
  useEffect(() => {
    fetch('/api/auth/telegram/config')
      .then((r) => r.json())
      .then((c: { botUsername?: string; hasMainApp?: boolean }) => c.hasMainApp && c.botUsername && setBot(c.botUsername))
      .catch(() => {
        /* the website link still works */
      });
  }, []);
  return bot;
}

export function MyGifts({ gifts, onRefresh }: { gifts: MyGift[]; onRefresh: () => Promise<void> }) {
  const bot = useMiniAppBot();
  const [now, setNow] = useState(Date.now());
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  // when the time of a gift is over, loading the list brings the rest back
  const over = gifts.filter((g) => g.status === 'open' && Date.parse(g.expiresAt) <= now).map((g) => g.id).join();
  useEffect(() => {
    if (over) void onRefresh();
  }, [over, onRefresh]);
  return (
    <section className={card}>
      <div className="flex items-center justify-between px-3 pb-2 pt-2">
        <h2 className="text-lg font-bold text-white">{tr('تحفه‌های من', 'My gifts')}</h2>
        <button
          type="button"
          aria-label={tr('تازه‌سازی', 'Refresh')}
          onClick={() => {
            setBusy(true);
            void onRefresh().finally(() => setBusy(false));
          }}
          className="grid h-9 w-9 cursor-pointer place-items-center rounded-full bg-white/[0.05] text-slate-300 hover:text-white"
        >
          <RefreshCw className={`h-4 w-4 ${busy ? 'animate-spin' : ''}`} />
        </button>
      </div>
      {gifts.length === 0 && <p className="px-3 pb-6 pt-3 text-center text-sm text-slate-500">{tr('هنوز تحفه‌ای نساخته‌اید.', 'You have not made a gift yet.')}</p>}
      <ul className="space-y-2">{gifts.map((g) => <GiftItem key={g.id} g={g} bot={bot} now={now} />)}</ul>
    </section>
  );
}

function timeLeft(at: string, now: number): string {
  const min = Math.max(1, Math.ceil((Date.parse(at) - now) / 60_000));
  return min < 60 ? tr('{0} دقیقه مانده', '{0} min left', min) : tr('{0} ساعت و {1} دقیقه مانده', '{0} h {1} min left', Math.floor(min / 60), min % 60);
}

const GiftItem: React.FC<{ g: MyGift; bot: string | null; now: number }> = ({ g, bot, now }) => {
  const [people, setPeople] = useState<Array<{ name: string; amount: string; at: string }> | null>(null);
  const [showPeople, setShowPeople] = useState(false);
  const open = g.status === 'open' && Date.parse(g.expiresAt) > now;
  const show = (v: string) => `${formatUnits(v, g.decimals)} ${g.asset}`;
  const link = bot ? telegramGiftLink(bot, g.code) : giftLink(g.code);
  const text = [
    `🎁 ${g.title}`,
    tr('{0} برای {1} نفر در لیما گیفت، صرافی Sepex', '{0} for {1} people in Leema Gift on Sepex', show(g.total), g.people),
    g.kycOnly ? tr('فقط برای کاربران تأییدشده', 'For verified users only') : '',
    tr('مدت: {0}، یا تا وقتی همهٔ سهم‌ها گرفته شود', 'Open for {0}, or until all shares are taken', hoursText(Math.round((Date.parse(g.expiresAt) - Date.parse(g.createdAt)) / 3_600_000))),
    `${tr('کد:', 'Code:')} ${showCode(g.code)}`,
  ].filter(Boolean).join('\n');

  useEffect(() => {
    if (!showPeople) return;
    let live = true;
    void authedGet<{ receivers: Array<{ name: string; amount: string; at: string }> }>(`/api/gifts/receivers?id=${encodeURIComponent(g.id)}`)
      .then((r) => live && r.ok && setPeople(r.data.receivers))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [showPeople, g.id, g.claimed]);

  return (
    <li className="rounded-[22px] bg-[#0B0F19] p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="break-words text-sm font-semibold text-white"><bdi>{g.title}</bdi></div>
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-slate-400">
            <bdi className="font-mono-num">{show(g.total)}</bdi>
            <span>{g.kind === 'fixed' ? tr('مساوی', 'Equal') : tr('شانسی', 'Random')}</span>
            {g.kycOnly && <span className="inline-flex items-center gap-1 text-emerald-300"><ShieldCheck className="h-3.5 w-3.5" />KYC</span>}
          </div>
        </div>
        <span className={`flex-none rounded-full px-2.5 py-1 text-xs font-semibold ${open ? 'bg-emerald-500/12 text-emerald-300' : 'bg-white/[0.06] text-slate-400'}`}>
          {open ? timeLeft(g.expiresAt, Math.max(now, Date.parse(g.createdAt))) : g.status === 'finished' ? tr('همه گرفته شد', 'All taken') : g.status === 'stopped' ? tr('متوقف شد', 'Stopped') : tr('تمام شد', 'Ended')}
        </span>
      </div>

      {open && (
        <>
          <div className="mt-3 flex items-center justify-between gap-2 rounded-2xl border border-amber-400/25 bg-amber-400/[0.06] py-2 pe-2 ps-4">
            <span dir="ltr" className="font-mono-num text-xl font-bold tracking-[0.12em] text-amber-300">{showCode(g.code)}</span>
            <CopyButton value={showCode(g.code)} label={tr('کپی کد', 'Copy code')} />
          </div>
          <div className="mt-2 grid grid-cols-2 gap-2">
            <CopyButton value={`${text}\n${link}`} label={tr('کپی متن برای کانال', 'Copy post for channel')} wide />
            <a href={`https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(text)}`} target="_blank" rel="noreferrer" className={`${btn} bg-sky-500/15 text-sky-300 hover:bg-sky-500/25`}>
              <Send className="h-4 w-4 flex-none" />
              {tr('فرستادن در تلگرام', 'Send on Telegram')}
            </a>
          </div>
        </>
      )}

      <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-slate-800">
        <div className="h-full rounded-full bg-amber-400" style={{ width: `${(g.claimed / g.people) * 100}%` }} />
      </div>
      <div className="mt-2 flex items-center justify-between gap-3 text-xs text-slate-400">
        <span>{tr('{0} از {1} نفر گرفتند', '{0} of {1} people opened it', g.claimed, g.people)}</span>
        {g.claimed > 0 && (
          <button type="button" aria-expanded={showPeople} onClick={() => setShowPeople(!showPeople)} className="inline-flex cursor-pointer items-center gap-1 font-semibold text-slate-200 hover:text-white">
            {tr('گیرنده‌ها', 'Receivers')}
            <ChevronDown className={`h-4 w-4 transition-transform ${showPeople ? 'rotate-180' : ''}`} />
          </button>
        )}
      </div>
      {g.refunded !== '0' && <div className="mt-1 text-xs text-slate-400">{tr('به شما برگشت:', 'Came back to you:')} <bdi className="font-mono-num text-slate-200">{show(g.refunded)}</bdi></div>}
      {showPeople && (
        <ul className="mt-2 max-h-56 overflow-y-auto rounded-2xl bg-white/[0.03] px-3 text-xs">
          {!people && <li className="py-3 text-center text-slate-500">{tr('در حال بارگذاری…', 'Loading…')}</li>}
          {people?.map((p, i) => (
            <li key={i} className="flex items-center justify-between gap-3 border-b border-white/[0.05] py-2 last:border-0">
              <span className="min-w-0 truncate text-slate-200"><bdi>{p.name}</bdi> <span className="text-slate-500">{new Date(p.at).toLocaleTimeString(dateLocale('fa-IR', 'en-GB'), { hour: '2-digit', minute: '2-digit' })}</span></span>
              <bdi className="flex-none font-mono-num text-amber-300">{show(p.amount)}</bdi>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
};

const btn = 'inline-flex min-h-[42px] cursor-pointer items-center justify-center gap-1.5 rounded-full px-3 text-center text-xs font-bold';

function CopyButton({ value, label, wide }: { value: string; label: string; wide?: boolean }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      onClick={() =>
        void navigator.clipboard.writeText(value).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        })
      }
      className={`${btn} ${wide ? 'bg-emerald-500 text-slate-950 hover:bg-emerald-400' : 'bg-white/[0.07] text-white hover:bg-white/[0.12]'}`}
    >
      {done ? <Check className="h-4 w-4 flex-none" /> : <Copy className="h-4 w-4 flex-none" />}
      {done ? tr('کپی شد', 'Copied') : label}
    </button>
  );
}
