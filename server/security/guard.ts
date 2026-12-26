/**
 * The second step before money leaves an account (withdrawal, internal transfer, project payout, return to a project,
 * release of a P2P sale).
 *
 *  - "Large" = what left in 24 hours together with this send is above the admin's USD limit (or has no known price).
 *    After a confirmed large send the total starts again, so a small send right after it does not ask once more.
 *  - Authenticator on: every send needs a code, whatever its size.
 *  - No authenticator: a large send needs a tap in the user's own Telegram.
 *  - Whoever gets into an account could add an authenticator or a Telegram of their own. So both count for large sends
 *    only NEW_FACTOR_HOURS after they were added.
 * The transaction that moves the money also uses up the code or the tap, so neither can confirm two sends.
 */
import crypto from 'node:crypto';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { loadUsdPrices, totalUsd, type UsdPrices } from '../payments/withdrawalRules.ts';
import { SecurityError } from './controls.ts';
import { checkCode, totpEnabledAt, useCode, type CheckedCode } from './totp.ts';

export const NEW_FACTOR_HOURS = 24;
export const CONFIRM_MINUTES = 5;
export const readyAt = (addedAt: Date) => new Date(addedAt.getTime() + NEW_FACTOR_HOURS * 3600_000);

type Db = pg.Pool | pg.PoolClient;

/** What the user showed with this request. */
export interface Proof {
  code?: CheckedCode;
  /** id of a question answered in Telegram */
  confirmation?: string;
}

export interface Send {
  asset: string;
  amount: bigint;
  /** Names exactly this send; a tap in Telegram confirms this and nothing else. */
  action: string;
  /** Shown in Telegram. */
  message: string;
}

/** A tap in Telegram is needed. The routes turn it into a question to the user (see askInTelegram in routes.ts). */
export class TelegramNeeded extends SecurityError {
  send: Send;
  /** An authenticator is on but too new for a large send until this time. */
  codeReadyAt: Date | null;
  constructor(send: Send, codeReadyAt: Date | null) {
    super(428, 'Confirm this in Telegram, or turn on an authenticator app in your profile', { need: 'telegram' });
    this.send = send;
    this.codeReadyAt = codeReadyAt;
  }
}

export const codeNeeded = () => new SecurityError(428, 'Enter the code of your authenticator app', { need: 'code' });

/** USD limit for sends of 24 hours together. null = off, 0 = every send. */
export async function sendLimitUsd(db: Db): Promise<number | null> {
  const r = await db.query<{ v: string | null }>('SELECT second_factor_above_usd::text AS v FROM hot_wallet_settings WHERE id');
  if (!r.rowCount) return 0;
  return r.rows[0].v === null ? null : Number(r.rows[0].v);
}

export async function saveSendLimit(usd: unknown, adminUid: string, pool: pg.Pool = getPool()): Promise<number | null> {
  if (usd !== null && !(typeof usd === 'number' && Number.isFinite(usd) && usd >= 0 && usd <= 1_000_000)) {
    throw new SecurityError(400, 'The limit must be empty or a number from 0 to 1,000,000');
  }
  await pool.query('UPDATE hot_wallet_settings SET second_factor_above_usd = $1, updated_by = $2, updated_at = now() WHERE id', [usd, adminUid]);
  return sendLimitUsd(pool);
}

/** Prices for guardSend. Read before the transaction (network). */
export const loadSendPrices = (pool: pg.Pool, uid: string, asset: string): Promise<UsdPrices> => loadUsdPrices(pool, uid, asset);

/** withdrawals, transfers, payouts, returns and P2P sales each have their own lock; the 24 hour total spans all of them */
const lockSends = (c: pg.PoolClient, uid: string) => c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`out:${uid}`]);

async function isLarge(c: pg.PoolClient, uid: string, s: Pick<Send, 'asset' | 'amount'>, prices: UsdPrices): Promise<boolean> {
  const limit = await sendLimitUsd(c);
  if (limit === null) return false;
  if (limit === 0) return true;
  const past = await c.query<{ asset: string; total: string }>(
    `WITH since AS (SELECT greatest(now() - interval '24 hours', (SELECT confirmed_at FROM user_security WHERE uid = $1)) AS at)
     SELECT asset, sum(amount)::text AS total FROM (
       SELECT asset, amount FROM withdrawals, since WHERE uid = $1 AND created_at > since.at AND status NOT IN ('cancelled', 'rejected')
       UNION ALL
       SELECT asset, amount FROM internal_transfers, since WHERE from_uid = $1 AND created_at > since.at
       UNION ALL
       SELECT asset, amount FROM partner_returns, since WHERE from_uid = $1 AND created_at > since.at AND status <> 'refunded'
       UNION ALL
       -- P2P sales the seller released, and open ones that will be released without asking for a second step
       SELECT asset, escrow FROM p2p_orders, since WHERE seller_uid = $1
          AND ((status = 'completed' AND resolved_by IS NULL AND finished_at > since.at)
            OR (status IN ('pending_payment', 'paid', 'appeal') AND NOT confirm_release))
     ) x GROUP BY asset`,
    [uid],
  );
  const totals = new Map(past.rows.map((r) => [r.asset, BigInt(r.total)]));
  totals.set(s.asset, (totals.get(s.asset) || 0n) + s.amount);
  const { usd, unknown } = totalUsd(totals, prices);
  return unknown || usd > limit;
}

