/**
 * The admin's switch per account: withdrawals and sends closed or open, with a reason, apart from KYC.
 * Also the 24 hour hold after a lost authenticator was removed or a forgotten PIN was replaced. No other server file is needed here, so
 * everything that moves money out can ask.
 */
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';

type Db = pg.Pool | pg.PoolClient;
export const RESET_HOLD_HOURS = 24;

/** `info` is sent to the website next to the message, so it can explain or ask in the user's language. */
export class SecurityError extends Error {
  status: number;
  info?: Record<string, unknown>;
  constructor(status: number, message: string, info?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.info = info;
  }
}

export interface Controls {
  blocked: boolean;
  reason: string | null;
  /** Only while it is still running. */
  holdUntil: Date | null;
}

export async function loadControls(db: Db, uid: string): Promise<Controls> {
  const r = await db.query<{ blocked: boolean; block_reason: string | null; hold_until: Date | null }>(
    'SELECT blocked, block_reason, CASE WHEN hold_until > now() THEN hold_until END AS hold_until FROM user_security WHERE uid = $1',
    [uid],
  );
  const x = r.rows[0];
  return { blocked: x?.blocked ?? false, reason: x?.blocked ? x.block_reason : null, holdUntil: x?.hold_until ?? null };
}

/** Throws when an admin closed this account's sends, or while the hold runs. */
export async function assertNotBlocked(db: Db, uid: string, make?: (status: number, msg: string) => Error) {
  const c = await loadControls(db, uid);
  if (!c.blocked && !c.holdUntil) return;
  const msg = c.blocked
    ? `Withdrawals and sends are closed for this account. Reason: ${c.reason}`
    : `Withdrawals and sends are closed until ${c.holdUntil!.toISOString().slice(0, 16).replace('T', ' ')} UTC, because the authenticator or PIN of this account was reset.`;
  const err = make ? make(403, msg) : new SecurityError(403, msg);
  throw Object.assign(err, { info: c.blocked ? { need: 'blocked', reason: c.reason } : { need: 'hold', until: c.holdUntil } });
}

export async function addSecurityEvent(db: Db, uid: string, action: string, actor: string, note: string | null = null) {
  await db.query('INSERT INTO user_security_events (uid, action, actor, note) VALUES ($1, $2, $3, $4)', [uid, action, actor, note]);
}

export async function inTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

/** Closes this account's sends for a day. Call recallQueued() once it is committed. */
export async function holdSends(c: pg.PoolClient, uid: string, actor: string): Promise<Date> {
  const r = await c.query<{ hold_until: Date }>(
    `INSERT INTO user_security (uid, hold_until, updated_by) VALUES ($1, now() + make_interval(hours => $2), $3)
     ON CONFLICT (uid) DO UPDATE SET hold_until = EXCLUDED.hold_until, updated_by = $3, updated_at = now() RETURNING hold_until`,
    [uid, RESET_HOLD_HOURS, actor],
  );
  return r.rows[0].hold_until;
}

export function needReason(value: unknown): string {
  const s = String(value ?? '').trim();
  if (s.length < 3 || s.length > 300) throw new SecurityError(400, 'Write a reason (3 to 300 characters)');
  return s;
}

/**
 * Takes this account's queued payouts back to the admin's list. Call it after the block or hold is committed: from then
 * on the database refuses new automatic approvals, and waiting for the locks here catches the ones already under way.
 */
export async function recallQueued(uid: string, actor: string, pool: pg.Pool = getPool()): Promise<number> {
  return inTx(pool, async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`wd:${uid}`]);
    await c.query(`SELECT id FROM withdrawals WHERE uid = $1 AND status IN ('pending_delay', 'approved') ORDER BY id FOR UPDATE`, [uid]);
    const r = await c.query<{ id: string }>(
      `UPDATE withdrawals SET status = 'review', auto_approved_at = NULL WHERE uid = $1 AND status = 'approved' RETURNING id`,
      [uid],
    );
    for (const w of r.rows) {
      await c.query(`INSERT INTO withdrawal_events (withdrawal_id, from_status, to_status, actor, note) VALUES ($1, 'approved', 'review', $2, 'account closed')`, [w.id, actor]);
    }
    return r.rowCount || 0;
  });
}

/** Closes or opens withdrawals and sends of one account. Returns how many queued payouts were taken back. */
export async function setBlocked(uid: string, blocked: boolean, reason: unknown, adminUid: string, pool: pg.Pool = getPool()): Promise<number> {
  const why = needReason(reason);
  await inTx(pool, async (c) => {
    await c.query(
      `INSERT INTO user_security (uid, blocked, block_reason, updated_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (uid) DO UPDATE SET blocked = $2, block_reason = $3, updated_by = $4, updated_at = now(),
         hold_until = CASE WHEN $2 THEN user_security.hold_until END`, // opening by hand ends a running hold too
      [uid, blocked, blocked ? why : null, adminUid],
    );
    await addSecurityEvent(c, uid, blocked ? 'blocked' : 'unblocked', adminUid, why);
  });
  return blocked ? recallQueued(uid, adminUid, pool) : 0;
}

/** A Telegram-only account folded into another one: a block or hold on it goes along. */
export async function moveControls(fromUid: string, toUid: string, pool: pg.Pool = getPool()) {
  const from = await loadControls(pool, fromUid);
  if (!from.blocked && !from.holdUntil) return;
  await inTx(pool, async (c) => {
    await c.query(
      `INSERT INTO user_security (uid, blocked, block_reason, hold_until, updated_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (uid) DO UPDATE SET blocked = user_security.blocked OR $2, block_reason = coalesce(user_security.block_reason, $3),
         hold_until = greatest(user_security.hold_until, $4), updated_by = $5, updated_at = now()`,
      [toUid, from.blocked, from.reason, from.holdUntil, `link:${toUid}`.slice(0, 128)],
    );
    await addSecurityEvent(c, toUid, from.blocked ? 'blocked' : 'hold', 'system', from.reason ?? 'moved from the linked Telegram account');
  });
  await recallQueued(toUid, 'system', pool);
}
