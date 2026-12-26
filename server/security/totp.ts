/**
 * Authenticator codes (TOTP, RFC 6238: SHA-1, 30 seconds, 6 digits), as made by Google Authenticator, Authy, 1Password...
 *
 *  - The secret is stored encrypted (AES-256-GCM); the key comes from a server secret and is not in the database.
 *  - A code works once, and only one step (30 s) before or after now.
 *  - Wrong codes are counted in the database: 5 in a row close it for 15 minutes, then 30, 60... up to a day.
 *  - Ten one-time backup codes for a lost phone; only their hashes are stored.
 */
import crypto from 'node:crypto';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { addSecurityEvent, inTx, needReason, recallQueued, RESET_HOLD_HOURS, SecurityError } from './controls.ts';

type Db = pg.Pool | pg.PoolClient;
const STEP_SECONDS = 30;
const TRIES = 5;
const BACKUP_CODES = 10;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/* ------------------------------------------------------------------ */
/* The algorithm                                                       */
/* ------------------------------------------------------------------ */

export function base32(data: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of data) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return bits ? out + B32[(value << (5 - bits)) & 31] : out;
}

export function totpAt(secret: Buffer, step: number, digits = 6): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', secret).update(msg).digest();
  const at = h[h.length - 1] & 15;
  return String((h.readUInt32BE(at) & 0x7fffffff) % 10 ** digits).padStart(digits, '0');
}

export const stepNow = (ms = Date.now()) => Math.floor(ms / 1000 / STEP_SECONDS);

/** The step a code belongs to, or null. Steps up to `after` were used already. */
export function matchStep(secret: Buffer, code: string, after: number, now = stepNow()): number | null {
  let found: number | null = null;
  for (const step of [now - 1, now, now + 1]) {
    const same = crypto.timingSafeEqual(Buffer.from(totpAt(secret, step)), Buffer.from(code));
    if (same && step > after) found = step;
  }
  return found;
}

/* ------------------------------------------------------------------ */
/* Encryption: 1 byte which key, 12 iv, 16 tag, data. Bound to the uid. */
/* ------------------------------------------------------------------ */

/** Either server secret works; each stored secret remembers which one, so adding the other later breaks nothing. */
function keyOf(id: number): Buffer | null {
  const raw = (id === 1 ? process.env.KYC_FILE_KEY : id === 2 ? process.env.TON_PROOF_SECRET : '') || '';
  if (raw.trim().length < 32) return null;
  return Buffer.from(crypto.hkdfSync('sha256', raw.trim(), '', 'sepex-totp-v1', 32));
}
const usableKey = () => [1, 2].find((id) => keyOf(id)) ?? null;
export const isTotpReady = () => usableKey() !== null;
const notReady = () => new SecurityError(503, 'The authenticator is not available right now. Please try again later.');

function seal(uid: string, secret: Buffer): Buffer {
  const id = usableKey();
  if (!id) throw notReady();
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyOf(id)!, iv);
  c.setAAD(Buffer.from(uid));
  const body = Buffer.concat([c.update(secret), c.final()]);
  return Buffer.concat([Buffer.from([id]), iv, c.getAuthTag(), body]);
}

function open(uid: string, blob: Buffer): Buffer {
  const key = keyOf(blob[0]);
  if (!key) throw notReady();
  const d = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(1, 13));
  d.setAAD(Buffer.from(uid));
  d.setAuthTag(blob.subarray(13, 29));
  return Buffer.concat([d.update(blob.subarray(29)), d.final()]);
}

/* ------------------------------------------------------------------ */
/* Checking a code                                                     */
/* ------------------------------------------------------------------ */

interface TotpRow {
  secret: Buffer;
  enabled_at: Date | null;
  last_step: string;
  failures: number;
  locked_until: Date | null;
}

/** When the authenticator of this account was switched on; null = it has none. */
export async function totpEnabledAt(db: Db, uid: string): Promise<Date | null> {
  return (await db.query<{ enabled_at: Date | null }>('SELECT enabled_at FROM user_totp WHERE uid = $1', [uid])).rows[0]?.enabled_at ?? null;
}

