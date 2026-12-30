/**
 * Project payouts: a user the admin allowed (normally a listed project's owner) sends from their own
 * exchange balance to many users at once, fee-free and instant, like internal transfers but with their
 * own daily limits. A single send is a batch of one; a CSV is a batch of many.
 *
 * Two steps, like internal transfers:
 *   1. preview -> every line is checked (recipient found, amount valid); returns the lines, the total and a
 *                 signed confirmation token that carries the exact lines.
 *   2. confirm -> re-checks limits and balance, then posts every line in ONE database transaction
 *                 (all or nothing). The token's nonce is unique in payout_batches, so a batch can never be
 *                 sent twice.
 * Each line is an internal_transfers row (payout_batch set), so recipients see it in their history with
 * the sender's project name.
 */
import crypto from 'node:crypto';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { getBalance, postTransactionInClient, toLedgerError, userAccount, type AccountRef } from '../ledger/ledger.ts';
import { assertCanSendOut } from '../kyc/kyc.ts';
import { human } from '../payments/hotWallet.ts';
import { SecurityError } from '../security/controls.ts';
import { guardSend, loadSendPrices, type Proof } from '../security/guard.ts';
import { parseAmount } from '../payments/withdrawals.ts';
import {
  ensureAccountNo,
  labelOf,
  NOTE_MAX,
  resolveRecipient,
  TransferError,
  type RecipientType,
  type UserDirectory,
} from './transfers.ts';

export const MAX_LINES = 500;
export const PAYOUT_CONFIRM_TTL_MS = 10 * 60 * 1000;

type Db = pg.Pool | pg.PoolClient;

/* ------------------------------------------------------------------ */
/* sender settings                                                     */
/* ------------------------------------------------------------------ */

interface SenderRow {
  uid: string;
  enabled: boolean;
  label: string;
  max_per_day: number;
}

async function loadSender(db: Db, uid: string): Promise<SenderRow | null> {
  const r = await db.query<SenderRow>('SELECT uid, enabled, label, max_per_day FROM payout_senders WHERE uid = $1', [uid]);
  return r.rows[0] ?? null;
}

async function usedToday(db: Db, uid: string) {
  const r = await db.query<{ asset: string; total: string; n: string }>(
    // A held API transfer (partner_transfers.expires_at) counts on the day it was made, not again when it is claimed.
    `SELECT asset, sum(amount)::text AS total, count(*)::text AS n FROM (
       SELECT i.asset, i.amount FROM internal_transfers i
        WHERE i.from_uid = $1 AND i.payout_batch IS NOT NULL AND i.created_at > now() - interval '24 hours'
          AND NOT EXISTS (SELECT 1 FROM payout_batches b WHERE b.public_id = i.payout_batch AND b.nonce LIKE 'task:%') -- task rewards have their own limit
          AND NOT EXISTS (SELECT 1 FROM partner_transfers h WHERE h.payout_batch = i.payout_batch AND h.expires_at IS NOT NULL)
       UNION ALL
       SELECT t.asset, t.amount FROM partner_transfers t JOIN partner_projects p ON p.id = t.project_id
        WHERE p.sender_uid = $1 AND t.expires_at IS NOT NULL AND t.created_at > now() - interval '24 hours'
     ) x GROUP BY asset`,
    [uid],
  );
  return {
    lines: r.rows.reduce((s, x) => s + Number(x.n), 0),
    byAsset: new Map(r.rows.map((x) => [x.asset, BigInt(x.total)])),
  };
}

/** What the sender's payout page shows. null = this user may not send payouts. */
export async function payoutInfo(uid: string, pool: pg.Pool = getPool()) {
  const s = await loadSender(pool, uid);
  if (!s) return null;
  const [caps, used] = await Promise.all([
    pool.query<{ asset: string; decimals: number; daily_cap: string }>(
      `SELECT c.asset, a.decimals, c.daily_cap::text FROM payout_sender_caps c JOIN assets a ON a.code = c.asset
        WHERE c.uid = $1 AND c.daily_cap > 0 ORDER BY c.asset`,
      [uid],
    ),
    usedToday(pool, uid),
  ]);
  return {
    enabled: s.enabled,
    label: s.label,
    maxLinesPerDay: s.max_per_day,
    linesToday: used.lines,
    assets: caps.rows.map((c) => ({
      code: c.asset,
      decimals: c.decimals,
      dailyCap: c.daily_cap,
      usedToday: (used.byAsset.get(c.asset) ?? 0n).toString(),
    })),
  };
}

