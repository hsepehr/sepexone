/**
 * Every repeating request in the web app goes through here, so nobody pays for a page no one is looking at:
 * - nothing runs while the tab is hidden, or after IDLE_MS without a touch, key or mouse move;
 * - coming back refreshes at once when the data is older than one interval.
 */
import { useEffect, useRef, useState } from 'react';

export const IDLE_MS = 5 * 60_000;

let lastActive = Date.now();
let listening = false;
const wakers = new Set<() => void>();

function listen() {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  const wake = () => wakers.forEach((w) => w());
  const onInput = () => {
    const wasIdle = Date.now() - lastActive >= 1000;
    lastActive = Date.now();
    if (wasIdle) wake();
  };
  for (const e of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart']) {
    window.addEventListener(e, onInput, { passive: true, capture: true });
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      lastActive = Date.now();
      wake();
    }
  });
}

export interface AutoRefreshOptions {
  /** stop after this long without input; null = keep going while the tab is visible (e.g. an open P2P trade) */
  idleMs?: number | null;
}

/** Repeats `fn` every `everyMs` while the page is visible and in use. The caller does the first load. Returns stop(). */
export function startAutoRefresh(fn: () => unknown, everyMs: number, { idleMs = IDLE_MS }: AutoRefreshOptions = {}): () => void {
  listen();
  let last = Date.now();
  const tick = () => {
    if (document.visibilityState !== 'visible') return;
    if (idleMs !== null && Date.now() - lastActive >= idleMs) return;
    last = Date.now();
    void fn();
  };
  const onWake = () => {
    if (Date.now() - last >= everyMs) tick();
  };
  const id = setInterval(tick, everyMs);
  wakers.add(onWake);
  return () => {
    clearInterval(id);
    wakers.delete(onWake);
  };
}

/** Hook form of startAutoRefresh; always calls the newest `fn`. */
export function useAutoRefresh(fn: () => unknown, everyMs: number, { enabled = true, idleMs = IDLE_MS }: AutoRefreshOptions & { enabled?: boolean } = {}) {
  const live = useRef(fn);
  live.current = fn;
  useEffect(() => {
    if (!enabled) return;
    return startAutoRefresh(() => live.current(), everyMs, { idleMs });
  }, [enabled, everyMs, idleMs]);
}

/** true once the page has gone quiet and automatic refreshing has paused. */
export function useIdle(idleMs = IDLE_MS): boolean {
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    listen();
    const check = () => setIdle(Date.now() - lastActive >= idleMs);
    const id = setInterval(check, 5000);
    wakers.add(check);
    return () => {
      clearInterval(id);
      wakers.delete(check);
    };
  }, [idleMs]);
  return idle;
}

/** Runs `fn` once after `ms`; if the tab is hidden by then, when it is next shown. */
export function runWhenVisible(fn: () => unknown, ms: number) {
  setTimeout(() => {
    if (document.visibilityState === 'visible') return void fn();
    const onShow = () => {
      if (document.visibilityState !== 'visible') return;
      document.removeEventListener('visibilitychange', onShow);
      void fn();
    };
    document.addEventListener('visibilitychange', onShow);
  }, ms);
}
