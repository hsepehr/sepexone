// Asks the withdrawal signer to run a pass now instead of at its next 30-minute slot, so a withdrawal that is
// ready to pay goes out within seconds. The signer is a private Cloud Run service: the website calls it with a
// Google ID token from the metadata server, and only service accounts with roles/run.invoker can reach it
// (scripts/hot-wallet-setup.sh grants that to the App Hosting account and writes SIGNER_URL).
// Never throws and never blocks the request: without SIGNER_URL (local dev) it does nothing.

const METADATA = 'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity';
let lastWakeAt = 0;

async function idToken(audience: string): Promise<string> {
  const res = await fetch(`${METADATA}?audience=${encodeURIComponent(audience)}`, {
    headers: { 'Metadata-Flavor': 'Google' },
    signal: AbortSignal.timeout(2000),
  });
  if (!res.ok) throw new Error(`metadata server ${res.status}`);
  return (await res.text()).trim();
}

export function wakeSigner(reason: string): void {
  const url = (process.env.SIGNER_URL || '').trim().replace(/\/+$/, '');
  if (!url) return;
  // A pass drains everything that is ready, so one wake every few seconds is plenty.
  if (Date.now() - lastWakeAt < 5000) return;
  lastWakeAt = Date.now();
  void (async () => {
    try {
      const token = await idToken(url);
      const res = await fetch(`${url}/wake`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) console.warn(`[signer-wake] ${reason}: signer answered ${res.status}`);
    } catch (err) {
      console.warn(`[signer-wake] ${reason}: ${err instanceof Error ? err.message : String(err)}`);
    }
  })();
}