export async function checkSender(db: Db, uid: string, asset: string, lines: number, total: bigint) {
  await assertCanSendOut(db, uid, (status, msg) => new TransferError(status, msg, 'sender_blocked'));
  const s = await loadSender(db, uid);
  if (!s || !s.enabled) throw new TransferError(403, 'Payouts are not enabled for this account', 'sender_disabled');
  const cap = await db.query<{ daily_cap: string }>('SELECT daily_cap::text FROM payout_sender_caps WHERE uid = $1 AND asset = $2', [uid, asset]);
  const dailyCap = BigInt(cap.rows[0]?.daily_cap ?? 0);
  if (dailyCap <= 0n) throw new TransferError(400, `Payouts of ${asset} are not enabled for this account`, 'asset_not_allowed');
  const used = await usedToday(db, uid);
  if (used.lines + lines > s.max_per_day) throw new TransferError(400, `Daily payout lines reached (${s.max_per_day} per 24 hours)`, 'daily_count_limit');
  if ((used.byAsset.get(asset) ?? 0n) + total > dailyCap) throw new TransferError(400, `Daily payout limit for ${asset} reached`, 'daily_amount_limit');
  return s;
}

/* ------------------------------------------------------------------ */
/* input                                                               */
/* ------------------------------------------------------------------ */

export interface RawLine {
  recipient: string;
  amount: string;
  note?: string;
}

/**
 * CSV / pasted text: one line per payment, "recipient,amount[,note]". Commas, semicolons or tabs separate;
 * an optional header line ("recipient,amount,...") and empty lines are skipped.
 */
