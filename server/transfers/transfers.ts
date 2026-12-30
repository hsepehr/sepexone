/**
 * Internal transfers: one user sends an asset from their exchange balance to another user's
 * exchange balance. Ledger only, instant, no network fee (like Binance "internal transfer").
 *
 * Two steps, so nothing moves by accident:
 *   1. preview  -> finds the recipient, checks limits and balance, returns a short-lived signed
 *                  confirmation token plus the recipient's name and photo for the user to check.
 *   2. confirm  -> verifies the token and posts ONE balanced ledger transaction
 *                  (sender available -> recipient available) together with the transfer row.
 * The confirmation token's nonce is the ledger idempotency key, so a double click or a retried
 * request can never send twice.
 */
import crypto from 'node:crypto';
import { Address } from '@ton/core';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { getBalance, LedgerError, postTransactionInClient, toLedgerError, userAccount } from '../ledger/ledger.ts';
import { parseAmount } from '../payments/withdrawals.ts';
import { assertCanSendOut } from '../kyc/kyc.ts';
import { human } from '../payments/hotWallet.ts';
import { SecurityError } from '../security/controls.ts';
import { NAME_MAX, plainName, type PublicProfile } from '../profile/profile.ts';
import { guardSend, loadSendPrices, type Proof } from '../security/guard.ts';

export const CONFIRM_TTL_MS = 5 * 60 * 1000;
export const NOTE_MAX = 140;
/** New people one sender may look up in 24 hours, found or not. Earlier recipients do not count. */
export const MAX_NEW_LOOKUPS = 60;

export type RecipientType = 'account' | 'email' | 'telegram' | 'wallet';
const RECIPIENT_TYPES: RecipientType[] = ['account', 'email', 'telegram', 'wallet'];

