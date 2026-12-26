/**
 * Optional identity verification (KYC).
 *
 * Nobody has to verify to use the exchange. A user may verify whenever they like, on the web or in the Telegram bot:
 * details, photos of the document, a selfie video, address and phone (files: files.ts, bot: bot.ts).
 * A verification ends on the last day of the document it was made with (or an earlier day the admin chose). From
 * RENEW_DAYS before that day the user can send a new document; until it is reviewed the old one stays valid.
 * Everything that depends on being verified must read identityOf() (view user_identity), not user_kyc.status.
 * An admin can mark one user "required" (with a reason): that user then cannot withdraw or send funds out
 * of the exchange account until an admin verifies them. Trading and deposits keep working.
 */
import crypto from 'node:crypto';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { assertNotBlocked } from '../security/controls.ts';
import world from '../../src/p2p/countries.json' with { type: 'json' };
import { checkFile, destroyStored, draftKinds, FILE_KINDS, isKycReady, KycError, lockUser, removeStored, selfieCode, storeNew, type FileKind, type FileRow, type Via } from './files.ts';

export { KycError } from './files.ts';

export type KycStatus = 'none' | 'submitted' | 'verified' | 'rejected';
export const ID_TYPES = ['passport', 'national_id', 'driving_license', 'residence_permit', 'refugee_document', 'other'] as const;
export type IdType = (typeof ID_TYPES)[number];
const COUNTRY_CODES = new Set(world.countries.map((c) => c.code));

export interface KycRow {
  uid: string;
  status: KycStatus;
  required: boolean;
  required_reason: string | null;
  full_name: string | null;
  country: string | null;
  id_type: string | null;
  id_number: string | null;
  id_expiry: string | null;
  birth_date: string | null;
  residence_country: string | null;
  address: string | null;
  phone: string | null;
  email: string | null;
  email_verified: boolean;
  nationality: string | null;
  contact: string | null;
  submission: string | null;
  submitted_via: Via | null;
  user_note: string | null;
  /** Files asked for again when the request was rejected; null = the whole form again. */
  resend: FileKind[] | null;
  /** An admin took the verification back, and no new request was sent since. */
  revoked: boolean;
  verified_at: Date | null;
  verified_until: string | null;
  verified_submission: string | null;
  submitted_at: Date | null;
  review_note: string | null;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  updated_at: Date;
}

export type IdentityStatus = KycStatus | 'expired';
export interface Identity {
  /** Valid today? 'verified' already takes the end date into account. */
  status: IdentityStatus;
  required: boolean;
  fullName: string | null;
  country: string | null;
  /** Was verified, and the document has ended since (stays true while the renewal is under review or refused). */
  ended: boolean;
  /** Last valid day (YYYY-MM-DD), or null when the verification has no end. */
  verifiedUntil: string | null;
}
export const RENEW_DAYS = 60;

const COLS = `uid, status, required, required_reason, full_name, country, id_type, id_number, to_char(id_expiry, 'YYYY-MM-DD') AS id_expiry,
  to_char(birth_date, 'YYYY-MM-DD') AS birth_date, residence_country, address, phone, email, email_verified, nationality, contact, submission, submitted_via, user_note, resend, revoked,
  verified_at, to_char(verified_until, 'YYYY-MM-DD') AS verified_until, verified_submission, submitted_at, review_note, reviewed_by, reviewed_at, updated_at`;

export const KYC_ENDED_MESSAGE =
  'The document you verified with has expired. Please renew your verification in your profile; funds can leave the account again once it is accepted.';

type Db = pg.Pool | pg.PoolClient;

export const KYC_BLOCK_MESSAGE =
  'Identity verification is required for this account before funds can leave it. Please complete verification in your profile.';

/** Is this person verified today? Used by withdrawals, transfers and P2P. */
export async function identityOf(db: Db, uid: string): Promise<Identity> {
  const r = await db.query<{ status: IdentityStatus; required: boolean; full_name: string | null; country: string | null; until: string | null; ended: boolean }>(
    "SELECT status, required, full_name, country, to_char(verified_until, 'YYYY-MM-DD') AS until, ended FROM user_identity WHERE uid = $1",
    [uid],
  );
  const k = r.rows[0];
  return k
    ? { status: k.status, required: k.required, fullName: k.full_name, country: k.country, verifiedUntil: k.until, ended: k.ended }
    : { status: 'none', required: false, fullName: null, country: null, verifiedUntil: null, ended: false };
}

/** Is this user verified right now? The one place the withdrawal limit asks; an ended verification does not count. */
export async function isVerified(db: Db, uid: string): Promise<boolean> {
  return (await identityOf(db, uid)).status === 'verified';
}

/**
 * Throws (403) when funds may not leave this account: an admin closed it, or asked this user to verify and they are not verified, or
 * their verification ended with its document. Someone who never verified and was never asked is not stopped here.
 */