export function parseCsv(text: string): RawLine[] {
  const out: RawLine[] = [];
  for (const raw of text.replace(/^﻿/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/[,;\t]/).map((x) => x.trim().replace(/^"(.*)"$/, '$1'));
    if (!out.length && /^(recipient|to|account|user)/i.test(parts[0]) && !/\d/.test(parts[1] || '')) continue; // header
    out.push({ recipient: parts[0] || '', amount: parts[1] || '', note: parts.slice(2).join(', ') || undefined });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* token                                                               */
/* ------------------------------------------------------------------ */

interface PayoutToken {
  v: 1;
  from: string;
  asset: string;
  /** [recipient uid, via, amount (smallest units), note] */
  lines: [string, RecipientType, string, string][];
  nonce: string;
  exp: number;
}

const sign = (secret: string, body: string) => crypto.createHmac('sha256', secret).update(`payout:${body}`).digest('base64url');

function issue(secret: string, p: Omit<PayoutToken, 'v' | 'nonce' | 'exp'>, now = Date.now()) {
  const payload: PayoutToken = { v: 1, ...p, nonce: crypto.randomBytes(16).toString('base64url'), exp: now + PAYOUT_CONFIRM_TTL_MS };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return { token: `${body}.${sign(secret, body)}`, expiresAt: payload.exp };
}

function read(secret: string, token: unknown, uid: string, now = Date.now()): PayoutToken {
  const [body, mac] = String(token || '').split('.');
  if (!body || !mac) throw new TransferError(400, 'Invalid confirmation');
  const a = Buffer.from(sign(secret, body));
  const b = Buffer.from(mac);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new TransferError(400, 'Invalid confirmation');
  const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as PayoutToken;
  if (p.v !== 1 || p.from !== uid) throw new TransferError(400, 'Invalid confirmation');
  if (p.exp < now) throw new TransferError(400, 'Confirmation expired. Please check the payout again.');
  return p;
}

/* ------------------------------------------------------------------ */
/* preview / confirm                                                   */
/* ------------------------------------------------------------------ */

export interface PreviewLine {
  line: number;
  recipient: string;
  amount: string;
  note: string | null;
  ok: boolean;
  error?: string;
  label?: string;
  accountNo?: string;
}

/**
 * Checks every line. When any line is wrong nothing can be sent yet: the answer lists the errors per line
 * and has no confirmToken.
 */
export async function previewPayout(
  uid: string,
  input: { asset?: unknown; lines?: unknown; csv?: unknown },
  dir: UserDirectory,
  secret: string,
  pool: pg.Pool = getPool(),
) {
  const asset = String(input.asset || '').trim().toUpperCase();
  const dec = await pool.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [asset]);
  if (!dec.rowCount) throw new TransferError(400, 'Unknown asset');
  const decimals = dec.rows[0].decimals;
  const raw: RawLine[] =
    typeof input.csv === 'string' && input.csv.trim()
      ? parseCsv(input.csv)
      : Array.isArray(input.lines)
        ? (input.lines as Record<string, unknown>[]).map((l) => ({
            recipient: String(l?.recipient ?? ''),
            amount: String(l?.amount ?? ''),
            note: l?.note ? String(l.note) : undefined,
          }))
        : [];
  if (!raw.length) throw new TransferError(400, 'Add at least one recipient');
  if (raw.length > MAX_LINES) throw new TransferError(400, `At most ${MAX_LINES} lines in one payout`);

  const lines: PreviewLine[] = [];
  const signed: PayoutToken['lines'] = [];
  let total = 0n;
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i];
    const note = (r.note || '').trim();
    const row: PreviewLine = { line: i + 1, recipient: r.recipient.trim(), amount: r.amount.trim(), note: note || null, ok: false };
    lines.push(row);
    try {
      if (note.length > NOTE_MAX) throw new TransferError(400, `Note is longer than ${NOTE_MAX} characters`);
      let amount: bigint;
      try {
        amount = parseAmount(row.amount, decimals);
      } catch (err) {
        throw new TransferError(400, (err as Error).message);
      }
      if (amount <= 0n) throw new TransferError(400, 'Amount must be greater than 0');
      const to = await resolveRecipient(pool, dir, 'auto', row.recipient);
      if (to.uid === uid) throw new TransferError(400, 'This is your own account');
      row.ok = true;
      row.label = to.label;
      row.accountNo = to.accountNo;
      total += amount;
      signed.push([to.uid, to.via, amount.toString(), note]);
    } catch (err) {
      if (!(err instanceof TransferError)) throw err;
      row.error = err.message;
    }
  }
  const okAll = lines.every((l) => l.ok);
  const sender = await checkSender(pool, uid, asset, raw.length, total);
  const balance = await getBalance(userAccount(uid, asset), pool);
  const problems: string[] = [];
  if (balance < total) problems.push('Insufficient balance');
  const ready = okAll && !problems.length;
  const tok = ready ? issue(secret, { from: uid, asset, lines: signed }) : null;
  return {
    asset,
    decimals,
    senderLabel: sender.label,
    lines,
    count: lines.length,
    errors: lines.filter((l) => !l.ok).length,
    total: total.toString(),
    balance: balance.toString(),
    fee: '0',
    problems,
    confirmToken: tok?.token ?? null,
    expiresAt: tok?.expiresAt ?? null,
  };
}

export interface PayoutLine {
  to: string;
  via: RecipientType;
  /** smallest units */
  amount: string;
  note: string;
  /** masked recipient name */
  label: string;
}

/**
 * Posts one batch inside the caller's transaction and returns its id. The caller holds the sender's lock
 * (`payout:<uid>`) and has run checkSender. The nonce is unique in payout_batches, so it can post only once.
 * `source` is where the money comes from: the sender's available balance unless it was already held elsewhere.
 */
