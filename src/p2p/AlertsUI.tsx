/** Bell with the alert list, the pop-up toast, and the "turn on alerts" prompt for the P2P app. */
import React, { useEffect, useRef, useState } from 'react';
import { Bell, BellRing, X } from 'lucide-react';
import { alertText, askNotifyPermission, canNotify, notifyPermission, type Alert, type Alerts } from './alertsCore';
import { when } from './lib';
import { cx, useL } from './ui';

const tone: Record<Alert['kind'], string> = {
  order_new: 'bg-emerald-400',
  paid: 'bg-sky-400',
  released: 'bg-emerald-400',
  cancelled: 'bg-slate-400',
  appeal: 'bg-rose-400',
  resolved: 'bg-amber-300',
  message: 'bg-violet-400',
};

export function AlertBell({ alerts, onOpen, onReadAll }: { alerts: Alerts | null; onOpen: (order: string) => void; onReadAll: () => void }) {
  const { L, fa } = useL();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const off = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', off);
    return () => document.removeEventListener('mousedown', off);
  }, [open]);
  const n = alerts?.unread || 0;
  return (
    <div className="relative" ref={box}>
      <button
        onClick={() => setOpen(!open)}
        aria-label={L('Alerts', 'هشدارها')}
        className="relative grid h-9 w-9 place-items-center rounded-full border border-[#1c2742] text-slate-300 hover:text-white"
      >
        {n ? <BellRing className="h-[18px] w-[18px] text-amber-300" /> : <Bell className="h-[18px] w-[18px]" />}
        {n > 0 && (
          <span className="absolute -end-1 -top-1 grid h-5 min-w-5 place-items-center rounded-full bg-rose-500 px-1 text-[11px] font-bold text-white">{n > 99 ? '99+' : n}</span>
        )}
      </button>
      {open && (
        <div className="fixed inset-x-3 top-16 z-50 overflow-hidden md:absolute md:inset-x-auto md:end-0 md:top-11 md:w-[380px] rounded-2xl border border-[#1c2742] bg-[#0e1526] shadow-2xl">
          <div className="flex items-center justify-between border-b border-[#1c2742] px-4 py-3">
            <b className="text-sm">{L('Order alerts', 'هشدارهای سفارش')}</b>
            {n > 0 && (
              <button onClick={onReadAll} className="text-xs text-emerald-300 hover:underline">
                {L('Mark all read', 'همه خوانده شد')}
              </button>
            )}
          </div>
          <NotifyPrompt compact />
          <div className="max-h-[60vh] overflow-y-auto">
            {!alerts?.items.length && <div className="px-4 py-8 text-center text-sm text-slate-500">{L('No alerts yet', 'هنوز هشداری نیست')}</div>}
            {alerts?.items.map((a) => {
              const t = alertText(a, fa);
              return (
                <button
                  key={a.id}
                  onClick={() => {
                    setOpen(false);
                    onOpen(a.order);
                  }}
                  className={cx('flex w-full gap-3 border-b border-[#16203a] px-4 py-3 text-start hover:bg-[#121b30]', !a.read && 'bg-[#101a2f]')}
                >
                  <span className={cx('mt-1.5 h-2 w-2 flex-none rounded-full', a.read ? 'bg-slate-700' : tone[a.kind])} />
                  <span className="min-w-0 flex-1">
                    <span className={cx('block text-sm', a.read ? 'text-slate-300' : 'font-bold text-white')}>{t.title}</span>
                    <span className="mt-0.5 block truncate text-xs text-slate-400">{t.body}</span>
                    <span className="mt-1 block text-[11px] text-slate-500">
                      #{a.order} · {when(a.createdAt, fa)}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

/** Asks once for system notifications, so a seller hears about orders while working in another tab. */
export function NotifyPrompt({ compact }: { compact?: boolean }) {
  const { L } = useL();
  const [perm, setPerm] = useState(notifyPermission());
  const [hidden, setHidden] = useState(() => localStorage.getItem('p2p_notify_prompt') === 'off');
  if (!canNotify() || perm !== 'default' || (!compact && hidden)) return null;
  const ask = async () => setPerm(await askNotifyPermission());
  if (compact)
    return (
      <button onClick={ask} className="flex w-full items-center gap-2 border-b border-[#1c2742] bg-amber-400/5 px-4 py-2.5 text-start text-xs text-amber-200">
        <BellRing className="h-4 w-4 flex-none" />
        {L('Turn on desktop alerts for new orders and messages', 'اعلان دسکتاپ برای سفارش و پیام جدید را روشن کنید')}
      </button>
    );
  return (
    <div className="mb-4 flex flex-wrap items-center gap-3 rounded-2xl border border-amber-400/25 bg-amber-400/5 px-4 py-3 text-sm text-amber-100">
      <BellRing className="h-5 w-5 flex-none text-amber-300" />
      <span className="min-w-0 flex-1">
        {L(
          'Turn on alerts so you know the moment someone buys from your ad or sends a message, even in another tab.',
          'اعلان‌ها را روشن کنید تا همان لحظه که کسی از آگهی شما خرید یا پیام فرستاد باخبر شوید، حتی در تب دیگر.',
        )}
      </span>
      <button onClick={ask} className="rounded-xl bg-amber-400 px-4 py-2 text-sm font-bold text-slate-900">
        {L('Turn on alerts', 'روشن کردن اعلان')}
      </button>
      <button
        onClick={() => {
          localStorage.setItem('p2p_notify_prompt', 'off');
          setHidden(true);
        }}
        aria-label={L('Close', 'بستن')}
        className="text-amber-200/60 hover:text-amber-100"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  );
}

/** In-app pop-up for the newest alert. */
export function AlertToast({ alert, onOpen, onClose }: { alert: Alert | null; onOpen: (order: string) => void; onClose: () => void }) {
  const { L, fa } = useL();
  useEffect(() => {
    if (!alert) return;
    const t = window.setTimeout(onClose, 15_000);
    return () => window.clearTimeout(t);
  }, [alert, onClose]);
  if (!alert) return null;
  const t = alertText(alert, fa);
  return (
    <div className="fixed inset-x-3 top-20 z-50 mx-auto max-w-sm md:end-6 md:start-auto md:mx-0">
      <div className="flex gap-3 rounded-2xl border border-emerald-500/30 bg-[#0e1a24] p-4 shadow-2xl shadow-black/50">
        <span className={cx('mt-1.5 h-2.5 w-2.5 flex-none animate-pulse rounded-full', tone[alert.kind])} />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-bold">{t.title}</div>
          <div className="mt-1 text-xs leading-5 text-slate-300">{t.body}</div>
          <button
            onClick={() => {
              onOpen(alert.order);
              onClose();
            }}
            className="mt-2 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white"
          >
            {L('Open order', 'باز کردن سفارش')} #{alert.order}
          </button>
        </div>
        <button onClick={onClose} aria-label={L('Close', 'بستن')} className="h-fit text-slate-500 hover:text-white">
          <X className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
