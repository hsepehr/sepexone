/** Admin > Points and tasks: tasks the admin writes, the people who wait for a check, and the rewards. */
import React, { useState } from 'react';
import { Plus } from 'lucide-react';
import { authedPost } from '../../firebase';
import { Badge, Btn, Card, Empty, ErrorText, Field, Input, Modal, Notice, Num, Seg, Select, TextArea } from '../../p2p/ui';
import { securePost } from '../security/securePost';
import { shortTime, useConsole, useLoad } from './ui';

interface Token {
  asset: string;
  amount: string;
}
interface AdminTask {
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
  token: Token | null;
  maxPeople: number | null;
  enabled: boolean;
  people: number;
  paid: number;
  pending: number;
  payer: { mine: boolean; accountNo: string | null; balance: string; short: boolean } | null;
}
interface Waiting {
  id: string;
  uid: string;
  nickname: string | null;
  title: string;
  url: string | null;
  proof: string | null;
  points: number | null;
  token: Token | null;
  at: string;
  same: number;
}
interface Data {
  tasks: AdminTask[];
  waiting: Waiting[];
  waitingCount: number;
  assets: Array<{ code: string; decimals: number; balance: string }>;
}
type T = (en: string, fa: string) => string;

const EMPTY = { title: '', text: '', titleEn: '', textEn: '', url: '', button: '', repeat: 'once' as 'once' | 'hours', hours: '24', verify: 'click' as 'click' | 'manual', reward: 'token' as 'token' | 'points', points: '10', asset: '', amount: '', maxPeople: '' };
type Form = typeof EMPTY & { id?: number };
const num = (v: string) => (v.trim() === '' ? null : Number(v));
const reward = (t: { token: Token | null; points: number | null }, L: T) => (t.token ? `${t.token.amount} ${t.token.asset}` : L(`${t.points} points`, `${t.points} پوینت`));

