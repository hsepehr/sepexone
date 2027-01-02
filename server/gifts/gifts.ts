/**
 * Leema Gift: a user puts tokens in a gift and shares its code; whoever has a Sepex account enters the code and gets a share.
 *
 * The whole amount is locked when the gift is made, so a code always has its money. Shares are equal (fixed) or drawn when
 * the code is entered (random). The sender chooses how long it stays open;
 * what nobody took by then goes back to them. The tables and the ledger steps
 * are explained in db/migrations/040_gifts.sql.
 *
 * An admin picks the tokens and their limits. Sending asks for the PIN and counts as a send in the security checks.
 */
import crypto from 'node:crypto';
import type pg from 'pg';
import { assertCanSendOut, isVerified } from '../kyc/kyc.ts';
import { getPool } from '../ledger/db.ts';
import { postTransactionInClient, toLedgerError, userAccount } from '../ledger/ledger.ts';
import { addAlertMessage } from '../messages/messages.ts';
import { human } from '../payments/hotWallet.ts';
import { parseAmount } from '../payments/withdrawals.ts';
import { assertNotBlocked, inTx, loadControls } from '../security/controls.ts';
import { guardSend, loadSendPrices, type Proof } from '../security/guard.ts';
import { labelOf, shownProfile, type UserDirectory } from '../transfers/transfers.ts';

/** How long a gift can stay open, in hours from the moment it is made. */
export const GIFT_HOURS = [1, 3, 6, 24, 72];
const DEFAULT_HOURS = 24;
export const TITLE_MAX = 60;
export const MAX_OPEN = 10;
export const MAX_WRONG = 10;
export const WRONG_LOCK_HOURS = 5;
const CODE_CHARS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // no 0 O 1 I L
const CODE_LENGTH = 8;

/** `reason` is what the website translates. */
export class GiftError extends Error {
  status: number;
  info: Record<string, unknown>;
  constructor(status: number, message: string, reason?: string, more: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.info = { ...(reason && { reason }), ...more };
  }
}

/* ------------------------------------------------------------------ */
/* shares                                                               */
/* ------------------------------------------------------------------ */

/** 0 <= result < n, evenly */
function randomBelow(n: bigint): bigint {
  // 128 bits more than needed: the unevenness of the remainder is far below anything measurable
  const bytes = Math.ceil(n.toString(2).length / 8) + 16;
  return BigInt(`0x${crypto.randomBytes(bytes).toString('hex')}`) % n;
}
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const min = (a: bigint, b: bigint) => (a < b ? a : b);

/**
 * The next share when `left` units are still there for `people` people, each to get between lo and hi.
 * On average it is left / people whatever was drawn before, so coming early or late makes no difference; and the rest can
 * always still be divided within lo and hi.
 */
export function drawShare(left: bigint, people: number, lo: bigint, hi: bigint): bigint {
  const n = BigInt(people);
  if (n === 1n) return left;
  const from = max(lo, left - (n - 1n) * hi);
  const to = min(hi, left - (n - 1n) * lo);
  const mean = left / n;
  if (from >= to) return from;
  // two flat halves around the mean, weighted so that the mean stays
  const low = randomBelow(to - from) < to - mean;
  const share = low ? from + randomBelow(mean - from + 1n) : mean + randomBelow(to - mean + 1n);
  // no long tails of digits: about 1% of the average share is the smallest step
  const step = 10n ** BigInt(Math.max(0, mean.toString().length - 3));
  return max(from, share - (share % step));
}

export interface Terms {
  title: string;
  asset: string;
  kind: 'fixed' | 'random';
  people: number;
  total: bigint;
  min: bigint;
  max: bigint;
  hours: number;
  kycOnly: boolean;
}
export interface GiftInput {
  requestId?: unknown;
  title?: unknown;
  asset?: unknown;
  kind?: unknown;
  people?: unknown;
  total?: unknown;
  /** random only; empty = a tenth of the average to three times the average */
  min?: unknown;
  max?: unknown;
  /** one of GIFT_HOURS; empty = 24 */
  hours?: unknown;
  kycOnly?: unknown;
}

