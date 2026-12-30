/**
 * Partner API: a project's own server moves a user's withdrawal to that user's Sepex account.
 *
 * The project keeps its own rules and admin approval; it calls us only after it approved the withdrawal.
 * Money comes from the project's exchange balance (a payout sender, see transfers/payouts.ts), so it is always
 * backed and stays within that sender's daily limits.
 *
 *   - `externalId` is the project's withdrawal id. The same id is paid once; a retry returns the first result.
 *   - A transfer to an existing account is final when the call returns. The webhook repeats it for the project's records.
 *   - A Telegram user without a Sepex account: the money is held ("pending") in the project's account and paid when
 *     that Telegram user signs in to Sepex. After CLAIM_DAYS it goes back to the project ("expired").
 *   - API keys carry a checksum, so a made-up key is refused without waking the database.
 */
import crypto from 'node:crypto';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { postTransactionInClient, toLedgerError, userAccount } from '../ledger/ledger.ts';
import { parseAmount } from '../payments/withdrawals.ts';
import { checkSender, payoutInfo, postPayoutLines, setPayoutSender, uidFromAccount } from '../transfers/payouts.ts';
import { labelOf, NOTE_MAX, resolveRecipient, TransferError, type ResolvedRecipient, type UserDirectory } from '../transfers/transfers.ts';

export const MAX_WEBHOOK_ATTEMPTS = 24;
const WEBHOOK_TIMEOUT_MS = 8000;
const WEBHOOK_BATCH = 20;
/** How long a transfer waits for its Telegram user to open Sepex. */
export const CLAIM_DAYS = 14;

export interface PartnerProject {
  id: string;
  sender_uid: string;
  enabled: boolean;
  webhook_url: string | null;
  secret_version: number;
}

const PROJECT_COLS = 'id, sender_uid, enabled, webhook_url, secret_version';
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const hmac = (secret: string, s: string) => crypto.createHmac('sha256', secret).update(s).digest('hex');

/* ------------------------------------------------------------------ */
/* keys                                                                */
/* ------------------------------------------------------------------ */

const keyChecksum = (serverSecret: string, random: string) => hmac(serverSecret, `partner-key:${random}`).slice(0, 12);

export function newApiKey(serverSecret: string): string {
  const random = crypto.randomBytes(24).toString('hex');
  return `spx_${random}_${keyChecksum(serverSecret, random)}`;
}

/** Shown to the project once, together with its API key. A new key also changes this secret. */
export const webhookSecret = (serverSecret: string, p: Pick<PartnerProject, 'id' | 'secret_version'>) =>
  `whsec_${hmac(serverSecret, `partner-webhook:${p.id}:${p.secret_version}`)}`;

const badKey = () => new TransferError(401, 'Invalid API key', 'invalid_api_key');

export async function authenticateKey(key: string, serverSecret: string, pool: pg.Pool = getPool()): Promise<PartnerProject> {
  const m = /^spx_([0-9a-f]{48})_([0-9a-f]{12})$/.exec(key);
  if (!m || !crypto.timingSafeEqual(Buffer.from(m[2]), Buffer.from(keyChecksum(serverSecret, m[1])))) throw badKey();
  const r = await pool.query<PartnerProject>(`SELECT ${PROJECT_COLS} FROM partner_projects WHERE key_hash = $1`, [sha256(key)]);
  if (!r.rowCount) throw badKey();
  if (!r.rows[0].enabled) throw new TransferError(403, 'This project is turned off', 'project_disabled');
  return r.rows[0];
}

/* ------------------------------------------------------------------ */
/* transfers                                                           */
/* ------------------------------------------------------------------ */

type PartnerRecipient = { type: 'telegram' | 'account'; value: string };

/** The type is always explicit: an 8-digit Telegram id looks exactly like an account number. */
export function parseRecipient(raw: unknown): PartnerRecipient {
  const r = (raw || {}) as Record<string, unknown>;
  const value = String(r.value ?? '').trim();
  if (r.type === 'telegram' && /^[1-9]\d{4,19}$/.test(value)) return { type: 'telegram', value };
  if (r.type === 'account' && /^\d{8}$/.test(value)) return { type: 'account', value };
  throw new TransferError(400, 'recipient must be {type: "telegram", value: numeric id} or {type: "account", value: 8 digits}', 'invalid_recipient');
}