export async function postPayoutLines(
  c: pg.PoolClient,
  p: { from: string; senderLabel: string; asset: string; nonce: string; lines: PayoutLine[]; source?: AccountRef },
): Promise<string> {
  const total = p.lines.reduce((s, l) => s + BigInt(l.amount), 0n);
  const batchId = `P${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  await c.query(`INSERT INTO payout_batches (public_id, nonce, sender_uid, asset, lines, total) VALUES ($1, $2, $3, $4, $5, $6)`, [
    batchId,
    p.nonce,
    p.from,
    p.asset,
    p.lines.length,
    total.toString(),
  ]);
  const fromNo = await ensureAccountNo(c, p.from);
  for (let i = 0; i < p.lines.length; i++) {
    const l = p.lines[i];
    const amount = BigInt(l.amount);
    const txId = await postTransactionInClient(c, {
      idempotencyKey: `payout:${p.nonce}:${i}`,
      type: 'internal_transfer',
      createdBy: p.from,
      reference: { payout: batchId, line: i + 1, to: l.to },
      legs: [
        { account: p.source ?? userAccount(p.from, p.asset), amount: -amount },
        { account: userAccount(l.to, p.asset), amount },
      ],
    });
    await c.query(
      `INSERT INTO internal_transfers
         (public_id, from_uid, to_uid, asset, amount, recipient_via, from_label, to_label, from_account_no, to_account_no, note,
          ledger_tx_id, payout_batch)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [`${batchId}-${i + 1}`, p.from, l.to, p.asset, l.amount, l.via, p.senderLabel, l.label, fromNo, await ensureAccountNo(c, l.to), l.note || null, txId, batchId],
    );
  }
  return batchId;
}

export async function confirmPayout(uid: string, token: unknown, dir: UserDirectory, secret: string, pool: pg.Pool = getPool(), proof: Proof = {}) {
  const p = read(secret, token, uid);
  const existing = await pool.query<{ public_id: string; lines: number; total: string }>(
    'SELECT public_id, lines, total::text FROM payout_batches WHERE nonce = $1',
    [p.nonce],
  );
  if (existing.rowCount) return { batch: { id: existing.rows[0].public_id, lines: existing.rows[0].lines, total: existing.rows[0].total, asset: p.asset }, created: false };

  const from = await dir.getUser(uid);
  if (!from || from.disabled) throw new TransferError(403, 'This account cannot send');
  const recipients = new Map<string, Awaited<ReturnType<UserDirectory['getUser']>>>();
  for (const [to] of p.lines) {
    if (!recipients.has(to)) recipients.set(to, await dir.getUser(to));
    const u = recipients.get(to);
    if (!u || u.disabled) throw new TransferError(400, 'A recipient can no longer receive transfers. Check the payout again.');
  }
  const total = p.lines.reduce((s, l) => s + BigInt(l[2]), 0n);

  const prices = await loadSendPrices(pool, uid, p.asset);
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`payout:${uid}`]);
    const sender = await checkSender(c, uid, p.asset, p.lines.length, total);
    const { decimals } = (await c.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [p.asset])).rows[0];
    const sum = `${human(total.toString(), decimals)} ${p.asset}`;
    await guardSend(
      c,
      uid,
      { asset: p.asset, amount: total, action: `payout:${p.nonce}`, message: `Payout of ${sum} to ${p.lines.length} recipient(s)` },
      prices,
      proof,
    );
    const batchId = await postPayoutLines(c, {
      from: uid,
      senderLabel: sender.label,
      asset: p.asset,
      nonce: p.nonce,
      lines: p.lines.map(([to, via, amount, note]) => ({ to, via, amount, note, label: labelOf(recipients.get(to)!) })),
    });
    await c.query('COMMIT');
    return { batch: { id: batchId, lines: p.lines.length, total: total.toString(), asset: p.asset }, created: true };
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    if (err instanceof TransferError || err instanceof SecurityError) throw err;
    const le = toLedgerError(err);
    if (le.code === 'insufficient_funds') throw new TransferError(400, 'Insufficient balance');
    if ((err as { code?: string }).code === '23505') {
      // the same batch was confirmed at the same moment by another request
      const again = await pool.query<{ public_id: string; lines: number; total: string }>(
        'SELECT public_id, lines, total::text FROM payout_batches WHERE nonce = $1',
        [p.nonce],
      );
      if (again.rowCount) return { batch: { id: again.rows[0].public_id, lines: again.rows[0].lines, total: again.rows[0].total, asset: p.asset }, created: false };
    }
    throw le;
  } finally {
    c.release();
  }
}

export async function listPayoutBatches(uid: string, pool: pg.Pool = getPool()) {
  const r = await pool.query<{ public_id: string; asset: string; decimals: number; lines: number; total: string; created_at: Date }>(
    `SELECT b.public_id, b.asset, a.decimals, b.lines, b.total::text, b.created_at
       FROM payout_batches b JOIN assets a ON a.code = b.asset WHERE b.sender_uid = $1 AND b.nonce NOT LIKE 'task:%' ORDER BY b.id DESC LIMIT 50`,
    [uid],
  );
  return r.rows.map((b) => ({ id: b.public_id, asset: b.asset, decimals: b.decimals, lines: b.lines, total: b.total, createdAt: b.created_at }));
}

