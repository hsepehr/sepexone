// Market-maker bot on its own (normally it runs inside the signer worker, see signerMain.ts).
// Local: npm run worker:mm   (needs DATABASE_URL; applies migrations first)
import 'dotenv/config';
import { getPool } from '../ledger/db.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { startMarketMaker } from './marketMaker.ts';

const pool = getPool();
await runMigrations(pool);
const mm = startMarketMaker(pool, { version: process.env.SIGNER_VERSION || 'standalone' });
const stop = async () => {
  await mm.stop();
  await pool.end();
  process.exit(0);
};
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
