// Wakes the withdrawal signer. The signer is a private Cloud Run service that sleeps at zero cost: each
// POST /wake runs one pass (deposits, payouts, following a payout in flight) and answers when it is done.
// The website calls it with a Google ID token from the metadata server; only service accounts with
// roles/run.invoker can reach it (scripts/hot-wallet-setup.sh grants that to the App Hosting account and
// writes SIGNER_URL). Without SIGNER_URL (local dev) nothing happens.

const METADATA = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity';
/** A pass follows a payout for up to 2 minutes; the request must stay open that long or the signer loses its CPU. */
const PASS_TIMEOUT_MS = 240_000;
let lastWakeAt = 0;
let inflight: Promise<SignerRun> | null = null;

export interface SignerRun {
  ok: boolean;
  ton?: string;
  bsc?: string | null;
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

export const signerUrl = () => (process.env.SIGNER_URL || '').trim().replace(/\/+$/, '');

/** Runs one signer pass and resolves with its outcome. Calls made while one runs share it. Never throws. */
export function runSigner(reason: string): Promise<SignerRun> {
  const url = signerUrl();
  if (!url) return Promise.resolve({ ok: false, error: 'SIGNER_URL is not set: run scripts/hot-wallet-setup.sh' });
  if (inflight) return inflight;
  lastWakeAt = Date.now();
  inflight = (async (): Promise<SignerRun> => {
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
        console.warn(`[signer-wake] ${reason}: signer answered ${res.status}`);
        return { ok: false, error: body?.error || `signer answered ${res.status}` };
      }
      return body && typeof body === 'object' ? { ...body, ok: body.ok !== false } : { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[signer-wake] ${reason}: ${message}`);
      return { ok: false, error: message };
    }
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}

/** Fire and forget: asks the signer to run a pass now (e.g. right after a withdrawal is approved). */
export function wakeSigner(reason: string): void {
  if (!signerUrl()) return;
  // A pass drains everything that is ready, so one wake every few seconds is plenty.
  if (!inflight && Date.now() - lastWakeAt < 5000) return;
  void runSigner(reason);
}
