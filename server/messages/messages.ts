/**
 * Messages from the admin to one user or to everyone, in the app and through the Telegram bot.
 *
 * Security alerts are kept in the same table for the bell; the admin's list leaves them out.
 *
 * Telegram accepts about 30 messages a second, and this server may be paused once a request is answered. So the
 * recipients are saved first, and the admin page asks for one batch after another until none is left. A closed
 * page loses nothing: the rest can be sent later, or cancelled.
 */
import crypto from 'node:crypto';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import type { Tg } from '../telegram/api.ts';

export class MessageError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const TITLE_MAX = 100;
export const BODY_MAX = 3000;
const PER_SECOND = 20;
const KEEP_DAYS = 90;
const PAGE = 10;

export interface NewMessage {
  requestId: string;
  /** null = everyone */
  uid: string | null;
  title: string;
  body: string;
  inApp: boolean;
  telegram: boolean;
}

/** Checks what the admin typed. `uid` is decided by the caller. */
export function cleanMessage(b: Record<string, unknown>): Omit<NewMessage, 'uid'> {
  const text = (v: unknown) => String(v ?? '').replace(/\r\n/g, '\n').trim();
  const title = text(b.title).replace(/\s+/g, ' ');
  const body = text(b.body);
  if (!title || title.length > TITLE_MAX) throw new MessageError(400, `The title must have 1 to ${TITLE_MAX} characters`);
  if (!body || body.length > BODY_MAX) throw new MessageError(400, `The message must have 1 to ${BODY_MAX} characters`);
  const inApp = b.inApp === true;
  const telegram = b.telegram === true;
  if (!inApp && !telegram) throw new MessageError(400, 'Choose the app, Telegram or both');
  const requestId = String(b.requestId || '');
  if (!/^[\w-]{8,64}$/.test(requestId)) throw new MessageError(400, 'requestId is required');
  return { requestId, title, body, inApp, telegram };
}

/** Saves the message with its Telegram recipients. The same requestId always gives the same message. */
export async function createMessage(m: NewMessage, tgIds: string[], by: string, pool: pg.Pool = getPool()): Promise<string> {
  const ids = m.telegram ? [...new Set(tgIds)].filter((id) => /^\d{1,20}$/.test(id)) : [];
  if (m.telegram && !m.inApp && !ids.length) throw new MessageError(409, 'No Telegram account to send to');
  const r = await pool.query<{ id: string }>(
    `WITH m AS (
       INSERT INTO admin_messages (request_id, audience, uid, title, body, in_app, telegram, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (request_id) DO NOTHING RETURNING id
     ), t AS (
       INSERT INTO admin_message_targets (message_id, tg_id) SELECT m.id, x FROM m, unnest($9::text[]) x
     )
     SELECT id::text FROM m`,
    [m.requestId, m.uid ? 'one' : 'all', m.uid, m.title, m.body, m.inApp, m.telegram, by, ids],
  );
  if (r.rows[0]) return r.rows[0].id;
  return (await pool.query<{ id: string }>('SELECT id::text FROM admin_messages WHERE request_id = $1', [m.requestId])).rows[0].id;
}

/** A security alert behind the bell of one user (see alertUser, which sends it to Telegram and email). */
export async function addAlertMessage(uid: string, a: { id: string; vars?: string[]; text: string }, pool: pg.Pool = getPool()): Promise<void> {
  await pool.query(
    `INSERT INTO admin_messages (request_id, audience, uid, title, body, in_app, telegram, created_by, alert, alert_vars)
     VALUES ($1, 'one', $2, 'Sepex', $3, true, false, 'system', $4, $5)`,
    [crypto.randomUUID(), uid, a.text.slice(0, BODY_MAX), a.id, a.vars ?? []],
  );
}

const siteUrl = () => {
  const url = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  return url.startsWith('https://') ? url : '';
};