/** A code that was right, not used yet. Use it with useCode() in the transaction it is for. */
export type CheckedCode = { step: number } | { backup: Buffer };

/** People type Persian digits, spaces and small letters. */
export const cleanCode = (v: unknown) =>
  String(v ?? '')
    .slice(0, 40)
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\s-]/g, '')
    .toUpperCase();

const backupHash = (secret: Buffer, code: string) => crypto.createHmac('sha256', secret).update(`backup:${code}`).digest();

/**
 * Checks a code and counts wrong ones, in its own transaction so that the count stays when the send itself fails.
 * null when this account has no authenticator. `pending` checks the first code of one that is being set up.
 */
export async function checkCode(uid: string, input: unknown, pool: pg.Pool = getPool(), pending = false): Promise<CheckedCode | null> {
  const code = cleanCode(input);
  const out = await inTx(pool, async (c): Promise<CheckedCode | null | SecurityError> => {
    const t = (await c.query<TotpRow>('SELECT secret, enabled_at, last_step, failures, locked_until FROM user_totp WHERE uid = $1 FOR UPDATE', [uid])).rows[0];
    if (!t || Boolean(t.enabled_at) === pending) return null;
    if (t.locked_until && t.locked_until.getTime() > Date.now()) {
      return new SecurityError(429, 'Too many wrong codes. Please wait and try again.', { need: 'locked', until: t.locked_until });
    }
    const secret = open(uid, t.secret);
    let ok: CheckedCode | null = null;
    if (/^\d{6}$/.test(code)) {
      const step = matchStep(secret, code, Number(t.last_step));
      if (step !== null) ok = { step };
      // the right code a second time is no attack: say so and do not count it
      else if (matchStep(secret, code, 0) !== null) return new SecurityError(428, 'This code was already used. Wait for the next one.', { need: 'code', problem: 'used' });
    } else if (!pending && /^[A-Z2-7]{10}$/.test(code)) {
      const h = backupHash(secret, code);
      if ((await c.query('SELECT 1 FROM user_backup_codes WHERE uid = $1 AND code_hash = $2 AND used_at IS NULL', [uid, h])).rowCount) ok = { backup: h };
    }
    if (ok) {
      if (t.failures) await c.query('UPDATE user_totp SET failures = 0, locked_until = NULL WHERE uid = $1', [uid]);
      return ok;
    }
    const failures = t.failures + 1;
    const minutes = failures % TRIES ? 0 : Math.min(15 * 2 ** (failures / TRIES - 1), 1440);
    const until = minutes ? new Date(Date.now() + minutes * 60_000) : null;
    await c.query('UPDATE user_totp SET failures = $2, locked_until = $3 WHERE uid = $1', [uid, failures, until]);
    if (until) return new SecurityError(429, 'Too many wrong codes. Please wait and try again.', { need: 'locked', until });
    return new SecurityError(428, 'The code is not right', { need: 'code', problem: 'wrong' });
  });
  if (out instanceof SecurityError) throw out;
  return out;
}

/** Marks a checked code as used, inside the transaction it confirms. Two requests with one code: only one gets through. */
export async function useCode(c: pg.PoolClient, uid: string, code: CheckedCode) {
  const r =
    'step' in code
      ? await c.query('UPDATE user_totp SET last_step = $2 WHERE uid = $1 AND last_step < $2', [uid, code.step])
      : await c.query('UPDATE user_backup_codes SET used_at = now() WHERE uid = $1 AND code_hash = $2 AND used_at IS NULL', [uid, code.backup]);
  if (!r.rowCount) throw new SecurityError(428, 'This code was already used. Wait for the next one.', { need: 'code', problem: 'used' });
}

/* ------------------------------------------------------------------ */
/* On, off, backup codes                                               */
/* ------------------------------------------------------------------ */

