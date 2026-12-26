/**
 * Security-critical server routes for Sepex One.
 *
 * Everything that moves value or proves identity is decided here, on the server,
 * with the Firebase Admin SDK. The browser is never trusted to write staking
 * positions, withdrawal requests or identity claims directly to Firestore.
 *
 *  - Telegram Mini App login  -> HMAC + freshness check -> Firebase custom token
 *  - PAISA in-app staking     -> server-issued deposit intent (random query_id)
 *                                -> on-chain verification -> server writes position
 *  - Withdrawal requests      -> server checks ownership, balance and duplicates
 */
import crypto from 'node:crypto';
import { Address, beginCell, Cell, toNano } from '@ton/core';
import { toUnits as jvaultToUnits } from '@jvault/sdk';
import type { Express, Request, Response } from 'express';
import { getApp as getAdminApp, getApps as getAdminApps, initializeApp as initializeAdminApp } from 'firebase-admin/app';
import { getAuth as getAdminAuth, type DecodedIdToken } from 'firebase-admin/auth';
import { FieldValue, Timestamp, type Firestore as AdminFirestore, type QueryDocumentSnapshot, type Transaction } from 'firebase-admin/firestore';
import { alertUser, newWalletText } from './auth/securityAlerts.ts';
import { getPool, isLedgerConfigured } from './ledger/db.ts';
import { moveKyc } from './kyc/kyc.ts';
import { moveMessages } from './messages/messages.ts';
import { moveControls } from './security/controls.ts';
import { moveWalletLinks } from './payments/withdrawals.ts';
import { claimHeldTransfers, deliverWebhooks, type ReceivedTransfer } from './partners/partners.ts';
import { isSharedWithExchangeDeposits } from './staking/treasury.ts';

export interface SecureRouteDeps {
  getAdminFirestoreDb: () => AdminFirestore;
  fetchJsonWithTimeout: (url: string, init?: RequestInit, timeoutMs?: number) => Promise<unknown>;
}

const TONCENTER_V3 = 'https://toncenter.com/api/v3';
const DEFAULT_MIN_WITHDRAWAL_PAISA = 1500;
const DEFAULT_WITHDRAWAL_FEE_PAISA = 150;
const DEPOSIT_INTENT_TTL_MS = 2 * 60 * 60 * 1000; // 2h to sign and get indexed

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function sendError(res: Response, err: unknown, fallback: string) {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  console.error(`[secureRoutes] ${fallback}:`, err);
  res.status(500).json({ error: fallback });
}

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  if (ab.length === 0 || ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function clientIp(req: Request): string {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket.remoteAddress || 'unknown';
}

/** In-memory sliding-window limiter (per server instance; good first line of defence). */
const rateBuckets = new Map<string, number[]>();
function rateLimit(key: string, max: number, windowMs: number): void {
  const now = Date.now();
  const hits = (rateBuckets.get(key) || []).filter((t) => now - t < windowMs);
  if (hits.length >= max) {
    throw new HttpError(429, 'Too many requests. Please wait and try again.');
  }
  hits.push(now);
  rateBuckets.set(key, hits);
  if (rateBuckets.size > 50_000) {
    for (const [k, v] of rateBuckets) {
      if (v.every((t) => now - t >= windowMs)) rateBuckets.delete(k);
    }
  }
}

function round6(n: number): number {
  return Math.floor(n * 1e6) / 1e6;
}

function parseTonAddress(value: unknown, field: string): Address {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, `${field} is required`);
  try {
    return Address.parse(value.trim());
  } catch {
    throw new HttpError(400, `${field} is not a valid TON address`);
  }
}

function friendly(addr: Address): string {
  return addr.toString({ bounceable: false, urlSafe: true });
}