const outcome = (message: string) => (/blocked|chat not found|deactivated|can't initiate|PEER_ID_INVALID/i.test(message) ? 'unreachable' : 'failed');

/** Sends for up to `forMs`. `waitSeconds` > 0 when Telegram asked for a pause. */
export async function sendBatch(id: string, tg: Tg, pool: pg.Pool = getPool(), forMs = 15_000): Promise<{ waitSeconds: number }> {
  const m = (await pool.query<{ title: string; body: string }>('SELECT title, body FROM admin_messages WHERE id = $1 AND telegram AND withdrawn_at IS NULL', [id])).rows[0];
  if (!m) return { waitSeconds: 0 };
  // claimed by a server that stopped: it may have arrived, so it is never sent again
  await pool.query("UPDATE admin_message_targets SET state = 'failed', updated_at = now() WHERE message_id = $1 AND state = 'sending' AND updated_at < now() - interval '2 minutes'", [id]);
  const url = siteUrl();
  const text = `📢 ${m.title}\n\n${m.body}`;
  const until = Date.now() + forMs;
  while (Date.now() < until) {
    const started = Date.now();
    const claimed = await pool.query<{ tg_id: string }>(
      `WITH next AS MATERIALIZED (
         SELECT tg_id FROM admin_message_targets WHERE message_id = $1 AND state = 'pending' LIMIT $2 FOR UPDATE SKIP LOCKED)
       UPDATE admin_message_targets t SET state = 'sending', updated_at = now() FROM next
        WHERE t.message_id = $1 AND t.tg_id = next.tg_id RETURNING t.tg_id`,
      [id, PER_SECOND],
    );
    if (!claimed.rowCount) break;
    let waitSeconds = 0;
    const results = await Promise.all(
      claimed.rows.map(async ({ tg_id }) => {
        try {
          await tg.call('sendMessage', { chat_id: tg_id, text, link_preview_options: { is_disabled: true }, ...(url ? { reply_markup: { inline_keyboard: [[{ text: 'Sepex', url }]] } } : {}) });
          return { tg_id, state: 'sent' };
        } catch (e) {
          const why = (e as Error).message;
          const wait = /Too Many Requests(?:: retry after (\d+))?/i.exec(why);
          if (!wait) return { tg_id, state: outcome(why) };
          waitSeconds = Math.max(waitSeconds, Number(wait[1] || 5));
          return { tg_id, state: 'pending' };
        }
      }),
    );
    // withdrawn meanwhile: what Telegram refused for now is cancelled, not queued again
    await pool.query(
      `UPDATE admin_message_targets t SET updated_at = now(),
              state = CASE WHEN r.state = 'pending' AND m.withdrawn_at IS NOT NULL THEN 'cancelled' ELSE r.state END
         FROM unnest($2::text[], $3::text[]) r(tg_id, state), admin_messages m
        WHERE m.id = $1 AND t.message_id = $1 AND t.tg_id = r.tg_id`,
      [id, results.map((r) => r.tg_id), results.map((r) => r.state)],
    );
    if (waitSeconds) return { waitSeconds };
    if (claimed.rowCount < PER_SECOND) break;
    await new Promise((r) => setTimeout(r, Math.max(0, 1000 - (Date.now() - started))));
  }
  return { waitSeconds: 0 };
}

/** Takes the message out of the app and stops sending it. What Telegram already delivered stays delivered. */
export async function withdrawMessage(id: string, by: string, pool: pg.Pool = getPool()): Promise<void> {
  const r = await pool.query('UPDATE admin_messages SET withdrawn_at = now(), withdrawn_by = $2 WHERE id = $1 AND alert IS NULL AND withdrawn_at IS NULL', [id, by]);
  if (!r.rowCount) throw new MessageError(409, 'This message was already removed');
  await pool.query("UPDATE admin_message_targets SET state = 'cancelled', updated_at = now() WHERE message_id = $1 AND state = 'pending'", [id]);
}

export interface SentMessage {
  id: string;
  audience: 'one' | 'all';
  uid: string | null;
  accountNo: string | null;
  title: string;
  body: string;
  inApp: boolean;
  telegram: boolean;
  createdAt: string;
  withdrawn: boolean;
  seen: number;
  targets: { total: number; waiting: number; sent: number; unreachable: number; failed: number };
}

/** Newest first. `before` = the last id of the previous page; `only` = one message. */
export async function listMessages(o: { before?: string; only?: string } = {}, pool: pg.Pool = getPool()): Promise<{ messages: SentMessage[]; more: boolean }> {
  const r = await pool.query<SentMessage>(
    `SELECT m.id::text, m.audience, m.uid, a.account_no AS "accountNo", m.title, m.body, m.in_app AS "inApp", m.telegram,
            m.created_at AS "createdAt", m.withdrawn_at IS NOT NULL AS withdrawn,
            CASE WHEN m.in_app THEN (SELECT count(*)::int FROM admin_message_reads r WHERE r.last_read_id >= m.id AND (m.uid IS NULL OR r.uid = m.uid)) ELSE 0 END AS seen,
            (SELECT json_build_object('total', count(*), 'waiting', count(*) FILTER (WHERE state IN ('pending', 'sending')), 'sent', count(*) FILTER (WHERE state = 'sent'),
                      'unreachable', count(*) FILTER (WHERE state = 'unreachable'), 'failed', count(*) FILTER (WHERE state = 'failed'))
               FROM admin_message_targets t WHERE t.message_id = m.id) AS targets
       FROM admin_messages m LEFT JOIN user_account_numbers a ON a.uid = m.uid
      WHERE m.alert IS NULL AND ($1::bigint IS NULL OR m.id < $1) AND ($2::bigint IS NULL OR m.id = $2)
      ORDER BY m.id DESC LIMIT $3`,
    [o.before ?? null, o.only ?? null, PAGE + 1],
  );
  return { messages: r.rows.slice(0, PAGE), more: r.rows.length > PAGE };
}

/* ---------------- the user's side ---------------- */

export interface UserMessage {
  id: string;
  title: string;
  body: string;
  createdAt: string;
  /** a security alert, which the site words itself */
  alert: string | null;
  vars: string[] | null;
  read: boolean;
}

export async function myMessages(uid: string, pool: pg.Pool = getPool()): Promise<UserMessage[]> {
  return (
    await pool.query<UserMessage>(
      `SELECT m.id::text, m.title, m.body, m.created_at AS "createdAt", m.alert, m.alert_vars AS vars,
              m.id <= coalesce((SELECT last_read_id FROM admin_message_reads WHERE uid = $1), 0) AS read
         FROM admin_messages m
        WHERE m.in_app AND m.withdrawn_at IS NULL AND (m.audience = 'all' OR m.uid = $1) AND m.created_at > now() - make_interval(days => $2)
        ORDER BY m.id DESC LIMIT 30`,
      [uid, KEEP_DAYS],
    )
  ).rows;
}

/** Everything up to `id` is read. Only a message this user can see counts. */
export async function markRead(uid: string, id: string, pool: pg.Pool = getPool()): Promise<void> {
  await pool.query(
    `INSERT INTO admin_message_reads (uid, last_read_id)
     SELECT $1, id FROM admin_messages WHERE id = $2 AND in_app AND (audience = 'all' OR uid = $1)
     ON CONFLICT (uid) DO UPDATE SET last_read_id = greatest(admin_message_reads.last_read_id, EXCLUDED.last_read_id), updated_at = now()`,
    [uid, id],
  );
}

/** Linking a Telegram-only account to another one: its messages move along. */
export async function moveMessages(fromUid: string, toUid: string, pool: pg.Pool = getPool()): Promise<void> {
  await pool.query('UPDATE admin_messages SET uid = $2 WHERE uid = $1', [fromUid, toUid]);
}
