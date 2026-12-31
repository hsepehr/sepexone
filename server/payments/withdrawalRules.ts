/**
 * Rules for who may take money out of the hot wallet, on top of the per-token limits (auto_approve_max,
 * hot_daily_cap) and the 24 hour wait for new wallets:
 *  1. an account's first withdrawal needs an admin (enforced by a database trigger, migration 022);
 *  2. above a USD total in 30 days the user must be verified (kyc.ts isVerified);
 *  3. every withdrawal that waits for an admin is announced in the admin's Telegram chat.
 */
import type pg from 'pg';
import { isVerified } from '../kyc/kyc.ts';
import { withLink } from '../site.ts';
import { human, telegramNotifier, type Notify } from './hotWallet.ts';

type Db = pg.Pool | pg.PoolClient;

export const KYC_WINDOW_DAYS = 30;
const STABLES = new Set(['USDT', 'USDC']);

export interface WithdrawalRules {
  firstNeedsAdmin: boolean;
  /** null = no KYC limit */
  kycAboveUsd: number | null;
}

export async function loadRules(db: Db): Promise<WithdrawalRules> {
  const r = await db.query<{ first_needs_admin: boolean; kyc_above_usd: string | null }>(
    'SELECT first_needs_admin, kyc_above_usd::text FROM hot_wallet_settings WHERE id',
  );
  const x = r.rows[0];
  if (!x) return { firstNeedsAdmin: true, kycAboveUsd: 0 };
  return { firstNeedsAdmin: x.first_needs_admin, kycAboveUsd: x.kyc_above_usd === null ? null : Number(x.kyc_above_usd) };
}

export async function saveRules(pool: pg.Pool, r: WithdrawalRules, adminUid: string): Promise<WithdrawalRules> {
  await pool.query('UPDATE hot_wallet_settings SET first_needs_admin = $1, kyc_above_usd = $2, updated_by = $3, updated_at = now() WHERE id', [
    r.firstNeedsAdmin,
    r.kycAboveUsd,
    adminUid,
  ]);
  return loadRules(pool);
}

/** Has an admin approved a withdrawal of this account that was then paid? (Same test as the database trigger.) */
export async function isTrusted(db: Db, uid: string): Promise<boolean> {
  const r = await db.query(`SELECT 1 FROM withdrawals WHERE uid = $1 AND status = 'completed' AND reviewed_by IS NOT NULL LIMIT 1`, [uid]);
  return Boolean(r.rowCount);
}

/** USD price of one whole token; null when it is unknown or its sources disagree. */
export type UsdOf = (a: { code: string; chain: string; decimals: number; contract_address: string | null }) => Promise<number | null>;

export const marketUsd: UsdOf = async (a) => {
  if (STABLES.has(a.code)) return 1;
  // loaded on use, so this file does not tie the payments code to the Spot code
  const { assetUsdPrice } = await import('../spot/oracle.ts');
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), 5000)));
  try {
    const p = await Promise.race([assetUsdPrice(a), late]);
    return p && !p.disputed && p.usd > 0 ? p.usd : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};
let usdOf: UsdOf = marketUsd;
/** Tests replace the market prices. */
export function setWithdrawalUsd(f: UsdOf | null) {
  usdOf = f ?? marketUsd;
}

export type UsdPrices = Map<string, { usd: number | null; decimals: number }>;

/** Value of amounts per token; `unknown` when a price is missing. */
export function totalUsd(totals: Map<string, bigint>, prices: UsdPrices): { usd: number; unknown: boolean } {
  let usd = 0;
  let unknown = false;
  for (const [code, units] of totals) {
    const p = prices.get(code);
    if (!p?.usd) unknown = true;
    else usd += (Number(units) / 10 ** p.decimals) * p.usd;
  }
  return { usd, unknown };
}

