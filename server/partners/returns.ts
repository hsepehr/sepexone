/**
 * Returns: a Sepex user sends tokens back to a project, to the project account of the SAME Telegram user.
 *
 *   pending   the amount is locked in the user's own Sepex account; the project was told by webhook
 *   accepted  the project's server took it: the amount is in the project's Sepex account, so its credit is backed
 *   refunded  the project refused it (e.g. it does not know this Telegram user) or did not answer in RETURN_HOURS
 *
 * Sepex is independent of its projects: only users an admin allowed for a project can use this, or even see it.
 * The user never types a recipient: the Telegram id is the one Telegram proved at sign-in or linking.
 * Each step has its own ledger key and runs under the row lock, so a return is settled exactly once.
 */
import crypto from 'node:crypto';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { postTransactionInClient, toLedgerError, userAccount } from '../ledger/ledger.ts';
import { assertCanSendOut } from '../kyc/kyc.ts';
import { SecurityError } from '../security/controls.ts';
import { guardSend, loadSendPrices, type Proof } from '../security/guard.ts';
import { parseAmount } from '../payments/withdrawals.ts';
import { uidFromAccount } from '../transfers/payouts.ts';
import { TransferError, type UserDirectory } from '../transfers/transfers.ts';
import { human, queueWebhook, type PartnerProject } from './partners.ts';

export const RETURN_HOURS = 24;
export const RETURNS_PER_DAY = 5;
/** Projects keep balances with few decimals; a finer amount could not be credited exactly. */
export const RETURN_DECIMALS = 4;

interface ReturnRow {
  public_id: string;
  project_id: string;
  project_name: string;
  sender_uid: string;
  webhook_url: string | null;
  from_uid: string;
  telegram_id: string;
  asset: string;
  decimals: number;
  amount: string;
  status: 'pending' | 'accepted' | 'refunded';
  reason: string | null;
  created_at: Date;
  expires_at: Date;
}
const SELECT = `SELECT r.public_id, r.project_id, s.label AS project_name, p.sender_uid, p.webhook_url, r.from_uid, r.telegram_id, r.asset,
         a.decimals, r.amount::text, r.status, r.reason, r.created_at, r.expires_at
    FROM partner_returns r JOIN partner_projects p ON p.id = r.project_id JOIN payout_senders s ON s.uid = p.sender_uid JOIN assets a ON a.code = r.asset`;

/** What the project's server sees. */
const view = (r: ReturnRow) => ({
  returnId: r.public_id,
  status: r.status,
  asset: r.asset,
  amount: human(r.amount, r.decimals),
  telegramId: r.telegram_id,
  reason: r.reason,
  createdAt: new Date(r.created_at).toISOString(),
  expiresAt: r.status === 'pending' ? new Date(r.expires_at).toISOString() : null,
});
export type PartnerReturn = ReturnType<typeof view>;

/** What the user sees. */
const userRow = (r: ReturnRow) => ({
  id: r.public_id,
  project: r.project_name,
  telegramId: r.telegram_id,
  asset: r.asset,
  decimals: r.decimals,
  amount: r.amount,
  status: r.status,
  reason: r.reason,
  createdAt: r.created_at,
});

const lockedAccount = (uid: string, asset: string) => userAccount(uid, asset, 'locked', 'partner_return');

async function usedToday(db: pg.Pool | pg.PoolClient, projectId: string, asset: string): Promise<bigint> {
  const r = await db.query<{ total: string }>(
    `SELECT coalesce(sum(amount), 0)::text AS total FROM partner_returns
      WHERE project_id = $1 AND asset = $2 AND status <> 'refunded' AND created_at > now() - interval '24 hours'`,
    [projectId, asset],
  );
  return BigInt(r.rows[0].total);
}

