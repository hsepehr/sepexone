/** Messages from the Sepex team and security alerts of the account, behind a bell in the header. Shown to signed-in people. */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Bell, BellRing } from 'lucide-react';
import { auth, authedGet, authedPost } from '../firebase';
import { useAutoRefresh } from '../lib/autoRefresh';
import { onMessagesChanged } from '../lib/messagesChanged';
import { alertText } from './security/alertText';
import { dateLocale, textDir, tr } from '../i18n';

interface Message {
  id: string;
  title: string;
  body: string;
  createdAt: string;
  alert?: string | null;
  vars?: string[] | null;
  read: boolean;
}

/** Rare on purpose: every question wakes the exchange database. An urgent message also goes through Telegram. */
const EVERY_MS = 30 * 60_000;

/** Links in a message open; everything else stays plain text. */
function WithLinks({ text }: { text: string }) {
  return (
    <>
      {text.split(/(https:\/\/[^\s<>"]+[^\s<>".,!?؟،)])/g).map((part, i) =>
        i % 2 ? (
          <a key={i} href={part} target="_blank" rel="noopener noreferrer" dir="ltr" className="break-all text-emerald-300 underline">
            {part}
          </a>
        ) : (
          part
        ),
      )}
    </>
  );
}

export function MessagesBell({ className = '' }: { className?: string }) {
  const [uid, setUid] = useState(auth.currentUser?.uid ?? null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => auth.onAuthStateChanged((u) => setUid(u?.uid ?? null)), []);
  const load = useCallback(async () => {
    const asked = auth.currentUser?.uid;
    const r = await authedGet<{ messages: Message[] }>('/api/messages').catch(() => null);
    if (r?.ok && asked === auth.currentUser?.uid) setMessages(r.data.messages);
  }, []);
  useEffect(() => {
    setMessages([]);
    setOpen(false);
    if (uid) void load();
  }, [uid, load]);
  useEffect(() => onMessagesChanged(() => void load()), [load]);
  useAutoRefresh(load, EVERY_MS, { enabled: Boolean(uid) && !open });

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const unread = messages.filter((m) => !m.read).length;
  const toggle = () => {
    if (!open && unread) void authedPost('/api/messages/read', { id: messages[0].id }).catch(() => {});
    setOpen(!open);
  };
  // new messages stay marked while the list is open, and count as read once it closes
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) setMessages((list) => list.map((m) => ({ ...m, read: true })));
    wasOpen.current = open;
  }, [open]);

  return (
    <div ref={box} className={`relative shrink-0 ${className}`}>
      <button
        ref={button}
        type="button"
        onClick={toggle}
        aria-label={tr('پیام‌ها', 'Messages')}
        aria-expanded={open}
        className="relative grid h-9 w-9 cursor-pointer place-items-center rounded-lg border border-slate-800 bg-slate-900 text-slate-300 transition-colors hover:text-white"
      >
        {unread ? <BellRing className="h-[18px] w-[18px] text-amber-300" /> : <Bell className="h-[18px] w-[18px]" />}
        {unread > 0 && (
          <span className="absolute -end-1 -top-1 grid h-4 min-w-4 place-items-center rounded-full bg-rose-500 px-1 text-[10px] font-bold leading-none text-white">{unread > 9 ? '9+' : unread}</span>
        )}
      </button>
      {open && (
        <div
          role="dialog"
          aria-label={tr('پیام‌ها', 'Messages')}
          dir={textDir()}
          className="fixed inset-x-3 top-[4.5rem] z-50 overflow-hidden rounded-2xl border border-slate-800 bg-[#111827] shadow-2xl shadow-black/60 md:absolute md:inset-x-auto md:end-0 md:top-11 md:w-[380px]"
        >
          <h2 className="border-b border-slate-800 px-4 py-3 text-sm font-semibold text-white">{tr('پیام‌های Sepex', 'Messages from Sepex')}</h2>
          <div className="max-h-[60vh] overflow-y-auto">
            {!messages.length && <p className="px-4 py-8 text-center text-sm text-slate-400">{tr('هنوز پیامی نیست', 'No messages yet')}</p>}
            {messages.map((m) => ({ ...m, ...(m.alert && alertText(m.alert, m.vars ?? [])) })).map((m) => (
              <article key={m.id} className={`border-b border-slate-800 px-4 py-3 last:border-b-0 ${m.read ? '' : 'bg-emerald-500/5'}`}>
                <div className="flex items-start gap-2">
                  {!m.read && <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-emerald-400" />}
                  <h3 dir="auto" className="min-w-0 flex-1 break-words text-sm font-semibold text-white">
                    {m.title}
                  </h3>
                </div>
                <p dir="auto" className="mt-1 whitespace-pre-wrap break-words text-xs leading-5 text-slate-300">
                  <WithLinks text={m.body} />
                </p>
                <time dateTime={m.createdAt} className="mt-1.5 block text-[11px] text-slate-500">
                  {new Date(m.createdAt).toLocaleString(dateLocale('fa-IR', 'en-GB'), { dateStyle: 'medium', timeStyle: 'short' })}
                </time>
              </article>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
