import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Send } from 'lucide-react';
import { authedGet, authedPost } from '../firebase';

interface SentMessage {
  id: string;
  audience: 'one' | 'all';
  uid: string | null;
  accountNo: string | null;
  title: string;
  body: string;
  inApp: boolean;
  telegram: boolean;
  createdAt: string;
  withdrawn: boolean;
  seen: number;
  targets: { total: number; waiting: number; sent: number; unreachable: number; failed: number };
}
interface Audience {
  uid: string | null;
  name: string;
  telegram: number;
}

const TITLE_MAX = 100;
const BODY_MAX = 3000;
const input = 'w-full px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs text-white';
const button = 'px-3 py-2 rounded-lg text-xs text-white cursor-pointer disabled:opacity-50 disabled:cursor-default';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Admin: write to one user or to everyone, in the app and through Telegram; and who answers support in Telegram. */
export function AdminMessagesPanel({ fa }: { fa: boolean }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [audience, setAudience] = useState<'one' | 'all'>('one');
  const [who, setWho] = useState('');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [inApp, setInApp] = useState(true);
  const [telegram, setTelegram] = useState(true);
  /** Set after "Review": what is about to happen, before anything is sent. */
  const [ready, setReady] = useState<(Audience & { requestId: string }) | null>(null);
  const [list, setList] = useState<SentMessage[]>([]);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sendingId, setSendingId] = useState('');
  const [removing, setRemoving] = useState('');
  const [msg, setMsg] = useState('');
  const mounted = useRef(true);

  const failed = L('انجام نشد', 'Failed');
  const put = (m: SentMessage) => setList((all) => (all.some((x) => x.id === m.id) ? all.map((x) => (x.id === m.id ? m : x)) : [m, ...all]));
  const run = async (job: () => Promise<void>) => {
    setBusy(true);
    setMsg('');
    try {
      await job();
    } catch (err) {
      setMsg(err instanceof Error ? err.message : failed);
    } finally {
      setBusy(false);
    }
  };
  const must = <T,>(r: { ok: boolean; data: T & { error?: string } }): T => {
    if (!r.ok) throw new Error(r.data.error || failed);
    return r.data;
  };

  const load = useCallback(async (before?: string) => {
    const r = await authedGet<{ messages: SentMessage[]; more: boolean }>(`/api/admin/messages${before ? `?before=${before}` : ''}`);
    if (!r.ok) throw new Error(r.data.error || 'Failed');
    setList((all) => (before ? [...all, ...r.data.messages.filter((m) => !all.some((x) => x.id === m.id))] : r.data.messages));
    setMore(r.data.more);
  }, []);
  useEffect(() => {
    mounted.current = true;
    load().catch((e: Error) => setMsg(e.message));
    return () => {
      mounted.current = false;
    };
  }, [load]);

  /** Telegram is slow for many people, so the server sends a part at a time while this page is open. */
  const deliver = async (id: string) => {
    setSendingId(id);
    try {
      while (mounted.current) {
        const r = must(await authedPost<{ message: SentMessage | null; waitSeconds: number }>(`/api/admin/messages/${id}/send`, {}));
        if (!mounted.current) return;
        if (r.message) put(r.message);
        if (!r.message?.targets.waiting || r.message.withdrawn) return;
        await wait(Math.max(1, r.waitSeconds) * 1000);
      }
    } catch (err) {
      setMsg(err instanceof Error ? err.message : failed);
    } finally {
      setSendingId('');
    }
  };

  const review = () =>
    run(async () => {
      const user = audience === 'one' ? who.trim() : '';
      if (audience === 'one' && !user) throw new Error(L('کاربر را بنویسید', 'Enter a user'));
      const a = must(await authedGet<Audience>(`/api/admin/messages/audience?user=${encodeURIComponent(user)}`));
      if (telegram && !inApp && !a.telegram) throw new Error(L('تلگرامی برای ارسال پیدا نشد', 'There is no Telegram account to send to'));
      setReady({ ...a, requestId: crypto.randomUUID() });
    });
  const send = () =>
    run(async () => {
      if (!ready) return;
      const { message } = must(
        await authedPost<{ message: SentMessage }>('/api/admin/messages', { audience, user: ready.uid ?? undefined, title, body, inApp, telegram, requestId: ready.requestId }),
      );
      put(message);
      setReady(null);
      setTitle('');
      setBody('');
      setMsg(L('پیام ثبت شد.', 'Message saved.'));
      if (message.targets.waiting) void deliver(message.id);
    });
  const remove = (id: string) =>
    run(async () => {
      put(must(await authedPost<{ message: SentMessage }>(`/api/admin/messages/${id}/withdraw`, {})).message);
      setRemoving('');
    });

  const canReview = title.trim() && body.trim() && (inApp || telegram) && (audience === 'all' || who.trim());
  const ways = [inApp && L('داخل برنامه', 'in the app'), telegram && L(`${ready?.telegram ?? 0} حساب تلگرام`, `${ready?.telegram ?? 0} Telegram accounts`)].filter(Boolean).join(L(' و ', ' and '));

  return (
    <section className="p-5 bg-[#111827] border border-slate-800 rounded-xl space-y-5">
      <h2 className="text-sm font-semibold text-white">{L('پیام به کاربران', 'Messages to users')}</h2>

      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void review();
        }}
      >
        <fieldset disabled={busy || Boolean(ready)} className="space-y-3 disabled:opacity-70">
          <div className="flex flex-wrap gap-4 text-xs text-slate-200">
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="radio" name="message-audience" checked={audience === 'one'} onChange={() => setAudience('one')} />
              {L('یک کاربر', 'One user')}
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="radio" name="message-audience" checked={audience === 'all'} onChange={() => setAudience('all')} />
              {L('همه کاربران', 'All users')}
            </label>
          </div>
          {audience === 'one' && (
            <input
              value={who}
              onChange={(e) => setWho(e.target.value)}
              aria-label={L('کاربر', 'User')}
              placeholder={L('شماره حساب، ایمیل، آیدی تلگرام یا UID', 'Account number, email, Telegram id or UID')}
              className={input}
            />
          )}
          <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={TITLE_MAX} dir="auto" aria-label={L('عنوان', 'Title')} placeholder={L('عنوان', 'Title')} className={input} />
          <textarea value={body} onChange={(e) => setBody(e.target.value)} maxLength={BODY_MAX} rows={5} dir="auto" aria-label={L('متن پیام', 'Message')} placeholder={L('متن پیام', 'Message')} className={`${input} leading-5`} />
          <div className="flex flex-wrap items-center gap-4 text-xs text-slate-200">
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={inApp} onChange={(e) => setInApp(e.target.checked)} />
              {L('اعلان داخل برنامه', 'Notification in the app')}
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={telegram} onChange={(e) => setTelegram(e.target.checked)} />
              {L('تلگرام', 'Telegram')}
            </label>
          </div>
          {!ready && (
            <button type="submit" disabled={!canReview} className={`${button} bg-slate-700 hover:bg-slate-600`}>
              {L('بررسی پیش از ارسال', 'Review before sending')}
            </button>
          )}
        </fieldset>
        {ready && (
          <div role="alert" className="space-y-3 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-xs text-amber-100">
            <p className="leading-5">
              {ready.uid === null ? L('این پیام به همه کاربران می‌رود', 'This message goes to all users') : L('این پیام به این کاربر می‌رود: ', 'This message goes to: ')}
              {ready.uid !== null && <bdi className="font-semibold">{ready.name || ready.uid}</bdi>} ({ways})
            </p>
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={busy} onClick={() => void send()} className={`${button} flex items-center gap-1.5 bg-emerald-600 hover:bg-emerald-500`}>
                <Send className="h-3.5 w-3.5" />
                {ready.uid === null ? L('ارسال به همه', 'Send to everyone') : L('ارسال', 'Send')}
              </button>
              <button type="button" disabled={busy} onClick={() => setReady(null)} className={`${button} bg-slate-700 hover:bg-slate-600`}>
                {L('برگشت', 'Back')}
              </button>
            </div>
          </div>
        )}
      </form>
      {msg && (
        <p role="status" className="text-xs text-slate-300">
          {msg}
        </p>
      )}

      <div className="space-y-2">
        <h3 className="text-xs font-semibold text-slate-300">{L('پیام‌های فرستاده‌شده', 'Sent messages')}</h3>
        {!list.length && <p className="text-xs text-slate-500">{L('هنوز پیامی نیست', 'No messages yet')}</p>}
        {list.map((m) => (
          <article key={m.id} className="space-y-2 rounded-xl border border-slate-800 bg-slate-950/50 p-3 text-xs text-slate-400">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <h4 dir="auto" className="min-w-0 break-words font-semibold text-white">
                {m.title}
              </h4>
              <time dateTime={m.createdAt} className="text-[11px]">
                {new Date(m.createdAt).toLocaleString(fa ? 'fa-IR' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' })}
              </time>
            </div>
            <p dir="auto" className="line-clamp-2 whitespace-pre-wrap break-words">
              {m.body}
            </p>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px]">
              <span>{m.audience === 'all' ? L('همه کاربران', 'All users') : <bdi>{m.accountNo ? `${L('حساب', 'Account')} ${m.accountNo}` : m.uid}</bdi>}</span>
              {m.inApp && <span>{L(`دیده شده: ${m.seen}`, `Seen in the app: ${m.seen}`)}</span>}
              {m.telegram && <span>{L(`تلگرام: ${m.targets.sent} از ${m.targets.total} رسید`, `Telegram: ${m.targets.sent} of ${m.targets.total} delivered`)}</span>}
              {m.targets.unreachable > 0 && <span>{L(`ربات را بسته‌اند یا باز نکرده‌اند: ${m.targets.unreachable}`, `Bot blocked or never opened: ${m.targets.unreachable}`)}</span>}
              {m.targets.failed > 0 && <span className="text-rose-300">{L(`ناموفق: ${m.targets.failed}`, `Failed: ${m.targets.failed}`)}</span>}
              {m.withdrawn && <span className="text-rose-300">{L('حذف شد', 'Removed')}</span>}
            </div>
            {!m.withdrawn && (
              <div className="flex flex-wrap items-center gap-2">
                {sendingId === m.id ? (
                  <span className="text-amber-200">{L(`در حال ارسال؛ ${m.targets.waiting} مانده. این صفحه را باز نگه دارید.`, `Sending, ${m.targets.waiting} left. Keep this page open.`)}</span>
                ) : (
                  m.targets.waiting > 0 && (
                    <button type="button" disabled={Boolean(sendingId)} onClick={() => void deliver(m.id)} className={`${button} bg-amber-700 hover:bg-amber-600`}>
                      {L(`ادامه ارسال (${m.targets.waiting} مانده)`, `Continue sending (${m.targets.waiting} left)`)}
                    </button>
                  )
                )}
                {(m.inApp || m.targets.waiting > 0) &&
                  (removing === m.id ? (
                    <>
                      <button type="button" disabled={busy} onClick={() => void remove(m.id)} className={`${button} bg-rose-700 hover:bg-rose-600`}>
                        {L('بله، حذف شود', 'Yes, remove it')}
                      </button>
                      <button type="button" onClick={() => setRemoving('')} className={`${button} bg-slate-700 hover:bg-slate-600`}>
                        {L('نه', 'No')}
                      </button>
                      <span className="text-[11px]">{L('پیامی که به تلگرام رسیده پاک نمی‌شود.', 'What Telegram delivered stays there.')}</span>
                    </>
                  ) : (
                    <button type="button" onClick={() => setRemoving(m.id)} className="cursor-pointer px-1 py-1 text-[11px] text-slate-400 underline hover:text-white">
                      {m.inApp ? L('حذف از برنامه', 'Remove from the app') : L('توقف ارسال', 'Stop sending')}
                    </button>
                  ))}
              </div>
            )}
          </article>
        ))}
        {more && (
          <button type="button" disabled={busy} onClick={() => void run(() => load(list[list.length - 1].id))} className={`${button} bg-slate-800 hover:bg-slate-700`}>
            {L('پیام‌های قدیمی‌تر', 'Older messages')}
          </button>
        )}
      </div>

      <SupportSettings fa={fa} />
    </section>
  );
}