/** Call it inside the transaction that moves the money, after the other checks and before posting. */
export async function guardSend(c: pg.PoolClient, uid: string, s: Send, prices: UsdPrices, proof: Proof = {}) {
  await lockSends(c, uid);
  const enabledAt = await totpEnabledAt(c, uid);
  const large = await isLarge(c, uid, s, prices);
  if (large) {
    const strong = isOldEnough(enabledAt);
    // Telegram first: a code would be too old by the time the user is back from Telegram
    if (!strong && !(proof.confirmation && (await useConfirmation(c, uid, proof.confirmation, s.action)))) {
      throw new TelegramNeeded(s, enabledAt && readyAt(enabledAt));
    }
  }
  if (enabledAt) await needCode(c, uid, proof);
  if (large) {
    await c.query(
      `INSERT INTO user_security (uid, confirmed_at, updated_by) VALUES ($1, now(), $1)
       ON CONFLICT (uid) DO UPDATE SET confirmed_at = now()`,
      [uid],
    );
  }
}

const isOldEnough = (enabledAt: Date | null) => Boolean(enabledAt) && readyAt(enabledAt!).getTime() <= Date.now();

/** Why this account cannot confirm a large send now; null = it can. The routes also look at Telegram (canConfirm). */
export type CanConfirm = (uid: string) => Promise<SecurityError | null>;
export const canConfirmByCode =
  (pool: pg.Pool): CanConfirm =>
  async (uid) =>
    isOldEnough(await totpEnabledAt(pool, uid)) ? null : setupNeeded(await sendLimitUsd(pool));
export const setupNeeded = (limitUsd: number | null) =>
  new SecurityError(403, 'Turn on an authenticator app in your profile to send this amount', { need: 'setup', limitUsd });

/**
 * Before a P2P sale starts: a seller who cannot confirm a large send may only sell within the limit. Otherwise the buyer
 * would pay and the seller could not release. Inside the transaction that locks the crypto.
 */
export async function guardSale(c: pg.PoolClient, uid: string, s: Pick<Send, 'asset' | 'amount'>, prices: UsdPrices, refusal: SecurityError | null) {
  if (!refusal) return;
  await lockSends(c, uid);
  if (await isLarge(c, uid, s, prices)) throw refusal;
}

/** An authenticator asks for its code even where the amount does not matter. */
export async function guardByCode(c: pg.PoolClient, uid: string, proof: Proof = {}) {
  if (await totpEnabledAt(c, uid)) await needCode(c, uid, proof);
}

async function needCode(c: pg.PoolClient, uid: string, proof: Proof) {
  if (!proof.code) throw codeNeeded();
  await useCode(c, uid, proof.code);
}

/** Linking a new wallet: a code when the authenticator is on. Without one, the 24 hour wait of new wallets applies. */
export async function guardNewWallet(c: pg.PoolClient, uid: string, proof: Proof = {}) {
  await guardByCode(c, uid, proof);
}

/** Reads what a request brought. A wrong code throws here, and is counted. */
export async function readProof(uid: string, body: unknown, pool: pg.Pool = getPool()): Promise<Proof> {
  const b = (body || {}) as { sfCode?: unknown; sfConfirmation?: unknown };
  return {
    code: b.sfCode ? ((await checkCode(uid, b.sfCode, pool)) ?? undefined) : undefined,
    confirmation: typeof b.sfConfirmation === 'string' ? b.sfConfirmation : undefined,
  };
}

/* ------------------------------------------------------------------ */
/* Questions in Telegram                                               */
/* ------------------------------------------------------------------ */

export async function createConfirmation(uid: string, s: Send, telegramIds: string[], pool: pg.Pool = getPool()): Promise<{ id: string; expiresAt: Date }> {
  await pool.query(`DELETE FROM send_confirmations WHERE uid = $1 AND created_at < now() - interval '30 days'`, [uid]);
  const id = crypto.randomBytes(16).toString('hex');
  const r = await pool.query<{ expires_at: Date }>(
    `INSERT INTO send_confirmations (id, uid, action, message, telegram_ids, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + make_interval(mins => $6)) RETURNING expires_at`,
    [id, uid, s.action, s.message, telegramIds, CONFIRM_MINUTES],
  );
  return { id, expiresAt: r.rows[0].expires_at };
}

export type ConfirmationStatus = 'pending' | 'approved' | 'rejected' | 'used' | 'expired';

export async function confirmationStatus(uid: string, id: string, db: Db = getPool()): Promise<ConfirmationStatus> {
  const r = await db.query<{ status: ConfirmationStatus }>(
    `SELECT CASE WHEN status IN ('pending', 'approved') AND expires_at <= now() THEN 'expired' ELSE status END AS status
       FROM send_confirmations WHERE id = $1 AND uid = $2`,
    [id, uid],
  );
  if (!r.rowCount) throw new SecurityError(404, 'Not found');
  return r.rows[0].status;
}

/** The user's tap. Only a Telegram account the question was sent to may answer, once. Returns the question's text. */
export async function decideConfirmation(id: string, telegramId: string, approve: boolean, pool: pg.Pool = getPool()): Promise<string | null> {
  const r = await pool.query<{ message: string }>(
    `UPDATE send_confirmations SET status = $3, decided_by = $2, decided_at = now(),
            expires_at = greatest(expires_at, now() + interval '2 minutes')
      WHERE id = $1 AND $2 = ANY(telegram_ids) AND status = 'pending' AND expires_at > now() RETURNING message`,
    [id, telegramId, approve ? 'approved' : 'rejected'],
  );
  return r.rows[0]?.message ?? null;
}

async function useConfirmation(c: pg.PoolClient, uid: string, id: string, action: string): Promise<boolean> {
  const r = await c.query(
    `UPDATE send_confirmations SET status = 'used' WHERE id = $1 AND uid = $2 AND action = $3 AND status = 'approved' AND expires_at > now()`,
    [id, uid, action],
  );
  return Boolean(r.rowCount);
}