/** Works out the terms of a gift from what the sender typed. */
export function giftTerms(input: GiftInput, decimals: number, maxPeople: number): Terms {
  const title = String(input.title ?? '').replace(/[\p{C}\s]+/gu, ' ').trim();
  if (!title || title.length > TITLE_MAX) throw new GiftError(400, `The title must have 1 to ${TITLE_MAX} characters`, 'title');
  // the receiver reads the title on a Sepex page, so it must not send them somewhere else
  if (/https?:|www\.|t\.me|@\w{4,}|\w\.(com|org|net|io|app|me|xyz|site|online|top|ru|ir|af)\b/i.test(title)) throw new GiftError(400, 'The title cannot contain a link or a username', 'title_link');
  if (input.kind !== 'fixed' && input.kind !== 'random') throw new GiftError(400, 'Choose equal or random shares');
  const people = Number(input.people);
  if (!Number.isInteger(people) || people < 1 || people > maxPeople) throw new GiftError(400, `The number of people must be from 1 to ${maxPeople}`, 'people', { max: maxPeople });
  const hours = input.hours === undefined ? DEFAULT_HOURS : Number(input.hours);
  if (!GIFT_HOURS.includes(hours)) throw new GiftError(400, 'Choose how long the gift stays open');
  const units = (v: unknown) => {
    try {
      return parseAmount(String(v ?? ''), decimals);
    } catch (e) {
      throw new GiftError(400, (e as Error).message, 'amount');
    }
  };
  const typed = units(input.total);
  const n = BigInt(people);
  const each = typed / n;
  if (each < 1n) throw new GiftError(400, 'The amount is too small for this many people', 'too_small');
  const base = { title, asset: String(input.asset ?? '').trim().toUpperCase(), people, hours, kycOnly: input.kycOnly === true };
  // an amount that cannot be divided evenly is rounded down, so nothing stays behind
  if (input.kind === 'fixed') return { ...base, kind: 'fixed', total: each * n, min: each, max: each };
  const given = (v: unknown) => v !== undefined && v !== null && String(v).trim() !== '';
  const lo = given(input.min) ? units(input.min) : max(1n, min(each / 10n, given(input.max) ? units(input.max) : each));
  const hi = given(input.max) ? units(input.max) : max(each * 3n, max(lo, each + 1n));
  if (lo < 1n || hi < lo) throw new GiftError(400, 'The smallest share must be above 0 and not above the largest', 'range');
  if (lo * n > typed) throw new GiftError(400, 'The amount is too small for this smallest share', 'range_low', { need: human((lo * n).toString(), decimals) });
  if (hi * n < typed) throw new GiftError(400, 'The amount is too large for this largest share', 'range_high', { need: human((hi * n).toString(), decimals) });
  return { ...base, kind: 'random', total: typed, min: lo, max: hi };
}

/* ------------------------------------------------------------------ */
/* settings                                                             */
/* ------------------------------------------------------------------ */

type Db = pg.Pool | pg.PoolClient;

export async function giftSettings(db: Db = getPool()): Promise<{ enabled: boolean; maxPeople: number }> {
  const r = await db.query<{ enabled: boolean; max_people: number }>('SELECT enabled, max_people FROM gift_settings WHERE id');
  return { enabled: r.rows[0]?.enabled ?? false, maxPeople: r.rows[0]?.max_people ?? 0 };
}

export async function saveGiftSettings(input: { enabled?: unknown; maxPeople?: unknown }, adminUid: string, pool: pg.Pool = getPool()) {
  const n = input.maxPeople;
  if (n !== undefined && !(typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 10_000)) throw new GiftError(400, 'The number of people must be from 1 to 10,000');
  await pool.query('UPDATE gift_settings SET enabled = coalesce($1, enabled), max_people = coalesce($2, max_people), updated_by = $3, updated_at = now() WHERE id', [
    typeof input.enabled === 'boolean' ? input.enabled : null, n ?? null, adminUid,
  ]);
  return giftSettings(pool);
}

