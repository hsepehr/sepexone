/**
 * Support chat inside the Telegram bot. What a person writes to the bot arrives in the support chat (one private
 * Telegram account); a reply to that message there goes back to the person. Only the link between the two
 * messages is stored, never the words.
 */
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import type { TgMessage } from '../kyc/bot.ts';
import type { Tg } from '../telegram/api.ts';

const MAX_IN_10_MIN = 20;
/** Longer texts are copied as they are, because the header would push them over Telegram's 4096 characters. */
const MAX_INLINE_TEXT = 3500;

const isPrivateChat = (id: string) => /^\d{5,20}$/.test(id);

/** The chat that answers support, or null when none is set. */
export async function supportChat(pool: pg.Pool = getPool()): Promise<string | null> {
  const saved = (await pool.query<{ chat_id: string | null }>('SELECT chat_id FROM support_settings')).rows[0]?.chat_id;
  const id = saved || (process.env.ADMIN_TELEGRAM_CHAT_ID || '').trim();
  return isPrivateChat(id) ? id : null;
}

export async function setSupportChat(chatId: string, by: string, pool: pg.Pool = getPool()): Promise<void> {
  await pool.query('UPDATE support_settings SET chat_id = $1, updated_by = $2, updated_at = now()', [chatId, by]);
}

export interface Sender {
  tgId: string;
  uid: string;
}
export type Delivery = 'first' | 'again' | 'too_many' | 'closed' | 'failed';

const remember = (pool: pg.Pool, tgId: string, userMessage: number, chat: string, supportMessage: number) =>
  pool.query('INSERT INTO support_messages (tg_id, user_message_id, support_chat_id, support_message_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [tgId, userMessage, chat, supportMessage]);

/** Passes a person's message on. 'first' = the first one in a while, so it deserves a confirmation. */
export async function toSupport(m: TgMessage, who: Sender, tg: Tg, pool: pg.Pool = getPool(), text = m.text): Promise<Delivery> {
  const chat = await supportChat(pool);
  if (!chat) return 'closed';
  const recent = Number((await pool.query<{ n: string }>("SELECT count(DISTINCT user_message_id) AS n FROM support_messages WHERE tg_id = $1 AND created_at > now() - interval '10 minutes'", [who.tgId])).rows[0].n);
  if (recent >= MAX_IN_10_MIN) return 'too_many';
  const account = (await pool.query<{ account_no: string }>('SELECT account_no FROM user_account_numbers WHERE uid = $1', [who.uid])).rows[0]?.account_no;
  const name = [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' ') || '—';
  const inline = text && text.length <= MAX_INLINE_TEXT ? text : null;
  const header = [
    `💬 ${name}${m.from?.username ? ` @${m.from.username}` : ''}`,
    `Telegram: ${who.tgId}${account ? ` | Sepex account: ${account}` : ''}`,
    ...(recent ? [] : ['To answer, reply to this message (Reply).']),
  ].join('\n');
  try {
    const sent = await tg.call<{ message_id: number }>('sendMessage', { chat_id: chat, text: inline ? `${header}\n\n${inline}` : header, link_preview_options: { is_disabled: true } });
    await remember(pool, who.tgId, m.message_id, chat, sent.message_id);
    if (!inline) {
      const copy = await tg.call<{ message_id: number }>('copyMessage', { chat_id: chat, from_chat_id: m.chat.id, message_id: m.message_id, reply_parameters: { message_id: sent.message_id, allow_sending_without_reply: true } });
      await remember(pool, who.tgId, m.message_id, chat, copy.message_id);
    }
  } catch (e) {
    console.error('[support] message not delivered:', (e as Error).message);
    return 'failed';
  }
  return recent ? 'again' : 'first';
}

const cannotReach = (message: string) => /blocked|chat not found|deactivated|can't initiate/i.test(message);

/** Handles a reply written in the support chat. False when the replied-to message is not a person's message. */
export async function answerFromSupport(m: TgMessage, tg: Tg, pool: pg.Pool = getPool()): Promise<boolean> {
  if (!m.reply_to_message) return false;
  const to = (
    await pool.query<{ tg_id: string; user_message_id: string }>('SELECT tg_id, user_message_id::text FROM support_messages WHERE support_chat_id = $1 AND support_message_id = $2', [String(m.chat.id), m.reply_to_message.message_id])
  ).rows[0];
  if (!to) return false;
  const reply_parameters = { message_id: Number(to.user_message_id), allow_sending_without_reply: true };
  const back = (text: string) => tg.call('sendMessage', { chat_id: m.chat.id, text, reply_parameters: { message_id: m.message_id, allow_sending_without_reply: true } });
  try {
    if (m.text && m.text.length <= MAX_INLINE_TEXT) await tg.call('sendMessage', { chat_id: to.tg_id, text: `💬 Sepex Support\n\n${m.text}`, reply_parameters });
    else await tg.call('copyMessage', { chat_id: to.tg_id, from_chat_id: m.chat.id, message_id: m.message_id, reply_parameters });
  } catch (e) {
    const why = (e as Error).message;
    console.error('[support] answer not delivered:', why);
    await back(cannotReach(why) ? '❌ Not delivered: this person has blocked the bot.' : '❌ Not delivered. Please send it again.');
    return true;
  }
  await back('✅ Your answer was delivered.').catch(() => {}); // the answer itself has arrived
  return true;
}