export class TransferError extends Error {
  status: number;
  /** Stable machine-readable reason, returned by the partner API. */
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** What we need from Firebase Auth. Injected so tests run without Firebase. */
export interface DirectoryUser {
  uid: string;
  displayName?: string | null;
  email?: string | null;
  emailVerified?: boolean;
  disabled?: boolean;
  /** The Telegram or Google photo. */
  photoUrl?: string | null;
}
export interface UserDirectory {
  getUser(uid: string): Promise<DirectoryUser | null>;
  getUserByEmail(email: string): Promise<DirectoryUser | null>;
  /** The account a Telegram id was linked to (e.g. a Google account), or null when it is not linked. */
  linkedTelegramUid?(telegramId: string): Promise<string | null>;
  /** The nickname and photo the user chose on Sepex. */
  getProfile?(uid: string): Promise<PublicProfile>;
}

type Db = pg.Pool | pg.PoolClient;

/* ------------------------------------------------------------------ */
/* Account numbers                                                     */
/* ------------------------------------------------------------------ */

export async function ensureAccountNo(db: Db, uid: string): Promise<string> {
  const found = await db.query<{ account_no: string }>('SELECT account_no FROM user_account_numbers WHERE uid = $1', [uid]);
  if (found.rowCount) return found.rows[0].account_no;
  for (let i = 0; i < 10; i++) {
    const candidate = String(10_000_000 + crypto.randomInt(90_000_000));
    const ins = await db.query<{ account_no: string }>(
      `INSERT INTO user_account_numbers (uid, account_no) VALUES ($1, $2)
       ON CONFLICT DO NOTHING RETURNING account_no`,
      [uid, candidate],
    );
    if (ins.rowCount) return ins.rows[0].account_no;
    const again = await db.query<{ account_no: string }>('SELECT account_no FROM user_account_numbers WHERE uid = $1', [uid]);
    if (again.rowCount) return again.rows[0].account_no; // created concurrently
  }
  throw new TransferError(500, 'Could not allocate an account number');
}

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

export interface GlobalSettings {
  enabled: boolean;
  max_per_day: number;
}
export interface AssetSettings {
  asset: string;
  decimals: number;
  is_active: boolean;
  enabled: boolean;
  min_amount: string;
  daily_cap: string;
}

export async function loadSettings(db: Db): Promise<{ global: GlobalSettings; assets: AssetSettings[] }> {
  const [g, a] = await Promise.all([
    db.query<GlobalSettings>('SELECT enabled, max_per_day FROM internal_transfer_settings WHERE id'),
    db.query<AssetSettings>(
      // delisted_at arrives with a later migration; read it through jsonb so this works before and after.
      `SELECT a.code AS asset, a.decimals, (a.is_active AND (to_jsonb(a) ->> 'delisted_at') IS NULL) AS is_active,
              coalesce(t.enabled, false) AS enabled,
              coalesce(t.min_amount, 0)::text AS min_amount,
              coalesce(t.daily_cap, 0)::text AS daily_cap
         FROM assets a LEFT JOIN internal_transfer_assets t ON t.asset = a.code
        ORDER BY a.code`,
    ),
  ]);
  return { global: g.rows[0] || { enabled: false, max_per_day: 0 }, assets: a.rows };
}

/* ------------------------------------------------------------------ */
/* Recipients                                                          */
/* ------------------------------------------------------------------ */

/** "Mursal" -> "Mu***l"; for project payouts and the partner API. */
export function maskName(name: string): string {
  const s = Array.from(name.trim());
  if (s.length === 0) return '***';
  if (s.length <= 2) return `${s[0]}***`;
  return `${s.slice(0, 2).join('')}***${s[s.length - 1]}`;
}

export function labelOf(u: DirectoryUser): string {
  const name = (u.displayName || '').trim() || (u.email || '').split('@')[0] || '';
  return maskName(name || 'User');
}

/** Users can set their sign-in photo to any address, and loading it tells that server who looks. Only the real sources pass. */
function signInPhoto(url: string | null | undefined): string {
  try {
    const u = new URL(url || '');
    return u.protocol === 'https:' && /(^|\.)(googleusercontent\.com|t\.me|telegram\.org|telesco\.pe)$/.test(u.hostname) ? u.href : '';
  } catch {
    return '';
  }
}

/** The name and photo the user goes by on Sepex, in full, so a sender can recognise them. Never the legal name. */
export async function shownProfile(u: DirectoryUser, dir: UserDirectory): Promise<PublicProfile> {
  // Without the profile the sign-in name and photo still identify the person.
  const chosen = await dir.getProfile?.(u.uid).catch((err: Error) => {
    console.warn('[transfers] profile lookup failed:', err.message);
    return null;
  });
  const signInName = plainName(u.displayName);
  let nickname = plainName(chosen?.name);
  // An account without any name is saved under the first part of its email, which is not ours to reveal.
  if (!signInName && nickname === (u.email || '').split('@')[0]) nickname = '';
  const name = Array.from(nickname || signInName).slice(0, NAME_MAX).join('');
  return { name: name || labelOf(u), photoUrl: chosen?.photoUrl || signInPhoto(u.photoUrl) };
}

const NAME_CACHE_MS = 10 * 60 * 1000;
const names = new Map<string, { name: string; at: number }>();

/**
 * Transfers saved before names were stored in full hold "Mo***r". This finds the name those people go by now, for the
 * two sides of the transfer to see. Payout rows (P…) stay masked: a project can pay thousands of people it never met.
 * Give it only rows that the reader is a party of. Returns the saved name when there is nothing better.
 */
export async function fullNames(rows: Array<{ id: string; uid: string; label: string }>, dir: UserDirectory): Promise<(id: string, uid: string, label: string) => string> {
  const hidden = (id: string, label: string) => id.startsWith('T') && /^.{1,2}\*\*\*.?$/su.test(label);
  const now = Date.now();
  const missing = new Set(rows.filter((r) => hidden(r.id, r.label) && !(now - (names.get(r.uid)?.at ?? 0) < NAME_CACHE_MS)).map((r) => r.uid));
  if (names.size > 20_000) names.clear();
  await Promise.all(
    [...missing].map(async (uid) => {
      try {
        const u = await dir.getUser(uid);
        if (u) names.set(uid, { name: (await shownProfile(u, dir)).name, at: now });
      } catch (err) {
        console.warn('[transfers] name lookup failed:', (err as Error).message); // the list still opens
      }
    }),
  );
  return (id, uid, label) => (hidden(id, label) && names.get(uid)?.name) || label;
}

export interface ResolvedRecipient {
  user: DirectoryUser;
  uid: string;
  via: RecipientType;
  label: string;
  accountNo: string;
}

export function detectRecipientType(value: string): RecipientType {
  const v = value.trim();
  if (/^\d{8}$/.test(v)) return 'account';
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return 'email';
  if (/^(tg:|telegram:)?\d{5,20}$/i.test(v)) return 'telegram';
  return 'wallet';
}

export async function resolveRecipient(db: Db, dir: UserDirectory, rawType: unknown, rawValue: unknown): Promise<ResolvedRecipient> {
  const value = String(rawValue ?? '').trim();
  if (!value || value.length > 200) throw new TransferError(400, 'Enter the recipient');
  const type = rawType === undefined || rawType === '' || rawType === 'auto' ? detectRecipientType(value) : (rawType as RecipientType);
  if (!RECIPIENT_TYPES.includes(type)) throw new TransferError(400, 'Unknown recipient type');

  let uid = '';
  if (type === 'account') {
    if (!/^\d{8}$/.test(value)) throw new TransferError(400, 'An account number has 8 digits');
    const r = await db.query<{ uid: string }>('SELECT uid FROM user_account_numbers WHERE account_no = $1', [value]);
    uid = r.rows[0]?.uid || '';
  } else if (type === 'email') {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) throw new TransferError(400, 'Invalid email');
    const u = await dir.getUserByEmail(value.toLowerCase());
    // Only a verified email proves the account belongs to that person.
    if (u && u.emailVerified) uid = u.uid;
  } else if (type === 'telegram') {
    const id = value.replace(/^(tg:|telegram:)/i, '');
    if (!/^\d{5,20}$/.test(id)) throw new TransferError(400, 'Enter the numeric Telegram id');
    // A linked Telegram id signs in to the linked account, so money must go there too.
    uid = (await dir.linkedTelegramUid?.(id)) || `tg_${id}`;
  } else {
    // Only wallets the recipient proved by signature (wallet_links) identify a user.
    if (/^0x[0-9a-fA-F]{40}$/.test(value)) {
      const r = await db.query<{ uid: string }>(`SELECT uid FROM wallet_links WHERE chain = 'BSC' AND lower(address) = lower($1)`, [value]);
      uid = r.rows[0]?.uid || '';
    } else {
      let raw: string;
      try {
        raw = Address.parse(value).toRawString();
      } catch {
        throw new TransferError(400, 'Invalid wallet address');
      }
      const r = await db.query<{ uid: string }>(`SELECT uid FROM wallet_links WHERE chain = 'TON' AND address = $1`, [raw]);
      uid = r.rows[0]?.uid || '';
    }
  }
  if (!uid) throw new TransferError(404, 'No Sepex account was found for this recipient', 'account_not_found');
  const user = await dir.getUser(uid);
  if (!user) throw new TransferError(404, 'No Sepex account was found for this recipient', 'account_not_found');
  if (user.disabled) throw new TransferError(400, 'This account cannot receive transfers', 'account_disabled');
  return { user, uid, via: type, label: labelOf(user), accountNo: await ensureAccountNo(db, uid) };
}