export async function assertCanSendOut(db: Db, uid: string, make: (status: number, msg: string) => Error = (s, m) => new KycError(s, m)) {
  await assertNotBlocked(db, uid, make);
  const k = await identityOf(db, uid);
  if (k.status === 'verified') return;
  if (k.ended) throw make(403, KYC_ENDED_MESSAGE);
  if (k.required) throw make(403, KYC_BLOCK_MESSAGE);
}

const today = () => new Date().toISOString().slice(0, 10);
const isVerifiedNow = (k: KycRow) => (k.status === 'verified' || Boolean(k.verified_at)) && (!k.verified_until || k.verified_until >= today());
/** May this user send documents now? */
const canSend = (k: KycRow | null) => {
  if (!k || k.status === 'none' || k.status === 'rejected') return true;
  if (k.status === 'submitted') return false;
  return Boolean(k.verified_until) && k.verified_until! <= new Date(Date.now() + RENEW_DAYS * 86_400_000).toISOString().slice(0, 10);
};
/** The reason a user cannot send now, as an error. */
export function assertMaySend(k: KycRow | null) {
  if (canSend(k)) return;
  throw new KycError(409, k!.status === 'submitted' ? 'Your documents are already under review' : 'Your identity is already verified');
}

export async function getKyc(uid: string, db: Db = getPool()): Promise<KycRow | null> {
  const r = await db.query<KycRow>(`SELECT ${COLS} FROM user_kyc WHERE uid = $1`, [uid]);
  return r.rows[0] ?? null;
}

/** What the user sees of their own record (the ID number only partly). */
export function userView(k: KycRow | null) {
  if (!k) return { status: 'none' as IdentityStatus, request: 'none' as KycStatus, canSend: true, required: false, requiredReason: null, blocked: false, verifiedUntil: null };
  const valid = isVerifiedNow(k);
  return {
    /** Valid today or not. */
    status: (valid ? 'verified' : k.status === 'verified' ? 'expired' : k.status) as IdentityStatus,
    /** What happened to the last documents they sent (a renewal can be under review while status is verified). */
    request: k.status,
    canSend: canSend(k),
    revoked: k.revoked,
    verifiedUntil: k.verified_at || k.status === 'verified' ? k.verified_until : null,
    required: k.required,
    requiredReason: k.required_reason,
    blocked: !valid && (k.required || Boolean(k.verified_until)),
    fullName: k.full_name,
    country: k.country,
    idType: k.id_type,
    idNumberEnd: k.id_number ? k.id_number.slice(-3) : null,
    /** In full only while they correct a rejected request, so the form still holds it. */
    idNumber: k.status === 'rejected' ? k.id_number : null,
    birthDate: k.birth_date,
    idExpiry: k.id_expiry,
    residenceCountry: k.residence_country,
    address: k.address,
    phone: k.phone,
    email: k.email,
    nationality: k.nationality,
    submittedAt: k.submitted_at,
    reviewNote: k.review_note,
    reviewedAt: k.reviewed_at,
  };
}

function text(v: unknown, max: number, field: string, required = true): string | null {
  const s = v === undefined || v === null ? '' : String(v).trim();
  if (!s) {
    if (required) throw new KycError(400, `${field} is required`);
    return null;
  }
  if (s.length > max) throw new KycError(400, `${field} is too long`);
  return s;
}

/* ------------------------------------------------------------------ */
/* Checks, shared by the website and the Telegram bot                  */
/* ------------------------------------------------------------------ */

/** Persian and Arabic digits to 0-9. */
export const latinDigits = (v: unknown) =>
  String(v ?? '')
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));

function isoDate(v: unknown, field: string): string {
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(latinDigits(v).trim());
  const d = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
  if (!m || !d || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) throw new KycError(400, `${field} must be a real date, like 1995-07-24`);
  return d.toISOString().slice(0, 10);
}

function countryCode(v: unknown, field: string): string {
  const c = String(v ?? '').trim().toUpperCase();
  if (!COUNTRY_CODES.has(c)) throw new KycError(400, `Choose the ${field}`);
  return c;
}

