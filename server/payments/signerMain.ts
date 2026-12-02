// npm run worker:signer  -- deploy as its own Cloud Run service/job; the only process with the hot-wallet key.
// Setup in Cloud Shell: bash scripts/hot-wallet-setup.sh
import 'dotenv/config';
import http from 'node:http';
import { TonClient } from '../chain/tonClient.ts';
import { getPool } from '../ledger/db.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { checkLowBalances, telegramNotifier, writeHeartbeat } from './hotWallet.ts';
import { loadHotWallet, signerTick } from './signer.ts';
import { promoteDelayed } from './withdrawals.ts';

const mnemonic = process.env.HOT_WALLET_MNEMONIC || '';
const hot = await loadHotWallet(mnemonic, process.env.HOT_WALLET_ADDRESS || undefined);
delete process.env.HOT_WALLET_MNEMONIC; // keep the secret out of the environment of anything we spawn
const pool = getPool();
await runMigrations(pool);
const client = new TonClient({ apiKey: process.env.TONCENTER_API_KEY || undefined });
const interval = Number(process.env.SIGNER_INTERVAL_MS || 10_000);
const notify = telegramNotifier();
const LOW_BALANCE_CHECK_MS = 10 * 60_000;
let lastLowCheck = 0;
let lastResult = '';
console.log(`[signer] hot wallet ${hot.address.toString({ bounceable: false })}, every ${interval} ms`);

// Cloud Run services must answer on $PORT. Health only: no data, no routes.
if (process.env.PORT) {
  http.createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok')).listen(Number(process.env.PORT));
}

const hotText = hot.address.toString({ bounceable: false });
let stopping = false;
let lastErrorLogged = '';
process.on('SIGTERM', () => (stopping = true));
while (!stopping) {
  try {
    await promoteDelayed(pool);
    let result = await signerTick({ pool, client, hot, notify });
    // Drain quickly while there is work, but one payout in flight at a time.
    while (!stopping && (result === 'completed' || result === 'failed')) result = await signerTick({ pool, client, hot, notify });
    if (result === 'paused' && lastResult !== 'paused') console.log('[signer] paused by admin: no new payouts');
    lastResult = result;
    await writeHeartbeat(pool, { at: new Date().toISOString(), address: hotText, result, error: null }).catch(() => {});
    lastErrorLogged = '';
    if (Date.now() - lastLowCheck > LOW_BALANCE_CHECK_MS) {
      lastLowCheck = Date.now();
      await checkLowBalances(pool, client, hot.address, notify, Math.floor(Date.now() / 1000));
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message !== lastErrorLogged) console.error('[signer] tick error', err);
    lastErrorLogged = message;
    await writeHeartbeat(pool, { at: new Date().toISOString(), address: hotText, result: 'error', error: message }).catch(() => {});
  }
  await new Promise((r) => setTimeout(r, interval));
}
await pool.end();
process.exit(0);
