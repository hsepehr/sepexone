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
import world from '../../src/p2p/countries.json' with { type: 'json' };
import { draftKinds, isKycReady, KycError, lockUser, removeStored, selfieCode, type FileKind, type FileRow, type Via } from './files.ts';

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
  to_char(birth_date, 'YYYY-MM-DD') AS birth_date, residence_country, address, phone, email, email_verified, nationality, contact, submission, submitted_via, user_note,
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
 * Throws (403) when funds may not leave this account: an admin asked this user to verify and they are not verified, or
 * their verification ended with its document. Someone who never verified and was never asked is not stopped here.
 */
export async function assertCanSendOut(db: Db, uid: string, make: (status: number, msg: string) => Error = (s, m) => new KycError(s, m)) {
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
    verifiedUntil: k.verified_at || k.status === 'verified' ? k.verified_until : null,
    required: k.required,
    requiredReason: k.required_reason,
    blocked: !valid && (k.required || Boolean(k.verified_until)),
    fullName: k.full_name,
    country: k.country,
    idType: k.id_type,
    idNumberEnd: k.id_number ? k.id_number.slice(-3) : null,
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

/** The user's own page: their record, the files uploaded so far and the digits to say in the selfie video. */
export async function myKyc(uid: string, pool: pg.Pool = getPool()) {
  const k = await getKyc(uid, pool);
  const ready = isKycReady();
  const open = ready && canSend(k);
  return { ...userView(k), ready, files: open ? await draftKinds(uid, pool) : [], selfieCode: open ? selfieCode(uid, k?.submission ?? null) : null };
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
    const files = (await client.query<FileRow>('SELECT id, kind, code FROM kyc_files WHERE uid = $1 AND submission IS NULL', [uid])).rows;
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
         email_verified = EXCLUDED.email_verified, nationality = EXCLUDED.nationality, submitted_at = now(),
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
 */
export async function reviewKyc(uid: string, decision: unknown, note: unknown, adminUid: string, pool: pg.Pool = getPool(), validUntil?: unknown) {
  if (decision !== 'verified' && decision !== 'rejected') throw new KycError(400, "decision must be 'verified' or 'rejected'");
  const n = text(note, 300, 'Note', decision === 'rejected');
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
      if (until && until < today()) throw new KycError(409, 'This document has expired since it was sent. Reject it and ask for a valid one.');
      await client.query(
        `UPDATE user_kyc SET status = 'verified', review_note = $2, reviewed_by = $3, reviewed_at = now(), verified_at = now(), verified_until = $4::date,
           verified_submission = submission, verified_name = full_name, verified_country = country, updated_by = $5, updated_at = now() WHERE uid = $1`,
        [uid, n, adminUid, until, by],
      );
      old = (await client.query<{ id: string }>('DELETE FROM kyc_files WHERE uid = $1 AND submission <> $2 RETURNING id', [uid, k.submission])).rows.map((r) => r.id);
    } else {
      await client.query(
        `UPDATE user_kyc SET status = 'rejected', review_note = $2, reviewed_by = $3, reviewed_at = now(), updated_by = $4, updated_at = now() WHERE uid = $1`,
        [uid, n, adminUid, by],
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

/** Admin queue: submitted records and users asked to verify; or one filter. */
export async function listKyc(filter: string | null, pool: pg.Pool = getPool()) {
  const where =
    filter === 'required'
      ? 'required'
      : filter === 'expired'
        ? 'verified_until < current_date'
        : filter && ['none', 'submitted', 'verified', 'rejected'].includes(filter)
        ? 'status = $1'
        : "status = 'submitted' OR (required AND EXISTS (SELECT 1 FROM user_identity i WHERE i.uid = user_kyc.uid AND i.status <> 'verified'))";
  const r = await pool.query<AdminKycRow>(
    `SELECT ${COLS}, (SELECT n.account_no FROM user_account_numbers n WHERE n.uid = user_kyc.uid) AS account_no,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('id', f.id, 'kind', f.kind, 'mime', f.mime, 'size', f.size, 'code', f.code) ORDER BY f.kind)
                        FROM kyc_files f WHERE f.submission = user_kyc.submission), '[]') AS files,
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
  files: Array<{ id: string; kind: FileKind; mime: string; size: number; code: string | null }>;
  /** Other accounts that gave the same document number. */
  same_id: string[];
}