/** Each check returns the clean value or throws a KycError the person can read. */
export const check = {
  fullName(v: unknown) {
    const s = text(String(v ?? '').replace(/\s+/g, ' '), 120, 'Full name')!;
    if ((s.match(/\p{L}/gu) || []).length < 3 || /[\d<>@]/.test(s)) throw new KycError(400, 'Write your full name as it is on the document');
    return s;
  },
  country: (v: unknown) => countryCode(v, 'country that issued the document'),
  nationality: (v: unknown) => countryCode(v, 'nationality'),
  email(v: unknown) {
    const s = String(v ?? '').trim().toLowerCase();
    if (s.length > 254 || !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>".]{2,}$/.test(s)) throw new KycError(400, 'Check the email address');
    return s;
  },
  residenceCountry: (v: unknown) => countryCode(v, 'country where you live'),
  idType(v: unknown) {
    if (!(ID_TYPES as readonly unknown[]).includes(v)) throw new KycError(400, 'Choose the ID type');
    return v as IdType;
  },
  idNumber(v: unknown) {
    const s = latinDigits(v).replace(/\s+/g, ' ').trim();
    if (!/^[\p{L}\p{N} ./-]{3,60}$/u.test(s) || !/\d/.test(s)) throw new KycError(400, 'Check the document number');
    return s;
  },
  birthDate(v: unknown) {
    const s = isoDate(v, 'Birth date');
    const adult = new Date();
    adult.setUTCFullYear(adult.getUTCFullYear() - 18);
    if (s < '1900-01-01') throw new KycError(400, 'Write the birth date in the Gregorian calendar, like 1995-07-24');
    if (s > adult.toISOString().slice(0, 10)) throw new KycError(400, 'You must be at least 18 years old');
    return s;
  },
  /** Some national IDs have no expiry date, so it may be empty. */
  idExpiry(v: unknown) {
    if (v === null || v === undefined || v === '') return null;
    const s = isoDate(v, 'Expiry date');
    if (s < new Date().toISOString().slice(0, 10)) throw new KycError(400, 'This document has expired. Use another official document that is still valid.');
    if (s > '2100-01-01') throw new KycError(400, 'Check the expiry date');
    return s;
  },
  address(v: unknown) {
    const s = text(String(v ?? '').replace(/\s+/g, ' '), 300, 'Address')!;
    if (s.length < 8) throw new KycError(400, 'Write your full address: street, house, city');
    return s;
  },
  /** Anything the reviewer should know, e.g. why there is no passport. */
  note: (v: unknown) => text(String(v ?? '').replace(/\s+/g, ' '), 300, 'Note', false),
  phone(v: unknown) {
    const s = latinDigits(v).replace(/[\s().-]/g, '').replace(/^00/, '+');
    if (!/^\+[1-9]\d{7,14}$/.test(s)) throw new KycError(400, 'Write the phone number with its country code, like +14155550123');
    return s;
  },
};

/** A passport has one data page; every other document has two sides. */
export const neededFiles = (idType: string): FileKind[] => (idType === 'passport' ? ['id_front', 'selfie'] : ['id_front', 'id_back', 'selfie']);

/** Files of a rejected request that can be used again, so the user only has to correct what was wrong. */
async function keptFiles(k: KycRow | null, db: Db): Promise<Array<{ id: string; kind: FileKind }>> {
  if (k?.status !== 'rejected' || !k.submission || (k.id_expiry && k.id_expiry < today())) return [];
  return (await db.query<{ id: string; kind: FileKind }>('SELECT id, kind FROM kyc_files WHERE uid = $1 AND submission = $2 AND superseded_at IS NULL ORDER BY kind', [k.uid, k.submission])).rows;
}

/**
 * The files still wanted from a user whose request was rejected only for some of its files, or null when they should go
 * through the whole form (which still holds what they entered).
 */
function filesToResend(k: KycRow | null, kept: Array<{ kind: FileKind }>): FileKind[] | null {
  if (k?.status !== 'rejected' || !k.resend || (k.id_expiry && k.id_expiry < today())) return null;
  return neededFiles(k.id_type || '').filter((kind) => !kept.some((f) => f.kind === kind));
}

/** The user's own page: their record, the files uploaded so far and the digits to say in the selfie video. */
export async function myKyc(uid: string, pool: pg.Pool = getPool()) {
  const k = await getKyc(uid, pool);
  const ready = isKycReady();
  const open = ready && canSend(k);
  const kept = open ? await keptFiles(k, pool) : [];
  return { ...userView(k), resend: filesToResend(k, kept), kept: kept.map((f) => f.kind), ready, files: open ? await draftKinds(uid, pool) : [], selfieCode: open ? selfieCode(uid, k?.submission ?? null) : null };
}

/**
 * The user sends (or re-sends) their request. The files were uploaded before (saveDraftFile).
 * signInEmail: the confirmed address of the account, so the reviewer can tell it from one that was only typed.
 * A request under review cannot be changed, and a valid verification only shortly before it ends.
 */
export async function submitKyc(uid: string, input: Record<string, unknown>, via: Via = 'web', pool: pg.Pool = getPool(), signInEmail: string | null = null) {
  const v = {
    fullName: check.fullName(input.fullName),
    idType: check.idType(input.idType),
    country: check.country(input.country),
    idNumber: check.idNumber(input.idNumber),
    birthDate: check.birthDate(input.birthDate),
    idExpiry: check.idExpiry(input.idExpiry),
    residence: check.residenceCountry(input.residenceCountry),
    address: check.address(input.address),
    phone: check.phone(input.phone),
    email: check.email(input.email),
    nationality: check.nationality(input.nationality),
    note: check.note(input.note),
  };
  if (!v.idExpiry && v.idType === 'passport') throw new KycError(400, 'Write the expiry date of your passport');
  const needed = neededFiles(v.idType);
  const submission = crypto.randomUUID();
  let old: string[] = [];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockUser(client, uid);
    const cur = await getKyc(uid, client);
    assertMaySend(cur);
    const files: Array<{ id: string; kind: FileKind }> = (await client.query<FileRow>('SELECT id, kind FROM kyc_files WHERE uid = $1 AND submission IS NULL', [uid])).rows;
    // what they did not send again is taken from the rejected request, as long as it is about the same document
    if (cur?.id_type === v.idType) files.push(...(await keptFiles(cur, client)).filter((f) => !files.some((d) => d.kind === f.kind)));
    const missing = needed.find((kind) => !files.some((f) => f.kind === kind));
    if (missing) {
      throw new KycError(400, { id_front: 'Add the photo of your document', id_back: 'Add the photo of the back of your document', selfie: 'Add the selfie video' }[missing]);
    }
    const used = files.filter((f) => needed.includes(f.kind)).map((f) => f.id);
    // Not kept: files of a rejected request and files this document does not need. The accepted ones stay until the new ones are accepted.
    old = (
      await client.query<{ id: string }>('DELETE FROM kyc_files WHERE uid = $1 AND id <> ALL($2::uuid[]) AND (submission IS NULL OR submission IS DISTINCT FROM $3) RETURNING id', [
        uid,
        used,
        cur?.verified_submission ?? null,
      ])
    ).rows.map((r) => r.id);
    await client.query('UPDATE kyc_files SET submission = $2 WHERE id = ANY($1::uuid[])', [used, submission]);
    await client.query(
      `INSERT INTO user_kyc (uid, status, full_name, country, id_type, id_number, id_expiry, birth_date, residence_country, address, phone,
                             submission, submitted_via, user_note, email, email_verified, nationality, submitted_at, updated_by)
       VALUES ($1, 'submitted', $2, $3, $4, $5, $6::date, $7::date, $8, $9, $10, $11, $12, $14, $15, $16, $17, now(), $13)
       ON CONFLICT (uid) DO UPDATE SET status = 'submitted', full_name = EXCLUDED.full_name, country = EXCLUDED.country,
         id_type = EXCLUDED.id_type, id_number = EXCLUDED.id_number, id_expiry = EXCLUDED.id_expiry, birth_date = EXCLUDED.birth_date,
         residence_country = EXCLUDED.residence_country, address = EXCLUDED.address, phone = EXCLUDED.phone, contact = NULL,
         submission = EXCLUDED.submission, submitted_via = EXCLUDED.submitted_via, user_note = EXCLUDED.user_note, email = EXCLUDED.email,
         email_verified = EXCLUDED.email_verified, nationality = EXCLUDED.nationality, submitted_at = now(), resend = NULL, revoked = false,
         review_note = NULL, reviewed_by = NULL, reviewed_at = NULL, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [uid, v.fullName, v.country, v.idType, v.idNumber, v.idExpiry, v.birthDate, v.residence, v.address, v.phone, submission, via, `user:${uid}`, v.note, v.email, v.email === signInEmail?.toLowerCase(), v.nationality],
    );
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  await removeStored(old);
  return myKyc(uid, pool);
}

/** The user sends only the files that were asked for again; the details and the other files of the rejected request stay. */
export async function resendFiles(uid: string, via: Via = 'web', pool: pg.Pool = getPool()) {
  let old: string[] = [];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockUser(client, uid);
    const cur = await getKyc(uid, client);
    assertMaySend(cur);
    const wanted = filesToResend(cur, await keptFiles(cur, client));
    if (!cur || !wanted) throw new KycError(409, 'Please fill in the whole form again');
    const drafts = (await client.query<{ kind: FileKind }>('SELECT kind FROM kyc_files WHERE uid = $1 AND submission IS NULL', [uid])).rows.map((f) => f.kind);
    if (wanted.some((kind) => !drafts.includes(kind))) throw new KycError(400, 'Add every file that was asked for');
    const submission = crypto.randomUUID();
    old = (
      await client.query<{ id: string }>('DELETE FROM kyc_files WHERE uid = $1 AND submission IS NULL AND kind <> ALL($2::text[]) RETURNING id', [uid, wanted])
    ).rows.map((r) => r.id);
    await client.query('UPDATE kyc_files SET submission = $3 WHERE uid = $1 AND (submission IS NULL OR submission = $2)', [uid, cur.submission, submission]);
    await client.query(
      `UPDATE user_kyc SET status = 'submitted', submission = $2, submitted_via = $3, submitted_at = now(), resend = NULL, revoked = false,
         review_note = NULL, reviewed_by = NULL, reviewed_at = NULL, updated_by = $4, updated_at = now() WHERE uid = $1`,
      [uid, submission, via, `user:${uid}`],
    );
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  await removeStored(old);
  return myKyc(uid, pool);
}

/**
 * A Telegram-only account was joined to a main account: its verification comes along, so nobody has to verify twice,
 * and a request by an admin to verify cannot be escaped by linking.
 */
export async function moveKyc(fromUid: string, toUid: string, pool: pg.Pool = getPool()) {
  const client = await pool.connect();
  let dropped: string[] = [];
  try {
    await client.query('BEGIN');
    for (const u of [fromUid, toUid].sort()) await lockUser(client, u);
    const from = await getKyc(fromUid, client);
    const to = await getKyc(toUid, client);
    const by = `link:${toUid}`.slice(0, 128);
    if (from && !to) {
      await client.query('UPDATE user_kyc SET uid = $2, updated_by = $3, updated_at = now() WHERE uid = $1', [fromUid, toUid, by]);
      dropped = (await client.query<{ id: string }>('DELETE FROM kyc_files WHERE uid = $1 AND submission IS NULL RETURNING id', [toUid])).rows.map((r) => r.id);
      await client.query('UPDATE kyc_files SET uid = $2 WHERE uid = $1', [fromUid, toUid]);
    } else if (from?.required && !isVerifiedNow(from) && to && !to.required) {
      await client.query('UPDATE user_kyc SET required = true, required_reason = $2, updated_by = $3, updated_at = now() WHERE uid = $1', [toUid, from.required_reason, by]);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  await removeStored(dropped);
}

/* ------------------------------------------------------------------ */
/* admin                                                               */
/* ------------------------------------------------------------------ */

/** Ask one user to verify (blocks sending out) or lift that request. */
export async function setRequired(uid: string, required: boolean, reason: unknown, adminUid: string, pool: pg.Pool = getPool()) {
  if (!uid || uid.length > 128) throw new KycError(400, 'Invalid user');
  const why = required ? text(reason, 300, 'Reason') : null;
  await pool.query(
    `INSERT INTO user_kyc (uid, required, required_reason, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (uid) DO UPDATE SET required = EXCLUDED.required, required_reason = EXCLUDED.required_reason,
       updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [uid, required, why, `admin:${adminUid}`],
  );
  return getKyc(uid, pool);
}

/**
 * Verify or reject a submitted record (reject needs a note the user will see).
 * A verification ends with the document; the admin may choose an earlier day, or a day for a document without one.
 * Rejecting a renewal does not touch a verification that is still valid.
 * resend: when rejecting, the files that must be sent again. They are deleted now; everything else is kept.
 */
export async function reviewKyc(uid: string, decision: unknown, note: unknown, adminUid: string, pool: pg.Pool = getPool(), validUntil?: unknown, resend?: unknown) {
  if (decision !== 'verified' && decision !== 'rejected') throw new KycError(400, "decision must be 'verified' or 'rejected'");
  const n = text(note, 300, 'Note', decision === 'rejected');
  if (resend !== undefined && resend !== null && !Array.isArray(resend)) throw new KycError(400, 'Choose the files to send again');
  const again = FILE_KINDS.filter((kind) => (resend as unknown[] | null | undefined)?.includes(kind));
  if (again.length !== new Set((resend as unknown[] | null | undefined) ?? []).size) throw new KycError(400, 'Unknown file');
  const client = await pool.connect();
  let old: string[] = [];
  try {
    await client.query('BEGIN');
    await lockUser(client, uid);
    const k = await getKyc(uid, client);
    if (k?.status !== 'submitted') throw new KycError(409, 'There is no submitted verification for this user');
    const by = `admin:${adminUid}`;
    if (decision === 'verified') {
      if (!k.submission) throw new KycError(409, 'This request was sent without documents. Reject it and ask the user to send it again.');
      let until = k.id_expiry;
      if (validUntil) {
        const d = isoDate(validUntil, 'Valid until');
        if (d < today()) throw new KycError(400, 'The last valid day must be in the future');
        if (!until || d < until) until = d;
      }
      const have = (await client.query<{ kind: FileKind }>('SELECT kind FROM kyc_files WHERE uid = $1 AND submission = $2', [uid, k.submission])).rows.map((f) => f.kind);
      if (neededFiles(k.id_type || '').some((kind) => !have.includes(kind))) throw new KycError(409, 'A document of this request is missing. Add it, or reject and ask the user for it.');
      if (until && until < today()) throw new KycError(409, 'This document has expired since it was sent. Reject it and ask for a valid one.');
      await client.query(
        `UPDATE user_kyc SET status = 'verified', revoked = false, review_note = $2, reviewed_by = $3, reviewed_at = now(), verified_at = now(), verified_until = $4::date,
           verified_submission = submission, verified_name = full_name, verified_country = country, updated_by = $5, updated_at = now() WHERE uid = $1`,
        [uid, n, adminUid, until, by],
      );
      old = (await client.query<{ id: string }>('DELETE FROM kyc_files WHERE uid = $1 AND (submission <> $2 OR superseded_at IS NOT NULL) RETURNING id', [uid, k.submission])).rows.map((r) => r.id);
    } else {
      // the user's files that an admin replaced were kept until this decision
      old = (await client.query<{ id: string }>('DELETE FROM kyc_files WHERE uid = $1 AND submission = $2 AND superseded_at IS NOT NULL RETURNING id', [uid, k.submission])).rows.map((r) => r.id);
      if (again.length) {
        const gone = (
          await client.query<{ id: string; kind: FileKind }>('DELETE FROM kyc_files WHERE uid = $1 AND submission = $2 AND kind = ANY($3::text[]) RETURNING id, kind', [uid, k.submission, again])
        ).rows;
        if (gone.length !== again.length) throw new KycError(400, 'This request does not have that file');
        for (const f of gone) await logDeletion(client, f, uid, adminUid, n!);
        old.push(...gone.map((f) => f.id));
      }
      await client.query(
        `UPDATE user_kyc SET status = 'rejected', revoked = false, review_note = $2, reviewed_by = $3, reviewed_at = now(), resend = $5, updated_by = $4, updated_at = now() WHERE uid = $1`,
        [uid, n, adminUid, by, again.length ? again : null],
      );
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  await removeStored(old);
  return getKyc(uid, pool);
}

const logDeletion = (c: pg.PoolClient, f: { id: string; kind: FileKind }, uid: string, adminUid: string, reason: string) =>
  c.query('INSERT INTO kyc_file_deletions (file_id, uid, kind, admin_uid, reason) VALUES ($1, $2, $3, $4, $5)', [f.id, uid, f.kind, adminUid, reason]);

/**
 * An admin deletes one document, for example because its owner asked. The reason is recorded and the decision that was
 * made with the document stays. Not while the request waits for review: then the admin rejects it instead.
 */
export async function deleteKycFile(fileId: string, reason: unknown, adminUid: string, pool: pg.Pool = getPool()) {
  if (!/^[0-9a-f-]{36}$/.test(fileId)) throw new KycError(404, 'File not found');
  const why = text(reason, 300, 'Reason')!;
  const uid = (await pool.query<{ uid: string }>('SELECT uid FROM kyc_files WHERE id = $1 AND submission IS NOT NULL', [fileId])).rows[0]?.uid;
  if (!uid) throw new KycError(404, 'File not found');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockUser(client, uid);
    const k = await getKyc(uid, client);
    const f = (await client.query<FileRow>('DELETE FROM kyc_files WHERE id = $1 AND uid = $2 AND submission IS NOT NULL RETURNING id, kind, submission', [fileId, uid])).rows[0];
    if (!f) throw new KycError(404, 'File not found');
    if (k?.status === 'submitted' && f.submission === k.submission) throw new KycError(409, 'This request is waiting for review. Reject it and choose the file to send again.');
    await logDeletion(client, f, uid, adminUid, why);
    await client.query('UPDATE user_kyc SET updated_by = $2, updated_at = now() WHERE uid = $1', [uid, `admin:${adminUid}`]); // for user_kyc_history
    await destroyStored(f.id); // before COMMIT: if storage refuses, the document stays listed
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** The fields an admin may correct, with their column and the same check the user's own answers go through. */
const EDITABLE = {
  fullName: ['full_name', check.fullName],
  country: ['country', check.country],
  nationality: ['nationality', check.nationality],
  idType: ['id_type', check.idType],
  idNumber: ['id_number', check.idNumber],
  idExpiry: ['id_expiry', check.idExpiry],
  birthDate: ['birth_date', check.birthDate],
  residenceCountry: ['residence_country', check.residenceCountry],
  address: ['address', check.address],
  phone: ['phone', check.phone],
  email: ['email', check.email],
} as const;

type Log = (field: string, from: string | null, to: string | null) => Promise<unknown>;

/**
 * Runs one admin change in a transaction, with its log. Records from before documents were kept get a submission here,
 * so files and log entries can belong to it.
 */
async function adminChange(uid: string, reason: unknown, adminUid: string, pool: pg.Pool, change: (c: pg.PoolClient, k: KycRow & { submission: string }, log: Log, why: string) => Promise<string[]>) {
  const why = text(reason, 300, 'Reason')!;
  const client = await pool.connect();
  let gone: string[] = [];
  try {
    await client.query('BEGIN');
    await lockUser(client, uid);
    const k = await getKyc(uid, client);
    if (!k || (k.status === 'none' && !k.verified_at)) throw new KycError(409, 'This user has no verification request');
    const submission = k.submission ?? crypto.randomUUID();
    // always writes the row, so every admin change is in user_kyc_history
    await client.query(
      `UPDATE user_kyc SET submission = $2::uuid, verified_submission = CASE WHEN status = 'verified' THEN $2::uuid ELSE verified_submission END,
         updated_by = $3, updated_at = now() WHERE uid = $1`,
      [uid, submission, `admin:${adminUid}`],
    );
    const log: Log = (field, from, to) =>
      client.query('INSERT INTO kyc_admin_edits (uid, submission, field, old_value, new_value, admin_uid, reason) VALUES ($1, $2, $3, $4, $5, $6, $7)', [uid, submission, field, from, to, adminUid, why]);
    gone = await change(client, { ...k, submission }, log, why);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
  await removeStored(gone);
}

/**
 * One admin correction. A rejected request goes back to the queue, so the user need not send it again; an approved one
 * stays approved.
 */
const correct = (uid: string, reason: unknown, adminUid: string, pool: pg.Pool, change: (c: pg.PoolClient, k: KycRow & { submission: string }, log: Log) => Promise<void>) =>
  adminChange(uid, reason, adminUid, pool, async (c, k, log) => {
    await change(c, k, log);
    if (k.status !== 'rejected') return [];
    await c.query("UPDATE user_kyc SET status = 'submitted', revoked = false, resend = NULL, review_note = NULL, reviewed_by = NULL, reviewed_at = NULL WHERE uid = $1", [uid]);
    return (await c.query<{ id: string }>('DELETE FROM kyc_files WHERE uid = $1 AND submission IS NULL RETURNING id', [uid])).rows.map((r) => r.id);
  });

/**
 * An admin takes a verification back. The user is told the reason and can send a new request at once.
 *   revoke  the details and documents stay, so the user only corrects what was wrong
 *   reset   details and documents are deleted, so the user starts from an empty form (user_kyc_history keeps the text)
 * block: funds may not leave the account until it is verified again. Always so when the document had already ended,
 * because the account was blocked for that and must not get free by this.
 */
export async function withdrawKyc(uid: string, mode: unknown, reason: unknown, block: boolean, adminUid: string, pool: pg.Pool = getPool()) {
  if (mode !== 'revoke' && mode !== 'reset') throw new KycError(400, "mode must be 'revoke' or 'reset'");
  await adminChange(uid, reason, adminUid, pool, async (c, k, log, why) => {
    const wasVerified = k.status === 'verified' || Boolean(k.verified_at);
    if (mode === 'revoke' && !wasVerified) throw new KycError(409, 'This user is not verified');
    // a renewal that waits for review is not touched by a revoke
    const pending = mode === 'revoke' && k.status === 'submitted';
    await c.query(
      `UPDATE user_kyc SET verified_at = NULL, verified_until = NULL, verified_submission = NULL, verified_name = NULL, verified_country = NULL,
         required_reason = CASE WHEN $2 AND NOT required THEN $3 ELSE required_reason END, required = required OR $2 WHERE uid = $1`,
      [uid, block || (wasVerified && !isVerifiedNow(k)), why],
    );
    if (!pending) {
      await c.query(`UPDATE user_kyc SET status = $2, revoked = $5, resend = NULL, review_note = $3, reviewed_by = $4, reviewed_at = now() WHERE uid = $1`, [uid, mode === 'revoke' ? 'rejected' : 'none', why, adminUid, true]);
    }
    if (mode === 'reset') {
      await c.query(
        `UPDATE user_kyc SET full_name = NULL, country = NULL, id_type = NULL, id_number = NULL, id_expiry = NULL, birth_date = NULL, residence_country = NULL,
           address = NULL, phone = NULL, email = NULL, email_verified = false, nationality = NULL, contact = NULL, user_note = NULL WHERE uid = $1`,
        [uid],
      );
    }
    await log(mode, null, null);
    // reset: every file. revoke: only those of an older verification next to a newer request
    const files = (
      await c.query<{ id: string; kind: FileKind; submission: string | null }>('DELETE FROM kyc_files WHERE uid = $1 AND ($2 OR (submission IS NOT NULL AND submission <> $3)) RETURNING id, kind, submission', [uid, mode === 'reset', k.submission])
    ).rows;
    for (const f of files) if (f.submission) await logDeletion(c, f, uid, adminUid, why);
    return files.map((f) => f.id);
  });
  return getKyc(uid, pool);
}

/** An admin corrects written details of a request. Every changed field is logged with its old and new value. */
export async function editKycDetails(uid: string, changes: unknown, reason: unknown, adminUid: string, pool: pg.Pool = getPool()) {
  if (!changes || typeof changes !== 'object') throw new KycError(400, 'Nothing to change');
  const input = changes as Record<string, unknown>;
  await correct(uid, reason, adminUid, pool, async (c, k, log) => {
    let changed = 0;
    let idType = k.id_type;
    let idExpiry = k.id_expiry;
    for (const [field, [column, clean]] of Object.entries(EDITABLE)) {
      if (!Object.hasOwn(input, field)) continue;
      const before = k[column as keyof KycRow] as string | null;
      if (String(input[field] ?? '').trim() === (before ?? '')) continue; // untouched
      const value = clean(input[field]);
      if (value === before) continue;
      if (field === 'idType') idType = value;
      if (field === 'idExpiry') idExpiry = value;
      // column names come from the list above, never from the request
      await c.query(`UPDATE user_kyc SET ${column} = $2${field === 'email' ? ', email_verified = false' : ''}, updated_by = $3, updated_at = now() WHERE uid = $1`, [uid, value, `admin:${adminUid}`]);
      await log(field, before, value);
      changed++;
    }
    if (!changed) throw new KycError(400, 'Nothing to change');
    if (idType === 'passport' && !idExpiry && (k.id_type !== 'passport' || k.id_expiry)) throw new KycError(400, 'Write the expiry date of the passport');
    if (k.status === 'verified') {
      // the approved record is what P2P and withdrawals read; an earlier last day that an admin chose stays
      await c.query('UPDATE user_kyc SET verified_name = full_name, verified_country = country WHERE uid = $1', [uid]);
      if (idExpiry !== k.id_expiry && (!k.verified_until || k.verified_until === k.id_expiry || (idExpiry && idExpiry < k.verified_until))) {
        await c.query('UPDATE user_kyc SET verified_until = $2::date WHERE uid = $1', [uid, idExpiry]);
      }
    }
  });
}

/** An admin puts in a photo or video the user sent another way, e.g. by chat. The user's own file stays next to it until the next decision. */
export async function replaceKycFile(uid: string, kind: FileKind, data: Buffer, reason: unknown, adminUid: string, pool: pg.Pool = getPool()) {
  if (!FILE_KINDS.includes(kind)) throw new KycError(404, 'Unknown file');
  const mime = checkFile(kind, data);
  text(reason, 300, 'Reason');
  const id = await storeNew(data);
  try {
    await correct(uid, reason, adminUid, pool, async (c, k, log) => {
      if (!neededFiles(k.id_type || '').includes(kind)) throw new KycError(400, 'This kind of document does not need that file');
      const before = (
        await c.query<FileRow>('UPDATE kyc_files SET superseded_at = now() WHERE uid = $1 AND submission = $2 AND kind = $3 AND superseded_at IS NULL RETURNING id, code', [uid, k.submission, kind])
      ).rows[0];
      await c.query(`INSERT INTO kyc_files (id, uid, kind, mime, size, code, via, submission, added_by) VALUES ($1, $2, $3, $4, $5, $6, 'web', $7, $8)`, [
        id,
        uid,
        kind,
        mime,
        data.length,
        before?.code ?? null,
        k.submission,
        adminUid,
      ]);
      await log(kind, before?.id ?? null, id);
    });
  } catch (e) {
    await removeStored([id]);
    throw e;
  }
}

/** Admin queue: submitted records and users asked to verify; or one filter. */
export async function listKyc(filter: string | null, pool: pg.Pool = getPool()) {
  const where =
    filter === 'revoked'
      ? 'revoked'
      : filter === 'required'
      ? 'required'
      : filter === 'expired'
        ? 'verified_until < current_date'
        : filter && ['none', 'submitted', 'verified', 'rejected'].includes(filter)
        ? 'status = $1'
        : "status = 'submitted' OR (required AND EXISTS (SELECT 1 FROM user_identity i WHERE i.uid = user_kyc.uid AND i.status <> 'verified'))";
  const r = await pool.query<AdminKycRow>(
    `SELECT ${COLS}, (SELECT n.account_no FROM user_account_numbers n WHERE n.uid = user_kyc.uid) AS account_no,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('id', f.id, 'kind', f.kind, 'mime', f.mime, 'size', f.size, 'code', f.code, 'previous', f.submission <> user_kyc.submission,
                                 'byAdmin', f.added_by IS NOT NULL, 'replaced', f.superseded_at IS NOT NULL)
                               ORDER BY f.submission <> user_kyc.submission, f.superseded_at IS NOT NULL, f.kind, f.created_at)
                        FROM kyc_files f WHERE f.uid = user_kyc.uid AND f.submission IN (user_kyc.submission, user_kyc.verified_submission)), '[]') AS files,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('kind', d.kind, 'reason', d.reason, 'at', d.deleted_at) ORDER BY d.deleted_at DESC)
                        FROM (SELECT * FROM kyc_file_deletions x WHERE x.uid = user_kyc.uid ORDER BY x.deleted_at DESC LIMIT 10) d), '[]') AS deletions,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('field', e.field, 'from', CASE WHEN e.field IN ('id_front', 'id_back', 'selfie') THEN NULL ELSE e.old_value END,
                                 'to', CASE WHEN e.field IN ('id_front', 'id_back', 'selfie') THEN NULL ELSE e.new_value END,
                                 'by', e.admin_uid, 'reason', e.reason, 'at', e.edited_at) ORDER BY e.id DESC)
                        FROM (SELECT * FROM kyc_admin_edits x WHERE x.uid = user_kyc.uid ORDER BY x.id DESC LIMIT 20) e), '[]') AS edits,
            COALESCE((SELECT jsonb_agg(COALESCE((SELECT n.account_no FROM user_account_numbers n WHERE n.uid = d.uid), d.uid))
                        FROM (SELECT o.uid FROM user_kyc o
                               WHERE o.uid <> user_kyc.uid AND o.id_number IS NOT NULL
                                 AND regexp_replace(upper(o.id_number), '[^[:alnum:]]', '', 'g') = regexp_replace(upper(user_kyc.id_number), '[^[:alnum:]]', '', 'g')
                               LIMIT 5) d), '[]') AS same_id
       FROM user_kyc WHERE ${where} ORDER BY updated_at DESC LIMIT 200`,
    where.includes('$1') ? [filter] : [],
  );
  return r.rows;
}

export interface AdminKycRow extends KycRow {
  account_no: string | null;
  /** byAdmin: put in by an admin. replaced: the user's own file, kept until the decision. previous: belongs to the verification that is valid now, not to the renewal that was sent after it. */
  files: Array<{ id: string; kind: FileKind; mime: string; size: number; code: string | null; previous: boolean; byAdmin: boolean; replaced: boolean }>;
  deletions: Array<{ kind: FileKind; reason: string; at: string }>;
  edits: Array<{ field: string; from: string | null; to: string | null; by: string; reason: string; at: string }>;
  /** Other accounts that gave the same document number. */
  same_id: string[];
}
