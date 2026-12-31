import crypto from 'node:crypto';
import type { Express, Request, Response } from 'express';
import pg from 'pg';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import { getPool, isLedgerConfigured } from './db.ts';
import { expireGifts } from '../gifts/gifts.ts';
import { getUserBalances, reconcile } from './ledger.ts';
import { runMigrations } from './migrate.ts';
import { spotHealth } from '../spot/engine.ts';

function secretMatches(expected: string, provided: string): boolean {
  if (!expected || !provided) return false;
  const a = crypto.createHash('sha256').update(expected).digest();
  const b = crypto.createHash('sha256').update(provided).digest();
  return crypto.timingSafeEqual(a, b);
}

export async function initLedger(): Promise<void> {
  if (!isLedgerConfigured()) {
    console.warn('[ledger] DATABASE_URL not set: internal ledger routes are disabled.');
    return;
  }
  if ((process.env.RUN_MIGRATIONS || '').toLowerCase() === 'true') {
    // Migrations must never keep the website from starting: Cloud Run kills an instance that does not
    // listen within its startup probe (4 minutes). Wait at most 90 s, then serve anyway and log loudly.
    const TIMEOUT_MS = 90_000;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        migrate(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`still running after ${TIMEOUT_MS / 1000} s`)), TIMEOUT_MS);
        }),
      ]);
    } catch (err) {
      console.error('[ledger] MIGRATIONS DID NOT FINISH; starting the website anyway:', err instanceof Error ? err.message : err);
    } finally {
      clearTimeout(timer);
    }
  }
}

async function migrate(): Promise<void> {
  // Migrate over the direct connection when one is given (the Neon integration names it
  // DATABASE_URL_UNPOOLED). Otherwise use the normal pool.
  const direct = (process.env.DATABASE_URL_UNPOOLED || '').trim();
  if (direct) {
    const migrationPool = new pg.Pool({ connectionString: direct, max: 1, application_name: 'sepex-one-migrate' });
    try {
      await runMigrations(migrationPool);
    } finally {
      await migrationPool.end();
    }
  } else {
    await runMigrations(getPool());
  }
}

export function registerLedgerRoutes(app: Express, deps: SecureRouteDeps): void {
  // The signed-in user's internal balances (smallest units as strings).
  app.get('/api/ledger/balances', async (req: Request, res: Response) => {
    try {
      if (!isLedgerConfigured()) {
        res.status(503).json({ error: 'Ledger is not configured yet' });
        return;
      }
      const user = await requireUser(req, deps);
      // a Leema Gift that is over gives its rest back now, not only at the next hourly tick
      await expireGifts(getPool(), user.uid).catch((e: unknown) => console.error('[gifts] expiry failed', e));
      const rows = await getUserBalances(user.uid);
      res.json({ balances: rows.map((r) => ({ ...r, balance: r.balance.toString() })) });
    } catch (err) {
      const status = (err as { status?: number }).status || 500;
      res.status(status).json({ error: status === 500 ? 'Could not load balances' : (err as Error).message });
    }
  });

  // Daily audit for cron-job.org / Cloud Scheduler: 200 when healthy, 409 when anything is off.
  app.get('/api/cron/ledger-reconcile', async (req: Request, res: Response) => {
    const header = String(req.headers.authorization || '');
    const provided = header.startsWith('Bearer ') ? header.slice(7).trim() : String(req.headers['x-cron-secret'] || '');
    if (!secretMatches((process.env.CRON_SECRET || '').trim(), provided)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    if (!isLedgerConfigured()) {
      res.status(503).json({ error: 'Ledger is not configured yet' });
      return;
    }
    try {
      const [ledger, spot] = await Promise.all([reconcile(), spotHealth()]);
      const report = { ...ledger, ok: ledger.ok && spot.ok, spot };
      if (!report.ok) console.error('[ledger] RECONCILIATION FAILED', JSON.stringify(report));
      res.status(report.ok ? 200 : 409).json(report);
    } catch (err) {
      console.error('[ledger] reconcile error', err);
      res.status(500).json({ error: 'Reconciliation failed to run' });
    }
  });
}
