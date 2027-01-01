// Wakes the withdrawal signer. The signer is a private Cloud Run service that sleeps at zero cost: each
// POST /wake runs one pass (deposits, payouts, following a payout in flight) and answers when it is done.
// The website calls it with a Google ID token from the metadata server; only service accounts with
// roles/run.invoker can reach it (scripts/hot-wallet-setup.sh grants that to the App Hosting account and
// writes SIGNER_URL). The signer also writes its own URL into its heartbeat (SIGNER_SELF_URL); that one wins,
// so a stale SIGNER_URL (e.g. after the signer moved region) cannot break waking. Without either, nothing happens.
import { getPool } from '../ledger/db.ts';
import { readHeartbeat } from './hotWallet.ts';

const METADATA = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity';
/** A pass follows a payout for up to 2 minutes; the request must stay open that long or the signer loses its CPU. */
const PASS_TIMEOUT_MS = 240_000;
let lastWakeAt = 0;
let inflight: Promise<SignerRun> | null = null;

export interface SignerRun {
  ok: boolean;
  ton?: string;
  bsc?: string | null;
  futures?: string | null;
  deposits?: Record<string, number> | null;
  error?: string;
}

async function idToken(audience: string): Promise<string> {
  const res = await fetch(`${METADATA}?audience=${encodeURIComponent(audience)}`, {
    headers: { 'Metadata-Flavor': 'Google' },
    signal: AbortSignal.timeout(2000),
  });
  if (!res.ok) throw new Error(`metadata server ${res.status}`);
  return (await res.text()).trim();
}

const clean = (u: string | undefined | null) => (u || '').trim().replace(/\/+$/, '');
/** Only Cloud Run URLs over https: an ID token is never sent anywhere else. */
export const isSignerUrl = (u: string) => /^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)*\.run\.app$/.test(u);
export const signerUrl = () => clean(process.env.SIGNER_URL);

/** Where to wake the signer: the URL it reported itself, else SIGNER_URL. */
export async function resolveSignerUrl(): Promise<string> {
  try {
    if (process.env.DATABASE_URL) {
      const own = clean((await readHeartbeat(getPool()))?.url);
      if (own && isSignerUrl(own)) return own;
    }
  } catch {
    // fall back to the setting
  }
  return signerUrl();
}

/** Runs one signer pass and resolves with its outcome. Calls made while one runs share it. Never throws. */
export function runSigner(reason: string): Promise<SignerRun> {
  if (inflight) return inflight;
  lastWakeAt = Date.now();
  inflight = (async (): Promise<SignerRun> => {
    const url = await resolveSignerUrl();
    if (!url) return { ok: false, error: 'SIGNER_URL is not set: run scripts/hot-wallet-setup.sh' };
    const host = url.replace(/^https:\/\//, '');
    try {
      const token = await idToken(url);
      const res = await fetch(`${url}/wake`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(PASS_TIMEOUT_MS),
      });
      const text = await res.text();
      let body: SignerRun | null = null;
      try {
        body = JSON.parse(text) as SignerRun;
      } catch {
        // an older signer answers plain "ok"
      }
      if (!res.ok) {
        console.warn(`[signer-wake] ${reason}: ${host} answered ${res.status}`);
        return {
          ok: false,
          error:
            body?.error ||
            (res.status === 404
              ? `signer not found at ${host} (404): the website has an old signer address; run scripts/hot-wallet-setup.sh again, then a new App Hosting rollout`
              : `signer at ${host} answered ${res.status}`),
        };
      }
      return body && typeof body === 'object' ? { ...body, ok: body.ok !== false } : { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[signer-wake] ${reason}: ${host}: ${message}`);
      return { ok: false, error: `${host}: ${message}` };
    }
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

/** Fire and forget: asks the signer to run a pass now (e.g. right after a withdrawal is approved). */
export function wakeSigner(reason: string): void {
  // A pass drains everything that is ready, so one wake every few seconds is plenty.
  if (!inflight && Date.now() - lastWakeAt < 5000) return;
  void runSigner(reason);
}
