// Shared timing for background loops that touch the database (signer, deposit scan, market maker).
// Neon suspends the database only after 5 quiet minutes, and every wake-up is billed for at least those
// 5 minutes. Loops that run on the same wall-clock slots (e.g. :00 and :30) wake it once per slot instead of
// once per loop, so idle work costs as little compute as possible.

/** Milliseconds from `now` until the next wall-clock multiple of `everyMs`. */
export function msUntilNextSlot(everyMs: number, now = Date.now()): number {
  const every = Math.max(1000, Math.floor(everyMs));
  return every - (now % every);
}

/** Sleeps until the next slot, waking early (within 1 s) when `stopped()` turns true. */
export async function sleepUntilNextSlot(everyMs: number, stopped: () => boolean = () => false): Promise<void> {
  const until = Date.now() + msUntilNextSlot(everyMs);
  while (!stopped() && Date.now() < until) {
    await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(0, until - Date.now()))));
  }
}

/** Idle pace of the background loops: SIGNER_INTERVAL_MS, default 30 minutes, never under 10 seconds. */
export function backgroundIntervalMs(): number {
  const n = Number(process.env.SIGNER_INTERVAL_MS || 30 * 60_000);
  return Number.isFinite(n) && n >= 10_000 ? n : 30 * 60_000;
}
