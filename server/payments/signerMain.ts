// Withdrawal signer: its own Cloud Run service, the only process with the hot-wallet key.
// It does not receive calls from the website: it polls the ledger database (DATABASE_URL) every
// few seconds, pays `approved` withdrawals and writes a heartbeat the admin panel reads.
// Build/deploy: Dockerfile.signer, via scripts/hot-wallet-setup.sh in Cloud Shell.
// Local: npm run worker:signer
import 'dotenv/config';
import http from 'node:http';
import { TonClient } from '../chain/tonClient.ts';
import { getPool } from '../ledger/db.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { checkLowBalances, telegramNotifier, writeHeartbeat, type SignerHeartbeat } from './hotWallet.ts';
import { loadHotWallet, signerTick, type HotWallet } from './signer.ts';
import { promoteDelayed } from './withdrawals.ts';
import { startMarketMaker } from '../spot/marketMaker.ts';

const VERSION = (process.env.SIGNER_VERSION || 'dev').slice(0, 40);
const startedAt = new Date().toISOString();

// Answer Cloud Run's health checks right away, before anything that can fail or take time,
// so a configuration problem shows up in the admin panel instead of a crash loop.
if (process.env.PORT) {
  http.createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok')).listen(Number(process.env.PORT));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const beat = (pool: ReturnType<typeof getPool>, hb: Omit<SignerHeartbeat, 'at' | 'version' | 'startedAt'>) =>
  writeHeartbeat(pool, { ...hb, at: new Date().toISOString(), version: VERSION, startedAt }).catch((err) =>
    console.error('[signer] could not write heartbeat', errText(err)),
  );

let stopping = false;
process.on('SIGTERM', () => (stopping = true));

// ---- startup: retried every minute until it works, never exits on a config error ----
const pool = getPool(); // throws only when DATABASE_URL is missing: then nothing can be reported anyway
// Spot market-maker bot: its own loop, independent of the hot wallet (it touches no on-chain funds).
// It waits quietly until migration 006 is applied; admins switch it on per market in the admin panel.
const marketMaker = (process.env.MARKET_MAKER || 'on').toLowerCase() === 'off' ? null : startMarketMaker(pool, { version: VERSION });
let hot: HotWallet | null = null;
while (!stopping && !hot) {
  try {
    await runMigrations(pool);
    hot = await loadHotWallet(process.env.HOT_WALLET_MNEMONIC || '', process.env.HOT_WALLET_ADDRESS || undefined);
  } catch (err) {
    console.error('[signer] startup failed, retrying in 60 s:', errText(err));
    await beat(pool, { address: process.env.HOT_WALLET_ADDRESS || '', result: 'startup_error', error: errText(err) });
    await sleep(60_000);
  }
}
delete process.env.HOT_WALLET_MNEMONIC; // keep the secret out of the environment of anything we spawn

const client = new TonClient({ apiKey: process.env.TONCENTER_API_KEY || undefined });
const interval = Number(process.env.SIGNER_INTERVAL_MS || 10_000);
const notify = telegramNotifier();
const LOW_BALANCE_CHECK_MS = 10 * 60_000;
let lastLowCheck = 0;
let lastResult = '';
let lastErrorLogged = '';
const hotText = hot ? hot.address.toString({ bounceable: false }) : '';
if (hot) {
  console.log(`[signer] version ${VERSION}, hot wallet ${hotText}, every ${interval} ms`);
  await beat(pool, { address: hotText, result: 'started', error: null });
}

while (!stopping && hot) {
  try {
    await promoteDelayed(pool);
    let result = await signerTick({ pool, client, hot, notify });
    // Drain quickly while there is work, but one payout in flight at a time.
    while (!stopping && (result === 'completed' || result === 'failed')) result = await signerTick({ pool, client, hot, notify });
    if (result !== lastResult) console.log(`[signer] ${result}`);
    lastResult = result;
    await beat(pool, { address: hotText, result, error: null });
    lastErrorLogged = '';
    if (Date.now() - lastLowCheck > LOW_BALANCE_CHECK_MS) {
      lastLowCheck = Date.now();
      await checkLowBalances(pool, client, hot.address, notify, Math.floor(Date.now() / 1000));
    }
  } catch (err) {
    const message = errText(err);
    if (message !== lastErrorLogged) console.error('[signer] tick error', err);
    lastErrorLogged = message;
    await beat(pool, { address: hotText, result: 'error', error: message });
  }
  await sleep(interval);
}
await marketMaker?.stop();
await pool.end();
process.exit(0);