/** Projects this user may send to now, with the tokens and what is left of today's limit. Empty for everyone an admin did not allow. */
export async function returnOptions(uid: string, pool: pg.Pool = getPool()) {
  const r = await pool.query<{ id: string; name: string; asset: string; decimals: number; daily_cap: string; used: string }>(
    `SELECT p.id, s.label AS name, l.asset, a.decimals, l.daily_cap::text,
            (SELECT coalesce(sum(t.amount), 0) FROM partner_returns t WHERE t.project_id = p.id AND t.asset = l.asset
               AND t.status <> 'refunded' AND t.created_at > now() - interval '24 hours')::text AS used
       FROM partner_return_limits l JOIN partner_projects p ON p.id = l.project_id JOIN payout_senders s ON s.uid = p.sender_uid
       JOIN assets a ON a.code = l.asset JOIN partner_return_users u ON u.project_id = p.id AND u.uid = $1 AND u.allowed
      WHERE l.daily_cap > 0 AND p.enabled AND p.key_hash IS NOT NULL AND p.webhook_url IS NOT NULL ORDER BY p.created_at, l.asset`,
    [uid],
  );
  const out: { id: string; name: string; assets: { code: string; decimals: number; leftToday: string }[] }[] = [];
  for (const x of r.rows) {
    let p = out.find((o) => o.id === x.id);
    if (!p) out.push((p = { id: x.id, name: x.name, assets: [] }));
    const left = BigInt(x.daily_cap) - BigInt(x.used);
    p.assets.push({ code: x.asset, decimals: x.decimals, leftToday: (left > 0n ? left : 0n).toString() });
  }
  return out;
}

export async function listUserReturns(uid: string, limit = 50, pool: pg.Pool = getPool()) {
  const r = await pool.query<ReturnRow>(`${SELECT} WHERE r.from_uid = $1 ORDER BY r.id DESC LIMIT $2`, [uid, limit]);
  return r.rows.map(userRow);
}

/**
 * One Sepex account can have several linked Telegram ids. The project knows the one it already paid on Sepex, so that
 * one is used; otherwise the first of `linked` (newest link first).
 */
export async function pickTelegramId(uid: string, linked: string[], pool: pg.Pool = getPool()): Promise<string | null> {
  if (linked.length < 2) return linked[0] ?? null;
  const r = await pool.query<{ id: string }>(
    `SELECT recipient_value AS id FROM partner_transfers
      WHERE to_uid = $1 AND recipient_type = 'telegram' AND status = 'completed' AND recipient_value = ANY($2) ORDER BY id DESC LIMIT 1`,
    [uid, linked],
  );
  return r.rows[0]?.id ?? linked[0];
}

