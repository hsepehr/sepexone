/** Admin: points. Start and length of a season, the tasks, the rate, and corrections. */
import React, { useEffect, useRef, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { authedPost } from '../firebase';
import { Badge, Btn, Card, Empty, ErrorText, Field, Input, Modal, Notice, Num } from '../p2p/ui';
import { CustomTasks } from './admin/CustomTasks';
import { shortTime, useConsole, useLoad, usePager } from './admin/ui';

interface AdminData {
  season: { number: number; startsAt: string; endsAt: string; running: boolean } | null;
  settings: { pointsPerUsd: number; telegramChannel: string | null };
  tasks: Array<{ code: string; points: number; enabled: boolean }>;
  totals: { users: number; points: string; task_points: string; fee_usd: string } | null;
  counts: Record<string, number>;
  top: Array<{ uid: string; rank: number; nickname: string | null; number: string; points: string }>;
}
const DAY = 86_400_000;
const n2 = (v: string | number) => Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 });

export function AdminPointsPanel({ fa }: { fa: boolean }) {
  const L = (en: string, persian: string) => (fa ? persian : en);
  const nav = useConsole();
  const { data, error, reload } = useLoad<AdminData>('/api/admin/points');
  const [days, setDays] = useState('90');
  const [starting, setStarting] = useState(false);
  const [rate, setRate] = useState('');
  const [channel, setChannel] = useState('');
  const [taskPoints, setTaskPoints] = useState<Record<string, string>>({});
  const [fix, setFix] = useState({ user: '', points: '', note: '' });
  const fixId = useRef(crypto.randomUUID());
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const { rows, pager } = usePager(data?.top ?? []);

  const filled = useRef(false);
  useEffect(() => {
    if (!data || filled.current) return;
    filled.current = true;
    setRate(String(data.settings.pointsPerUsd));
    setChannel(data.settings.telegramChannel ?? '');
    setTaskPoints(Object.fromEntries(data.tasks.map((t) => [t.code, String(t.points)])));
    if (data.season?.running) setDays(String(Math.round((Date.parse(data.season.endsAt) - Date.parse(data.season.startsAt)) / DAY)));
  }, [data]);

  const run = async (name: string, path: string, body: unknown, done = L('Saved.', 'ذخیره شد.')) => {
    setBusy(name);
    setMsg(null);
    const r = await authedPost(`/api/admin/points/${path}`, body).catch((e: Error) => ({ ok: false, data: { error: e.message } }));
    setMsg(r.ok ? { ok: true, text: done } : { ok: false, text: r.data.error || 'Failed' });
    if (r.ok) await reload();
    setBusy('');
    return r.ok;
  };

  if (!data) return <Card className="p-5 text-sm text-slate-400">{error || L('Loading…', 'در حال بارگذاری…')}</Card>;

  const names: Record<string, string> = {
    kyc: L('Identity verified', 'تأیید هویت'),
    authenticator: L('Google Authenticator on', 'روشن کردن Google Authenticator'),
    first_deposit: L('First deposit of $10', 'اولین واریز ۱۰ دالری'),
    first_spot: L('First Spot trade of $10', 'اولین معاملهٔ اسپات ۱۰ دالری'),
    first_p2p: L('First P2P order of $10', 'اولین معاملهٔ P2P ده دالری'),
    telegram: L('Joined the Telegram channel', 'عضویت در کانال تلگرام'),
    weekly_trader: L('Spot on 3 days of a week', 'اسپات در ۳ روز هفته'),
    staking_30d: L('30 days of staking', '۳۰ روز استیک'),
  };
  const season = data.season;

  return (
    <div className="space-y-4">
      {msg && (msg.ok ? <p className="text-sm text-emerald-300">{msg.text}</p> : <ErrorText>{msg.text}</ErrorText>)}

      <Card className="space-y-4 p-5">
        <h2 className="flex flex-wrap items-center gap-2 text-base font-bold">
          <Sparkles className="h-5 w-5 text-emerald-400" />
          {season ? L(`Season ${season.number}`, `فصل ${season.number}`) : L('Season 1', 'فصل ۱')}
          <Badge tone={season?.running ? 'green' : 'slate'}>{season?.running ? L('Running', 'در جریان') : season ? L('Ended', 'تمام شده') : L('Not started', 'شروع نشده')}</Badge>
        </h2>
        {!season && <Notice>{L('Nobody earns points until you start the season. Trades before the start do not count.', 'تا شما فصل را شروع نکنید، کسی پوینت نمی‌گیرد. معامله‌های قبل از شروع حساب نمی‌شود.')}</Notice>}
        {season && data.totals && (
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            {[
              [L('Ends', 'پایان'), shortTime(season.endsAt, fa)],
              [L('People with points', 'کاربران دارای پوینت'), n2(data.totals.users)],
              [L('All points (tasks)', 'کل پوینت (تسک‌ها)'), `${n2(data.totals.points)} (${n2(data.totals.task_points)})`],
              [L('Fees behind the points', 'کارمزد پشت پوینت‌ها'), `$${n2(data.totals.fee_usd)}`],
            ].map(([k, v]) => (
              <div key={k} className="rounded-xl border border-[#1c2742] p-3">
                <div className="text-xs text-slate-400">{k}</div>
                <Num className="mt-1 block text-start font-bold">{v}</Num>
              </div>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-end gap-3">
          <Field label={L('Length in days, from the start', 'مدت به روز، از شروع فصل')} className="w-48">
            <Input dir="ltr" inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} />
          </Field>
          {season?.running ? (
            <Btn kind="ghost" busy={busy === 'days'} onClick={() => run('days', 'season/days', { days: Number(days) })}>
              {L('Change the length', 'تغییر مدت')}
            </Btn>
          ) : (
            <Btn onClick={() => setStarting(true)}>{season ? L('Start the next season', 'شروع فصل بعدی') : L('Start season 1', 'شروع فصل ۱')}</Btn>
          )}
        </div>
      </Card>

      <Card className="space-y-4 p-5">
        <h2 className="text-base font-bold">{L('Rate and Telegram', 'نرخ و تلگرام')}</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={L('Points for each $1 of fee', 'پوینت برای هر ۱ دالر کارمزد')} hint={L('Changes only what is earned from now on.', 'فقط روی پوینت‌های بعد از این اثر دارد.')}>
            <Input dir="ltr" inputMode="numeric" value={rate} onChange={(e) => setRate(e.target.value)} />
          </Field>
          <Field label={L('Telegram channel', 'کانال تلگرام')} hint={L('Make the Sepex bot an admin of the channel, or it cannot see who joined. Empty hides the task.', 'ربات سیپیکس را ادمین کانال کنید، وگرنه عضویت را نمی‌بیند. اگر خالی باشد، این تسک پنهان است.')}>
            <Input dir="ltr" placeholder="@channel" value={channel} onChange={(e) => setChannel(e.target.value)} />
          </Field>
        </div>
        <Btn kind="ghost" busy={busy === 'settings'} onClick={() => run('settings', 'settings', { pointsPerUsd: Number(rate), telegramChannel: channel })}>
          {L('Save', 'ذخیره')}
        </Btn>
      </Card>

      <CustomTasks fa={fa} />

      <Card className="p-5">
        <h2 className="mb-3 text-base font-bold">{L('Built-in tasks', 'تسک‌های ثابت')}</h2>
        <div className="divide-y divide-[#1c2742]">
          {data.tasks.map((t) => {
            const value = taskPoints[t.code] ?? String(t.points);
            return (
              <div key={t.code} className="flex flex-wrap items-center gap-3 py-3">
                <div className="min-w-[180px] flex-1">
                  <div className="text-sm font-semibold">{names[t.code] ?? t.code}</div>
                  <div className="text-xs text-slate-400">
                    {L('Collected: ', 'گرفته شده: ')}
                    <Num>{data.counts[t.code] ?? 0}</Num>
                  </div>
                </div>
                <Input dir="ltr" inputMode="numeric" className="w-20" aria-label={L('Points', 'پوینت')} value={value} onChange={(e) => setTaskPoints({ ...taskPoints, [t.code]: e.target.value })} />
                <Btn kind="ghost" disabled={value === String(t.points)} busy={busy === `p${t.code}`} onClick={() => run(`p${t.code}`, 'tasks', { ...t, points: Number(value) })}>
                  {L('Save', 'ذخیره')}
                </Btn>
                <Btn kind={t.enabled ? 'danger' : 'primary'} busy={busy === `t${t.code}`} onClick={() => run(`t${t.code}`, 'tasks', { ...t, enabled: !t.enabled })}>
                  {t.enabled ? L('Turn off', 'خاموش') : L('Turn on', 'روشن')}
                </Btn>
              </div>
            );
          })}
        </div>
      </Card>

      {season && (
        <Card className="space-y-3 p-5">
          <h2 className="text-base font-bold">{L('Correct the points of a user', 'اصلاح پوینت یک کاربر')}</h2>
          <div className="grid gap-3 sm:grid-cols-[1.5fr_1fr_2fr]">
            <Field label={L('Account number, email or user id', 'شماره حساب، ایمیل یا شناسه')}>
              <Input dir="ltr" value={fix.user} onChange={(e) => setFix({ ...fix, user: e.target.value })} />
            </Field>
            <Field label={L('Points (+ or -)', 'پوینت (+ یا -)')}>
              <Input dir="ltr" value={fix.points} placeholder="-50" onChange={(e) => setFix({ ...fix, points: e.target.value })} />
            </Field>
            <Field label={L('Reason (the user sees it)', 'دلیل (کاربر آن را می‌بیند)')}>
              <Input value={fix.note} onChange={(e) => setFix({ ...fix, note: e.target.value })} />
            </Field>
          </div>
          <Btn
            kind="ghost"
            disabled={!fix.user || !fix.points || !fix.note}
            busy={busy === 'fix'}
            onClick={async () => {
              if (await run('fix', 'adjust', { ...fix, points: Number(fix.points), requestId: fixId.current })) {
                fixId.current = crypto.randomUUID();
                setFix({ user: '', points: '', note: '' });
              }
            }}
          >
            {L('Save the correction', 'ثبت اصلاح')}
          </Btn>
        </Card>
      )}

      {season && (
        <Card className="p-2">
          <h2 className="px-3 py-3 text-base font-bold">{L('Ranking', 'برترین‌ها')}</h2>
          {!rows.length && <Empty>{L('Nobody has points yet.', 'هنوز کسی پوینت ندارد.')}</Empty>}
          {rows.map((t) => (
            <button key={t.uid} type="button" onClick={() => nav?.openAccount({ user: t.uid })} className="flex w-full items-center gap-3 rounded-xl px-3 py-2 text-start text-sm hover:bg-[#111a2e] cursor-pointer">
              <Num className="w-8 text-slate-500">{t.rank}</Num>
              <span className="min-w-0 flex-1 truncate">
                {t.nickname ?? L(`Trader ${t.number}`, `معامله‌گر ${t.number}`)} <Num className="text-xs text-slate-500">{t.uid}</Num>
              </span>
              <Num className="font-bold">{n2(t.points)}</Num>
            </button>
          ))}
          {pager}
        </Card>
      )}

      {starting && (
        <Modal title={L('Start the season?', 'فصل شروع شود؟')} onClose={() => setStarting(false)}>
          <p className="text-sm leading-7 text-slate-300">
            {L(`From now, trades and tasks earn points for ${days} days, and the points page shows it to everyone.`, `از همین حالا معامله‌ها و تسک‌ها برای ${days} روز پوینت می‌گیرند و صفحهٔ پوینت آن را به همه نشان می‌دهد.`)}
          </p>
          <Btn
            className="mt-4 w-full"
            busy={busy === 'start'}
            onClick={async () => {
              await run('start', 'season/start', { days: Number(days) }, L('The season has started.', 'فصل شروع شد.'));
              setStarting(false);
            }}
          >
            {L('Start now', 'شروع')}
          </Btn>
        </Modal>
      )}
    </div>
  );
}