export interface GiftAsset {
  code: string;
  name: string;
  decimals: number;
  /** smallest units */
  minAmount: string;
  /** what one sender can give in 24 hours; null = no limit */
  dailyCap: string | null;
}
const LISTED = 'a.is_active AND a.delisted_at IS NULL';

/** The tokens a gift can be made of. */
export async function giftAssets(db: Db = getPool()): Promise<GiftAsset[]> {
  const r = await db.query<GiftAsset>(
    `SELECT a.code, a.name, a.decimals, t.min_amount::text AS "minAmount", t.daily_cap::text AS "dailyCap"
       FROM gift_assets t JOIN assets a ON a.code = t.asset WHERE ${LISTED} ORDER BY a.code`,
  );
  return r.rows;
}

/** Adds a token that Sepex already has, or changes its limits. An empty limit means none. */
export async function saveGiftAsset(input: { asset?: unknown; minAmount?: unknown; dailyCap?: unknown }, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  const code = String(input.asset ?? '').trim().toUpperCase();
  const a = await pool.query<{ decimals: number }>(`SELECT a.decimals FROM assets a WHERE a.code = $1 AND ${LISTED}`, [code]);
  if (!a.rowCount) throw new GiftError(400, 'Choose a token that is active on Sepex');
  const units = (v: unknown, what: string) => {
    const s = String(v ?? '').trim();
    if (!s || /^0*\.?0*$/.test(s)) return null;
    try {
      return parseAmount(s, a.rows[0].decimals);
    } catch (e) {
      throw new GiftError(400, `${what}: ${(e as Error).message}`);
    }
  };
  const least = units(input.minAmount, 'Smallest gift') ?? 0n;
  const cap = units(input.dailyCap, 'Daily limit');
  if (cap !== null && cap < least) throw new GiftError(400, 'The daily limit cannot be below the smallest gift');
  await pool.query(
    `INSERT INTO gift_assets (asset, min_amount, daily_cap, updated_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (asset) DO UPDATE SET min_amount = $2, daily_cap = $3, updated_by = $4, updated_at = now()`,
    [code, least.toString(), cap?.toString() ?? null, adminUid],
  );
}

/** No new gifts of this token. Open ones go on and end as usual. */
export async function removeGiftAsset(asset: unknown, pool: pg.Pool = getPool()): Promise<void> {
  await pool.query('DELETE FROM gift_assets WHERE asset = $1', [String(asset ?? '')]);
}

/** What the sender gave in the last 24 hours, per token, without what came back. */
export async function givenToday(uid: string, db: Db = getPool()): Promise<Record<string, string>> {
  const r = await db.query<{ asset: string; total: string }>(
    "SELECT asset, sum(total - refunded)::text AS total FROM gifts WHERE uid = $1 AND created_at > now() - interval '24 hours' GROUP BY asset", [uid],
  );
  return Object.fromEntries(r.rows.map((x) => [x.asset, x.total]));
}

async function checkGiftLimits(c: pg.PoolClient, uid: string, asset: string, total: bigint): Promise<void> {
  await assertCanSendOut(c, uid, (status, m) => new GiftError(status, m));
  const a = (await giftAssets(c)).find((x) => x.code === asset);
  if (!a) throw new GiftError(400, 'Gifts of this token are not possible', 'asset');
  if (total < BigInt(a.minAmount)) throw new GiftError(400, `The smallest gift is ${human(a.minAmount, a.decimals)} ${asset}`);
  if (a.dailyCap === null) return;
  const left = BigInt(a.dailyCap) - BigInt((await givenToday(uid, c))[asset] ?? 0);
  if (total > left) throw new GiftError(400, `You can still give ${human((left > 0n ? left : 0n).toString(), a.decimals)} ${asset} today`);
}

/* ------------------------------------------------------------------ */
/* sending                                                              */
/* ------------------------------------------------------------------ */