interface TransferRow {
  external_id: string;
  asset: string;
  decimals: number;
  amount: string;
  recipient_type: 'telegram' | 'account';
  recipient_value: string;
  recipient_label: string;
  payout_batch: string | null;
  status: 'pending' | 'completed' | 'expired';
  note: string | null;
  expires_at: Date | null;
  created_at: Date;
}

export const human = (units: string, decimals: number) => {
  const s = units.padStart(decimals + 1, '0');
  const frac = decimals ? s.slice(-decimals).replace(/0+$/, '') : '';
  return `${decimals ? s.slice(0, -decimals) : s}${frac ? `.${frac}` : ''}`;
};

const view = (t: TransferRow) => ({
  externalId: t.external_id,
  status: t.status,
  transferId: t.payout_batch,
  asset: t.asset,
  amount: human(t.amount, t.decimals),
  recipient: { type: t.recipient_type, value: t.recipient_value, name: t.recipient_label || null },
  expiresAt: t.status === 'completed' || !t.expires_at ? null : new Date(t.expires_at).toISOString(),
  createdAt: new Date(t.created_at).toISOString(),
});
export type PartnerTransfer = ReturnType<typeof view>;

/** The ledger keys of a transfer all contain this, so each of its steps can post only once. */
const nonceOf = (projectId: string, externalId: string) => `api:${projectId}:${sha256(externalId)}`;
const heldAccount = (uid: string, asset: string) => userAccount(uid, asset, 'locked', 'partner_claim');

async function findTransfer(db: pg.Pool | pg.PoolClient, projectId: string, externalId: string): Promise<TransferRow | null> {
  const r = await db.query<TransferRow>(
    `SELECT t.external_id, t.asset, a.decimals, t.amount::text, t.recipient_type, t.recipient_value, t.recipient_label, t.payout_batch,
            t.status, t.note, t.expires_at, t.created_at
       FROM partner_transfers t JOIN assets a ON a.code = t.asset WHERE t.project_id = $1 AND t.external_id = $2`,
    [projectId, externalId],
  );
  return r.rows[0] ?? null;
}

export async function getPartnerTransfer(project: PartnerProject, externalId: string, pool: pg.Pool = getPool()): Promise<PartnerTransfer> {
  const t = await findTransfer(pool, project.id, externalId);
  if (!t) throw new TransferError(404, 'No transfer with this externalId', 'transfer_not_found');
  return view(t);
}