function addrEquals(raw: unknown, target: Address): boolean {
  if (typeof raw !== 'string' || !raw) return false;
  try {
    return Address.parse(raw).equals(target);
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Firebase auth helpers                                               */
/* ------------------------------------------------------------------ */

function adminAuth(deps: SecureRouteDeps) {
  deps.getAdminFirestoreDb(); // makes sure the admin app is initialised
  return getAdminAuth(getAdminApp());
}

export async function requireUser(req: Request, deps: SecureRouteDeps): Promise<DecodedIdToken> {
  const header = String(req.headers.authorization || '');
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) throw new HttpError(401, 'Sign in required');
  try {
    return await adminAuth(deps).verifyIdToken(token, true);
  } catch {
    throw new HttpError(401, 'Session expired. Please sign in again.');
  }
}

/* ------------------------------------------------------------------ */
/* Telegram                                                            */
/* ------------------------------------------------------------------ */

export function verifyTelegramInitDataStrict(
  initData: string,
  botToken: string,
  maxAgeSeconds: number,
): { valid: true; user: Record<string, unknown> } | { valid: false; reason: string } {
  if (!initData || initData.length > 4096) return { valid: false, reason: 'Missing or oversized initData' };
  const params = new URLSearchParams(initData);
  const hash = params.get('hash') || '';
  if (!/^[a-f0-9]{64}$/i.test(hash)) return { valid: false, reason: 'Missing hash in initData' };
  params.delete('hash');

  const dataCheckString = Array.from(params.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const computed = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  if (!safeEqualHex(computed, hash.toLowerCase())) return { valid: false, reason: 'Invalid Telegram signature' };

  const authDate = Number(params.get('auth_date') || 0);
  const age = Math.floor(Date.now() / 1000) - authDate;
  if (!authDate || age > maxAgeSeconds || age < -60) {
    return { valid: false, reason: 'Telegram session expired. Reopen the mini app.' };
  }

  let user: Record<string, unknown> | undefined;
  try {
    user = JSON.parse(params.get('user') || 'null') as Record<string, unknown>;
  } catch {
    user = undefined;
  }
  if (!user || (typeof user.id !== 'number' && typeof user.id !== 'string')) {
    return { valid: false, reason: 'Telegram user missing from initData' };
  }
  return { valid: true, user };
}

/** Checks the data the Telegram Login Widget returns (secret key = SHA256(bot token), unlike Mini Apps). */
export function verifyTelegramLoginWidget(
  body: unknown,
  botToken: string,
  maxAgeSeconds: number,
): { valid: true; user: Record<string, unknown> } | { valid: false; reason: string } {
  if (!body || typeof body !== 'object') return { valid: false, reason: 'Missing Telegram login data' };
  const data = body as Record<string, unknown>;
  const hash = typeof data.hash === 'string' ? data.hash : '';
  if (!/^[a-f0-9]{64}$/i.test(hash)) return { valid: false, reason: 'Missing hash in Telegram login data' };
  const allowed = ['id', 'first_name', 'last_name', 'username', 'photo_url', 'auth_date'];
  const fields: Record<string, string> = {};
  for (const key of allowed) {
    const v = data[key];
    if (v === undefined || v === null || v === '') continue;
    if (typeof v !== 'string' && typeof v !== 'number') return { valid: false, reason: 'Invalid Telegram login data' };
    fields[key] = String(v);
  }
  const dataCheckString = Object.keys(fields)
    .sort()
    .map((k) => `${k}=${fields[k]}`)
    .join('\n');
  const secretKey = crypto.createHash('sha256').update(botToken).digest();
  const computed = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  if (!safeEqualHex(computed, hash.toLowerCase())) return { valid: false, reason: 'Invalid Telegram signature' };
  const authDate = Number(fields.auth_date || 0);
  const age = Math.floor(Date.now() / 1000) - authDate;
  if (!authDate || age > maxAgeSeconds || age < -60) {
    return { valid: false, reason: 'Telegram login expired. Please try again.' };
  }
  if (!fields.id) return { valid: false, reason: 'Telegram user missing from login data' };
  return { valid: true, user: { ...fields, id: fields.id } };
}

let botInfoCache: { at: number; value: { id: number; username: string } | null } | null = null;
/** Bot id + username from getMe, so the website login button needs no extra setting. */
async function telegramBotInfo(): Promise<{ id: number; username: string } | null> {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token) return null;
  if (botInfoCache && Date.now() - botInfoCache.at < 60 * 60 * 1000) return botInfoCache.value;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const r = await fetch(`https://api.telegram.org/bot${token}/getMe`, { signal: ctrl.signal });
    const j = (await r.json()) as { ok?: boolean; result?: { id?: number; username?: string } };
    const value = j.ok && j.result?.id && j.result.username ? { id: j.result.id, username: j.result.username } : null;
    botInfoCache = { at: Date.now(), value };
    return value;
  } finally {
    clearTimeout(timer);
  }
}

function cleanText(v: unknown, max: number): string {
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, '').trim().slice(0, max) : '';
}

/** Pays what projects are holding for this Telegram user. It never breaks or noticeably delays the sign-in. */
async function claimHeld(tgId: string, uid: string, name: string): Promise<ReceivedTransfer[]> {
  if (!isLedgerConfigured()) return [];
  const claim = claimHeldTransfers(tgId, uid, name).then(
    (received) => {
      if (received.length) void deliverWebhooks().catch((err) => console.error('[partners] webhooks', err));
      return received;
    },
    (err) => {
      console.error('[partners] claim', err);
      return [];
    },
  );
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<ReceivedTransfer[]>((resolve) => {
    timer = setTimeout(() => resolve([]), 4000);
  });
  return Promise.race([claim, late]).finally(() => clearTimeout(timer));
}