async function countNewLookup(db: Db, uid: string): Promise<void> {
  await db.query(`DELETE FROM transfer_lookups WHERE uid = $1 AND hour <= now() - interval '24 hours'`, [uid]);
  await db.query(
    `INSERT INTO transfer_lookups AS l (uid, hour, n) VALUES ($1, date_trunc('hour', now()), 1)
     ON CONFLICT (uid, hour) DO UPDATE SET n = l.n + 1`,
    [uid],
  );
  // Counted before it is checked, so requests sent at the same moment cannot slip past the limit.
  const r = await db.query<{ n: number }>('SELECT sum(n)::int AS n FROM transfer_lookups WHERE uid = $1', [uid]);
  if (r.rows[0].n > MAX_NEW_LOOKUPS) throw new TransferError(429, 'You looked up too many new recipients today. Please try again tomorrow.');
}

/** resolveRecipient for a person at the form: every miss and every new person counts against the daily limit. */
async function lookUpRecipient(db: Db, dir: UserDirectory, from: string, type: unknown, value: unknown): Promise<ResolvedRecipient> {
  let to: ResolvedRecipient;
  try {
    to = await resolveRecipient(db, dir, type, value);
  } catch (err) {
    // A typing mistake (wrong format) reveals nothing and is free.
    if (err instanceof TransferError && err.code) await countNewLookup(db, from);
    throw err;
  }
  if (to.uid === from) throw new TransferError(400, 'You cannot transfer to your own account');
  const known = await db.query('SELECT 1 FROM internal_transfers WHERE from_uid = $1 AND to_uid = $2 LIMIT 1', [from, to.uid]);
  if (!known.rowCount) await countNewLookup(db, from);
  return to;
}

