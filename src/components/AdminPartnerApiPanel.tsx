import React, { useCallback, useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { authedGet, authedPost } from '../firebase';
import { useConsole, usePager } from './admin/ui';

interface Project {
  id: string;
  name: string;
  accountNo: string | null;
  enabled: boolean;
  readHoldings: boolean;
  senderEnabled: boolean;
  keyHint: string | null;
  webhookUrl: string | null;
  transfers: number;
  transfersWaiting: number;
  lastTransferAt: string | null;
  webhooksWaiting: number;
  webhooksFailed: number;
  webhookError: string | null;
  returns: number;
  returnLimits: { asset: string; dailyLimit: string }[];
}
interface ReturnUser {
  account: string;
  name: string | null;
}
interface NewKey {
  id: string;
  apiKey: string;
  webhookSecret: string;
}

const input = 'w-full rounded-md border border-slate-700 bg-slate-900 px-2 py-1.5 text-xs text-white outline-none focus:border-sky-500';
const btn = 'rounded-md px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50 cursor-pointer';

/** Admin: the only users who see "transfer to <project>" in their wallet. */
function ReturnUsers({ projectId, L }: { projectId: string; L: (f: string, e: string) => string }) {
  const [list, setList] = useState<{ allowed: ReturnUser[]; candidates: ReturnUser[] } | null>(null);
  const [account, setAccount] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void authedGet<{ allowed: ReturnUser[]; candidates: ReturnUser[] }>(`/api/admin/partners/return-users?id=${encodeURIComponent(projectId)}`)
      .then((r) => {
        if (!r.ok) return setError(r.data.error || 'Failed');
        setList(r.data);
      })
      .catch((e: Error) => setError(e.message));
  }, [projectId]);

  const set = async (no: string, allowed: boolean) => {
    setBusy(true);
    setError('');
    try {
      const r = await authedPost<{ allowed: ReturnUser[]; candidates: ReturnUser[] }>('/api/admin/partners/return-users', { id: projectId, account: no.trim(), allowed });
      if (!r.ok) throw new Error(r.data.error || 'Failed');
      setList(r.data);
      if (allowed) setAccount('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const allowed = usePager(list?.allowed ?? [], 12);
  const candidates = usePager(list?.candidates ?? [], 12);
  const chips = ({ rows, pager }: { rows: ReturnUser[]; pager: React.ReactNode }, allow: boolean) => (
    <div>
    <div className="flex flex-wrap gap-1.5">
      {rows.map((u) => (
        <span key={u.account} className="inline-flex items-center gap-2 rounded-full border border-slate-700 bg-slate-900 ps-3 pe-1 py-1 text-slate-200">
          <bdi className="font-mono-num">{u.account}{u.name ? ` · ${u.name}` : ''}</bdi>
          <button type="button" disabled={busy} onClick={() => set(u.account, allow)} className={`rounded-full px-2 py-0.5 text-white disabled:opacity-50 cursor-pointer ${allow ? 'bg-emerald-700 hover:bg-emerald-600' : 'bg-rose-700 hover:bg-rose-600'}`}>
            {allow ? L('اجازه', 'Allow') : L('لغو', 'Remove')}
          </button>
        </span>
      ))}
    </div>
    {pager}
    </div>
  );

  return (
    <div className="space-y-2">
      <p className="text-slate-400">
        {L('کاربران مجاز برای برگشت (بقیهٔ کاربران Sepex این گزینه را اصلاً نمی‌بینند):', 'Users allowed to return (all other Sepex users never see this option):')}{' '}
        <span className="text-slate-200">{list ? list.allowed.length : '…'}</span>
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <input className={`${input} !w-52`} dir="ltr" inputMode="numeric" maxLength={8} placeholder={L('شماره حساب Sepex کاربر', "User's Sepex account no.")} aria-label={L('شماره حساب Sepex کاربر', "User's Sepex account no.")} value={account} onChange={(e) => setAccount(e.target.value.replace(/\D/g, ''))} />
        <button type="button" disabled={busy || account.length !== 8} onClick={() => set(account, true)} className={`${btn} bg-emerald-700 hover:bg-emerald-600`}>
          {L('اجازه دادن', 'Allow')}
        </button>
      </div>
      {error && <p className="text-rose-300">{error}</p>}
      {list && list.allowed.length > 0 && chips(allowed, false)}
      {list && list.candidates.length > 0 && (
        <>
          <p className="text-slate-400">{L('از این پروژه توکن گرفته‌اند و هنوز اجازه ندارند:', 'Received tokens from this project, not allowed yet:')}</p>
          {chips(candidates, true)}
        </>
      )}
    </div>
  );
}

/** Admin: projects whose own server may send to Sepex accounts through the API (docs/PARTNER_API.md). */
export function AdminPartnerApiPanel({ fa }: { fa: boolean }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [projects, setProjects] = useState<Project[]>([]);
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [form, setForm] = useState({ name: '', account: '', asset: 'PAISA', dailyLimit: '', webhookUrl: '' });
  const [back, setBack] = useState<Record<string, { asset: string; dailyLimit: string }>>({});
  const [newKey, setNewKey] = useState<NewKey | null>(null);
  const [confirmKey, setConfirmKey] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  /** the one project whose settings are open; the others stay one line */
  const [open, setOpen] = useState('');
  const nav = useConsole();
  const { rows: shown, pager } = usePager(projects, 10);

  const load = useCallback(async () => {
    const r = await authedGet<{ projects: Project[] }>('/api/admin/partners').catch(() => null);
    if (r?.ok) setProjects(r.data.projects);
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const run = async (work: () => Promise<string>) => {
    setBusy(true);
    setMsg('');
    try {
      const done = await work();
      await load();
      setMsg(done);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const post = async <T,>(url: string, body: unknown): Promise<T> => {
    const r = await authedPost<T>(url, body);
    if (!r.ok) throw new Error(r.data.error || 'Failed');
    return r.data;
  };
  const save = (body: Record<string, unknown>) =>
    run(async () => {
      await post('/api/admin/partners/update', body);
      return L('ذخیره شد.', 'Saved.');
    });

  const create = () =>
    run(async () => {
      setNewKey(await post<NewKey>('/api/admin/partners', form));
      setForm({ name: '', account: '', asset: 'PAISA', dailyLimit: '', webhookUrl: '' });
      return L('پروژه ساخته شد و هنوز خاموش است.', 'Project created. It is still off.');
    });

  const createKey = (p: Project) => {
    // A second click confirms, because the project's current key stops working at once.
    if (p.keyHint && confirmKey !== p.id) {
      setConfirmKey(p.id);
      return;
    }
    setConfirmKey('');
    void run(async () => {
      const k = await post<Omit<NewKey, 'id'>>('/api/admin/partners/key', { id: p.id });
      setNewKey({ id: p.id, apiKey: k.apiKey, webhookSecret: k.webhookSecret });
      return L('کلید ساخته شد.', 'Key created.');
    });
  };

  return (
    <section className="rounded-xl border border-slate-800 bg-[#111827] p-4 space-y-4">
      <div>
        <h3 className="text-sm font-semibold text-white">{L('API پروژه‌ها (انتقال به Sepex)', 'Project API (transfer to Sepex)')}</h3>
        <p className="text-xs text-slate-400 mt-0.5">
          {L(
            'سرور پروژه، برداشت تأییدشده را از موجودی حساب پروژه به حساب Sepex کاربر می‌فرستد؛ تا سقف روزانه‌ای که اینجا تعیین می‌کنید.',
            "A project's server sends approved withdrawals from the project account's balance to users' Sepex accounts, up to the daily limit you set here.",
          )}
        </p>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 items-end">
        <label>
          <span className="block mb-1 text-[11px] text-slate-400">{L('نام پروژه', 'Project name')}</span>
          <input className={input} maxLength={40} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
        </label>
        <label>
          <span className="block mb-1 text-[11px] text-slate-400">{L('شماره حساب Sepex پروژه', 'Project Sepex account no.')}</span>
          <input className={input} dir="ltr" value={form.account} onChange={(e) => setForm({ ...form, account: e.target.value })} />
        </label>
        <label>
          <span className="block mb-1 text-[11px] text-slate-400">{L('توکن', 'Token')}</span>
          <input className={input} dir="ltr" value={form.asset} onChange={(e) => setForm({ ...form, asset: e.target.value.toUpperCase() })} />
        </label>
        <label>
          <span className="block mb-1 text-[11px] text-slate-400">{L('سقف روزانه', 'Daily limit')}</span>
          <input className={input} dir="ltr" inputMode="decimal" value={form.dailyLimit} onChange={(e) => setForm({ ...form, dailyLimit: e.target.value })} />
        </label>
        <label>
          <span className="block mb-1 text-[11px] text-slate-400">{L('وب‌هوک (اختیاری)', 'Webhook (optional)')}</span>
          <input className={input} dir="ltr" placeholder="https://" value={form.webhookUrl} onChange={(e) => setForm({ ...form, webhookUrl: e.target.value })} />
        </label>
      </div>
      <button type="button" disabled={busy || !form.name || !form.account || !form.asset || !form.dailyLimit} onClick={create} className={`${btn} bg-emerald-600 hover:bg-emerald-500`}>
        {L('ساخت پروژه و کلید', 'Create project and key')}
      </button>

      {msg && <div className="rounded-md border border-slate-700 bg-slate-900 p-2 text-xs text-slate-200">{msg}</div>}

      {newKey && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs space-y-2">
          <p className="text-amber-200">
            {L(
              `کلیدهای ${newKey.id}. فقط همین یک بار نشان داده می‌شود؛ در تنظیمات سرور پروژه بگذارید و برای کسی نفرستید.`,
              `Keys for ${newKey.id}. Shown only this once: put them in the project's server settings and send them to nobody.`,
            )}
          </p>
          {[
            ['SEPEX_API_KEY', newKey.apiKey],
            ['SEPEX_WEBHOOK_SECRET', newKey.webhookSecret],
          ].map(([name, value]) => (
            <div key={name} dir="ltr">
              <span className="text-slate-400">{name}</span>
              <input readOnly className={`${input} font-mono-num mt-1`} value={value} onFocus={(e) => e.target.select()} />
            </div>
          ))}
          <button type="button" onClick={() => setNewKey(null)} className={`${btn} bg-slate-700 hover:bg-slate-600`}>
            {L('ذخیره کردم، ببند', 'I saved them, close')}
          </button>
        </div>
      )}

      {shown.map((p) => (
        <div key={p.id} className="rounded-lg border border-slate-800 bg-slate-900/40 p-3 text-xs space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" aria-expanded={open === p.id} onClick={() => setOpen(open === p.id ? '' : p.id)} className="flex items-center gap-1.5 font-semibold text-white cursor-pointer">
              <ChevronDown className={`h-4 w-4 text-slate-400 transition-transform ${open === p.id ? 'rotate-180' : ''}`} />
              {p.name}
            </button>
            <span className="font-mono-num text-slate-400" dir="ltr">{p.id}{p.accountNo ? ` · #${p.accountNo}` : ''}</span>
            <span className={`rounded-full px-2 py-0.5 ${p.enabled ? 'bg-emerald-500/15 text-emerald-300' : 'bg-slate-800 text-slate-300'}`}>{p.enabled ? L('روشن', 'On') : L('خاموش', 'Off')}</span>
            {!p.senderEnabled && <span className="rounded-full bg-rose-500/15 px-2 py-0.5 text-rose-300">{L('ارسال‌کننده متوقف است', 'Sender is paused')}</span>}
            <button
              type="button"
              disabled={busy || (!p.enabled && !p.keyHint)}
              onClick={() => save({ id: p.id, enabled: !p.enabled })}
              className={`ms-auto ${btn} ${p.enabled ? 'bg-rose-700 hover:bg-rose-600' : 'bg-emerald-700 hover:bg-emerald-600'}`}
            >
              {p.enabled ? L('خاموش کردن', 'Turn off') : L('روشن کردن', 'Turn on')}
            </button>
          </div>
          <div className="text-slate-400">
            <button type="button" onClick={() => nav?.openTransactions({ kind: 'project', project: p.id })} className="text-sky-300 cursor-pointer">{p.transfers} {L('انتقال', 'transfers')}</button> · {L('کلید', 'key')}: <span className="font-mono-num" dir="ltr">{p.keyHint ? `…${p.keyHint}` : L('ساخته نشده', 'none yet')}</span>
            {p.transfersWaiting > 0 && <> · {p.transfersWaiting} {L('در انتظار باز کردن Sepex', 'waiting for the user to open Sepex')}</>}
            {p.webhooksWaiting > 0 && <> · {p.webhooksWaiting} {L('وب‌هوک در انتظار', 'webhooks waiting')}</>}
            {p.webhooksFailed > 0 && <span className="text-rose-300"> · {p.webhooksFailed} {L('وب‌هوک ناموفق', 'webhooks failed')}</span>}
            {p.webhookError && <span className="text-rose-300" dir="ltr"> ({p.webhookError})</span>}
            {p.returns > 0 && <> · <button type="button" onClick={() => nav?.openTransactions({ kind: 'return', project: p.id })} className="text-sky-300 cursor-pointer">{p.returns} {L('برگشت', 'returns')}</button></>}
          </div>
          {open === p.id && (
          <>
          <div className="flex flex-wrap items-center gap-2">
            <input
              className={`${input} font-mono-num flex-1 min-w-48`}
              dir="ltr"
              aria-label={L('آدرس وب‌هوک', 'Webhook address')}
              placeholder="https://"
              value={urls[p.id] ?? p.webhookUrl ?? ''}
              onChange={(e) => setUrls({ ...urls, [p.id]: e.target.value })}
            />
            <button type="button" disabled={busy || urls[p.id] === undefined || urls[p.id] === (p.webhookUrl ?? '')} onClick={() => save({ id: p.id, webhookUrl: urls[p.id] })} className={`${btn} bg-slate-700 hover:bg-slate-600`}>
              {L('ذخیره وب‌هوک', 'Save webhook')}
            </button>
            <button
              type="button"
              disabled={busy || !p.webhookUrl || !p.keyHint}
              onClick={() =>
                run(async () => {
                  const r = await post<{ delivered: boolean; error: string | null }>('/api/admin/partners/test-webhook', { id: p.id });
                  return r.delivered ? L('وب‌هوک رسید.', 'Webhook delivered.') : `${L('وب‌هوک نرسید', 'Webhook not delivered')}: ${r.error || ''}`;
                })
              }
              className={`${btn} bg-slate-700 hover:bg-slate-600`}
            >
              {L('آزمایش وب‌هوک', 'Test webhook')}
            </button>
            <button type="button" disabled={busy} onClick={() => createKey(p)} className={`${btn} ${confirmKey === p.id ? 'bg-rose-700 hover:bg-rose-600' : 'bg-sky-700 hover:bg-sky-600'}`}>
              {confirmKey === p.id ? L('کلید قبلی از کار می‌افتد؛ مطمئنم', 'The old key stops working; confirm') : p.keyHint ? L('کلید جدید', 'New key') : L('ساخت کلید', 'Create key')}
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2 border-t border-slate-800 pt-2">
            <p className="flex-1 min-w-48 text-slate-400">
              {L(
                'خواندن بیلانس: سرور پروژه می‌تواند بیلانس و استیک کاربران تلگرام خودش را ببیند؛ فقط همان توکنی که سقف روزانه دارد.',
                "Read balances: the project's server can see the balance and stake of its own Telegram users, only for tokens with a daily limit.",
              )}{' '}
              <span className="text-slate-200">{p.readHoldings ? L('روشن', 'On') : L('خاموش', 'Off')}</span>
            </p>
            <button type="button" disabled={busy} onClick={() => save({ id: p.id, readHoldings: !p.readHoldings })} className={`${btn} ${p.readHoldings ? 'bg-rose-700 hover:bg-rose-600' : 'bg-emerald-700 hover:bg-emerald-600'}`}>
              {p.readHoldings ? L('خاموش کردن خواندن بیلانس', 'Turn off reading') : L('روشن کردن خواندن بیلانس', 'Turn on reading')}
            </button>
          </div>
          <div className="border-t border-slate-800 pt-2 space-y-2">
            <p className="text-slate-400">
              {L(
                'برگشت: کاربر از Sepex به حساب همان تلگرام خود در این پروژه می‌فرستد. فقط وقتی روشن کنید که سایت پروژه آن را پشتیبانی می‌کند.',
                "Return: users send from Sepex to this project, to the account of their own Telegram. Turn it on only when the project's site supports it.",
              )}{' '}
              <span className="text-slate-200" dir="ltr">
                {p.returnLimits.length ? p.returnLimits.map((l) => `${l.asset} ${l.dailyLimit}/24h`).join(' · ') : L('خاموش', 'Off')}
              </span>
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <input className={`${input} !w-24`} dir="ltr" aria-label={L('توکن برگشت', 'Return token')} value={(back[p.id] ?? { asset: 'PAISA' }).asset} onChange={(e) => setBack({ ...back, [p.id]: { asset: e.target.value.toUpperCase(), dailyLimit: back[p.id]?.dailyLimit ?? '' } })} />
              <input className={`${input} !w-40`} dir="ltr" inputMode="decimal" placeholder={L('سقف روزانه (۰ = خاموش)', 'Daily limit (0 = off)')} aria-label={L('سقف روزانه برگشت', 'Return daily limit')} value={back[p.id]?.dailyLimit ?? ''} onChange={(e) => setBack({ ...back, [p.id]: { asset: back[p.id]?.asset ?? 'PAISA', dailyLimit: e.target.value } })} />
              <button
                type="button"
                disabled={busy || !back[p.id]?.dailyLimit}
                onClick={() =>
                  run(async () => {
                    await post('/api/admin/partners/return-limit', { id: p.id, ...back[p.id] });
                    setBack(({ [p.id]: _saved, ...rest }) => rest);
                    return L('ذخیره شد.', 'Saved.');
                  })
                }
                className={`${btn} bg-slate-700 hover:bg-slate-600`}
              >
                {L('ذخیره سقف برگشت', 'Save return limit')}
              </button>
            </div>
            <ReturnUsers projectId={p.id} L={L} />
          </div>
          </>
          )}
        </div>
      ))}
      {pager}
    </section>
  );
}