/**
 * Turns a verified Telegram user into a Firebase sign-in token.
 * Only createCustomToken is required (it needs token signing rights). Creating/updating the
 * Firebase Auth user record is best-effort, so a missing Firebase Auth admin role can no longer
 * break the login; the name and photo also travel as token claims.
 */
async function issueTelegramToken(deps: SecureRouteDeps, tgUser: Record<string, unknown>) {
  const tgId = String(tgUser.id);
  if (!/^\d{1,20}$/.test(tgId)) throw new HttpError(401, 'Invalid Telegram user id');
  const ownUid = `tg_${tgId}`;
  // A Telegram id linked to a Google account signs in to that account, so one person has one account.
  const link = await deps.getAdminFirestoreDb().doc(`telegram_links/${tgId}`).get().catch(() => null);
  const linkedUid = link?.exists ? String(link.get('uid') || '') : '';
  const uid = linkedUid || ownUid;
  const username = cleanText(tgUser.username, 64);
  const fullName = [cleanText(tgUser.first_name, 64), cleanText(tgUser.last_name, 64)].filter(Boolean).join(' ');
  const displayName = (fullName || username || `Telegram ${tgId}`).slice(0, 80);
  const photo = cleanText(tgUser.photo_url, 300);
  const photoUrl = /^https:\/\/[a-z0-9.-]*(t\.me|telegram\.org|telesco\.pe)\//i.test(photo) ? photo : '';

  const auth = adminAuth(deps);
  try {
    const existing = await auth.getUser(uid);
    if (existing.disabled) throw new HttpError(403, 'This account is disabled');
    if (linkedUid) {
      // linked Google account: keep its own name and photo
    } else if (existing.displayName !== displayName || (photoUrl && existing.photoURL !== photoUrl)) {
      await auth.updateUser(uid, { displayName, ...(photoUrl ? { photoURL: photoUrl } : {}) });
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if ((err as { code?: string }).code === 'auth/user-not-found') {
      try {
        await auth.createUser({ uid, displayName, ...(photoUrl ? { photoURL: photoUrl } : {}) });
      } catch (createErr) {
        console.warn('[auth/telegram] createUser skipped:', (createErr as Error).message);
      }
    } else {
      console.warn('[auth/telegram] user record lookup skipped:', (err as Error).message);
    }
  }

  const claims: Record<string, string> = { telegramId: tgId, tgName: displayName };
  if (username) claims.tgUsername = username;
  if (photoUrl) claims.tgPhoto = photoUrl;
  let customToken: string;
  try {
    customToken = await signCustomToken(deps, uid, claims);
  } catch (err) {
    throw new TokenSigningError(err);
  }
  return {
    verified: true,
    linked: Boolean(linkedUid),
    customToken,
    received: await claimHeld(tgId, uid, displayName),
    telegramUser: { id: Number(tgId), username, first_name: cleanText(tgUser.first_name, 64), last_name: cleanText(tgUser.last_name, 64), photo_url: photoUrl },
  };
}

/**
 * Signs a Firebase custom token. If the configured signer (FIREBASE_SERVICE_ACCOUNT_EMAIL) is refused,
 * retries as the service account this server really runs as, which only needs Token Creator on itself.
 * This covers a signer copied from an older Cloud Run setup (e.g. the default compute account).
 */
async function signCustomToken(deps: SecureRouteDeps, uid: string, claims: Record<string, string>): Promise<string> {
  try {
    return await adminAuth(deps).createCustomToken(uid, claims);
  } catch (err) {
    const msg = String((err as Error)?.message || err);
    if (!/signBlob|insufficient-permission|Permission .*denied/i.test(msg)) throw err;
    const runtime = await runtimeServiceAccount();
    const configured = (process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL || '').trim();
    if (!runtime || runtime === configured) throw err;
    const name = 'runtime-signer';
    const base = getAdminApp();
    const app =
      getAdminApps().find((a) => a.name === name) ||
      initializeAdminApp({ projectId: base.options.projectId, credential: base.options.credential, serviceAccountId: runtime }, name);
    console.warn(`[auth/telegram] signer ${configured || '(auto)'} refused; signing as runtime account ${runtime}`);
    return getAdminAuth(app).createCustomToken(uid, claims);
  }
}

class TokenSigningError extends Error {
  cause: unknown;
  constructor(cause: unknown) {
    super(String((cause as Error)?.message || cause));
    this.cause = cause;
  }
}

/** The service account this server really runs as (Cloud Run / App Hosting metadata server). */
async function runtimeServiceAccount(): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1500);
  try {
    const r = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/email', {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: ctrl.signal,
    });
    return r.ok ? (await r.text()).trim() : '';
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