/** A new secret to scan. Nothing changes for the account until enableTotp() sees a code from it. */
export async function startTotp(uid: string, account: string, pool: pg.Pool = getPool()): Promise<{ secret: string; uri: string }> {
  const secret = crypto.randomBytes(20);
  const r = await pool.query(
    `INSERT INTO user_totp (uid, secret) VALUES ($1, $2)
     ON CONFLICT (uid) DO UPDATE SET secret = $2, last_step = 0, created_at = now() WHERE user_totp.enabled_at IS NULL`,
    [uid, seal(uid, secret)],
  );
  if (!r.rowCount) throw new SecurityError(409, 'The authenticator is already on');
  const s = base32(secret);
  const label = encodeURIComponent(`Sepex One:${account.replace(/:/g, ' ').slice(0, 80)}`);
  return { secret: s, uri: `otpauth://totp/${label}?secret=${s}&issuer=${encodeURIComponent('Sepex One')}&algorithm=SHA1&digits=6&period=30` };
}

async function newBackupCodes(c: pg.PoolClient, uid: string): Promise<string[]> {
  const t = (await c.query<{ secret: Buffer }>('SELECT secret FROM user_totp WHERE uid = $1', [uid])).rows[0];
  const secret = open(uid, t.secret);
  const codes = Array.from({ length: BACKUP_CODES }, () => Array.from({ length: 10 }, () => B32[crypto.randomInt(32)]).join(''));
  await c.query('DELETE FROM user_backup_codes WHERE uid = $1', [uid]);
  for (const code of codes) await c.query('INSERT INTO user_backup_codes (uid, code_hash) VALUES ($1, $2)', [uid, backupHash(secret, code)]);
  return codes.map((x) => `${x.slice(0, 5)}-${x.slice(5)}`);
}

/** Switches it on with a first code. The backup codes are returned once and never again. */
export async function enableTotp(uid: string, code: unknown, pool: pg.Pool = getPool()): Promise<string[]> {
  const ok = await checkCode(uid, code, pool, true);
  if (!ok) throw new SecurityError(409, 'Start again: scan the QR code first');
  return inTx(pool, async (c) => {
    const r = await c.query('UPDATE user_totp SET enabled_at = now() WHERE uid = $1 AND enabled_at IS NULL', [uid]);
    if (!r.rowCount) throw new SecurityError(409, 'The authenticator is already on');
    await useCode(c, uid, ok);
    await addSecurityEvent(c, uid, 'totp_on', uid);
    return newBackupCodes(c, uid);
  });
}

/** Runs `fn` with a valid code of this account, used up in the same transaction. */
async function withCode<T>(uid: string, code: unknown, pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const ok = await checkCode(uid, code, pool);
  if (!ok) throw new SecurityError(409, 'The authenticator is not on');
  return inTx(pool, async (c) => {
    await useCode(c, uid, ok);
    return fn(c);
  });
}

export const disableTotp = (uid: string, code: unknown, pool: pg.Pool = getPool()) =>
  withCode(uid, code, pool, async (c) => {
    await c.query('DELETE FROM user_totp WHERE uid = $1', [uid]);
    await addSecurityEvent(c, uid, 'totp_off', uid);
  });

export const renewBackupCodes = (uid: string, code: unknown, pool: pg.Pool = getPool()) =>
  withCode(uid, code, pool, async (c) => {
    await addSecurityEvent(c, uid, 'backup_codes', uid);
    return newBackupCodes(c, uid);
  });

/** Lost phone and lost backup codes: an admin who checked the person removes it. Sends stay closed for a day. */
export async function resetTotp(uid: string, reason: unknown, adminUid: string, pool: pg.Pool = getPool()): Promise<Date> {
  const why = needReason(reason);
  const until = await inTx(pool, async (c) => {
    const r = await c.query('DELETE FROM user_totp WHERE uid = $1 AND enabled_at IS NOT NULL', [uid]);
    if (!r.rowCount) throw new SecurityError(409, 'This account has no authenticator');
    const h = await c.query<{ hold_until: Date }>(
      `INSERT INTO user_security (uid, hold_until, updated_by) VALUES ($1, now() + make_interval(hours => $2), $3)
       ON CONFLICT (uid) DO UPDATE SET hold_until = EXCLUDED.hold_until, updated_by = $3, updated_at = now() RETURNING hold_until`,
      [uid, RESET_HOLD_HOURS, adminUid],
    );
    await addSecurityEvent(c, uid, 'totp_reset', adminUid, why);
    return h.rows[0].hold_until;
  });
  await recallQueued(uid, adminUid, pool);
  return until;
}