export async function createPartnerTransfer(
  project: PartnerProject,
  input: Record<string, unknown>,
  dir: UserDirectory,
  pool: pg.Pool = getPool(),
): Promise<{ transfer: PartnerTransfer; created: boolean }> {
  const externalId = typeof input.externalId === 'string' ? input.externalId : '';
  if (!/^[A-Za-z0-9._:-]{1,160}$/.test(externalId)) {
    throw new TransferError(400, 'externalId: 1-160 letters, digits or . _ : -', 'invalid_external_id');
  }
  if (typeof input.amount !== 'string') throw new TransferError(400, 'amount must be a string, e.g. "1500.5"', 'invalid_amount');
  const recipient = parseRecipient(input.recipient);
  const note = String(input.note ?? '').trim();
  if (note.length > NOTE_MAX) throw new TransferError(400, `note is longer than ${NOTE_MAX} characters`, 'invalid_note');
  const asset = String(input.asset || '').trim().toUpperCase();
  const dec = await pool.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [asset]);
  if (!dec.rowCount) throw new TransferError(400, 'Unknown asset', 'unknown_asset');
  let amount: bigint;
  try {
    amount = parseAmount(input.amount, dec.rows[0].decimals);
  } catch (err) {
    throw new TransferError(400, (err as Error).message, 'invalid_amount');
  }
  if (amount <= 0n) throw new TransferError(400, 'Amount must be greater than 0', 'invalid_amount');

  const same = (t: TransferRow) => {
    if (t.asset !== asset || BigInt(t.amount) !== amount || t.recipient_type !== recipient.type || t.recipient_value !== recipient.value) {
      throw new TransferError(409, 'This externalId was already used with other details', 'external_id_conflict');
    }
    return { transfer: view(t), created: false };
  };
  const already = await findTransfer(pool, project.id, externalId);
  if (already) return same(already);

  const from = await dir.getUser(project.sender_uid);
  if (!from || from.disabled) throw new TransferError(403, 'The project account cannot send', 'sender_disabled');
  const findRecipient = async (): Promise<ResolvedRecipient | null> => {
    try {
      return await resolveRecipient(pool, dir, recipient.type, recipient.value);
    } catch (err) {
      // No account yet: hold the money for this Telegram user. An unknown account number stays an error.
      if (recipient.type === 'telegram' && err instanceof TransferError && err.code === 'account_not_found') return null;
      throw err;
    }
  };
  const to = await findRecipient();
  if (to?.uid === project.sender_uid) throw new TransferError(400, 'The recipient is the project account itself', 'invalid_recipient');

  let result: { transfer: PartnerTransfer; created: boolean };
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    // The same lock as CSV payouts: one sender's limits cannot be raced, and one externalId is handled at a time.
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`payout:${project.sender_uid}`]);
    const raced = await findTransfer(c, project.id, externalId);
    if (raced) {
      await c.query('ROLLBACK');
      return same(raced);
    }
    const sender = await checkSender(c, project.sender_uid, asset, 1, amount);
    const nonce = nonceOf(project.id, externalId);
    let batch: string | null = null;
    if (to) {
      batch = await postPayoutLines(c, {
        from: project.sender_uid,
        senderLabel: sender.label,
        asset,
        nonce,
        lines: [{ to: to.uid, via: recipient.type, amount: amount.toString(), note, label: to.label }],
      });
    } else {
      await postTransactionInClient(c, {
        idempotencyKey: `claim-hold:${nonce}`,
        type: 'internal_transfer',
        createdBy: project.sender_uid,
        reference: { partnerProject: project.id, externalId, step: 'hold' },
        legs: [
          { account: userAccount(project.sender_uid, asset), amount: -amount },
          { account: heldAccount(project.sender_uid, asset), amount },
        ],
      });
    }
    await c.query(
      `INSERT INTO partner_transfers
         (project_id, external_id, asset, amount, recipient_type, recipient_value, recipient_label, to_uid, payout_batch, note, status, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CASE WHEN $11 = 'pending' THEN now() + make_interval(days => $12::int) END)`,
      [project.id, externalId, asset, amount.toString(), recipient.type, recipient.value, to?.label ?? '', to?.uid ?? null, batch, note || null,
        to ? 'completed' : 'pending', CLAIM_DAYS],
    );
    const transfer = view((await findTransfer(c, project.id, externalId))!);
    if (to && project.webhook_url) await queueWebhook(c, project.id, 'transfer.completed', transfer);
    await c.query('COMMIT');
    result = { transfer, created: true };
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    if (err instanceof TransferError) throw err;
    const le = toLedgerError(err);
    if (le.code === 'insufficient_funds') throw new TransferError(400, 'The project account has not enough balance', 'insufficient_balance');
    throw le;
  } finally {
    c.release();
  }
  if (!to) {
    // The person may have opened Sepex between our lookup and the hold; that sign-in could not see it yet.
    const now = await findRecipient().catch(() => null);
    if (now) {
      await claimHeldTransfers(recipient.value, now.uid, now.label, pool);
      result.transfer = await getPartnerTransfer(project, externalId, pool);
    }
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* held transfers                                                      */
/* ------------------------------------------------------------------ */

export interface ReceivedTransfer {
  asset: string;
  amount: string;
  from: string;
}

/**
 * Settles one held transfer: pays `to`, or without `to` returns it to the project once it has expired.
 * The row lock decides between two sign-ins, or a sign-in and the expiry; the loser gets null.
 */
async function settleHeld(pool: pg.Pool, rowId: string, to?: { uid: string; label: string }): Promise<ReceivedTransfer | null> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await c.query<{ project_id: string; external_id: string; asset: string; amount: string; note: string | null; sender_uid: string; webhook_url: string | null; label: string }>(
      `SELECT t.project_id, t.external_id, t.asset, t.amount::text, t.note, p.sender_uid, p.webhook_url, s.label
         FROM partner_transfers t JOIN partner_projects p ON p.id = t.project_id JOIN payout_senders s ON s.uid = p.sender_uid
        WHERE t.id = $1 AND t.status = 'pending' AND (t.expires_at > now()) = $2 FOR UPDATE OF t`,
      [rowId, Boolean(to)],
    );
    const t = r.rows[0];
    if (!t) {
      await c.query('ROLLBACK');
      return null;
    }
    const nonce = nonceOf(t.project_id, t.external_id);
    const held = heldAccount(t.sender_uid, t.asset);
    if (to) {
      const batch = await postPayoutLines(c, {
        from: t.sender_uid,
        senderLabel: t.label,
        asset: t.asset,
        nonce,
        lines: [{ to: to.uid, via: 'telegram', amount: t.amount, note: t.note || '', label: to.label }],
        source: held,
      });
      await c.query(
        `UPDATE partner_transfers SET status = 'completed', to_uid = $2, recipient_label = $3, payout_batch = $4, settled_at = now() WHERE id = $1`,
        [rowId, to.uid, to.label, batch],
      );
    } else {
      await postTransactionInClient(c, {
        idempotencyKey: `claim-return:${nonce}`,
        type: 'internal_transfer',
        createdBy: 'system',
        reference: { partnerProject: t.project_id, externalId: t.external_id, step: 'return' },
        legs: [
          { account: held, amount: -BigInt(t.amount) },
          { account: userAccount(t.sender_uid, t.asset), amount: BigInt(t.amount) },
        ],
      });
      await c.query(`UPDATE partner_transfers SET status = 'expired', settled_at = now() WHERE id = $1`, [rowId]);
    }
    const done = view((await findTransfer(c, t.project_id, t.external_id))!);
    if (t.webhook_url) await queueWebhook(c, t.project_id, to ? 'transfer.completed' : 'transfer.expired', done);
    await c.query('COMMIT');
    return { asset: done.asset, amount: done.amount, from: t.label };
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

/**
 * Pays everything held for this Telegram user to `uid`. Call it only after Telegram proved the id (a verified
 * sign-in or link) and with the account that id signs in to.
 */
export async function claimHeldTransfers(telegramId: string, uid: string, name: string, pool: pg.Pool = getPool()): Promise<ReceivedTransfer[]> {
  const rows = await pool.query<{ id: string }>(
    `SELECT id FROM partner_transfers WHERE recipient_value = $1 AND recipient_type = 'telegram' AND status = 'pending' AND expires_at > now() ORDER BY id LIMIT 50`,
    [telegramId],
  );
  const out: ReceivedTransfer[] = [];
  for (const { id } of rows.rows) {
    try {
      const got = await settleHeld(pool, id, { uid, label: labelOf({ uid, displayName: name }) });
      if (got) out.push(got);
    } catch (err) {
      console.error('[partners] claim failed; the next sign-in tries again', id, err);
    }
  }
  return out;
}

/** Returns held transfers whose time is over to their projects. Called by the hourly payments tick. */
export async function expireHeldTransfers(pool: pg.Pool = getPool()): Promise<number> {
  const rows = await pool.query<{ id: string }>(`SELECT id FROM partner_transfers WHERE status = 'pending' AND expires_at <= now() ORDER BY id LIMIT 200`);
  let n = 0;
  for (const { id } of rows.rows) {
    try {
      if (await settleHeld(pool, id)) n++;
    } catch (err) {
      console.error('[partners] expiry failed; the next run tries again', id, err);
    }
  }
  return n;
}

/** Does this person already have a Sepex account? The name is masked, so the project's user can recognise it. */
export async function lookupAccount(raw: unknown, dir: UserDirectory, pool: pg.Pool = getPool()) {
  const recipient = parseRecipient(raw);
  try {
    const to = await resolveRecipient(pool, dir, recipient.type, recipient.value);
    return { exists: true, name: to.label };
  } catch (err) {
    if (err instanceof TransferError && err.code === 'account_not_found') return { exists: false, name: null };
    throw err;
  }
}

/** The project's name, limits and balances (smallest units plus decimals), to check a setup. */
export async function partnerInfo(project: PartnerProject, pool: pg.Pool = getPool()) {
  const info = await payoutInfo(project.sender_uid, pool);
  const bal = await pool.query<{ asset: string; balance: string }>(
    `SELECT asset, balance::text FROM accounts WHERE owner_type = 'user' AND owner_id = $1 AND kind = 'available' AND sub = ''`,
    [project.sender_uid],
  );
  const balances = new Map(bal.rows.map((b) => [b.asset, b.balance]));
  return {
    project: project.id,
    name: info?.label ?? null,
    transfersToday: info?.linesToday ?? 0,
    maxTransfersPerDay: info?.maxLinesPerDay ?? 0,
    assets: (info?.assets ?? []).map((a) => ({
      asset: a.code,
      balance: human(balances.get(a.code) ?? '0', a.decimals),
      dailyLimit: human(a.dailyCap, a.decimals),
      usedToday: human(a.usedToday, a.decimals),
    })),
  };
}

export const MAX_HOLDINGS_IDS = 200;

/**
 * What the given Telegram users hold of one of the project's tokens. Only for projects an admin allowed, only for
 * tokens the project has a daily limit for, and only for ids the project asks for: it can never list Sepex users.
 * Ids without an account or without a balance are left out. The project's own account is never a holder.
 */
export async function partnerHoldings(project: PartnerProject, body: Record<string, unknown>, dir: UserDirectory, secret: string, pool: pg.Pool = getPool()) {
  const ids = body.telegramIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_HOLDINGS_IDS || !ids.every((v) => typeof v === 'string' && /^[1-9]\d{4,19}$/.test(v))) {
    throw new TransferError(400, `telegramIds must hold 1 to ${MAX_HOLDINGS_IDS} numeric Telegram ids as text`, 'invalid_request');
  }
  const allowed = await pool.query('SELECT 1 FROM partner_projects WHERE id = $1 AND read_holdings', [project.id]);
  if (!allowed.rowCount) throw new TransferError(403, 'Reading balances is not turned on for this project', 'holdings_disabled');
  const asset = (await payoutInfo(project.sender_uid, pool))?.assets.find((a) => a.code === body.asset);
  if (!asset) throw new TransferError(403, 'This token is not enabled for the project', 'asset_not_enabled');

  // The same account a transfer to this Telegram user goes to.
  const uidOf = new Map(await Promise.all([...new Set(ids as string[])].map(async (id) => [id, (await dir.linkedTelegramUid?.(id)) || `tg_${id}`] as const)));
  const rows = await pool.query<{ uid: string; available: string; staked: string }>(
    `SELECT owner_id AS uid, coalesce(sum(balance) FILTER (WHERE kind = 'available' AND sub = ''), 0)::text AS available,
            coalesce(sum(balance) FILTER (WHERE kind = 'staked'), 0)::text AS staked
       FROM accounts WHERE owner_type = 'user' AND asset = $1 AND owner_id = ANY($2) AND owner_id <> $3 GROUP BY owner_id`,
    [asset.code, [...new Set(uidOf.values())], project.sender_uid],
  );
  const byUid = new Map(rows.rows.map((r) => [r.uid, r]));
  return {
    asset: asset.code,
    holdings: [...uidOf].flatMap(([telegramId, uid]) => {
      const r = byUid.get(uid);
      if (!r || (r.available === '0' && r.staked === '0')) return [];
      // One account can have several Telegram ids. `account` is the same for all of them and says nothing else.
      const account = hmac(secret, `holdings:${project.id}:${uid}`).slice(0, 24);
      return [{ telegramId, account, available: human(r.available, asset.decimals), staked: human(r.staked, asset.decimals) }];
    }),
  };
}