export function CustomTasks({ fa }: { fa: boolean }) {
  const L: T = (en, persian) => (fa ? persian : en);
  const nav = useConsole();
  const { data, error, reload } = useLoad<Data>('/api/admin/points/custom');
  const [form, setForm] = useState<Form | null>(null);
  const [refusing, setRefusing] = useState<Waiting | null>(null);
  const [note, setNote] = useState('');
  const [deleting, setDeleting] = useState<AdminTask | null>(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const run = async (name: string, path: string, body: Record<string, unknown>, done: string) => {
    setBusy(name);
    setMsg(null);
    const send = path === '' ? securePost : authedPost;
    const r = await send<{ error?: string }>(`/api/admin/points/${path || 'custom'}`, body).catch((e: Error) => ({ ok: false, data: { error: e.message } }));
    setMsg(r.ok ? { ok: true, text: done } : { ok: false, text: r.data.error || L('It was not saved', 'ذخیره نشد') });
    if (r.ok) await reload();
    setBusy('');
    return r.ok;
  };
  if (!data) return <Card className="p-5 text-sm text-slate-400">{error || L('Loading…', 'در حال بارگذاری…')}</Card>;

  const edit = (t: AdminTask) =>
    setForm({
      id: t.id, title: t.title, text: t.text, titleEn: t.titleEn ?? '', textEn: t.textEn ?? '', url: t.url ?? '', button: t.button ?? '',
      repeat: t.repeatHours === null ? 'once' : 'hours', hours: String(t.repeatHours ?? 24), verify: t.verify, reward: t.token ? 'token' : 'points',
      points: String(t.points ?? 10), asset: t.token?.asset ?? '', amount: t.token?.amount ?? '', maxPeople: t.maxPeople === null ? '' : String(t.maxPeople),
    });
  const save = async (f: Form) => {
    const body = {
      id: f.id, title: f.title, text: f.text, titleEn: f.titleEn, textEn: f.textEn, url: f.url, button: f.button, repeatHours: f.repeat === 'once' ? null : num(f.hours) ?? 0,
      verify: f.verify, reward: f.reward, points: num(f.points), asset: f.asset, amount: f.amount.trim(), maxPeople: num(f.maxPeople),
    };
    if (await run('save', '', body, L('The task was saved.', 'تسک ذخیره شد.'))) setForm(null);
  };
  const every = (h: number | null) => (h === null ? L('once', 'یک بار') : L(`every ${h} hours`, `هر ${h} ساعت`));
  const note1 = msg && !form && !refusing && (msg.ok ? <p className="text-sm text-emerald-300">{msg.text}</p> : <ErrorText>{msg.text}</ErrorText>);

  return (
    <>
      {data.waitingCount > 0 && (
        <Card className="p-5">
          <h2 className="mb-1 flex items-center gap-2 text-base font-bold">
            {L('Waiting for your check', 'منتظر تأیید شما')} <Badge tone="yellow"><Num>{data.waitingCount}</Num></Badge>
          </h2>
          {note1}
          <div className="divide-y divide-[#1c2742]">
            {data.waiting.map((w) => (
              <div key={w.id} className="flex flex-wrap items-center gap-3 py-3">
                <div className="min-w-[200px] flex-1 text-sm">
                  <div className="font-semibold"><bdi>{w.title}</bdi> <Num className="text-amber-300">{reward(w, L)}</Num></div>
                  <div className="mt-0.5 break-all text-slate-300"><bdi>{w.proof}</bdi></div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
                    <button type="button" onClick={() => nav?.openAccount({ user: w.uid })} className="cursor-pointer hover:text-sky-300"><bdi>{w.nickname ?? w.uid}</bdi></button>
                    <span>{shortTime(w.at, fa)}</span>
                    {w.url && <a href={w.url} target="_blank" rel="noopener noreferrer" className="text-sky-300 hover:underline">{L('Open the link', 'باز کردن لینک')}</a>}
                    {w.same > 0 && <Badge tone="red">{L(`Same answer from ${w.same} other accounts`, `همین جواب از ${w.same} حساب دیگر`)}</Badge>}
                  </div>
                </div>
                <Btn busy={busy === `c${w.id}`} onClick={() => void run(`c${w.id}`, 'claims', { id: w.id, approve: true }, L('Accepted, and the reward was given.', 'تأیید شد و جایزه داده شد.'))}>{L('Accept', 'تأیید')}</Btn>
                <Btn kind="ghost" disabled={busy === `c${w.id}`} onClick={() => { setNote(''); setMsg(null); setRefusing(w); }}>{L('Refuse', 'رد')}</Btn>
              </div>
            ))}
          </div>
        </Card>
      )}

      <Card className="p-5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-base font-bold">{L('Your own tasks', 'تسک‌های دلخواه')}</h2>
          <Btn onClick={() => { setMsg(null); setForm({ ...EMPTY }); }}>
            <span className="inline-flex items-center gap-1.5"><Plus className="h-4 w-4" />{L('New task', 'تسک جدید')}</span>
          </Btn>
        </div>
        {!data.waitingCount && note1}
        {!data.tasks.length && <Empty>{L('No task yet. Make one with a token or points as its reward.', 'هنوز تسکی نساخته‌اید. یک تسک با جایزهٔ توکن یا پوینت بسازید.')}</Empty>}
        <div className="divide-y divide-[#1c2742]">
          {data.tasks.map((t) => (
            <div key={t.id} className="flex flex-wrap items-center gap-3 py-3">
              <div className="min-w-[220px] flex-1">
                <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                  <bdi>{t.title}</bdi>
                  <Num className={t.token ? 'text-amber-300' : 'text-emerald-300'}>{reward(t, L)}</Num>
                  {!t.enabled && <Badge>{L('off', 'خاموش')}</Badge>}
                </div>
                <div className="mt-0.5 flex flex-wrap gap-x-3 text-xs text-slate-400">
                  <span>{every(t.repeatHours)}</span>
                  <span>{t.verify === 'click' ? L('automatic', 'خودکار') : L('you check it', 'تأیید دستی')}</span>
                  <span>{L('People: ', 'نفر: ')}<Num>{t.people}{t.maxPeople === null ? '' : ` / ${t.maxPeople}`}</Num></span>
                  <span>{L('Rewards given: ', 'جایزهٔ داده‌شده: ')}<Num>{t.paid}</Num></span>
                  {t.payer && <span>{t.payer.mine ? L('Paid from your account', 'از حساب شما') : L(`Paid from account ${t.payer.accountNo ?? ''}`, `از حساب ${t.payer.accountNo ?? ''}`)} (<Num>{t.payer.balance} {t.token!.asset}</Num>)</span>}
                </div>
                {t.payer?.short && t.enabled && <p className="mt-1 text-xs text-amber-300">{L('The balance is too low, so users see this task as finished. Add tokens to that account.', 'موجودی کافی نیست، برای همین کاربر این تسک را تمام‌شده می‌بیند. به آن حساب توکن اضافه کنید.')}</p>}
              </div>
              <Btn kind="ghost" onClick={() => { setMsg(null); edit(t); }}>{L('Edit', 'ویرایش')}</Btn>
              <Btn kind={t.enabled ? 'danger' : 'primary'} busy={busy === `s${t.id}`} onClick={() => void run(`s${t.id}`, 'custom/set', { id: t.id, enabled: !t.enabled }, L('Saved.', 'ذخیره شد.'))}>{t.enabled ? L('Turn off', 'خاموش') : L('Turn on', 'روشن')}</Btn>
              <Btn kind="subtle" className="!px-2" onClick={() => setDeleting(t)}>{L('Delete', 'حذف')}</Btn>
            </div>
          ))}
        </div>
      </Card>

      {form && <TaskForm L={L} form={form} set={setForm} assets={data.assets} busy={busy === 'save'} error={msg && !msg.ok ? msg.text : ''} onSave={() => void save(form)} onClose={() => { setForm(null); setMsg(null); }} />}
      {refusing && (
        <Modal title={L('Refuse this request?', 'این درخواست رد شود؟')} onClose={() => setRefusing(null)}>
          <Field label={L('Reason (the user sees it, optional)', 'دلیل (کاربر آن را می‌بیند، اختیاری)')}>
            <Input maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} />
          </Field>
          {msg && !msg.ok && <ErrorText>{msg.text}</ErrorText>}
          <Btn kind="danger" className="mt-4 w-full" busy={busy === 'refuse'} onClick={async () => { if (await run('refuse', 'claims', { id: refusing.id, approve: false, note }, L('Refused.', 'رد شد.'))) setRefusing(null); }}>{L('Refuse', 'رد')}</Btn>
        </Modal>
      )}
      {deleting && (
        <Modal title={L('Delete this task?', 'این تسک حذف شود؟')} onClose={() => setDeleting(null)}>
          <p className="text-sm leading-7 text-slate-300">
            <bdi>{deleting.title}</bdi>. {L('Users no longer see it. Rewards already given stay, and waiting requests can still be decided.', 'کاربران دیگر آن را نمی‌بینند. جایزه‌های داده‌شده می‌ماند و درخواست‌های منتظر را هنوز می‌توانید تأیید یا رد کنید.')}
          </p>
          <Btn kind="danger" className="mt-4 w-full" busy={busy === 'delete'} onClick={async () => { await run('delete', 'custom/set', { id: deleting.id, deleted: true }, L('Deleted.', 'حذف شد.')); setDeleting(null); }}>{L('Delete', 'حذف')}</Btn>
        </Modal>
      )}
    </>
  );
}