/** `telegramId` must come from the server's own record of a verified Telegram sign-in or link, never from the request. */
export async function createReturn(
  input: { uid: string; telegramId: string | null; projectId: unknown; asset: unknown; amount: unknown; requestKey: unknown; proof?: Proof },
  dir: UserDirectory,
  pool: pg.Pool = getPool(),
) {
  const { uid, telegramId } = input;
  if (!telegramId || !/^[1-9]\d{4,19}$/.test(telegramId)) throw new TransferError(400, 'Link your Telegram account first', 'telegram_required');
  const key = String(input.requestKey ?? '');
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(key)) throw new TransferError(400, 'Invalid request key', 'invalid_request');
  const projectId = String(input.projectId ?? '');
  const asset = String(input.asset ?? '').trim().toUpperCase();
  const already = async (db: pg.Pool | pg.PoolClient) => (await db.query<ReturnRow>(`${SELECT} WHERE r.from_uid = $1 AND r.request_key = $2`, [uid, key])).rows[0];
  const first = await already(pool);
  if (first) return { transfer: userRow(first), created: false };

  const dec = await pool.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [asset]);
  if (!dec.rowCount) throw new TransferError(400, 'Unknown asset', 'unknown_asset');
  const text = String(input.amount ?? '').trim();
  if ((text.split('.')[1] || '').replace(/0+$/, '').length > RETURN_DECIMALS) {
    throw new TransferError(400, `Amount can have at most ${RETURN_DECIMALS} decimals`, 'invalid_amount');
  }
  let amount: bigint;
  try {
    amount = parseAmount(text, dec.rows[0].decimals);
  } catch (err) {
    throw new TransferError(400, (err as Error).message, 'invalid_amount');
  }
  if (amount <= 0n) throw new TransferError(400, 'Amount must be greater than 0', 'invalid_amount');
  const user = await dir.getUser(uid);
  if (!user || user.disabled) throw new TransferError(403, 'This account cannot send transfers', 'account_disabled');

  const prices = await loadSendPrices(pool, uid, asset);
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    // One project's returns are created one at a time, so its daily limit and the user's count cannot be raced.
    await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`return:${projectId}`]);
    const raced = await already(c);
    if (raced) {
      await c.query('ROLLBACK');
      return { transfer: userRow(raced), created: false };
    }
    await assertCanSendOut(c, uid, (status, msg) => new TransferError(status, msg, 'sender_blocked'));
    const p = await c.query<{ sender_uid: string; daily_cap: string; label: string }>(
      `SELECT p.sender_uid, l.daily_cap::text, (SELECT label FROM payout_senders s WHERE s.uid = p.sender_uid) AS label FROM partner_projects p JOIN partner_return_limits l ON l.project_id = p.id AND l.asset = $2
         JOIN partner_return_users u ON u.project_id = p.id AND u.uid = $3 AND u.allowed
        WHERE p.id = $1 AND p.enabled AND p.key_hash IS NOT NULL AND p.webhook_url IS NOT NULL AND l.daily_cap > 0`,
      [projectId, asset, uid],
    );
    if (!p.rowCount) throw new TransferError(400, 'This transfer is not available now', 'not_available');
    if (p.rows[0].sender_uid === uid) throw new TransferError(400, 'This is the project account itself', 'invalid_request');
    const mine = await c.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM partner_returns WHERE project_id = $1 AND from_uid = $2 AND created_at > now() - interval '24 hours'`,
      [projectId, uid],
    );
    if (Number(mine.rows[0].n) >= RETURNS_PER_DAY) throw new TransferError(400, `At most ${RETURNS_PER_DAY} of these transfers in 24 hours`, 'daily_count_limit');
    if ((await usedToday(c, projectId, asset)) + amount > BigInt(p.rows[0].daily_cap)) {
      throw new TransferError(400, "Today's limit for this transfer is reached", 'daily_amount_limit');
    }
    const sum = `${human(amount.toString(), dec.rows[0].decimals)} ${asset}`;
    await guardSend(
      c,
      uid,
      {
        asset,
        amount,
        action: `return:${projectId}:${asset}:${amount}:${telegramId}`,
        message: `انتقال ${sum} به ${p.rows[0].label}، تلگرام ${telegramId}\nTransfer of ${sum} to ${p.rows[0].label}, Telegram ${telegramId}`,
      },
      prices,
      input.proof,
    );
    const id = `R${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
    await postTransactionInClient(c, {
      idempotencyKey: `return-hold:${id}`,
      type: 'internal_transfer',
      createdBy: uid,
      reference: { partnerReturn: id, project: projectId, step: 'hold' },
      legs: [
        { account: userAccount(uid, asset), amount: -amount },
        { account: lockedAccount(uid, asset), amount },
      ],
    });
    await c.query(
      `INSERT INTO partner_returns (public_id, request_key, project_id, from_uid, telegram_id, asset, amount, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(hours => $8::int))`,
      [id, key, projectId, uid, telegramId, asset, amount.toString(), RETURN_HOURS],
    );
    const row = (await already(c))!;
    await queueWebhook(c, projectId, 'return.created', view(row));
    await c.query('COMMIT');
    return { transfer: userRow(row), created: true };
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    if (err instanceof TransferError || err instanceof SecurityError) throw err;
    const le = toLedgerError(err);
    if (le.code === 'insufficient_funds') throw new TransferError(400, 'Insufficient balance', 'insufficient_balance');
    throw le;
  } finally {
    c.release();
  }
}