/** Explains the usual server setup problems, naming the service accounts involved. */
async function sendTelegramError(res: Response, err: unknown) {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  const msg = String((err as Error)?.message || err);
  console.error('[auth/telegram] sign-in failed:', err instanceof TokenSigningError ? err.cause : err);
  if (!(err instanceof TokenSigningError)) {
    res.status(500).json({ error: 'Telegram sign-in failed on the server.', code: 'server_error' });
    return;
  }
  const signer = (process.env.FIREBASE_SERVICE_ACCOUNT_EMAIL || '').trim() || '(auto)';
  const runtime = (await runtimeServiceAccount()) || 'unknown';
  let code = 'token_signing_failed';
  let hint = 'The server could not sign the login token.';
  if (/iamcredentials|Service Account Credentials API/i.test(msg)) {
    code = 'iam_api_disabled';
    hint = 'The IAM Service Account Credentials API is disabled.';
  } else if (/signBlob|serviceAccountTokenCreator|iam\.serviceAccounts|Permission .*denied|insufficient-permission/i.test(msg)) {
    code = 'token_signing_denied';
    hint = `${runtime} may not sign login tokens. Give ${runtime} the Service Account Token Creator role on itself${
      signer !== runtime && signer !== '(auto)' ? ` (or on ${signer})` : ''
    }, then wait a few minutes.`;
  } else if (/credential|client_email|private key/i.test(msg)) {
    code = 'no_service_account';
    hint = 'The server has no service account to sign login tokens.';
  }
  res.status(500).json({ error: hint, code, signer, runtime, detail: msg.replace(/\s+/g, ' ').slice(0, 240) });
}

/** Ledger balances, locked order funds included. */
async function hasLedgerFunds(uid: string): Promise<boolean> {
  if (!isLedgerConfigured()) return false;
  const r = await getPool().query(
    `SELECT 1 FROM accounts WHERE owner_type = 'user' AND owner_id = $1 AND balance <> 0 LIMIT 1`,
    [uid],
  );
  return Boolean(r.rowCount);
}

/* ------------------------------------------------------------------ */
/* TON on-chain helpers                                                */
/* ------------------------------------------------------------------ */

function toncenterHeaders(): Record<string, string> {
  const key = (process.env.TONCENTER_API_KEY || '').trim();
  return key ? { 'X-API-Key': key } : {};
}

/** Asks the real jetton master contract which jetton wallet belongs to `owner` (not an indexer guess). */
async function jettonWalletOf(deps: SecureRouteDeps, master: Address, owner: Address): Promise<Address> {
  const ownerCell = beginCell().storeAddress(owner).endCell().toBoc().toString('base64');
  const res = (await deps.fetchJsonWithTimeout(
    `${TONCENTER_V3}/runGetMethod`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...toncenterHeaders() },
      body: JSON.stringify({
        address: master.toString(),
        method: 'get_wallet_address',
        stack: [{ type: 'slice', value: ownerCell }],
      }),
    },
    8000,
  )) as { exit_code?: number; stack?: Array<{ type?: string; value?: string }> };
  const item = res.stack?.[0];
  if (res.exit_code !== 0 || !item?.value) throw new Error('get_wallet_address failed');
  const addr = Cell.fromBase64(item.value).beginParse().loadAddress();
  if (!addr) throw new Error('get_wallet_address returned empty');
  return addr;
}

const decimalsCache = new Map<string, number>();
async function jettonDecimals(deps: SecureRouteDeps, master: Address): Promise<number> {
  const key = master.toRawString();
  const cached = decimalsCache.get(key);
  if (cached !== undefined) return cached;
  let decimals = 9;
  try {
    const res = (await deps.fetchJsonWithTimeout(
      `${TONCENTER_V3}/jetton/masters?address=${encodeURIComponent(master.toString())}&limit=1`,
      { headers: toncenterHeaders() },
      6000,
    )) as { jetton_masters?: Array<{ jetton_content?: { decimals?: string | number } }> };
    const d = Number(res.jetton_masters?.[0]?.jetton_content?.decimals);
    if (Number.isInteger(d) && d >= 0 && d <= 18) decimals = d;
  } catch {
    // fall back to TEP-64 default of 9
  }
  decimalsCache.set(key, decimals);
  return decimals;
}

interface ToncenterJettonTransfer {
  query_id?: string;
  source?: string;
  destination?: string;
  amount?: string;
  source_wallet?: string;
  jetton_master?: string;
  transaction_hash?: string;
  transaction_aborted?: boolean;
}

/* ------------------------------------------------------------------ */
/* Staking config                                                      */
/* ------------------------------------------------------------------ */

interface StakingConfigDoc {
  treasuryAddress?: string;
  paisaMasterAddress?: string;
  minWithdrawalPaisa?: number;
  withdrawalFeePaisa?: number;
}

/** Staking deposits stop while the treasury is also the exchange deposit wallet. */
function assertOwnStakingTreasury(treasury: Address): void {
  if (!isSharedWithExchangeDeposits(treasury)) return;
  console.error('[staking] staking_config/main.treasuryAddress equals DEPOSIT_TON_ADDRESS. Use a separate wallet for staking.');
  throw new HttpError(412, 'Staking deposits are paused for now. Please contact support.');
}

