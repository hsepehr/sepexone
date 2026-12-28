/**
 * P2P order alerts, shared by the P2P app and the exchange header. Kept tiny (no country list) so the
 * exchange bundle does not grow. Cost: one small authorised GET every 20 s (P2P app) or 60 s (exchange).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { auth } from '../firebase';
import { startAutoRefresh } from '../lib/autoRefresh';

export type AlertKind = 'order_new' | 'paid' | 'released' | 'cancelled' | 'appeal' | 'resolved' | 'message';
export interface Alert {
  id: string;
  order: string;
  kind: AlertKind;
  data: Record<string, string>;
  read: boolean;
  createdAt: string;
}
export interface Alerts {
  unread: number;
  byOrder: Record<string, number>;
  items: Alert[];
}

/** Title and body, in English like the same alert on Telegram, whatever the site language is. */
export function alertText(a: Pick<Alert, 'kind' | 'data'>): { title: string; body: string } {
  const d = a.data;
  const crypto = `${d.amount} ${d.asset}`;
  const money = `${d.fiatAmount} ${d.fiat}`;
  switch (a.kind) {
    case 'order_new':
      return d.role === 'seller'
        ? { title: `New order: ${d.from} is buying`, body: `${crypto} for ${money}. Stay online and release once the money is in your account.` }
        : { title: `New order: ${d.from} is selling to you`, body: `${crypto} for ${money}. Pay within ${d.window || 15} minutes, then mark as paid.` };
    case 'paid':
      return { title: `${d.from} marked the order as paid`, body: `${money}${d.method ? ` via ${d.method}` : ''}. Check your own account, then release ${crypto}.` };
    case 'released':
      return { title: 'Crypto received', body: `${crypto} is in your Sepex wallet.` };
    case 'cancelled':
      return { title: 'Order cancelled', body: d.reason === 'timeout' ? 'The payment time ran out. The crypto went back to the seller.' : `${d.from} cancelled the order.` };
    case 'appeal':
      return { title: 'Appeal opened', body: `${d.from} opened an appeal. Add your proof in the chat.` };
    case 'resolved':
      return { title: 'Support decided the order', body: d.decision === 'release' ? 'The crypto was released to the buyer.' : 'The crypto was returned to the seller.' };
    case 'message':
      return { title: `Message from ${d.from}`, body: d.text || (d.image ? '📷 Image' : '') };
  }
}

let audioCtx: AudioContext | null = null;
/** Short two-tone chime made in the browser (no sound file to download). */
export function chime() {
  try {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    audioCtx = audioCtx || new Ctx();
    const ctx = audioCtx;
    void ctx.resume();
    [880, 1320].forEach((f, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      const t = ctx.currentTime + i * 0.16;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
      o.connect(g).connect(ctx.destination);
      o.start(t);
      o.stop(t + 0.32);
    });
  } catch {
    /* sound is optional */
  }
}

export const canNotify = () => typeof window !== 'undefined' && 'Notification' in window;
export const notifyPermission = () => (canNotify() ? Notification.permission : 'denied');
export async function askNotifyPermission() {
  if (!canNotify()) return 'denied';
  return Notification.requestPermission();
}

async function fetchAlerts(): Promise<Alerts | null> {
  const u = auth.currentUser;
  if (!u) return null;
  const res = await fetch('/api/p2p/alerts', { headers: { Authorization: `Bearer ${await u.getIdToken()}` } });
  if (!res.ok) return null;
  return (await res.json()) as Alerts;
}

/**
 * Polls alerts while the tab is visible (a hidden tab makes no requests; Telegram alerts still arrive). New unread alerts (not for the order already on screen) ring a chime, show a system notification
 * when allowed, and are handed to `onNew` for an in-app toast.
 */
export function useAlerts(opts: { enabled: boolean; everyMs: number; idleMs?: number; currentOrder?: string | null; openOrder: (id: string) => void; onNew?: (a: Alert) => void }) {
  const [alerts, setAlerts] = useState<Alerts | null>(null);
  const lastId = useRef<bigint | null>(null);
  const live = useRef(opts);
  live.current = opts;

  const load = useCallback(async () => {
    const a = await fetchAlerts().catch(() => null);
    if (!a) return;
    const o = live.current;
    const top = a.items.reduce((m, x) => (BigInt(x.id) > m ? BigInt(x.id) : m), 0n);
    if (lastId.current !== null) {
      const fresh = a.items.filter((x) => BigInt(x.id) > lastId.current! && !x.read && x.order !== o.currentOrder).reverse();
      if (fresh.length) {
        chime();
        const latest = fresh[fresh.length - 1];
        o.onNew?.(latest);
        if (notifyPermission() === 'granted' && (document.hidden || !o.onNew)) {
          const t = alertText(latest);
          try {
            const n = new Notification(t.title, { body: t.body, tag: `p2p-${latest.order}`, icon: '/favicon.ico' });
            n.onclick = () => {
              window.focus();
              o.openOrder(latest.order);
              n.close();
            };
          } catch {
            /* some mobile browsers only allow notifications from a service worker */
          }
        }
      }
    }
    lastId.current = lastId.current === null || top > lastId.current ? top : lastId.current;
    setAlerts(a);
  }, []);

  useEffect(() => {
    if (!opts.enabled) {
      setAlerts(null);
      lastId.current = null;
      return;
    }
    void load();
    const stop = startAutoRefresh(load, opts.everyMs, { idleMs: opts.idleMs });
    const vis = () => !document.hidden && void load();
    document.addEventListener('visibilitychange', vis);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', vis);
    };
  }, [opts.enabled, opts.everyMs, opts.idleMs, load]);

  const markAllRead = useCallback(async () => {
    const u = auth.currentUser;
    if (!u) return;
    await fetch('/api/p2p/alerts/read', {
      method: 'POST',
      headers: { Authorization: `Bearer ${await u.getIdToken()}`, 'Content-Type': 'application/json' },
      body: '{}',
    }).catch(() => null);
    void load();
  }, [load]);

  return { alerts, reload: load, markAllRead };
}