export async function getReturn(project: PartnerProject, id: string, pool: pg.Pool = getPool()): Promise<PartnerReturn> {
  const r = await pool.query<ReturnRow>(`${SELECT} WHERE r.public_id = $1 AND r.project_id = $2`, [id, project.id]);
  if (!r.rowCount) throw new TransferError(404, 'No return with this id', 'return_not_found');
  return view(r.rows[0]);
}

/**
 * Ends a return. Repeating the same decision answers the current state; the opposite decision is refused, so a project
 * can never keep the tokens of a return it did not accept, nor credit one that was refunded.
 */
async function settle(
  pool: pg.Pool, id: string, to: { status: 'accepted' } | { status: 'refunded'; reason: string }, by: string, projectId: string | null,
): Promise<PartnerReturn> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = (await c.query<ReturnRow>(`${SELECT} WHERE r.public_id = $1 AND ($2::text IS NULL OR r.project_id = $2) FOR UPDATE OF r`, [id, projectId])).rows[0];
    if (!r) throw new TransferError(404, 'No return with this id', 'return_not_found');
    if (r.status !== 'pending') {
      await c.query('ROLLBACK');
      if (r.status !== to.status) throw new TransferError(409, `This return was already ${r.status}`, `return_${r.status}`);
      return view(r);
    }
    await postTransactionInClient(c, {
      idempotencyKey: `return-settle:${id}`,
      type: 'internal_transfer',
      createdBy: by,
      reference: { partnerReturn: id, project: r.project_id, step: to.status },
      legs: [
        { account: lockedAccount(r.from_uid, r.asset), amount: -BigInt(r.amount) },
        { account: userAccount(to.status === 'accepted' ? r.sender_uid : r.from_uid, r.asset), amount: BigInt(r.amount) },
      ],
    });
    const reason = to.status === 'refunded' ? to.reason : null;
    await c.query('UPDATE partner_returns SET status = $2, reason = $3, settled_at = now() WHERE public_id = $1', [id, to.status, reason]);
    await c.query('COMMIT');
    return view({ ...r, status: to.status, reason });
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

export const acceptReturn = (project: PartnerProject, id: string, pool: pg.Pool = getPool()) =>
  settle(pool, id, { status: 'accepted' }, project.sender_uid, project.id);

export function rejectReturn(project: PartnerProject, id: string, reason: unknown, pool: pg.Pool = getPool()) {
  const code = String(reason ?? '');
  return settle(pool, id, { status: 'refunded', reason: /^[a-z_]{1,60}$/.test(code) ? code : 'rejected' }, project.sender_uid, project.id);
}

/** Gives back returns the project did not answer. Called by the hourly payments tick. */
export async function expireReturns(pool: pg.Pool = getPool()): Promise<number> {
  const rows = await pool.query<{ public_id: string }>(`SELECT public_id FROM partner_returns WHERE status = 'pending' AND expires_at <= now() ORDER BY id LIMIT 200`);
  let n = 0;
  for (const { public_id } of rows.rows) {
    try {
      await settle(pool, public_id, { status: 'refunded', reason: 'no_answer' }, 'system', null);
      n++;
    } catch (err) {
      if (!(err instanceof TransferError)) console.error('[partners] return expiry failed; the next run tries again', public_id, err);
    }
  }
  return n;
}

