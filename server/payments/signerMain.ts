// Withdrawal signer: its own Cloud Run service, the only process with the hot-wallet key.
// It does not receive calls from the website: once per slot (SIGNER_INTERVAL_MS, default 30 minutes, on
// wall-clock boundaries such as :00 and :30) it scans the deposit address (DEPOSIT_TON_ADDRESS), promotes
// withdrawals whose security delay passed, pays `approved` withdrawals and writes a heartbeat the admin
// panel reads. Between slots it does not touch the database, so Neon can suspend.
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
import { scanDeposits } from './deposits.ts';
import { Address } from '@ton/core';
import { backgroundIntervalMs, sleepUntilNextSlot } from '../schedule.ts';
import { startMarketMaker } from '../spot/marketMaker.ts';

const VERSION = (process.env.SIGNER_VERSION || 'dev').slice(0, 40);
const startedAt = new Date().toISOString();

// POST /wake (from the website, after a withdrawal is approved) runs the next pass now instead of at the
// next slot. Cloud Run only lets callers with roles/run.invoker through (--no-allow-unauthenticated), and a
// wake can only make the signer look sooner, never change what it pays.
let wakeRequested = false;
// Answer Cloud Run's health checks right away, before anything that can fail or take time,
// so a configuration problem shows up in the admin panel instead of a crash loop.
if (process.env.PORT) {
  http
    .createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/wake') wakeRequested = true;
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok');
    })
    .listen(Number(process.env.PORT));
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const interval = backgroundIntervalMs();
const beat = (pool: ReturnType<typeof getPool>, hb: Omit<SignerHeartbeat, 'at' | 'version' | 'startedAt' | 'intervalMs'>) =>
  writeHeartbeat(pool, { ...hb, at: new Date().toISOString(), version: VERSION, startedAt, intervalMs: interval }).catch((err) =>
    console.error('[signer] could not write heartbeat', errText(err)),
  );

let stopping = false;
process.on('SIGTERM', () => (stopping = true));

// ---- startup: retried until it works (every 10 minutes at most), never exits on a config error ----
const pool = getPool(); // throws only when DATABASE_URL is missing: then nothing can be reported anyway
// Spot market-maker bot: its own loop, independent of the hot wallet (it touches no on-chain funds).
// It waits quietly until migration 006 is applied; admins switch it on per market in the admin panel.
const marketMaker =
  (process.env.MARKET_MAKER || 'on').toLowerCase() === 'off' ? null : startMarketMaker(pool, { version: VERSION, idleMs: interval });
let hot: HotWallet | null = null;
while (!stopping && !hot) {
  try {
    await runMigrations(pool);
    hot = await loadHotWallet(process.env.HOT_WALLET_MNEMONIC || '', process.env.HOT_WALLET_ADDRESS || undefined);
  } catch (err) {
    console.error('[signer] startup failed, retrying at the next slot:', errText(err));
    await beat(pool, { address: process.env.HOT_WALLET_ADDRESS || '', result: 'startup_error', error: errText(err) });
    await sleepUntilNextSlot(Math.min(interval, 10 * 60_000), () => stopping);
  }
}
delete process.env.HOT_WALLET_MNEMONIC; // keep the secret out of the environment of anything we spawn

const client = new TonClient({ apiKey: process.env.TONCENTER_API_KEY || undefined });
const depositText = (process.env.DEPOSIT_TON_ADDRESS || '').trim();
let depositAddress: Address | null = null;
try {
  depositAddress = depositText ? Address.parse(depositText) : null;
} catch (err) {
  console.error('[signer] DEPOSIT_TON_ADDRESS is not a TON address; deposits are not scanned here:', errText(err));
}
if (!depositAddress) console.warn('[signer] no DEPOSIT_TON_ADDRESS: deposits are only scanned by /api/cron/payments-tick');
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
  // Deposits first and on their own: a TON API hiccup must not hold up payouts (and the other way round).
  if (depositAddress) {
    try {
      const scan = await scanDeposits(pool, client, depositAddress);
      if (Object.keys(scan.outcomes).length) console.log(`[signer] deposits ${JSON.stringify(scan.outcomes)}`);
    } catch (err) {
      console.error('[signer] deposit scan failed:', errText(err));
    }
  }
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
  // A payout in flight is followed up every 20 s until the network confirms it; otherwise sleep to the next slot.
  const inFlight = ['signed', 'waiting', 'waiting_index', 'resigned'].includes(lastResult);
  if (!wakeRequested) await sleepUntilNextSlot(inFlight ? 20_000 : interval, () => stopping || wakeRequested);
  if (wakeRequested) console.log('[signer] woken by the website');
  wakeRequested = false;
}
await marketMaker?.stop();
await pool.end();
process.exit(0);
