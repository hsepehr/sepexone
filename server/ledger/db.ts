import pg from 'pg';

/**
 * PostgreSQL pool for the ledger.
 *
 * DATABASE_URL examples
 *   local:      postgresql://postgres:pass@127.0.0.1:5432/sepex
 *   Cloud Run → Cloud SQL (unix socket):
 *               postgresql://sepex_app:PASS@/sepex?host=/cloudsql/PROJECT:REGION:INSTANCE
 */
let pool: pg.Pool | null = null;

export function isLedgerConfigured(): boolean {
  return Boolean((process.env.DATABASE_URL || '').trim());
}

export function getPool(): pg.Pool {
  if (pool) return pool;
  const connectionString = (process.env.DATABASE_URL || '').trim();
  if (!connectionString) throw new Error('DATABASE_URL is not configured');
  pool = new pg.Pool({
    connectionString,
    max: Number(process.env.DATABASE_POOL_MAX || 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    application_name: 'sepex-one',
  });
  pool.on('error', (err) => console.error('[ledger] idle client error', err));
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    const p = pool;
    pool = null;
    await p.end();
  }
}