async function loadStakingConfig(db: AdminFirestore) {
  const snap = await db.doc('staking_config/main').get();
  const cfg = (snap.data() || {}) as StakingConfigDoc;
  if (!snap.exists || !cfg.treasuryAddress || !cfg.paisaMasterAddress) {
    throw new HttpError(412, 'Staking is not configured yet (treasury / PAISA master missing).');
  }
  return {
    treasury: parseTonAddress(cfg.treasuryAddress, 'treasuryAddress'),
    master: parseTonAddress(cfg.paisaMasterAddress, 'paisaMasterAddress'),
    minWithdrawal: Number.isFinite(cfg.minWithdrawalPaisa) ? Number(cfg.minWithdrawalPaisa) : DEFAULT_MIN_WITHDRAWAL_PAISA,
    withdrawalFee: Number.isFinite(cfg.withdrawalFeePaisa) ? Number(cfg.withdrawalFeePaisa) : DEFAULT_WITHDRAWAL_FEE_PAISA,
  };
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

export function registerSecureRoutes(app: Express, deps: SecureRouteDeps): void {
  /* ---------- Telegram (Mini App + website login) -> Firebase custom token ---------- */
  app.get('/api/auth/telegram/config', async (_req: Request, res: Response) => {
    try {
      const bot = await telegramBotInfo();
      res.json(bot ? { enabled: true, botId: bot.id, botUsername: bot.username } : { enabled: false });
    } catch {
      res.json({ enabled: false });
    }
  });

  app.post('/api/auth/telegram', async (req: Request, res: Response) => {
    try {
      rateLimit(`tg:${clientIp(req)}`, 30, 10 * 60 * 1000);
      const { initData } = req.body as { initData?: string };
      const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
      if (!initData) throw new HttpError(400, 'Missing Telegram initData payload');
      if (!botToken) throw new HttpError(503, 'TELEGRAM_BOT_TOKEN is not configured on the server yet.');

      const maxAge = Number(process.env.TELEGRAM_AUTH_MAX_AGE_SECONDS || 86400);
      const result = verifyTelegramInitDataStrict(initData, botToken, maxAge);
      if (!result.valid) throw new HttpError(401, result.reason);
      res.json(await issueTelegramToken(deps, result.user));
    } catch (err) {
      await sendTelegramError(res, err);
    }
  });

  // Website "Log in with Telegram" (oauth.telegram.org popup). Needs the site domain set with @BotFather /setdomain.
  app.post('/api/auth/telegram/widget', async (req: Request, res: Response) => {
    try {
      rateLimit(`tg:${clientIp(req)}`, 30, 10 * 60 * 1000);
      const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
      if (!botToken) throw new HttpError(503, 'TELEGRAM_BOT_TOKEN is not configured on the server yet.');
      const maxAge = Number(process.env.TELEGRAM_AUTH_MAX_AGE_SECONDS || 86400);
      const result = verifyTelegramLoginWidget(req.body, botToken, maxAge);
      if (!result.valid) throw new HttpError(401, result.reason);
      res.json(await issueTelegramToken(deps, result.user));
    } catch (err) {
      await sendTelegramError(res, err);
    }
  });

  /* ---------- Link a Telegram id to the signed-in (Google) account ---------- */
  app.post('/api/auth/telegram/link', async (req: Request, res: Response) => {
    try {
      const user = await requireUser(req, deps);
      rateLimit(`tglink:${user.uid}`, 20, 10 * 60 * 1000);
      if (user.uid.startsWith('tg_')) throw new HttpError(400, 'This account already signs in with Telegram.');
      const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
      if (!botToken) throw new HttpError(503, 'TELEGRAM_BOT_TOKEN is not configured on the server yet.');
      const maxAge = Number(process.env.TELEGRAM_AUTH_MAX_AGE_SECONDS || 86400);
      const body = req.body as { initData?: string; widget?: unknown };
      const result = body.initData
        ? verifyTelegramInitDataStrict(body.initData, botToken, maxAge)
        : verifyTelegramLoginWidget(body.widget, botToken, maxAge);
      if (!result.valid) throw new HttpError(401, result.reason);
      const tgId = String(result.user.id);
      if (!/^\d{1,20}$/.test(tgId)) throw new HttpError(401, 'Invalid Telegram user id');

      const db = deps.getAdminFirestoreDb();
      const linkRef = db.doc(`telegram_links/${tgId}`);
      const current = await linkRef.get();
      const currentUid = current.exists ? String(current.get('uid') || '') : '';
      if (currentUid === user.uid) {
        res.json({ linked: true, telegramId: tgId, already: true });
        return;
      }
      if (currentUid) throw new HttpError(409, 'This Telegram account is already linked to another account.');

      // A separate Telegram-only account may exist from earlier logins. It is folded in only when it is empty.
      const oldUid = `tg_${tgId}`;
      if (await hasLedgerFunds(oldUid)) {
        throw new HttpError(
          409,
          'Your Telegram account still holds funds. Move them to this account first (internal transfer), then link again.',
        );
      }
      const staking = await db.collection('staking_positions').where('uid', '==', oldUid).limit(1).get();
      if (!staking.empty) {
        throw new HttpError(409, 'Your Telegram account has staking positions. Finish or withdraw them first, then link again.');
      }

      // Wallets proven by the Telegram account move to this account.
      if (isLedgerConfigured()) {
        for (const w of await moveWalletLinks(oldUid, user.uid)) await alertUser(user.uid, newWalletText(w.chain, w.address), deps);
        await moveKyc(oldUid, user.uid);
        await moveControls(oldUid, user.uid);
        await moveMessages(oldUid, user.uid);
      }
      await linkRef.set({ uid: user.uid, linkedAt: FieldValue.serverTimestamp() });
      await db
        .doc(`users/${user.uid}`)
        .update({ telegramId: tgId, updatedAt: FieldValue.serverTimestamp() })
        .catch(() => undefined); // profile doc is created by the client on first sign-in
      try {
        await adminAuth(deps).updateUser(oldUid, { disabled: true });
      } catch {
        // the Telegram-only account may not exist
      }
      const received = await claimHeld(tgId, user.uid, user.name || user.email || '');
      res.json({ linked: true, telegramId: tgId, received, telegramUser: { id: Number(tgId), username: cleanText(result.user.username, 64) } });
    } catch (err) {
      sendError(res, err, 'Could not link Telegram');
    }
  });

  /* ---------- PAISA staking: 1) create a deposit intent ---------- */
  app.post('/api/staking/paisa/deposit-intent', async (req: Request, res: Response) => {
    try {
      const user = await requireUser(req, deps);
      rateLimit(`intent:${user.uid}`, 20, 60 * 60 * 1000);
      const body = req.body as { planId?: unknown; amountHuman?: unknown; walletAddress?: unknown };
      const wallet = parseTonAddress(body.walletAddress, 'walletAddress');
      const planId = typeof body.planId === 'string' ? body.planId : '';
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(planId)) throw new HttpError(400, 'Invalid planId');
      const amountStr = String(body.amountHuman ?? '').trim();
      if (!/^\d+(\.\d+)?$/.test(amountStr)) throw new HttpError(400, 'Invalid amount');
      const amount = Number(amountStr);
      if (!(amount > 0) || amount > 1e12) throw new HttpError(400, 'Invalid amount');

      const db = deps.getAdminFirestoreDb();
      const cfg = await loadStakingConfig(db);
      assertOwnStakingTreasury(cfg.treasury);
      const planSnap = await db.doc(`staking_plans/${planId}`).get();
      const plan = planSnap.data() as { isActive?: boolean; minStake?: number; label?: string } | undefined;
      if (!planSnap.exists || !plan?.isActive) throw new HttpError(400, 'This staking plan is not active');
      if (amount < Number(plan.minStake || 0)) throw new HttpError(400, `Minimum stake is ${plan.minStake} PAISA`);

      const decimals = await jettonDecimals(deps, cfg.master);
      const amountUnits = jvaultToUnits(amountStr, decimals);
      if (amountUnits <= 0n) throw new HttpError(400, 'Amount too small');

      const userJettonWallet = await jettonWalletOf(deps, cfg.master, wallet);
      // Random 63-bit query_id ties this exact on-chain transfer to this intent.
      const queryId = crypto.randomBytes(8).readBigUInt64BE() & 0x7fffffffffffffffn;

      const payload = beginCell()
        .storeUint(0xf8a7ea5, 32)
        .storeUint(queryId, 64)
        .storeCoins(amountUnits)
        .storeAddress(cfg.treasury)
        .storeAddress(wallet)
        .storeBit(0)
        .storeCoins(1n)
        .storeBit(0)
        .endCell();

      const intentId = `di_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
      const now = Date.now();
      await db.doc(`staking_deposit_intents/${intentId}`).create({
        id: intentId,
        uid: user.uid,
        walletAddress: wallet.toRawString(),
        planId,
        amountPaisa: amount,
        amountUnits: amountUnits.toString(),
        decimals,
        queryId: queryId.toString(),
        treasuryAddress: cfg.treasury.toRawString(),
        masterAddress: cfg.master.toRawString(),
        userJettonWallet: userJettonWallet.toRawString(),
        status: 'pending',
        createdAt: Timestamp.fromMillis(now),
        expiresAt: Timestamp.fromMillis(now + DEPOSIT_INTENT_TTL_MS),
      });

      res.json({
        intentId,
        validUntil: Math.floor(now / 1000) + 300,
        message: {
          address: userJettonWallet.toString({ bounceable: true, urlSafe: true }),
          amount: toNano('0.05').toString(),
          payload: payload.toBoc().toString('base64'),
        },
      });
    } catch (err) {
      sendError(res, err, 'Could not prepare deposit');
    }
  });

  /* ---------- PAISA staking: 2) confirm on-chain and open the position ---------- */
  app.post('/api/staking/paisa/confirm-deposit', async (req: Request, res: Response) => {
    try {
      const user = await requireUser(req, deps);
      rateLimit(`confirm:${user.uid}`, 120, 60 * 60 * 1000);
      const intentId = String((req.body as { intentId?: unknown }).intentId || '');
      if (!/^di_[a-zA-Z0-9_]{1,100}$/.test(intentId)) throw new HttpError(400, 'Invalid intentId');

      const db = deps.getAdminFirestoreDb();
      const intentRef = db.doc(`staking_deposit_intents/${intentId}`);
      const intentSnap = await intentRef.get();
      const intent = intentSnap.data() as
        | {
            uid: string;
            walletAddress: string;
            planId: string;
            amountPaisa: number;
            amountUnits: string;
            queryId: string;
            treasuryAddress: string;
            masterAddress: string;
            userJettonWallet: string;
            status: string;
            createdAt: Timestamp;
            expiresAt: Timestamp;
            positionId?: string;
          }
        | undefined;
      if (!intentSnap.exists || !intent || intent.uid !== user.uid) throw new HttpError(404, 'Deposit not found');
      if (intent.status === 'confirmed') {
        res.json({ status: 'confirmed', positionId: intent.positionId });
        return;
      }
      if (intent.status !== 'pending') throw new HttpError(409, `Deposit is ${intent.status}`);

      const treasury = Address.parse(intent.treasuryAddress);
      assertOwnStakingTreasury(treasury);
      const master = Address.parse(intent.masterAddress);
      const wallet = Address.parse(intent.walletAddress);
      const expectedSourceWallet = Address.parse(intent.userJettonWallet);
      const startUtime = Math.floor(intent.createdAt.toMillis() / 1000) - 120;

      const data = (await deps.fetchJsonWithTimeout(
        `${TONCENTER_V3}/jetton/transfers?owner_address=${encodeURIComponent(friendly(treasury))}` +
          `&jetton_master=${encodeURIComponent(master.toString())}&direction=in&start_utime=${startUtime}&limit=100&sort=desc`,
        { headers: toncenterHeaders() },
        8000,
      )) as { jetton_transfers?: ToncenterJettonTransfer[] };

      const match = (data.jetton_transfers || []).find(
        (t) =>
          !t.transaction_aborted &&
          String(t.query_id) === intent.queryId &&
          addrEquals(t.source, wallet) &&
          addrEquals(t.destination, treasury) &&
          addrEquals(t.source_wallet, expectedSourceWallet) &&
          (() => {
            try {
              return BigInt(String(t.amount)) >= BigInt(intent.amountUnits);
            } catch {
              return false;
            }
          })(),
      );

      if (!match?.transaction_hash) {
        if (Date.now() > intent.expiresAt.toMillis()) {
          await intentRef.update({ status: 'expired' });
          throw new HttpError(410, 'Deposit was not found on-chain in time. Contact support with your wallet tx.');
        }
        res.status(202).json({ status: 'pending' });
        return;
      }

      const positionId = `pos_${intentId.slice(3)}`.slice(0, 128);
      const txHash = String(match.transaction_hash).slice(0, 150);

      await db.runTransaction(async (tx: Transaction) => {
        const [fresh, planSnap] = await Promise.all([tx.get(intentRef), tx.get(db.doc(`staking_plans/${intent.planId}`))]);
        if (fresh.data()?.status !== 'pending') throw new HttpError(409, 'Deposit already processed');
        const plan = planSnap.data() as { label?: string; lockDays?: number; multiplier?: number } | undefined;
        if (!plan) throw new HttpError(409, 'Staking plan no longer exists. Contact support.');

        const multiplier = Math.min(10, Math.max(0.1, Number(plan.multiplier || 1)));
        const lockDays = Math.min(3650, Math.max(0, Number(plan.lockDays || 0)));
        const amount = intent.amountPaisa;
        const effectivePower = Number((amount * multiplier).toFixed(6));
        const now = Timestamp.now();

        // One on-chain transfer can only ever back one position.
        tx.create(db.doc(`staking_deposit_txs/${sha256Hex(txHash)}`), {
          txHash,
          intentId,
          uid: user.uid,
          createdAt: now,
        });
        tx.create(db.doc(`staking_positions/${positionId}`), {
          id: positionId,
          uid: user.uid,
          walletAddress: friendly(wallet),
          planId: intent.planId,
          planLabel: String(plan.label || intent.planId).slice(0, 64),
          amountPaisa: amount,
          multiplier,
          effectivePower,
          lockDays,
          unlockAt: Timestamp.fromMillis(Date.now() + lockDays * 86400 * 1000),
          accruedRewardPaisa: 0,
          claimedRewardPaisa: 0,
          depositTxHash: txHash,
          status: 'active',
          createdAt: now,
          updatedAt: now,
        });
        tx.create(db.doc(`stake_ledger/${positionId}`), {
          id: positionId,
          planId: intent.planId,
          amountPaisa: amount,
          effectivePower,
          status: 'active',
          createdAt: now,
          updatedAt: now,
        });
        tx.update(intentRef, { status: 'confirmed', positionId, txHash, confirmedAt: now });
      });

      res.json({ status: 'confirmed', positionId, txHash });
    } catch (err) {
      const code = (err as { code?: number }).code;
      if (code === 6) {
        // ALREADY_EXISTS: this tx hash already backs another position
        res.status(409).json({ error: 'This transaction was already used for a deposit.' });
        return;
      }
      sendError(res, err, 'Could not confirm deposit');
    }
  });

  /* ---------- PAISA staking: withdrawal request ---------- */
  app.post('/api/staking/paisa/request-withdrawal', async (req: Request, res: Response) => {
    try {
      const user = await requireUser(req, deps);
      rateLimit(`wd:${user.uid}`, 20, 60 * 60 * 1000);
      const body = req.body as { positionId?: unknown; kind?: unknown };
      const positionId = typeof body.positionId === 'string' ? body.positionId : '';
      const kind = body.kind === 'reward' || body.kind === 'principal' ? body.kind : null;
      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(positionId) || !kind) throw new HttpError(400, 'Invalid request');
      // Rewards are paid into the exchange account by the daily cron (server/staking/rewards.ts).
      if (kind === 'reward' && process.env.STAKING_MANUAL_REWARD_WITHDRAWALS !== 'true') {
        throw new HttpError(
          400,
          'Staking rewards are now credited to your exchange account automatically every day; no withdrawal request is needed.',
        );
      }

      const db = deps.getAdminFirestoreDb();
      const cfg = await loadStakingConfig(db);
      const posRef = db.doc(`staking_positions/${positionId}`);
      const withdrawalId = `wd_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

      const result = await db.runTransaction(async (tx: Transaction) => {
        const posSnap = await tx.get(posRef);
        const pos = posSnap.data() as
          | {
              uid: string;
              walletAddress: string;
              amountPaisa: number;
              accruedRewardPaisa: number;
              claimedRewardPaisa: number;
              status: string;
              unlockAt: Timestamp;
            }
          | undefined;
        if (!posSnap.exists || !pos || pos.uid !== user.uid) throw new HttpError(404, 'Position not found');

        const pendingSnap = await tx.get(
          db
            .collection('staking_withdrawals')
            .where('positionId', '==', positionId)
            .where('status', '==', 'pending'),
        );
        if (pendingSnap.docs.some((d: QueryDocumentSnapshot) => d.data().kind === kind)) {
          throw new HttpError(409, 'You already have a pending request for this position.');
        }

        let gross: number;
        let fee: number;
        if (kind === 'reward') {
          gross = round6(Math.max(0, Number(pos.accruedRewardPaisa || 0) - Number(pos.claimedRewardPaisa || 0)));
          fee = cfg.withdrawalFee;
          if (gross < cfg.minWithdrawal) throw new HttpError(400, `Minimum profit withdrawal is ${cfg.minWithdrawal} PAISA`);
          if (gross <= fee) throw new HttpError(400, 'Reward balance must exceed the network fee');
        } else {
          if (pos.status !== 'active') throw new HttpError(409, 'Position is not active');
          if (Date.now() < pos.unlockAt.toMillis()) throw new HttpError(400, 'Position is still locked');
          gross = pos.amountPaisa;
          fee = 0;
        }
        const net = Number((gross - fee).toFixed(6));
        const now = Timestamp.now();
        tx.create(db.doc(`staking_withdrawals/${withdrawalId}`), {
          id: withdrawalId,
          uid: user.uid,
          positionId,
          // Payout always goes back to the wallet that funded the position.
          walletAddress: pos.walletAddress,
          kind,
          grossAmountPaisa: gross,
          feePaisa: fee,
          amountPaisa: net,
          status: 'pending',
          createdAt: now,
          updatedAt: now,
        });
        return { gross, fee, net };
      });

      res.json({ withdrawalId, ...result });
    } catch (err) {
      sendError(res, err, 'Could not create withdrawal request');
    }
  });
}
