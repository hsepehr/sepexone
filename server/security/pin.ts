/**
 * The 6-digit PIN every send needs (see guard.ts).
 *
 *  - A PIN has only a million values, so its hash is made with a server secret that is not in the database.
 *  - Wrong PINs are counted in the database like wrong authenticator codes: 5 in a row close it for 15 minutes, then 30...
 *  - A new PIN in place of a forgotten one closes sends for a day, so whoever got in cannot use it at once.
 */
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { addSecurityEvent, holdSends, inTx, needReason, recallQueued, SecurityError } from './controls.ts';
import { cleanCode, lockMinutes, serverKey, TRIES, usableKey } from './totp.ts';

type Db = pg.Pool | pg.PoolClient;
const scrypt = promisify(crypto.scrypt) as (secret: Buffer, salt: Buffer, length: number) => Promise<Buffer>;

/** A PIN that was right: the hash it matched, so a PIN changed in the meantime no longer counts. */
export type CheckedPin = Buffer;
export interface PinState {
  hash: Buffer;
  lockedUntil: Date | null;
  setAt: Date;
}

export async function loadPin(db: Db, uid: string): Promise<PinState | null> {
  const r = await db.query<{ hash: Buffer; locked_until: Date | null; set_at: Date }>(
    'SELECT hash, CASE WHEN locked_until > now() THEN locked_until END AS locked_until, set_at FROM user_pins WHERE uid = $1',
    [uid],
  );
  const x = r.rows[0];
  return x ? { hash: x.hash, lockedUntil: x.locked_until, setAt: x.set_at } : null;
}

const notReady = () => new SecurityError(503, 'The PIN is not available right now. Please try again later.');

async function hashPin(uid: string, pin: string, salt: Buffer, keyId: number): Promise<Buffer> {
  const key = serverKey(keyId, 'sepex-pin-v1');
  if (!key) throw notReady();
  return scrypt(crypto.createHmac('sha256', key).update(`${uid}:${pin}`).digest(), salt, 32);
}

export const pinLocked = (until: Date) => new SecurityError(429, 'Too many wrong PINs. Please wait and try again.', { need: 'pin_locked', until });

/** Checks a PIN and counts wrong ones, in its own transaction. null when this account has no PIN yet. */
export async function checkPin(uid: string, input: unknown, pool: pg.Pool = getPool()): Promise<CheckedPin | null> {
  const pin = cleanCode(input);
  const out = await inTx(pool, async (c): Promise<CheckedPin | null | SecurityError> => {
    const p = (
      await c.query<{ key_id: number; salt: Buffer; hash: Buffer; failures: number; locked_until: Date | null }>(
        'SELECT key_id, salt, hash, failures, locked_until FROM user_pins WHERE uid = $1 FOR UPDATE',
        [uid],
      )
    ).rows[0];
    if (!p) return null;
    if (p.locked_until && p.locked_until.getTime() > Date.now()) return pinLocked(p.locked_until);
    if (crypto.timingSafeEqual(await hashPin(uid, pin, p.salt, p.key_id), p.hash)) {
      if (p.failures) await c.query('UPDATE user_pins SET failures = 0, locked_until = NULL WHERE uid = $1', [uid]);
      return p.hash;
    }
    const failures = p.failures + 1;
    const minutes = lockMinutes(failures);
    const until = minutes ? new Date(Date.now() + minutes * 60_000) : null;
    await c.query('UPDATE user_pins SET failures = $2, locked_until = $3 WHERE uid = $1', [uid, failures, until]);
    if (until) return pinLocked(until);
    return new SecurityError(428, 'The PIN is not right', { need: 'pin', problem: 'wrong', left: TRIES - (failures % TRIES) });
  });
  if (out instanceof SecurityError) throw out;
  return out;
}

/** Six digits that are not the first guess of everyone: 000000, 123456, 654321. */
export function cleanNewPin(input: unknown): string {
  const pin = cleanCode(input);
  if (!/^\d{6}$/.test(pin)) throw new SecurityError(400, 'The PIN must be 6 digits');
  if (/^(\d)\1{5}$/.test(pin) || '01234567890'.includes(pin) || '09876543210'.includes(pin)) {
    throw new SecurityError(400, 'This PIN is too easy to guess. Choose another one.', { need: 'pin_easy' });
  }
  return pin;
}

async function newHash(uid: string, pin: string) {
  const keyId = usableKey();
  if (!keyId) throw notReady();
  const salt = crypto.randomBytes(16);
  return [uid, keyId, salt, await hashPin(uid, pin, salt, keyId)] as const;
}

/** The first PIN. `confirm` runs in the same transaction: it asks for the authenticator code when one is on. */
export async function createPin(uid: string, input: unknown, confirm: (c: pg.PoolClient) => Promise<void>, pool: pg.Pool = getPool()) {
  const row = await newHash(uid, cleanNewPin(input));
  await inTx(pool, async (c) => {
    const r = await c.query('INSERT INTO user_pins (uid, key_id, salt, hash) VALUES ($1, $2, $3, $4) ON CONFLICT (uid) DO NOTHING', [...row]);
    if (!r.rowCount) throw new SecurityError(409, 'This account already has a PIN');
    await confirm(c);
    await addSecurityEvent(c, uid, 'pin_on', uid);
  });
}

export async function changePin(uid: string, current: unknown, input: unknown, pool: pg.Pool = getPool()) {
  const pin = cleanNewPin(input);
  const old = await checkPin(uid, current, pool);
  if (!old) throw new SecurityError(409, 'This account has no PIN yet');
  const row = await newHash(uid, pin);
  await inTx(pool, async (c) => {
    const r = await c.query('UPDATE user_pins SET key_id = $2, salt = $3, hash = $4, set_at = now() WHERE uid = $1 AND hash = $5', [...row, old]);
    if (!r.rowCount) throw new SecurityError(409, 'The PIN was changed in the meantime. Please try again.');
    await addSecurityEvent(c, uid, 'pin_changed', uid);
  });
}

/** Forgotten PIN: `confirm` must prove the owner in the same transaction. Sends stay closed for a day. */
export async function replacePin(uid: string, input: unknown, confirm: (c: pg.PoolClient) => Promise<void>, pool: pg.Pool = getPool()): Promise<Date> {
  const row = await newHash(uid, cleanNewPin(input));
  const until = await inTx(pool, async (c) => {
    const r = await c.query('UPDATE user_pins SET key_id = $2, salt = $3, hash = $4, set_at = now(), failures = 0, locked_until = NULL WHERE uid = $1', [...row]);
    if (!r.rowCount) throw new SecurityError(409, 'This account has no PIN yet');
    await confirm(c);
    await addSecurityEvent(c, uid, 'pin_reset', uid);
    return holdSends(c, uid, uid);
  });
  await recallQueued(uid, uid, pool);
  return until;
}

/** Forgotten PIN and no authenticator or Telegram: an admin who checked the person removes it. Sends stay closed for a day. */
export async function removePin(uid: string, reason: unknown, adminUid: string, pool: pg.Pool = getPool()): Promise<Date> {
  const why = needReason(reason);
  const until = await inTx(pool, async (c) => {
    const r = await c.query('DELETE FROM user_pins WHERE uid = $1', [uid]);
    if (!r.rowCount) throw new SecurityError(409, 'This account has no PIN');
    await addSecurityEvent(c, uid, 'pin_removed', adminUid, why);
    return holdSends(c, uid, adminUid);
  });
  await recallQueued(uid, adminUid, pool);
  return until;
}