interface GiftRow {
  id: string;
  public_id: string;
  code: string;
  uid: string;
  sender_name: string;
  title: string;
  asset: string;
  decimals: number;
  kind: 'fixed' | 'random';
  people: number;
  total: string;
  share_min: string;
  share_max: string;
  kyc_only: boolean;
  claimed: number;
  claimed_sum: string;
  refunded: string;
  status: 'open' | 'finished' | 'expired' | 'stopped';
  created_at: Date;
  expires_at: Date;
  closed_at: Date | null;
}
const COLS = `g.id::text, g.public_id, g.code, g.uid, g.sender_name, g.title, g.asset, (SELECT decimals FROM assets WHERE code = g.asset) AS decimals, g.kind, g.people,
  g.total::text, g.share_min::text, g.share_max::text, g.kyc_only, g.claimed, g.claimed_sum::text, g.refunded::text, g.status, g.created_at, g.expires_at, g.closed_at`;

const lockedAccount = (g: Pick<GiftRow, 'id' | 'uid' | 'asset'>) => userAccount(g.uid, g.asset, 'locked', `gift:${g.id}`);
const newId = () => `G${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
const newCode = () => Array.from({ length: CODE_LENGTH }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');

/** What the sender sees. Amounts in smallest units. */
const senderView = (g: GiftRow) => ({
  id: g.public_id, code: g.code, title: g.title, asset: g.asset, decimals: g.decimals, kind: g.kind, people: g.people, total: g.total, min: g.share_min, max: g.share_max,
  kycOnly: g.kyc_only, claimed: g.claimed, claimedSum: g.claimed_sum, refunded: g.refunded,
  // over, though the money is on its way back only when someone looks
  status: g.status === 'open' && g.expires_at.getTime() <= Date.now() ? ('expired' as const) : g.status,
  createdAt: g.created_at, expiresAt: g.expires_at,
});
export type SenderGift = ReturnType<typeof senderView>;

export async function createGift(uid: string, input: GiftInput, dir: UserDirectory, pool: pg.Pool = getPool(), proof: Proof = {}): Promise<SenderGift> {
  const requestId = String(input.requestId ?? '');
  if (!/^[\w-]{8,64}$/.test(requestId)) throw new GiftError(400, 'requestId is required');
  const existing = async (db: Db) => (await db.query<GiftRow>(`SELECT ${COLS} FROM gifts g WHERE uid = $1 AND request_id = $2`, [uid, requestId])).rows[0];
  const before = await existing(pool);
  if (before) return senderView(before);

  const settings = await giftSettings(pool);
  if (!settings.enabled) throw new GiftError(403, 'Leema Gift is not open yet', 'off');
  const asset = String(input.asset ?? '').trim().toUpperCase();
  const decimals = (await pool.query<{ decimals: number }>('SELECT decimals FROM assets WHERE code = $1', [asset])).rows[0]?.decimals;
  if (decimals === undefined) throw new GiftError(400, 'Choose a token');
  const t = giftTerms(input, decimals, settings.maxPeople);
  const user = await dir.getUser(uid);
  if (!user || user.disabled) throw new GiftError(403, 'This account cannot send');
  const [prices, sender] = await Promise.all([loadSendPrices(pool, uid, asset), shownProfile(user, dir)]);
  const terms = crypto.createHash('sha256').update(JSON.stringify([requestId, t.title, asset, t.kind, t.people, String(t.total), String(t.min), String(t.max), t.hours, t.kycOnly])).digest('hex').slice(0, 32);

  try {
    return await inTx(pool, async (c) => {
      // the lock of internal transfers: the security check adds up both
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`itx:${uid}`]);
      const again = await existing(c);
      if (again) return senderView(again);
      await checkGiftLimits(c, uid, asset, t.total);
      const open = await c.query<{ n: number }>("SELECT count(*)::int AS n FROM gifts WHERE uid = $1 AND status = 'open' AND expires_at > now()", [uid]);
      if (open.rows[0].n >= MAX_OPEN) throw new GiftError(409, `You already have ${MAX_OPEN} open gifts`, 'too_many', { max: MAX_OPEN });
      await guardSend(
        c, uid,
        { asset, amount: t.total, action: `gift:${terms}`, message: `Leema Gift "${t.title}": ${human(t.total.toString(), decimals)} ${asset} for ${t.people} people, open for ${t.hours} h. Whoever has the code can take a share.` },
        prices, proof,
      );
      const r = await c.query<{ id: string }>(
        `INSERT INTO gifts (public_id, request_id, code, uid, sender_name, title, asset, kind, people, total, share_min, share_max, kyc_only, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now() + make_interval(hours => $14)) RETURNING id::text`,
        [newId(), requestId, newCode(), uid, sender.name, t.title, asset, t.kind, t.people, t.total.toString(), t.min.toString(), t.max.toString(), t.kycOnly, t.hours],
      );
      const g = (await existing(c))!;
      await postTransactionInClient(c, {
        idempotencyKey: `gift-lock:${r.rows[0].id}`, type: 'gift_lock', createdBy: uid, reference: { gift: g.public_id },
        legs: [{ account: userAccount(uid, asset), amount: -t.total }, { account: lockedAccount(g), amount: t.total }],
      });
      return senderView(g);
    });
  } catch (err) {
    if (toLedgerError(err).code === 'insufficient_funds') throw new GiftError(400, 'Insufficient balance', 'balance');
    throw err;
  }
}

/** The sender's gifts, newest first. */
export async function myGifts(uid: string, pool: pg.Pool = getPool()): Promise<SenderGift[]> {
  await expireGifts(pool, uid);
  const r = await pool.query<GiftRow>(`SELECT ${COLS} FROM gifts g WHERE uid = $1 ORDER BY g.id DESC LIMIT 30`, [uid]);
  return r.rows.map(senderView);
}

/** The sender's gifts that can be opened right now, newest first: the ones to share in Telegram. Only reads. */
export async function openGifts(uid: string, pool: pg.Pool = getPool()): Promise<SenderGift[]> {
  if (!(await giftSettings(pool)).enabled) return [];
  const r = await pool.query<GiftRow>(`SELECT ${COLS} FROM gifts g WHERE uid = $1 AND status = 'open' AND expires_at > now() ORDER BY g.id DESC LIMIT ${MAX_OPEN}`, [uid]);
  return r.rows.map(senderView);
}

/** Who took a share: names only in part, the sender does not know these people. */
export async function giftReceivers(uid: string, giftId: string, pool: pg.Pool = getPool()) {
  const r = await pool.query<{ name: string; amount: string; at: Date }>(
    `SELECT c.name, c.amount::text, c.created_at AS at FROM gift_claims c JOIN gifts g ON g.id = c.gift_id
      WHERE g.uid = $1 AND g.public_id = $2 ORDER BY c.id DESC LIMIT 200`, [uid, giftId],
  );
  return r.rows;
}

/* ------------------------------------------------------------------ */
/* receiving                                                            */
/* ------------------------------------------------------------------ */

/** "k7mp-4qxr" -> "K7MP4QXR". A whole link works too. */
export function cleanCode(v: unknown): string {
  const s = String(v ?? '').trim();
  const inLink = /[?&]gift=([\w-]+)/.exec(s) ?? /startapp=gift_([\w-]+)/.exec(s);
  return (inLink ? inLink[1] : s).slice(0, 40).toUpperCase().replace(/[^0-9A-Z]/g, '');
}

const locked = (until: Date) => new GiftError(429, 'Too many wrong codes. Please try again later.', 'locked', { until });

async function wrongCode(uid: string, pool: pg.Pool): Promise<GiftError> {
  const r = await pool.query<{ wrong: number; locked_until: Date | null }>(
    `INSERT INTO gift_guesses AS q (uid, wrong) VALUES ($1, 1)
     ON CONFLICT (uid) DO UPDATE SET wrong = CASE WHEN q.wrong + 1 >= $2 THEN 0 ELSE q.wrong + 1 END,
       locked_until = CASE WHEN q.wrong + 1 >= $2 THEN now() + make_interval(hours => $3) ELSE q.locked_until END
     RETURNING wrong, CASE WHEN locked_until > now() THEN locked_until END AS locked_until`,
    [uid, MAX_WRONG, WRONG_LOCK_HOURS],
  );
  const { wrong, locked_until } = r.rows[0];
  return locked_until ? locked(locked_until) : new GiftError(404, 'There is no gift with this code', 'not_found', { left: MAX_WRONG - wrong });
}

export interface Received {
  id: string;
  amount: string;
  asset: string;
  decimals: number;
  title: string;
  from: string;
  /** this account opened the gift before; nothing was added now */
  already: boolean;
}

export async function claimGift(uid: string, input: { code?: unknown; device?: unknown }, dir: UserDirectory, pool: pg.Pool = getPool()): Promise<Received> {
  const code = cleanCode(input.code);
  if (!code) throw new GiftError(400, 'Enter the code of the gift', 'empty');
  if (typeof input.device !== 'string' || !/^[\w-]{16,64}$/.test(input.device)) throw new GiftError(400, 'Please reload the page and try again');
  const device = crypto.createHash('sha256').update(`gift:${input.device}`).digest('hex');

  const guess = await pool.query<{ until: Date | null }>('SELECT CASE WHEN locked_until > now() THEN locked_until END AS until FROM gift_guesses WHERE uid = $1', [uid]);
  if (guess.rows[0]?.until) throw locked(guess.rows[0].until);
  const found = await pool.query<{ id: string }>('SELECT id::text FROM gifts WHERE code = $1', [code]);
  if (!found.rowCount) throw await wrongCode(uid, pool);
  if (guess.rowCount) await pool.query('UPDATE gift_guesses SET wrong = 0 WHERE uid = $1 AND wrong > 0', [uid]);
  const user = await dir.getUser(uid);
  if (!user || user.disabled) throw new GiftError(403, 'This account cannot receive gifts');

  const claim = inTx(pool, async (c) => {
    // one receiver after another, so nobody gets a share that is no longer there
    const g = (await c.query<GiftRow>(`SELECT ${COLS} FROM gifts g WHERE id = $1 FOR UPDATE OF g`, [found.rows[0].id])).rows[0];
    const mine = await c.query<{ public_id: string; amount: string }>('SELECT public_id, amount::text FROM gift_claims WHERE gift_id = $1 AND uid = $2', [g.id, uid]);
    const out = { asset: g.asset, decimals: g.decimals, title: g.title, from: g.sender_name };
    if (mine.rowCount) return { ...out, id: mine.rows[0].public_id, amount: mine.rows[0].amount, already: true };

    if (g.uid === uid) throw new GiftError(409, 'This is your own gift', 'own');
    if (g.status === 'finished') throw new GiftError(410, 'All shares of this gift are taken', 'finished');
    // the clock now, not when this transaction began: it may have waited for the lock
    if (g.status !== 'open' || g.expires_at.getTime() <= Date.now()) throw new GiftError(410, 'This gift has ended', 'ended');
    if (!(await giftSettings(c)).enabled) throw new GiftError(403, 'Leema Gift is not open yet', 'off');
    await assertNotBlocked(c, uid, (status, m) => new GiftError(status, m));
    const sender = await loadControls(c, g.uid);
    if (sender.blocked || sender.holdUntil) throw new GiftError(409, 'This gift is paused', 'paused');
    if (g.kyc_only && !(await isVerified(c, uid))) throw new GiftError(403, 'This gift is only for users with a verified identity', 'kyc');
    const sameDevice = await c.query('SELECT 1 FROM gift_claims WHERE gift_id = $1 AND device = $2', [g.id, device]);
    if (sameDevice.rowCount) throw new GiftError(409, 'This gift was already opened on this device with another account', 'device');

    const share = g.kind === 'fixed' ? BigInt(g.share_min) : drawShare(BigInt(g.total) - BigInt(g.claimed_sum), g.people - g.claimed, BigInt(g.share_min), BigInt(g.share_max));
    const id = `${g.public_id}-${g.claimed + 1}`;
    const txId = await postTransactionInClient(c, {
      idempotencyKey: `gift-claim:${g.id}:${g.claimed + 1}`, type: 'gift_claim', createdBy: uid, reference: { gift: g.public_id, claim: id },
      legs: [{ account: lockedAccount(g), amount: -share }, { account: userAccount(uid, g.asset), amount: share }],
    });
    await c.query('INSERT INTO gift_claims (public_id, gift_id, uid, name, device, amount, ledger_tx_id) VALUES ($1, $2, $3, $4, $5, $6, $7)', [id, g.id, uid, labelOf(user), device, share.toString(), txId]);
    await c.query(
      `UPDATE gifts SET claimed = claimed + 1, claimed_sum = claimed_sum + $2, status = CASE WHEN claimed + 1 = people THEN 'finished' ELSE status END,
              closed_at = CASE WHEN claimed + 1 = people THEN now() END WHERE id = $1`, [g.id, share.toString()],
    );
    return { ...out, id, amount: share.toString(), already: false };
  });
  return claim.catch(async (e: unknown) => {
    // the first one who comes too late sends the rest back, without waiting for the hourly tick
    if (e instanceof GiftError && e.info.reason === 'ended') await closeGift(pool, found.rows[0].id).catch((err: unknown) => console.error('[gifts] refund failed; the next run tries again', err));
    throw e;
  });
}

/* ------------------------------------------------------------------ */
/* the end                                                              */
/* ------------------------------------------------------------------ */

/** Gives back what is left. `by`: an admin who stops the gift before its time. */
async function closeGift(pool: pg.Pool, id: string, by?: string): Promise<boolean> {
  const g = await inTx(pool, async (c) => {
    const row = (await c.query<GiftRow>(`SELECT ${COLS} FROM gifts g WHERE id = $1 AND status = 'open' AND ($2 OR expires_at <= now()) FOR UPDATE OF g`, [id, Boolean(by)])).rows[0];
    if (!row) return null;
    const rest = BigInt(row.total) - BigInt(row.claimed_sum);
    await postTransactionInClient(c, {
      idempotencyKey: `gift-refund:${id}`, type: 'gift_refund', createdBy: by ?? 'system', reference: { gift: row.public_id },
      legs: [{ account: lockedAccount(row), amount: -rest }, { account: userAccount(row.uid, row.asset), amount: rest }],
    });
    await c.query('UPDATE gifts SET status = $2, refunded = $3, stopped_by = $4, closed_at = now() WHERE id = $1', [id, by ? 'stopped' : 'expired', rest.toString(), by ?? null]);
    return { ...row, rest };
  });
  if (!g) return false;
  const back = `${human(g.rest.toString(), g.decimals)} ${g.asset}`;
  await addAlertMessage(
    g.uid,
    { id: by ? 'gift_stopped' : 'gift_ended', vars: [g.title, String(g.claimed), String(g.people), back], text: `Your Leema Gift "${g.title}" has ended: ${g.claimed} of ${g.people} people opened it. ${back} is back in your balance.` },
    pool,
  ).catch((e: unknown) => console.error('[gifts] message failed', e));
  return true;
}

/** Ends gifts whose time is over: all of them (the payments tick), or one sender's when they look at their balance. */
export async function expireGifts(pool: pg.Pool = getPool(), uid?: string): Promise<number> {
  const due = await pool.query<{ id: string }>(
    `SELECT id::text FROM gifts WHERE status = 'open' AND expires_at <= now() ${uid ? 'AND uid = $1' : ''} ORDER BY expires_at LIMIT 200`, uid ? [uid] : [],
  );
  let n = 0;
  for (const { id } of due.rows) {
    try {
      if (await closeGift(pool, id)) n++;
    } catch (e) {
      console.error('[gifts] refund failed; the next run tries again', id, e);
    }
  }
  return n;
}

/* ------------------------------------------------------------------ */
/* history, admin                                                       */
/* ------------------------------------------------------------------ */

/** For the wallet's activity list: shares received, gifts sent and what came back. */
export async function giftHistory(uid: string, limit = 50, pool: pg.Pool = getPool()) {
  const r = await pool.query<{ id: string; what: 'received' | 'sent' | 'returned'; asset: string; decimals: number; amount: string; name: string | null; title: string; at: Date }>(
    `SELECT x.*, a.decimals FROM (
       (SELECT c.public_id AS id, 'received' AS what, g.asset, c.amount::text, g.sender_name AS name, g.title, c.created_at AS at
          FROM gift_claims c JOIN gifts g ON g.id = c.gift_id WHERE c.uid = $1 ORDER BY c.id DESC LIMIT $2)
       UNION ALL
       (SELECT public_id, 'sent', asset, total::text, NULL, title, created_at FROM gifts WHERE uid = $1 ORDER BY id DESC LIMIT $2)
       UNION ALL
       (SELECT public_id, 'returned', asset, refunded::text, NULL, title, closed_at FROM gifts WHERE uid = $1 AND refunded > 0 ORDER BY id DESC LIMIT $2)
     ) x JOIN assets a ON a.code = x.asset ORDER BY x.at DESC LIMIT $2`,
    [uid, Math.min(Math.max(limit, 1), 200)],
  );
  return r.rows.map((x) => ({ id: x.id, what: x.what, asset: x.asset, decimals: x.decimals, amount: x.amount, from: x.name, title: x.title, at: x.at }));
}

export async function adminGifts(pool: pg.Pool = getPool()) {
  await expireGifts(pool);
  const [settings, assets, choices, totals, list] = await Promise.all([
    giftSettings(pool),
    giftAssets(pool),
    pool.query<{ code: string; name: string }>(`SELECT a.code, a.name FROM assets a WHERE ${LISTED} AND NOT EXISTS (SELECT 1 FROM gift_assets t WHERE t.asset = a.code) ORDER BY a.code`),
    pool.query<{ asset: string; decimals: number; gifts: number; people: number; given: string; locked: string }>(
      `SELECT g.asset, a.decimals, count(*)::int AS gifts, sum(g.claimed)::int AS people, sum(g.claimed_sum)::text AS given,
              coalesce(sum(g.total - g.claimed_sum) FILTER (WHERE g.status = 'open'), 0)::text AS locked
         FROM gifts g JOIN assets a ON a.code = g.asset GROUP BY g.asset, a.decimals ORDER BY g.asset`,
    ),
    pool.query<GiftRow & { account_no: string | null }>(`SELECT ${COLS}, (SELECT n.account_no FROM user_account_numbers n WHERE n.uid = g.uid) AS account_no FROM gifts g ORDER BY g.id DESC LIMIT 100`),
  ]);
  return { settings, assets, choices: choices.rows, totals: totals.rows, gifts: list.rows.map((g) => ({ ...senderView(g), uid: g.uid, sender: g.sender_name, accountNo: g.account_no })) };
}

export async function stopGift(publicId: unknown, adminUid: string, pool: pg.Pool = getPool()): Promise<void> {
  const r = await pool.query<{ id: string }>('SELECT id::text FROM gifts WHERE public_id = $1', [String(publicId ?? '')]);
  if (!r.rowCount) throw new GiftError(404, 'This gift does not exist');
  if (!(await closeGift(pool, r.rows[0].id, adminUid))) throw new GiftError(409, 'This gift has already ended');
}

/** A Telegram-only account folded into another one: gifts it opened count as opened by the other. */
export async function moveGiftClaims(fromUid: string, toUid: string, pool: pg.Pool = getPool()): Promise<void> {
  await pool.query('UPDATE gift_claims c SET uid = $2 WHERE uid = $1 AND NOT EXISTS (SELECT 1 FROM gift_claims o WHERE o.gift_id = c.gift_id AND o.uid = $2)', [fromUid, toUid]);
}
