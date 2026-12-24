/**
 * Optional identity verification (KYC).
 *
 * Nobody has to verify to use the exchange. A user may submit their details whenever they like.
 * An admin can mark one user "required" (with a reason): that user then cannot withdraw or send funds out
 * of the exchange account until an admin verifies them. Trading and deposits keep working.
 */
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';

export class KycError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type KycStatus = 'none' | 'submitted' | 'verified' | 'rejected';
const ID_TYPES = ['national_id', 'passport', 'driving_license', 'other'] as const;

export interface KycRow {
  uid: string;
  status: KycStatus;
  required: boolean;
  required_reason: string | null;
  full_name: string | null;
  country: string | null;
  id_type: string | null;
  id_number: string | null;
  birth_date: string | null;
  contact: string | null;
  submitted_at: Date | null;
  review_note: string | null;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  updated_at: Date;
}

const COLS = `uid, status, required, required_reason, full_name, country, id_type, id_number, to_char(birth_date, 'YYYY-MM-DD') AS birth_date,
  contact, submitted_at, review_note, reviewed_by, reviewed_at, updated_at`;

type Db = pg.Pool | pg.PoolClient;

export const KYC_BLOCK_MESSAGE =
  'Identity verification is required for this account before funds can leave it. Please complete verification in your profile.';

/** Throws (403) when an admin asked this user to verify and they are not verified yet. */
export async function assertCanSendOut(db: Db, uid: string, make: (status: number, msg: string) => Error = (s, m) => new KycError(s, m)) {
  const r = await db.query<{ required: boolean; status: KycStatus }>('SELECT required, status FROM user_kyc WHERE uid = $1', [uid]);
  const k = r.rows[0];
  if (k?.required && k.status !== 'verified') throw make(403, KYC_BLOCK_MESSAGE);
}

/** Is this user verified right now? The one place the withdrawal limit asks, so an expired verification stops counting here. */
export async function isVerified(db: Db, uid: string): Promise<boolean> {
  const r = await db.query<{ status: KycStatus }>('SELECT status FROM user_kyc WHERE uid = $1', [uid]);
  return r.rows[0]?.status === 'verified';
}

export async function getKyc(uid: string, db: Db = getPool()): Promise<KycRow | null> {
  const r = await db.query<KycRow>(`SELECT ${COLS} FROM user_kyc WHERE uid = $1`, [uid]);
  return r.rows[0] ?? null;
}

/** What the user sees of their own record (the ID number only partly). */
export function userView(k: KycRow | null) {
  if (!k) return { status: 'none' as KycStatus, required: false, requiredReason: null, blocked: false };
  return {
    status: k.status,
    required: k.required,
    requiredReason: k.required_reason,
    blocked: k.required && k.status !== 'verified',
    fullName: k.full_name,
    country: k.country,
    idType: k.id_type,
    idNumberEnd: k.id_number ? k.id_number.slice(-3) : null,
    birthDate: k.birth_date,
    contact: k.contact,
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

/** The user sends (or re-sends) their details. A verified record cannot be changed by the user. */
export async function submitKyc(uid: string, input: Record<string, unknown>, pool: pg.Pool = getPool()) {
  const fullName = text(input.fullName, 120, 'Full name')!;
  const country = text(input.country, 60, 'Country')!;
  const idType = String(input.idType || '');
  if (!(ID_TYPES as readonly string[]).includes(idType)) throw new KycError(400, 'Choose the ID type');
  const idNumber = text(input.idNumber, 60, 'ID number')!;
  const contact = text(input.contact, 200, 'Contact', false);
  const birth = input.birthDate ? String(input.birthDate) : null;
  if (birth && !/^\d{4}-\d{2}-\d{2}$/.test(birth)) throw new KycError(400, 'Birth date must be YYYY-MM-DD');
  const cur = await getKyc(uid, pool);
  if (cur?.status === 'verified') throw new KycError(409, 'Your identity is already verified');
  await pool.query(
    `INSERT INTO user_kyc (uid, status, full_name, country, id_type, id_number, birth_date, contact, submitted_at, updated_by)
     VALUES ($1, 'submitted', $2, $3, $4, $5, $6::date, $7, now(), $8)
     ON CONFLICT (uid) DO UPDATE SET status = 'submitted', full_name = EXCLUDED.full_name, country = EXCLUDED.country,
       id_type = EXCLUDED.id_type, id_number = EXCLUDED.id_number, birth_date = EXCLUDED.birth_date, contact = EXCLUDED.contact,
       submitted_at = now(), review_note = NULL, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [uid, fullName, country, idType, idNumber, birth, contact, `user:${uid}`],
  );
  return userView(await getKyc(uid, pool));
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

/** Verify or reject a submitted record (reject needs a note the user will see). */
export async function reviewKyc(uid: string, decision: unknown, note: unknown, adminUid: string, pool: pg.Pool = getPool()) {
  if (decision !== 'verified' && decision !== 'rejected') throw new KycError(400, "decision must be 'verified' or 'rejected'");
  const n = text(note, 300, 'Note', decision === 'rejected');
  const r = await pool.query(
    `UPDATE user_kyc SET status = $2, review_note = $3, reviewed_by = $4, reviewed_at = now(), updated_by = $5, updated_at = now()
      WHERE uid = $1 AND status = 'submitted'`,
    [uid, decision, n, adminUid, `admin:${adminUid}`],
  );
  if (!r.rowCount) throw new KycError(409, 'There is no submitted verification for this user');
  return getKyc(uid, pool);
}

/** Admin queue: submitted records and users asked to verify; or one filter. */
export async function listKyc(filter: string | null, pool: pg.Pool = getPool()) {
  const where =
    filter === 'required'
      ? 'required'
      : filter && ['none', 'submitted', 'verified', 'rejected'].includes(filter)
        ? 'status = $1'
        : "status = 'submitted' OR (required AND status <> 'verified')";
  const r = await pool.query<KycRow & { account_no: string | null }>(
    `SELECT ${COLS}, (SELECT n.account_no FROM user_account_numbers n WHERE n.uid = user_kyc.uid) AS account_no
       FROM user_kyc WHERE ${where} ORDER BY updated_at DESC LIMIT 200`,
    where.includes('$1') ? [filter] : [],
  );
  return r.rows;
}