/* ------------------------------------------------------------------ */
/* webhooks                                                            */
/* ------------------------------------------------------------------ */

export async function queueWebhook(db: pg.Pool | pg.PoolClient, projectId: string, type: 'transfer.completed' | 'transfer.expired' | 'return.created' | 'ping', data: unknown): Promise<string> {
  const id = `evt_${crypto.randomBytes(12).toString('hex')}`;
  await db.query('INSERT INTO partner_webhooks (event_id, project_id, payload) VALUES ($1, $2, $3)', [
    id,
    projectId,
    JSON.stringify({ id, type, createdAt: new Date().toISOString(), data }),
  ]);
  return id;
}

/** `Sepex-Signature` header: t = unix seconds, v1 = HMAC-SHA256(secret, `${t}.${raw body}`). */
export const signWebhook = (secret: string, body: string, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${hmac(secret, `${t}.${body}`)}`;

/** Only public https host names: no IP addresses, ports, credentials or internal names. */
export function parseWebhookUrl(raw: unknown): string | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const bad = () => new TransferError(400, 'Webhook address must be a public https:// address');
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw bad();
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' || u.port || u.username || u.password || s.length > 500) throw bad();
  if (!/^([a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(host) || /\.(internal|local|localhost|lan|home|arpa)$/.test(host)) throw bad();
  return u.toString();
}

/** 1, 5, 15, 30 minutes, then hourly. In practice the hourly payments tick or the next transfer sends them. */
const retryMinutes = (attempts: number) => [1, 5, 15, 30][attempts - 1] ?? 60;

/**
 * Sends the webhooks that are due. A row is claimed first, so two callers do not send it at the same time; if the
 * server stops in the middle it is sent again later (a project can see an event twice, never zero times).
 */
export async function deliverWebhooks(
  pool: pg.Pool = getPool(),
  serverSecret: string = (process.env.INTERNAL_TRANSFER_SECRET || process.env.TON_PROOF_SECRET || '').trim(),
  send: typeof fetch = fetch,
): Promise<{ delivered: number; failed: number }> {
  const out = { delivered: 0, failed: 0 };
  if (serverSecret.length < 32) return out;
  const due = await pool.query<{ id: string; event_id: string; payload: { type: string }; attempts: number; project_id: string; webhook_url: string | null; secret_version: number }>(
    `UPDATE partner_webhooks w SET attempts = w.attempts + 1, next_at = now() + interval '5 minutes'
       FROM partner_projects p
      WHERE p.id = w.project_id AND w.id IN (
        SELECT id FROM partner_webhooks WHERE state = 'pending' AND next_at <= now() ORDER BY id LIMIT ${WEBHOOK_BATCH} FOR UPDATE SKIP LOCKED)
      RETURNING w.id, w.event_id, w.payload, w.attempts, w.project_id, p.webhook_url, p.secret_version`,
  );
  await Promise.all(
    due.rows.map(async (w) => {
      let error: string | null = null;
      try {
        if (!w.webhook_url) throw new Error('no webhook address');
        const body = JSON.stringify(w.payload);
        const res = await send(w.webhook_url, {
          method: 'POST',
          redirect: 'manual',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'Sepex-Webhook/1',
            'Sepex-Event': w.payload.type,
            'Sepex-Signature': signWebhook(webhookSecret(serverSecret, { id: w.project_id, secret_version: w.secret_version }), body),
          },
          body,
          signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
        });
        await res.body?.cancel().catch(() => {});
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      } catch (err) {
        error = String((err as Error)?.message || err).slice(0, 300);
      }
      if (!error) {
        out.delivered++;
        await pool.query(`UPDATE partner_webhooks SET state = 'delivered', delivered_at = now(), last_error = NULL WHERE id = $1`, [w.id]);
        return;
      }
      out.failed++;
      await pool.query(
        `UPDATE partner_webhooks SET state = $2, last_error = $3, next_at = now() + make_interval(mins => $4::int) WHERE id = $1`,
        [w.id, w.attempts >= MAX_WEBHOOK_ATTEMPTS ? 'failed' : 'pending', error, retryMinutes(w.attempts)],
      );
    }),
  );
  return out;
}

/* ------------------------------------------------------------------ */
/* admin                                                               */
/* ------------------------------------------------------------------ */

export async function listPartnerProjects(pool: pg.Pool = getPool()) {
  const r = await pool.query<{
    id: string; enabled: boolean; read_holdings: boolean; webhook_url: string | null; key_hint: string | null; label: string; sender_enabled: boolean;
    account_no: string | null; transfers: string; held: string; last_at: Date | null; waiting: string; failed: string; last_error: string | null;
    returns: string; return_limits: { asset: string; cap: string; decimals: number }[];
  }>(
    `SELECT p.id, p.enabled, p.read_holdings, p.webhook_url, p.key_hint, s.label, s.enabled AS sender_enabled,
            (SELECT account_no FROM user_account_numbers WHERE uid = p.sender_uid) AS account_no,
            (SELECT count(*) FROM partner_transfers t WHERE t.project_id = p.id)::text AS transfers,
            (SELECT count(*) FROM partner_transfers t WHERE t.project_id = p.id AND t.status = 'pending')::text AS held,
            (SELECT max(created_at) FROM partner_transfers t WHERE t.project_id = p.id) AS last_at,
            (SELECT count(*) FROM partner_webhooks w WHERE w.project_id = p.id AND w.state = 'pending')::text AS waiting,
            (SELECT count(*) FROM partner_webhooks w WHERE w.project_id = p.id AND w.state = 'failed')::text AS failed,
            (SELECT last_error FROM partner_webhooks w WHERE w.project_id = p.id AND w.state <> 'delivered' ORDER BY id DESC LIMIT 1) AS last_error,
            (SELECT count(*) FROM partner_returns r WHERE r.project_id = p.id AND r.status = 'accepted')::text AS returns,
            (SELECT coalesce(json_agg(json_build_object('asset', l.asset, 'cap', l.daily_cap::text, 'decimals', a.decimals) ORDER BY l.asset), '[]')
               FROM partner_return_limits l JOIN assets a ON a.code = l.asset WHERE l.project_id = p.id AND l.daily_cap > 0) AS return_limits
       FROM partner_projects p JOIN payout_senders s ON s.uid = p.sender_uid ORDER BY p.created_at`,
  );
  return r.rows.map((p) => ({
    id: p.id,
    name: p.label,
    accountNo: p.account_no,
    enabled: p.enabled,
    readHoldings: p.read_holdings,
    senderEnabled: p.sender_enabled,
    keyHint: p.key_hint,
    webhookUrl: p.webhook_url,
    transfers: Number(p.transfers),
    transfersWaiting: Number(p.held),
    lastTransferAt: p.last_at,
    webhooksWaiting: Number(p.waiting),
    webhooksFailed: Number(p.failed),
    webhookError: p.last_error,
    returns: Number(p.returns),
    returnLimits: p.return_limits.map((l) => ({ asset: l.asset, dailyLimit: human(l.cap, l.decimals) })),
  }));
}

/**
 * One step for a new project: saves its account as a payout sender (name and daily limit), creates the project
 * switched off, and returns its keys, which are shown only now.
 */
export async function createPartnerProject(
  input: { name?: unknown; account?: unknown; asset?: unknown; dailyLimit?: unknown; webhookUrl?: unknown },
  adminUid: string,
  serverSecret: string,
  pool: pg.Pool = getPool(),
) {
  const url = parseWebhookUrl(input.webhookUrl);
  const name = String(input.name ?? '').trim();
  const uid = await uidFromAccount(pool, input.account);
  const taken = await pool.query<{ id: string }>('SELECT id FROM partner_projects WHERE sender_uid = $1', [uid]);
  if (taken.rowCount) throw new TransferError(409, 'This account already belongs to a project');
  await setPayoutSender({ user: uid, label: name, enabled: true, caps: [{ asset: input.asset, dailyCap: input.dailyLimit }] }, adminUid, pool);
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20);
  const id = `${slug || 'project'}-${crypto.randomBytes(3).toString('hex')}`;
  await pool.query('INSERT INTO partner_projects (id, sender_uid, webhook_url, updated_by) VALUES ($1, $2, $3, $4)', [id, uid, url, adminUid]);
  return { id, ...(await rotatePartnerKey(id, adminUid, serverSecret, pool)) };
}

/** Changes a project's webhook address or its on/off switch. */
export async function updatePartnerProject(input: { id?: unknown; enabled?: unknown; readHoldings?: unknown; webhookUrl?: unknown }, adminUid: string, pool: pg.Pool = getPool()) {
  const url = input.webhookUrl === undefined ? undefined : parseWebhookUrl(input.webhookUrl);
  const r = await pool.query(
    `UPDATE partner_projects SET enabled = coalesce($2::boolean, enabled), webhook_url = CASE WHEN $3 THEN $4 ELSE webhook_url END,
            read_holdings = coalesce($6::boolean, read_holdings), updated_by = $5, updated_at = now() WHERE id = $1`,
    [String(input.id ?? ''), typeof input.enabled === 'boolean' ? input.enabled : null, url !== undefined, url ?? null, adminUid, typeof input.readHoldings === 'boolean' ? input.readHoldings : null],
  );
  if (!r.rowCount) throw new TransferError(404, 'Project not found');
  return listPartnerProjects(pool);
}

/** A new API key and webhook secret. The old ones stop working at once; the new ones are shown only now. */
export async function rotatePartnerKey(id: unknown, adminUid: string, serverSecret: string, pool: pg.Pool = getPool()) {
  const key = newApiKey(serverSecret);
  const r = await pool.query<PartnerProject>(
    `UPDATE partner_projects SET secret_version = CASE WHEN key_hash IS NULL THEN secret_version ELSE secret_version + 1 END,
            key_hash = $2, key_hint = $3, updated_by = $4, updated_at = now() WHERE id = $1 RETURNING ${PROJECT_COLS}`,
    [String(id ?? ''), sha256(key), key.slice(-4), adminUid],
  );
  if (!r.rowCount) throw new TransferError(404, 'Project not found');
  return { apiKey: key, webhookSecret: webhookSecret(serverSecret, r.rows[0]) };
}

/** Sends a `ping` now and gives the webhooks that were given up on another round. */
export async function testPartnerWebhook(id: unknown, serverSecret: string, pool: pg.Pool = getPool(), send: typeof fetch = fetch) {
  const p = await pool.query<PartnerProject>(`SELECT ${PROJECT_COLS} FROM partner_projects WHERE id = $1`, [String(id ?? '')]);
  if (!p.rowCount) throw new TransferError(404, 'Project not found');
  if (!p.rows[0].webhook_url) throw new TransferError(400, 'Set a webhook address first');
  await pool.query(`UPDATE partner_webhooks SET state = 'pending', attempts = 0, next_at = now() WHERE project_id = $1 AND state = 'failed'`, [p.rows[0].id]);
  // Older waiting events go out with it, up to one batch.
  await pool.query(`UPDATE partner_webhooks SET next_at = now() WHERE project_id = $1 AND state = 'pending'`, [p.rows[0].id]);
  const event = await queueWebhook(pool, p.rows[0].id, 'ping', { project: p.rows[0].id });
  await deliverWebhooks(pool, serverSecret, send);
  const r = await pool.query<{ state: string; last_error: string | null }>('SELECT state, last_error FROM partner_webhooks WHERE event_id = $1', [event]);
  return { delivered: r.rows[0].state === 'delivered', error: r.rows[0].last_error };
}
