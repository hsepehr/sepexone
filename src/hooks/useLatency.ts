import { useEffect, useState } from 'react';
import { startAutoRefresh } from '../lib/autoRefresh';

const EVERY_MS = 15_000;
const TIMEOUT_MS = 8000;

async function ping(url: string): Promise<number | null> {
  const start = performance.now();
  try {
    const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(TIMEOUT_MS) });
    return r.ok ? Math.round(performance.now() - start) : null;
  } catch {
    return null;
  }
}

/** Round trip to `url` in milliseconds: undefined before the first answer, null when it can't be reached. */
export function useLatency(url: string): number | null | undefined {
  const [ms, setMs] = useState<number | null>();
  useEffect(() => {
    let gone = false;
    setMs(undefined);
    const measure = async () => {
      const t = await ping(url);
      if (!gone) setMs(t);
    };
    // the first request also opens the connection, so it is not counted
    void ping(url).then(measure);
    const stop = startAutoRefresh(measure, EVERY_MS);
    window.addEventListener('online', measure);
    window.addEventListener('offline', measure);
    return () => {
      gone = true;
      stop();
      window.removeEventListener('online', measure);
      window.removeEventListener('offline', measure);
    };
  }, [url]);
  return ms;
}