/** Admin: lets one user send back to this project, or takes that permission away. What is already on its way still settles. */
export async function setReturnUser(projectId: string, input: { account?: unknown; allowed?: unknown }, adminUid: string, pool: pg.Pool = getPool()) {
  const account = String(input.account ?? '').trim();
  if (!/^\d{8}$/.test(account)) throw new TransferError(400, 'Enter the 8-digit Sepex account number');
  if (typeof input.allowed !== 'boolean') throw new TransferError(400, 'allowed must be true or false');
  const uid = await uidFromAccount(pool, account);
  if (!(await pool.query('SELECT 1 FROM partner_projects WHERE id = $1', [projectId])).rowCount) throw new TransferError(404, 'Project not found');
  await pool.query(
    `INSERT INTO partner_return_users (project_id, uid, allowed, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (project_id, uid) DO UPDATE SET allowed = EXCLUDED.allowed, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [projectId, uid, input.allowed, adminUid],
  );
}

export interface ReturnUser {
  account: string;
  name: string | null;
}

/** Admin: the latest returns of one project, with the Telegram id the project was asked for. */
export async function listProjectReturns(projectId: string, pool: pg.Pool = getPool()) {
  const r = await pool.query<ReturnRow & { account_no: string | null }>(
    `SELECT x.*, (SELECT account_no FROM user_account_numbers WHERE uid = x.from_uid) AS account_no
       FROM (${SELECT} WHERE r.project_id = $1 ORDER BY r.id DESC LIMIT 10) x`,
    [projectId],
  );
  return r.rows.map((x) => ({ ...view(x), account: x.account_no }));
}

/** Admin: who is allowed, and who already received tokens from this project and could be (newest first). */
export async function listReturnUsers(projectId: string, pool: pg.Pool = getPool()): Promise<{ allowed: ReturnUser[]; candidates: ReturnUser[] }> {
  const [allowed, candidates] = await Promise.all([
    pool.query<ReturnUser>(
      `SELECT n.account_no AS account,
              (SELECT recipient_label FROM partner_transfers t WHERE t.project_id = u.project_id AND t.to_uid = u.uid ORDER BY t.id DESC LIMIT 1) AS name
         FROM partner_return_users u JOIN user_account_numbers n ON n.uid = u.uid
        WHERE u.project_id = $1 AND u.allowed ORDER BY u.updated_at DESC LIMIT 500`,
      [projectId],
    ),
    pool.query<ReturnUser>(
      `SELECT n.account_no AS account, x.name FROM (
         SELECT to_uid, max(id) AS last, (array_agg(recipient_label ORDER BY id DESC))[1] AS name
           FROM partner_transfers WHERE project_id = $1 AND status = 'completed' GROUP BY to_uid) x
         JOIN user_account_numbers n ON n.uid = x.to_uid
        WHERE NOT EXISTS (SELECT 1 FROM partner_return_users u WHERE u.project_id = $1 AND u.uid = x.to_uid AND u.allowed)
        ORDER BY x.last DESC LIMIT 50`,
      [projectId],
    ),
  ]);
  return { allowed: allowed.rows, candidates: candidates.rows };
}

/** Admin: the daily limit of one token; 0 turns it off. */
export async function setReturnLimit(projectId: string, input: { asset?: unknown; dailyLimit?: unknown }, adminUid: string, pool: pg.Pool = getPool()) {
  const asset = String(input.asset ?? '').trim().toUpperCase();
  const dec = await pool.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [asset]);
  if (!dec.rowCount) throw new TransferError(404, `Unknown asset ${asset}`);
  let cap: bigint;
  try {
    cap = parseAmount(String(input.dailyLimit ?? '').trim(), dec.rows[0].decimals);
  } catch (err) {
    throw new TransferError(400, `Daily limit: ${(err as Error).message}`);
  }
  const known = await pool.query<{ webhook_url: string | null }>('SELECT webhook_url FROM partner_projects WHERE id = $1', [projectId]);
  if (!known.rowCount) throw new TransferError(404, 'Project not found');
  if (cap > 0n && !known.rows[0].webhook_url) throw new TransferError(400, 'Set a webhook address first');
  await pool.query(
    `INSERT INTO partner_return_limits (project_id, asset, daily_cap, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (project_id, asset) DO UPDATE SET daily_cap = EXCLUDED.daily_cap, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [projectId, asset, cap.toString(), adminUid],
  );
}