/* ------------------------------------------------------------------ */
/* Confirmation token                                                  */
/* ------------------------------------------------------------------ */

interface TokenPayload {
  v: 1;
  from: string;
  to: string;
  via: RecipientType;
  asset: string;
  amount: string;
  note: string;
  nonce: string;
  exp: number;
}

const b64u = (b: Buffer) => b.toString('base64url');

function sign(secret: string, body: string): string {
  return b64u(crypto.createHmac('sha256', secret).update(`itx:${body}`).digest());
}

export function issueToken(secret: string, p: Omit<TokenPayload, 'v' | 'nonce' | 'exp'>, now = Date.now()): { token: string; expiresAt: number } {
  const payload: TokenPayload = { v: 1, ...p, nonce: b64u(crypto.randomBytes(16)), exp: now + CONFIRM_TTL_MS };
  const body = b64u(Buffer.from(JSON.stringify(payload)));
  return { token: `${body}.${sign(secret, body)}`, expiresAt: payload.exp };
}

export function readToken(secret: string, token: unknown, uid: string, now = Date.now()): TokenPayload {
  const [body, mac] = String(token || '').split('.');
  if (!body || !mac) throw new TransferError(400, 'Invalid confirmation');
  const expected = Buffer.from(sign(secret, body));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    throw new TransferError(400, 'Invalid confirmation');
  }
  const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TokenPayload;
  if (p.v !== 1 || p.from !== uid) throw new TransferError(400, 'Invalid confirmation');
  if (p.exp < now) throw new TransferError(400, 'Confirmation expired. Please review the transfer again.');
  return p;
}

/* ------------------------------------------------------------------ */
/* Limits                                                              */
/* ------------------------------------------------------------------ */