function SupportSettings({ fa }: { fa: boolean }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [chatId, setChatId] = useState('');
  const [saved, setSaved] = useState<string | null | undefined>(undefined);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    authedGet<{ chatId: string | null }>('/api/admin/support')
      .then((r) => {
        if (!r.ok) return setMsg(r.data.error || 'Failed');
        setSaved(r.data.chatId);
        setChatId(r.data.chatId || '');
      })
      .catch((e: Error) => setMsg(e.message));
  }, []);
  const save = async () => {
    setBusy(true);
    setMsg('');
    try {
      const r = await authedPost<{ chatId: string }>('/api/admin/support', { chatId: chatId.trim() });
      if (r.ok) setSaved(r.data.chatId);
      setMsg(r.ok ? L('ذخیره شد. ربات یک پیام آزمایشی به این آیدی فرستاد.', 'Saved. The bot sent a test message to this ID.') : r.data.error || L('انجام نشد', 'Failed'));
    } catch (err) {
      setMsg(err instanceof Error ? err.message : L('انجام نشد', 'Failed'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="space-y-2 border-t border-slate-800 pt-4"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h3 className="text-xs font-semibold text-slate-300">{L('پشتیبانی در ربات تلگرام', 'Support in the Telegram bot')}</h3>
      <p className="text-[11px] leading-5 text-slate-400">
        {L('هر چه کاربر به ربات بنویسد به این آیدی می‌رسد. برای جواب دادن، در تلگرام روی پیام او Reply بزنید.', 'What users write to the bot arrives at this Telegram ID. To answer, reply to their message in Telegram.')}
      </p>
      {saved === null && <p className="text-[11px] text-amber-300">{L('هنوز آیدی تعیین نشده و پیام‌های پشتیبانی به کسی نمی‌رسد.', 'No ID is set yet, so support messages reach nobody.')}</p>}
      <div className="flex gap-2">
        <input value={chatId} onChange={(e) => setChatId(e.target.value)} inputMode="numeric" dir="ltr" aria-label={L('آیدی عددی تلگرام', 'Numeric Telegram ID')} placeholder={L('آیدی عددی تلگرام', 'Numeric Telegram ID')} className={input} />
        <button type="submit" disabled={busy || !/^\d{5,20}$/.test(chatId.trim()) || (chatId.trim() === saved)} className={`${button} shrink-0 bg-emerald-600 hover:bg-emerald-500`}>
          {L('ذخیره', 'Save')}
        </button>
      </div>
      {msg && <p role="status" className="text-xs text-slate-300">{msg}</p>}
    </form>
  );
}