function TaskForm({ L, form: f, set, assets, busy, error, onSave, onClose }: { L: T; form: Form; set: (f: Form) => void; assets: Data['assets']; busy: boolean; error: string; onSave: () => void; onClose: () => void }) {
  const up = (x: Partial<Form>) => set({ ...f, ...x });
  const mine = assets.find((a) => a.code === f.asset);
  const total = f.repeat === 'once' && Number(f.maxPeople) > 0 && Number(f.amount) > 0 ? Number(f.maxPeople) * Number(f.amount) : null;
  return (
    <Modal wide title={f.id ? L('Edit the task', 'ویرایش تسک') : L('New task', 'تسک جدید')} onClose={onClose}>
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); onSave(); }}>
        <Field label={L('Title', 'عنوان')}><Input dir={f.title ? 'auto' : undefined} required maxLength={80} value={f.title} onChange={(e) => up({ title: e.target.value })} placeholder={L('Follow Sepex on X', 'ما را در X دنبال کنید')} /></Field>
        <Field label={L('Short description', 'توضیح کوتاه')}><TextArea dir="auto" maxLength={240} className="!min-h-[60px]" value={f.text} onChange={(e) => up({ text: e.target.value })} /></Field>
        <details className="rounded-xl border border-[#1c2742] px-3.5 py-2.5 text-sm" open={Boolean(f.titleEn || f.textEn) || undefined}>
          <summary className="cursor-pointer text-slate-400">{L('English text for users in other languages (optional)', 'متن انگلیسی برای کاربران زبان‌های دیگر (اختیاری)')}</summary>
          <div className="mt-3 space-y-3">
            <Input dir="ltr" maxLength={80} placeholder="Title" aria-label="Title" value={f.titleEn} onChange={(e) => up({ titleEn: e.target.value })} />
            <Input dir="ltr" maxLength={240} placeholder="Description" aria-label="Description" value={f.textEn} onChange={(e) => up({ textEn: e.target.value })} />
          </div>
        </details>
        <div className="grid gap-3 sm:grid-cols-[2fr_1fr]">
          <Field label={L('Link of the button', 'لینک دکمه')} hint={L('Empty for a task without a link, for example a daily gift.', 'برای تسک بدون لینک، مثلاً هدیهٔ روزانه، خالی بگذارید.')}><Input dir="ltr" maxLength={500} placeholder="https://x.com/…" value={f.url} onChange={(e) => up({ url: e.target.value })} /></Field>
          <Field label={L('Text of the button', 'متن دکمه')}><Input dir="auto" maxLength={24} placeholder={L('Start', 'انجام')} value={f.button} onChange={(e) => up({ button: e.target.value })} /></Field>
        </div>

        <Field label={L('Reward', 'جایزه')}>
          <Seg value={f.reward} onChange={(reward) => up({ reward })} options={[{ value: 'token', label: L('Token', 'توکن') }, { value: 'points', label: L('Points', 'پوینت') }]} />
        </Field>
        {f.reward === 'points' ? (
          <Field label={L('Points each time', 'پوینت برای هر بار')}><Input dir="ltr" inputMode="numeric" value={f.points} onChange={(e) => up({ points: e.target.value })} /></Field>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={L('Token', 'توکن')} hint={mine && <>{L('Your balance: ', 'موجودی شما: ')}<Num>{mine.balance} {mine.code}</Num></>}>
              <Select dir="ltr" required value={f.asset} onChange={(e) => up({ asset: e.target.value })}>
                <option value="">{L('Choose', 'انتخاب')}</option>
                {assets.map((a) => <option key={a.code} value={a.code}>{a.code}</option>)}
              </Select>
            </Field>
            <Field label={L('Amount each time', 'مقدار برای هر بار')}><Input dir="ltr" required inputMode="decimal" value={f.amount} onChange={(e) => up({ amount: e.target.value })} /></Field>
          </div>
        )}

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={L('Repeat', 'تکرار')} hint={f.repeat === 'hours' ? L('24 = every day, 72 = every 3 days', '۲۴ = هر روز، ۷۲ = هر سه روز') : undefined}>
            <div className="flex gap-2">
              <Select className="w-1/2" value={f.repeat} onChange={(e) => up({ repeat: e.target.value as Form['repeat'] })}>
                <option value="once">{L('Once', 'یک بار')}</option>
                <option value="hours">{L('Every … hours', 'هر چند ساعت')}</option>
              </Select>
              {f.repeat === 'hours' && <Input dir="ltr" inputMode="numeric" className="w-1/2" aria-label={L('Hours', 'ساعت')} value={f.hours} onChange={(e) => up({ hours: e.target.value })} />}
            </div>
          </Field>
          <Field label={L('How many people (optional)', 'چند نفر (اختیاری)')} hint={L('Empty = everyone', 'خالی = همه')}><Input dir="ltr" inputMode="numeric" value={f.maxPeople} onChange={(e) => up({ maxPeople: e.target.value })} /></Field>
        </div>

        <Field label={L('How it is checked', 'روش تأیید')}>
          <Select value={f.verify} onChange={(e) => up({ verify: e.target.value as Form['verify'] })}>
            <option value="click">{L('Automatic: the user opens the link and presses Check', 'خودکار: کاربر لینک را باز می‌کند و «بررسی» را می‌زند')}</option>
            <option value="manual">{L('By you: the user writes a username or link, and you accept it', 'دستی: کاربر نام کاربری یا لینک می‌نویسد و شما تأیید می‌کنید')}</option>
          </Select>
        </Field>
        {f.verify === 'click' && f.url && <p className="text-xs leading-6 text-slate-400">{L('Automatic only knows that the link was opened, not that the user really followed or shared. For a large reward, check it yourself.', 'روش خودکار فقط می‌داند لینک باز شده، نه این که کاربر واقعاً دنبال یا نشر کرده است. برای جایزهٔ بزرگ، روش دستی را انتخاب کنید.')}</p>}
        {f.reward === 'token' && (
          <Notice>
            {L('The reward is transferred from your own exchange balance, and you confirm it once with your PIN.', 'جایزه از موجودی صرافی خود شما ترانسفر می‌شود و یک بار با پین تأیید می‌کنید.')}{' '}
            {total !== null
              ? <>{L('At most in total: ', 'حداکثر در کل: ')}<Num>{total.toLocaleString('en-US', { maximumFractionDigits: 9 })} {f.asset}</Num></>
              : L('It goes on until you turn the task off or that balance is empty.', 'تا وقتی تسک را خاموش کنید یا موجودی آن توکن تمام شود، ادامه دارد.')}
          </Notice>
        )}
        {error && <ErrorText>{error}</ErrorText>}
        <Btn type="submit" className="w-full" busy={busy}>{L('Save', 'ذخیره')}</Btn>
      </form>
    </Modal>
  );
}