/** The rules for sending to other users. A Lema Gift follows them too and uses up the same daily cap. */
export async function checkLimits(db: Db, uid: string, assetCode: string, amount: bigint) {
  await assertCanSendOut(db, uid, (status, msg) => new TransferError(status, msg));
  const { global, assets } = await loadSettings(db);
  if (!global.enabled) throw new TransferError(400, 'Internal transfers are not enabled yet');
  const asset = assets.find((a) => a.asset === assetCode);
  if (!asset || !asset.is_active || !asset.enabled) throw new TransferError(400, `Transfers of ${assetCode} are not enabled`);
  if (amount <= 0n) throw new TransferError(400, 'Amount must be greater than 0');
  if (amount < BigInt(asset.min_amount)) throw new TransferError(400, 'Amount is below the minimum transfer');
  const used = await db.query<{ total: string; n: string }>(
    `SELECT (coalesce(sum(amount) FILTER (WHERE asset = $2), 0)
             + coalesce((SELECT sum(total - refunded) FROM gifts WHERE uid = $1 AND asset = $2 AND created_at > now() - interval '24 hours'), 0))::text AS total, count(*)::text AS n
       FROM internal_transfers WHERE from_uid = $1 AND created_at > now() - interval '24 hours' AND payout_batch IS NULL`,
    [uid, assetCode],
  );
  if (Number(used.rows[0].n) >= global.max_per_day) throw new TransferError(400, 'Daily number of transfers reached');
  if (BigInt(used.rows[0].total) + amount > BigInt(asset.daily_cap)) {
    throw new TransferError(400, 'Daily transfer limit reached for this asset');
  }
  return asset;
}

/* ------------------------------------------------------------------ */
/* Preview / confirm                                                   */
/* ------------------------------------------------------------------ */

export interface PreviewInput {
  uid: string;
  asset: string;
  amount: string; // human units
  recipientType?: string;
  recipient: string;
  note?: string;
}

export interface Preview {
  asset: string;
  amount: string; // smallest units
  decimals: number;
  fee: '0';
  recipient: { name: string; photoUrl: string; accountNo: string; via: RecipientType };
  confirmToken: string;
  expiresAt: number;
}

export async function previewTransfer(input: PreviewInput, dir: UserDirectory, secret: string, pool: pg.Pool = getPool()): Promise<Preview> {
  const assetCode = String(input.asset || '').trim().toUpperCase();
  const decimals = (await pool.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [assetCode])).rows[0]?.decimals;
  if (decimals === undefined) throw new TransferError(400, 'Unknown asset');
  let amount: bigint;
  try {
    amount = parseAmount(String(input.amount ?? ''), decimals);
  } catch (err) {
    throw new TransferError(400, (err as Error).message);
  }
  const note = String(input.note ?? '').trim();
  if (note.length > NOTE_MAX) throw new TransferError(400, `Note is longer than ${NOTE_MAX} characters`);
  await checkLimits(pool, input.uid, assetCode, amount);
  // Before the lookup, so an account without money learns nothing about other users.
  const balance = await getBalance(userAccount(input.uid, assetCode), pool);
  if (balance < amount) throw new TransferError(400, 'Insufficient balance');
  const to = await lookUpRecipient(pool, dir, input.uid, input.recipientType, input.recipient);
  const shown = await shownProfile(to.user, dir);
  const { token, expiresAt } = issueToken(secret, { from: input.uid, to: to.uid, via: to.via, asset: assetCode, amount: amount.toString(), note });
  return {
    asset: assetCode,
    amount: amount.toString(),
    decimals,
    fee: '0',
    recipient: { ...shown, accountNo: to.accountNo, via: to.via },
    confirmToken: token,
    expiresAt,
  };
}

export interface TransferRow {
  public_id: string;
  from_uid: string;
  to_uid: string;
  asset: string;
  amount: string;
  recipient_via: RecipientType;
  from_label: string;
  to_label: string;
  from_account_no: string;
  to_account_no: string;
  note: string | null;
  created_at: Date;
}

const ROW_COLS = `public_id, from_uid, to_uid, asset, amount::text AS amount, recipient_via, from_label, to_label,
                  from_account_no, to_account_no, note, created_at`;

