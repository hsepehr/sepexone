import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../db/migrations');

/**
 * Transaction-level lock: released by COMMIT/ROLLBACK on the same connection, so it also works through Neon's
 * pooler (PgBouncer, transaction mode). The old SESSION lock (key 727274001) could stay stuck on a pooled
 * server connection when the unlock went to another one, and then every later migrator waited forever,
 * which kept the website from ever listening. A new key, so a stuck old lock can't block this one.
 */
const MIGRATION_LOCK = 727274011;

/** Applies db/migrations/*.sql in name order, each in its own transaction, exactly once. */
export async function runMigrations(pool: pg.Pool, log: (msg: string) => void = console.log): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  const inLockedTx = async <T>(fn: () => Promise<T>): Promise<T> => {
    await client.query('BEGIN');
    try {
      await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
      const out = await fn();
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    }
  };
  try {
    await inLockedTx(() =>
      client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
        name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`),
    );
    const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    const appliedNames = async () =>
      new Set((await client.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    let done = await appliedNames();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      try {
        const ran = await inLockedTx(async () => {
          // Another instance may have applied it while we waited for the lock.
          const again = await client.query('SELECT 1 FROM schema_migrations WHERE name = $1', [file]);
          if (again.rowCount) return false;
          await client.query(sql);
          await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
          return true;
        });
        if (ran) {
          applied.push(file);
          log(`[ledger] applied migration ${file}`);
        }
      } catch (err) {
        throw new Error(`Migration ${file} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      done = await appliedNames();
    }
    return applied;
  } finally {
    client.release();
  }
}