/* ------------------------------------------------------------------ */
/* admin                                                               */
/* ------------------------------------------------------------------ */

/** Finds a user by their 8-digit account number, or takes a uid as is. */
export async function uidFromAccount(db: Db, who: unknown): Promise<string> {
  const v = String(who ?? '').trim();
  if (/^\d{8}$/.test(v)) {
    const r = await db.query<{ uid: string }>('SELECT uid FROM user_account_numbers WHERE account_no = $1', [v]);
    if (!r.rowCount) throw new TransferError(404, 'No account with this number');
    return r.rows[0].uid;
  }
  if (!v || v.length > 128) throw new TransferError(400, 'Enter an account number or user id');
  return v;
}

export async function setPayoutSender(
  input: { user?: unknown; enabled?: unknown; label?: unknown; maxPerDay?: unknown; caps?: unknown },
  adminUid: string,
  pool: pg.Pool = getPool(),
) {
  const uid = await uidFromAccount(pool, input.user);
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const cur = await loadSender(c, uid);
    const label = input.label !== undefined ? String(input.label).trim() : cur?.label;
    if (!label || label.length > 40) throw new TransferError(400, 'Name shown to recipients: 1-40 characters');
    const maxPerDay = input.maxPerDay !== undefined && input.maxPerDay !== '' ? Number(input.maxPerDay) : (cur?.max_per_day ?? 1000);
    if (!Number.isInteger(maxPerDay) || maxPerDay < 1 || maxPerDay > 100000) throw new TransferError(400, 'Lines per day must be 1-100000');
    const enabled = typeof input.enabled === 'boolean' ? input.enabled : (cur?.enabled ?? true);
    await c.query(
      `INSERT INTO payout_senders (uid, enabled, label, max_per_day, updated_by) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (uid) DO UPDATE SET enabled = EXCLUDED.enabled, label = EXCLUDED.label, max_per_day = EXCLUDED.max_per_day,
         updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [uid, enabled, label, maxPerDay, adminUid],
    );
    for (const cap of Array.isArray(input.caps) ? (input.caps as Record<string, unknown>[]) : []) {
      const code = String(cap.asset || '').toUpperCase();
      const d = await c.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [code]);
      if (!d.rowCount) throw new TransferError(404, `Unknown asset ${code}`);
      let units: bigint;
      try {
        units = parseAmount(String(cap.dailyCap ?? '0'), d.rows[0].decimals);
      } catch (err) {
        throw new TransferError(400, `${code} daily limit: ${(err as Error).message}`);
      }
      await c.query(
        `INSERT INTO payout_sender_caps (uid, asset, daily_cap, updated_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (uid, asset) DO UPDATE SET daily_cap = EXCLUDED.daily_cap, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [uid, code, units.toString(), adminUid],
      );
    }
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
  return listPayoutSenders(pool);
}

export async function listPayoutSenders(pool: pg.Pool = getPool()) {
  const r = await pool.query<{
    uid: string;
    enabled: boolean;
    label: string;
    max_per_day: number;
    account_no: string | null;
    caps: { asset: string; daily_cap: string; decimals: number }[] | null;
  }>(
    `SELECT s.uid, s.enabled, s.label, s.max_per_day,
            (SELECT n.account_no FROM user_account_numbers n WHERE n.uid = s.uid) AS account_no,
            (SELECT json_agg(json_build_object('asset', c.asset, 'daily_cap', c.daily_cap::text, 'decimals', a.decimals) ORDER BY c.asset)
               FROM payout_sender_caps c JOIN assets a ON a.code = c.asset WHERE c.uid = s.uid) AS caps
       FROM payout_senders s ORDER BY s.updated_at DESC`,
  );
  return r.rows.map((s) => ({
    uid: s.uid,
    accountNo: s.account_no,
    enabled: s.enabled,
    label: s.label,
    maxPerDay: s.max_per_day,
    caps: (s.caps || []).map((c) => ({ asset: c.asset, dailyCap: c.daily_cap, decimals: c.decimals })),
  }));
}