export async function confirmTransfer(
  uid: string,
  token: unknown,
  dir: UserDirectory,
  secret: string,
  pool: pg.Pool = getPool(),
  proof: Proof = {},
): Promise<{ transfer: TransferRow; created: boolean }> {
  const p = readToken(secret, token, uid);
  const idempotencyKey = `itx:${p.nonce}`;
  const existing = async () => {
    const r = await pool.query<TransferRow>(
      `SELECT ${ROW_COLS} FROM internal_transfers t
        WHERE ledger_tx_id = (SELECT id FROM ledger_transactions WHERE idempotency_key = $1)`,
      [idempotencyKey],
    );
    return r.rows[0] || null;
  };
  const already = await existing();
  if (already) return { transfer: already, created: false };

  const [fromUser, toUser] = await Promise.all([dir.getUser(p.from), dir.getUser(p.to)]);
  if (!fromUser || fromUser.disabled) throw new TransferError(403, 'This account cannot send transfers');
  if (!toUser || toUser.disabled) throw new TransferError(400, 'This account cannot receive transfers');

  const [prices, shown, sender] = await Promise.all([loadSendPrices(pool, uid, p.asset), shownProfile(toUser, dir), shownProfile(fromUser, dir)]);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialise one sender's transfers so the daily limits cannot be raced.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`itx:${uid}`]);
    const amount = BigInt(p.amount);
    const asset = await checkLimits(client, uid, p.asset, amount);
    const [fromNo, toNo] = [await ensureAccountNo(client, p.from), await ensureAccountNo(client, p.to)];
    const sum = `${human(p.amount, asset.decimals)} ${p.asset}`;
    await guardSend(
      client,
      uid,
      {
        asset: p.asset,
        amount,
        action: `transfer:${p.nonce}`,
        message: `Transfer of ${sum} to ${shown.name}, account ${toNo}`,
      },
      prices,
      proof,
    );
    const publicId = `T${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const txId = await postTransactionInClient(client, {
      idempotencyKey,
      type: 'internal_transfer',
      createdBy: uid,
      reference: { transfer: publicId, to: p.to },
      legs: [
        { account: userAccount(p.from, p.asset), amount: -amount },
        { account: userAccount(p.to, p.asset), amount },
      ],
    });
    const row = await client.query<TransferRow>(
      `INSERT INTO internal_transfers
         (public_id, from_uid, to_uid, asset, amount, recipient_via, from_label, to_label, from_account_no, to_account_no, note, ledger_tx_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING ${ROW_COLS}`,
      [publicId, p.from, p.to, p.asset, p.amount, p.via, sender.name, shown.name, fromNo, toNo, p.note || null, txId],
    );
    await client.query('COMMIT');
    return { transfer: row.rows[0], created: true };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err instanceof TransferError || err instanceof SecurityError) throw err;
    if (err instanceof LedgerError && err.code === 'duplicate') {
      const again = await existing();
      if (again) return { transfer: again, created: false };
    }
    const le = toLedgerError(err);
    if (le.code === 'insufficient_funds') throw new TransferError(400, 'Insufficient balance');
    if (le.code === 'duplicate') throw new TransferError(409, 'This transfer was already submitted');
    throw le;
  } finally {
    client.release();
  }
}

/** Sent and received transfers, newest first, from the point of view of `uid`. */
export async function listTransfers(uid: string, limit = 50, pool: pg.Pool = getPool(), dir?: UserDirectory) {
  const r = await pool.query<TransferRow & { decimals: number }>(
    `SELECT ${ROW_COLS}, (SELECT decimals FROM assets WHERE code = internal_transfers.asset) AS decimals
       FROM internal_transfers WHERE from_uid = $1 OR to_uid = $1
      ORDER BY created_at DESC, id DESC LIMIT $2`,
    [uid, Math.min(Math.max(limit, 1), 200)],
  );
  const other = (t: TransferRow) => (t.from_uid === uid ? { id: t.public_id, uid: t.to_uid, label: t.to_label } : { id: t.public_id, uid: t.from_uid, label: t.from_label });
  const nameOf = dir ? await fullNames(r.rows.map(other), dir) : (_id: string, _uid: string, label: string) => label;
  return r.rows.map((t) => {
    const out = t.from_uid === uid;
    const o = other(t);
    const label = nameOf(o.id, o.uid, o.label);
    return {
      id: t.public_id,
      direction: out ? ('out' as const) : ('in' as const),
      asset: t.asset,
      decimals: t.decimals,
      amount: t.amount,
      counterparty: { label, accountNo: out ? t.to_account_no : t.from_account_no },
      via: t.recipient_via,
      note: t.note,
      createdAt: t.created_at,
    };
  });
}

/** Today's usage for the transfer form (per asset, rolling 24h). */
export async function usage(uid: string, pool: pg.Pool = getPool()) {
  const r = await pool.query<{ asset: string; total: string; n: string }>(
    `SELECT asset, sum(amount)::text AS total, sum(n)::text AS n FROM (
       SELECT asset, amount, 1 AS n FROM internal_transfers WHERE from_uid = $1 AND created_at > now() - interval '24 hours' AND payout_batch IS NULL
       UNION ALL
       SELECT asset, total - refunded, 0 FROM gifts WHERE uid = $1 AND created_at > now() - interval '24 hours'
     ) x GROUP BY asset`,
    [uid],
  );
  return {
    count: r.rows.reduce((s, x) => s + Number(x.n), 0),
    byAsset: Object.fromEntries(r.rows.map((x) => [x.asset, x.total])),
  };
}

/* ------------------------------------------------------------------ */
/* Admin                                                               */
/* ------------------------------------------------------------------ */

export interface AdminSettingsInput {
  enabled?: unknown;
  maxPerDay?: unknown;
  assets?: Array<{ asset?: unknown; enabled?: unknown; minAmount?: unknown; dailyCap?: unknown }>;
}

export async function updateSettings(input: AdminSettingsInput, adminUid: string, pool: pg.Pool = getPool()) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (input.enabled !== undefined || input.maxPerDay !== undefined) {
      const maxPerDay = input.maxPerDay === undefined ? null : Number(input.maxPerDay);
      if (maxPerDay !== null && (!Number.isInteger(maxPerDay) || maxPerDay < 1 || maxPerDay > 1000)) {
        throw new TransferError(400, 'Transfers per day must be 1-1000');
      }
      await client.query(
        `UPDATE internal_transfer_settings
            SET enabled = coalesce($1::boolean, enabled), max_per_day = coalesce($2::int, max_per_day), updated_by = $3, updated_at = now()
          WHERE id`,
        [typeof input.enabled === 'boolean' ? input.enabled : null, maxPerDay, adminUid],
      );
    }
    for (const a of input.assets || []) {
      const code = String(a.asset || '').toUpperCase();
      const dec = await client.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [code]);
      if (!dec.rowCount) throw new TransferError(404, `Unknown asset ${code}`);
      const d = dec.rows[0].decimals;
      const units = (v: unknown, field: string) => {
        if (v === undefined || v === null || v === '') return null;
        try {
          return parseAmount(String(v), d).toString();
        } catch (err) {
          throw new TransferError(400, `${code} ${field}: ${(err as Error).message}`);
        }
      };
      await client.query(
        `INSERT INTO internal_transfer_assets (asset, enabled, min_amount, daily_cap, updated_by)
         VALUES ($1, coalesce($2::boolean, false), coalesce($3::numeric, 0), coalesce($4::numeric, 0), $5)
         ON CONFLICT (asset) DO UPDATE
           SET enabled = coalesce($2::boolean, internal_transfer_assets.enabled),
               min_amount = coalesce($3::numeric, internal_transfer_assets.min_amount),
               daily_cap = coalesce($4::numeric, internal_transfer_assets.daily_cap),
               updated_by = $5, updated_at = now()`,
        [code, typeof a.enabled === 'boolean' ? a.enabled : null, units(a.minAmount, 'minimum'), units(a.dailyCap, 'daily cap'), adminUid],
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return loadSettings(pool);
}
