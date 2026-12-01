// npm run worker:signer  -- deploy as its own Cloud Run service/job; the only process with the hot-wallet key.
import 'dotenv/config';
import { TonClient } from '../chain/tonClient.ts';
import { getPool } from '../ledger/db.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { loadHotWallet, signerTick } from './signer.ts';
import { promoteDelayed } from './withdrawals.ts';

const mnemonic = process.env.HOT_WALLET_MNEMONIC || '';
const hot = await loadHotWallet(mnemonic, process.env.HOT_WALLET_ADDRESS || undefined);
delete process.env.HOT_WALLET_MNEMONIC; // keep the secret out of the environment of anything we spawn
const pool = getPool();
await runMigrations(pool);
const client = new TonClient({ apiKey: process.env.TONCENTER_API_KEY || undefined });
const interval = Number(process.env.SIGNER_INTERVAL_MS || 10_000);
console.log(`[signer] hot wallet ${hot.address.toString({ bounceable: false })}, every ${interval} ms`);

let stopping = false;
process.on('SIGTERM', () => (stopping = true));
while (!stopping) {
  try {
    await promoteDelayed(pool);
    let result = await signerTick({ pool, client, hot });
    // Drain quickly while there is work, but one payout in flight at a time.
    while (!stopping && (result === 'completed' || result === 'failed')) result = await signerTick({ pool, client, hot });
  } catch (err) {
    console.error('[signer] tick error', err);
  }
  await new Promise((r) => setTimeout(r, interval));
}
await pool.end();
