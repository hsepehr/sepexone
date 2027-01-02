/** Small Telegram Bot API client for the bot's webhook (free, only needs TELEGRAM_BOT_TOKEN). */
import crypto from 'node:crypto';
import { siteHosts, siteUrl } from '../site.ts';

export interface Tg {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  /** Downloads a file a person sent to the bot. Telegram allows bots at most 20 MB. */
  file(fileId: string): Promise<Buffer>;
}

export class TelegramFileTooBig extends Error {}
const MAX_BOT_FILE = 20 * 1024 * 1024;

const botToken = () => (process.env.TELEGRAM_BOT_TOKEN || '').trim();

export const telegram: Tg = {
  async call<T>(method: string, params: Record<string, unknown> = {}) {
    const token = botToken();
    if (!token) throw new Error('TELEGRAM_BOT_TOKEN is not configured');
    const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(10_000),
    }).catch((e: Error) => {
      throw new Error(`Telegram ${method}: ${e.name}`); // the original error may name the URL, which holds the token
    });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string };
    if (!j.ok) throw new Error(`Telegram ${method}: ${j.description || r.status}`);
    return j.result as T;
  },
  async file(fileId) {
    const f = await this.call<{ file_path?: string; file_size?: number }>('getFile', { file_id: fileId }).catch((e: Error) => {
      if (/too big/i.test(e.message)) throw new TelegramFileTooBig();
      throw e;
    });
    if ((f.file_size || 0) > MAX_BOT_FILE) throw new TelegramFileTooBig();
    if (!f.file_path) throw new Error('Telegram getFile: no path');
    const r = await fetch(`https://api.telegram.org/file/bot${botToken()}/${f.file_path}`, { signal: AbortSignal.timeout(40_000) }).catch((e: Error) => {
      throw new Error(`Telegram file: ${e.name}`);
    });
    if (!r.ok) throw new Error(`Telegram file: HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  },
};

/** Telegram repeats this in a header on every call to our webhook, so nobody else can pretend to be Telegram. */
export function webhookSecret(): string {
  const token = botToken();
  return token ? crypto.createHmac('sha256', token).update('sepex-webhook-v1').digest('hex') : '';
}

export function isFromTelegram(header: unknown): boolean {
  const expected = webhookSecret();
  const got = typeof header === 'string' ? header : '';
  if (!expected || got.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}

/** inline_query: someone writes @bot in a chat (./inline.ts). It arrives only while inline mode is on in BotFather. */
const UPDATES = ['message', 'callback_query', 'inline_query'];

const WEBHOOK_PATH = '/api/telegram/webhook';
const webhookUrl = () => {
  const base = siteUrl();
  return base.startsWith('https://') ? `${base}${WEBHOOK_PATH}` : '';
};

/** After a move to a new domain the bot may still call the old one, which is this same server. */
function isOurWebhook(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.pathname === WEBHOOK_PATH && siteHosts().includes(u.host);
  } catch {
    return false;
  }
}

export interface BotStatus {
  configured: boolean;
  username: string | null;
  connected: boolean;
  /** Connected through another domain of this website: connecting again moves it to the main one. */
  oldDomain: boolean;
  /** Connected by an older version of this server, which did not ask for every kind of update (UPDATES). */
  missesUpdates: boolean;
  /** Host of another program that already receives this bot's messages. */
  otherHost: string | null;
  lastError: string | null;
}

let cached: { at: number; value: BotStatus } | null = null;

export async function botStatus(fresh = false, tg: Tg = telegram): Promise<BotStatus> {
  if (!botToken()) return { configured: false, username: null, connected: false, oldDomain: false, missesUpdates: false, otherHost: null, lastError: null };
  if (!fresh && cached && Date.now() - cached.at < 10 * 60_000) return cached.value;
  const [me, hook] = await Promise.all([
    tg.call<{ username?: string }>('getMe'),
    tg.call<{ url?: string; last_error_message?: string; last_error_date?: number; allowed_updates?: string[] }>('getWebhookInfo'),
  ]);
  const url = hook.url || '';
  const connected = isOurWebhook(url);
  let otherHost: string | null = null;
  if (url && !connected) {
    try {
      otherHost = new URL(url).host;
    } catch {
      otherHost = 'unknown';
    }
  }
  const recent = hook.last_error_date && Date.now() / 1000 - hook.last_error_date < 3600;
  const missesUpdates = connected && Boolean(hook.allowed_updates) && UPDATES.some((x) => !hook.allowed_updates!.includes(x));
  const value = { configured: true, username: me.username || null, connected, oldDomain: connected && url !== webhookUrl(), missesUpdates, otherHost, lastError: recent ? hook.last_error_message || null : null };
  cached = { at: Date.now(), value };
  return value;
}

/** Points the bot at this website. Refuses when another program already receives its messages. */
export async function connectBot(tg: Tg = telegram): Promise<BotStatus> {
  const url = webhookUrl();
  const now = await botStatus(true, tg);
  const refuse = (message: string) => Object.assign(new Error(message), { status: 409 });
  if (!now.configured || !url) throw refuse('TELEGRAM_BOT_TOKEN or APP_URL is not set on the server');
  if (now.otherHost) throw refuse(`This bot already sends its messages to ${now.otherHost}. Disconnect it there first.`);
  await tg.call('setWebhook', { url, secret_token: webhookSecret(), allowed_updates: UPDATES });
  await ensureCommands(tg);
  return botStatus(true, tg);
}

/**
 * When the server starts: a bot that is already connected to this website moves to its current address and gets the
 * kinds of update this version needs. A bot that is off, or that another program uses, is left alone.
 */
export async function refreshBot(tg: Tg = telegram): Promise<void> {
  const now = await botStatus(true, tg);
  if (now.connected && (now.oldDomain || now.missesUpdates)) await connectBot(tg);
}

const COMMANDS = [
  { command: 'kyc', description: 'Verify my identity' },
  { command: 'support', description: 'Contact support' },
];
/** Adds our commands to the bot's menu without touching those that are already there. */
export async function ensureCommands(tg: Tg = telegram): Promise<void> {
  const commands = await tg.call<Array<{ command: string; description: string }>>('getMyCommands');
  const missing = COMMANDS.filter((c) => !commands.some((x) => x.command === c.command));
  if (missing.length) await tg.call('setMyCommands', { commands: [...commands, ...missing] });
}