/** Prices of the token being sent and of all tokens this user sent lately. Read before the transaction (network). */
export async function loadUsdPrices(pool: pg.Pool, uid: string, asset: string): Promise<UsdPrices> {
  const r = await pool.query<{ code: string; chain: string; decimals: number; contract_address: string | null }>(
    `SELECT code, chain, decimals, contract_address FROM assets
      WHERE code = $2 OR code IN (SELECT asset FROM withdrawals WHERE uid = $1 AND created_at > now() - make_interval(days => $3)
         UNION SELECT asset FROM internal_transfers WHERE from_uid = $1 AND created_at > now() - interval '1 day'
         UNION SELECT asset FROM partner_returns WHERE from_uid = $1 AND created_at > now() - interval '1 day'
         UNION SELECT asset FROM charity_donations WHERE uid = $1 AND created_at > now() - interval '1 day'
         UNION SELECT asset FROM charity_payouts WHERE admin_uid = $1 AND created_at > now() - interval '1 day'
         UNION SELECT asset FROM card_orders WHERE uid = $1 AND created_at > now() - interval '1 day'
         UNION SELECT asset FROM p2p_orders WHERE seller_uid = $1
            AND (finished_at > now() - interval '1 day' OR status IN ('pending_payment', 'paid', 'appeal')))`,
    [uid, asset, KYC_WINDOW_DAYS],
  );
  return new Map(await Promise.all(r.rows.map(async (a) => [a.code, { usd: await usdOf(a), decimals: a.decimals }] as const)));
}

/**
 * 'ok', 'kyc' (over the limit and not verified) or 'unknown' (a price is missing, so a person must look).
 * Call inside the user's withdrawal lock, so parallel requests cannot each count as the only one.
 */
export async function kycCheck(
  c: pg.PoolClient,
  uid: string,
  asset: string,
  amount: bigint,
  prices: UsdPrices,
): Promise<{ result: 'ok' | 'kyc' | 'unknown'; limitUsd: number }> {
  const { kycAboveUsd } = await loadRules(c);
  if (kycAboveUsd === null) return { result: 'ok', limitUsd: 0 };
  if (await isVerified(c, uid)) return { result: 'ok', limitUsd: kycAboveUsd };
  if (kycAboveUsd === 0) return { result: 'kyc', limitUsd: 0 };
  const past = await c.query<{ asset: string; total: string }>(
    `SELECT asset, sum(amount)::text AS total FROM withdrawals
      WHERE uid = $1 AND created_at > now() - make_interval(days => $2) AND status NOT IN ('cancelled', 'rejected') GROUP BY asset`,
    [uid, KYC_WINDOW_DAYS],
  );
  const totals = new Map(past.rows.map((r) => [r.asset, BigInt(r.total)]));
  totals.set(asset, (totals.get(asset) || 0n) + amount);
  const { usd, unknown } = totalUsd(totals, prices);
  if (usd > kycAboveUsd) return { result: 'kyc', limitUsd: kycAboveUsd };
  return { result: unknown ? 'unknown' : 'ok', limitUsd: kycAboveUsd };
}

/**
 * Tells the admin chat about withdrawals that wait for a decision, each once. Also run by the payments cron, which
 * catches those that the signer moved to review. Marked before sending: a failed message is not repeated, the
 * queue in the admin panel stays the complete list.
 */
export async function alertReviews(pool: pg.Pool, notify: Notify = telegramNotifier()): Promise<number> {
  const r = await pool.query<{ public_id: string; asset: string; network: string; amount: string; decimals: number; first: boolean }>(
    `UPDATE withdrawals w SET admin_alerted_at = now() FROM assets a
      WHERE a.code = w.asset AND w.status = 'review' AND w.admin_alerted_at IS NULL
      RETURNING w.public_id, w.asset, w.network, w.amount::text, a.decimals,
        NOT EXISTS (SELECT 1 FROM withdrawals d WHERE d.uid = w.uid AND d.status = 'completed' AND d.reviewed_by IS NOT NULL) AS first`,
  );
  if (!r.rowCount) return 0;
  const lines = r.rows
    .slice(0, 15)
    .map((w) => `• ${human(w.amount, w.decimals)} ${w.asset} (${w.network}) ${w.public_id}${w.first ? ' · first withdrawal of this account' : ''}`);
  if (r.rows.length > lines.length) lines.push(`+${r.rows.length - lines.length}`);
  await notify(withLink(`🔔 Sepex: withdrawals waiting for your approval\n${lines.join('\n')}\nAdmin panel → Withdrawals`, '/'));
  return r.rows.length;
}
