/**
 * Withdrawal requests and their lifecycle. Funds are locked in the ledger the moment a request
 * is accepted and leave the ledger only when the chain confirms the payout.
 *
 *   pending_delay --(24h, unverified or newly linked destination)--> approved | review
 *   (an account's first withdrawal never becomes `approved` by itself: a database trigger turns it into `review`)
 *   review --admin--> approved | rejected          approved --signer--> signing --> completed | failed
 *   failed --admin--> approved (retry) | rejected (refund) | completed (paid manually)
 */
import crypto from 'node:crypto';
import { Address } from '@ton/core';
import type pg from 'pg';
import { LedgerError, postTransactionInClient, toLedgerError, userAccount, SYSTEM } from '../ledger/ledger.ts';
import { getPool } from '../ledger/db.ts';
import { loadAssets } from './deposits.ts';
import { normalizeEvmAddress } from '../chain/bscClient.ts';
import { loadListings, ownBscAddresses, toOnchain } from './bsc.ts';
import { assertCanSendOut } from '../kyc/kyc.ts';
import { guardNewWallet, guardSend, type Proof } from '../security/guard.ts';
import { SecurityError } from '../security/controls.ts';
import { human } from './hotWallet.ts';
import { kycCheck, KYC_WINDOW_DAYS, loadUsdPrices } from './withdrawalRules.ts';

/** FUTURES is the user's own Futures account, named by the linked EVM wallet it belongs to (futures.ts). */
export type Network = 'TON' | 'BSC' | 'FUTURES';
export const NETWORKS: Network[] = ['TON', 'BSC', 'FUTURES'];

export const UNVERIFIED_DESTINATION_DELAY_HOURS = 24;
/** A wallet pays out instantly only this long after it was linked: whoever gets into an account can link their own. */
export const NEW_WALLET_DELAY_HOURS = 24;

/** When a wallet linked at `verifiedAt` starts to receive instant payouts. */
export const walletReadyAt = (verifiedAt: Date) => new Date(verifiedAt.getTime() + NEW_WALLET_DELAY_HOURS * 3600_000);

/**
 * Moves the wallets of one account to another (a Telegram-only account folded into a Google one). They count as
 * newly linked there; otherwise an old wallet could be carried into someone else's account to skip the wait.
 */
export async function moveWalletLinks(fromUid: string, toUid: string, pool: pg.Pool = getPool()): Promise<Array<{ chain: string; address: string }>> {
  const r = await pool.query<{ chain: string; address: string }>(
    'UPDATE wallet_links SET uid = $1, verified_at = now() WHERE uid = $2 RETURNING chain, address',
    [toUid, fromUid],
  );
  return r.rows;
}

/** Links a wallet the user just proved by signature. false when it was linked before (to anyone). */
export async function linkWallet(uid: string, chain: Network, address: string, publicKey: string | null, proof: Proof, pool: pg.Pool = getPool()): Promise<boolean> {
  return withTx(pool, async (c) => {
    const ins = await c.query('INSERT INTO wallet_links (uid, chain, address, public_key) VALUES ($1, $2, $3, $4) ON CONFLICT (chain, address) DO NOTHING', [
      uid,
      chain,
      address,
      publicKey,
    ]);
    if (ins.rowCount) await guardNewWallet(c, uid, proof);
    return Boolean(ins.rowCount);
  });
}

export class WithdrawalError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface WithdrawalRow {
  id: string;
  public_id: string;
  uid: string;
  asset: string;
  network: Network;
  amount: string;
  fee: string;
  net_amount: string;
  to_address: string;
  to_verified: boolean;
  status: string;
  available_at: Date;
  seqno: string | null;
  valid_until: string | null;
  signed_boc: string | null;
  ext_msg_hash: string | null;
  tx_hash: string | null;
  error: string | null;
  auto_approved_at: Date | null;
  created_at: Date;
}

/** "12.5" -> 12500000 for 6 decimals. Rejects more decimals than the asset has. */
export function parseAmount(human: string, decimals: number): bigint {
  const s = String(human).trim();
  if (!/^\d{1,30}(\.\d{1,18})?$/.test(s)) throw new WithdrawalError(400, 'Invalid amount');
  const [int, frac = ''] = s.split('.');
  if (frac.length > decimals) throw new WithdrawalError(400, `Too many decimals (max ${decimals})`);
  return BigInt(int) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');
}

async function withTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function addEvent(c: pg.PoolClient, id: string, from: string | null, to: string, actor: string, note?: string) {
  await c.query(
    'INSERT INTO withdrawal_events (withdrawal_id, from_status, to_status, actor, note) VALUES ($1, $2, $3, $4, $5)',
    [id, from, to, actor, note || null],
  );
}

export interface RequestWithdrawalInput {
  uid: string;
  asset: string;
  amount: string; // human units, gross (fee included)
  toAddress: string;
  network?: Network; // default TON
  /** the user's second step, see server/security/guard.ts */
  proof?: Proof;
}

/** What a network's listing of an asset allows (amounts in ledger units). */
interface NetLimits {
  code: string;
  decimals: number;
  withdrawals_enabled: boolean;
  min_withdrawal: string;
  withdrawal_fee: string;
  daily_withdrawal_cap: string;
  auto_approve_max: string;
  hot_daily_cap: string;
  check?: (net: bigint) => void;
}

async function limitsFor(c: pg.PoolClient, network: Network, code: string): Promise<NetLimits | undefined> {
  if (network === 'TON') return (await loadAssets(c)).find((a) => a.code === code);
  const l = (await loadListings(c, network)).find((x) => x.asset === code);
  if (!l) return undefined;
  return { ...l, code: l.asset, check: (net) => void toOnchain(net, l) };
}

/** Validates the destination for the network and returns its stored form (TON raw / lowercase 0x). */
function parseDestination(network: Network, input: string): { raw: string; ton?: Address } {
  if (network !== 'TON') {
    const a = normalizeEvmAddress(input);
    if (!a || /^0x0{40}$/.test(a)) throw new WithdrawalError(400, 'Invalid BSC (BEP20) address');
    return { raw: a };
  }
  let dest: Address;
  try {
    dest = Address.parse(input.trim());
  } catch {
    throw new WithdrawalError(400, 'Invalid TON address');
  }
  if (dest.workChain !== 0) throw new WithdrawalError(400, 'Only basechain (workchain 0) addresses are supported');
  return { raw: dest.toRawString(), ton: dest };
}

export async function requestWithdrawal(input: RequestWithdrawalInput, pool: pg.Pool = getPool()): Promise<WithdrawalRow> {
  const network: Network = input.network || 'TON';
  if (!NETWORKS.includes(network)) throw new WithdrawalError(400, 'Unknown network');
  const { raw: destRaw, ton: dest } = parseDestination(network, input.toAddress);

  const prices = await loadUsdPrices(pool, input.uid, input.asset);
  try {
    return await withTx(pool, async (c) => {
      // Serialise all withdrawal requests of one user (daily cap must not be raced).
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`wd:${input.uid}`]);
      await assertCanSendOut(c, input.uid, (status, msg) => new WithdrawalError(status, msg));

      const asset = await limitsFor(c, network, input.asset);
      if (!asset || !asset.withdrawals_enabled) throw new WithdrawalError(400, `Withdrawals of ${input.asset} on ${network} are not enabled`);
      const amount = parseAmount(input.amount, asset.decimals);
      const fee = BigInt(asset.withdrawal_fee);
      if (amount < BigInt(asset.min_withdrawal)) throw new WithdrawalError(400, 'Amount is below the minimum withdrawal');
      if (amount <= fee) throw new WithdrawalError(400, 'Amount must be larger than the network fee');
      asset.check?.(amount - fee);

      const blocked = await c.query('SELECT 1 FROM blocked_addresses WHERE lower(address) = lower($1)', [destRaw]);
      if (blocked.rowCount) throw new WithdrawalError(400, 'Withdrawals to this address are not allowed');
      if (dest) {
        const hot = (process.env.HOT_WALLET_ADDRESS || '').trim();
        const depositAddr = (process.env.DEPOSIT_TON_ADDRESS || '').trim();
        for (const own of [hot, depositAddr]) {
          if (own && Address.parse(own).equals(dest)) throw new WithdrawalError(400, 'Cannot withdraw to an exchange address');
        }
      } else if ((await ownBscAddresses(c)).includes(destRaw)) {
        throw new WithdrawalError(400, 'Cannot withdraw to an exchange address');
      }

      const used = await c.query<{ total: string }>(
        `SELECT coalesce(sum(amount), 0)::text AS total FROM withdrawals
          WHERE uid = $1 AND asset = $2 AND created_at > now() - interval '24 hours'
            AND status NOT IN ('cancelled', 'rejected')`,
        [input.uid, asset.code],
      );
      if (BigInt(used.rows[0].total) + amount > BigInt(asset.daily_withdrawal_cap)) {
        throw new WithdrawalError(400, 'Daily withdrawal limit reached for this asset');
      }

      const kyc = await kycCheck(c, input.uid, asset.code, amount, prices);
      if (kyc.result === 'kyc') {
        throw new WithdrawalError(
          403,
          kyc.limitUsd > 0
            ? `Withdrawals above $${kyc.limitUsd} in ${KYC_WINDOW_DAYS} days need identity verification. Please complete it in your profile.`
            : 'Withdrawals need identity verification. Please complete it in your profile.',
        );
      }

      const shownTo = network === 'TON' ? Address.parseRaw(destRaw).toString({ bounceable: false, urlSafe: true }) : destRaw;
      const sum = `${human(amount.toString(), asset.decimals)} ${asset.code}`;
      const link = await c.query<{ verified_at: Date }>('SELECT verified_at FROM wallet_links WHERE uid = $1 AND chain = $2 AND address = $3', [
        input.uid,
        network === 'FUTURES' ? 'BSC' : network,
        destRaw,
      ]);
      const toVerified = Boolean(link.rowCount);
      if (network === 'FUTURES' && !toVerified) throw new WithdrawalError(400, 'Link the wallet of your Futures account first');
      const availableAt = toVerified
        ? walletReadyAt(link.rows[0].verified_at)
        : new Date(Date.now() + UNVERIFIED_DESTINATION_DELAY_HOURS * 3600_000);
      const wait = availableAt.getTime() > Date.now();
      await guardSend(
        c,
        input.uid,
        {
          asset: asset.code,
          amount,
          action: `withdrawal:${network}:${asset.code}:${amount}:${destRaw}`,
          message: network === 'FUTURES' ? `Transfer of ${sum} to your Futures account of this wallet:\n\n${shownTo}` : `Withdrawal of ${sum} to this address (${network}):\n\n${shownTo}`,
          withdrawal: { newWallet: wait },
        },
        prices,
        input.proof,
      );
      const auto =
        !wait && kyc.result === 'ok' && (await autoApprovable(c, asset.code, amount - fee, amount, asset.auto_approve_max, asset.hot_daily_cap, network));
      const status = wait ? 'pending_delay' : auto ? 'approved' : 'review';

      const publicId = `W${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
      const row = await c.query<WithdrawalRow>(
        `INSERT INTO withdrawals (public_id, uid, asset, amount, fee, net_amount, to_address, to_verified, status, available_at, auto_approved_at, network)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *`,
        [publicId, input.uid, asset.code, amount.toString(), fee.toString(), (amount - fee).toString(), destRaw, toVerified, status, wait ? availableAt : new Date(),
         status === 'approved' ? new Date() : null, network],
      );
      const w = row.rows[0];
      await addEvent(c, w.id, null, w.status, input.uid); // w.status: the first-withdrawal rule may have changed it
      await postTransactionInClient(c, {
        idempotencyKey: `wd_lock:${publicId}`,
        type: 'withdrawal_request',
        createdBy: input.uid,
        reference: { withdrawal: publicId },
        legs: [
          { account: userAccount(input.uid, asset.code), amount: -amount },
          { account: userAccount(input.uid, asset.code, 'locked', 'withdrawal'), amount },
        ],
      });
      return w;
    });
  } catch (err) {
    if (err instanceof WithdrawalError || err instanceof SecurityError) throw err;
    const le = toLedgerError(err);
    if (le.code === 'insufficient_funds') throw new WithdrawalError(400, 'Insufficient balance');
    throw le;
  }
}

async function refundInTx(c: pg.PoolClient, w: WithdrawalRow, reason: string, actor: string) {
  await postTransactionInClient(c, {
    idempotencyKey: `wd_refund:${w.public_id}`,
    type: 'withdrawal_cancel',
    createdBy: actor,
    reference: { withdrawal: w.public_id, reason },
    legs: [
      { account: userAccount(w.uid, w.asset, 'locked', 'withdrawal'), amount: -BigInt(w.amount) },
      { account: userAccount(w.uid, w.asset), amount: BigInt(w.amount) },
    ],
  });
}

async function lockRow(c: pg.PoolClient, where: string, params: unknown[]): Promise<WithdrawalRow | null> {
  const r = await c.query<WithdrawalRow>(`SELECT * FROM withdrawals WHERE ${where} FOR UPDATE`, params);
  return r.rows[0] || null;
}

export async function cancelWithdrawal(uid: string, publicId: string, pool: pg.Pool = getPool()): Promise<void> {
  await withTx(pool, async (c) => {
    const w = await lockRow(c, 'public_id = $1 AND uid = $2', [publicId, uid]);
    if (!w) throw new WithdrawalError(404, 'Withdrawal not found');
    if (!['pending_delay', 'review'].includes(w.status)) throw new WithdrawalError(409, 'This withdrawal can no longer be cancelled');
    await c.query(`UPDATE withdrawals SET status = 'cancelled' WHERE id = $1`, [w.id]);
    await addEvent(c, w.id, w.status, 'cancelled', uid);
    await refundInTx(c, w, 'cancelled by user', uid);
  });
}

export async function adminDecide(
  publicId: string,
  action: 'approve' | 'reject' | 'mark_paid',
  adminUid: string,
  note: string,
  pool: pg.Pool = getPool(),
  txHash?: string,
): Promise<void> {
  await withTx(pool, async (c) => {
    const w = await lockRow(c, 'public_id = $1', [publicId]);
    if (!w) throw new WithdrawalError(404, 'Withdrawal not found');
    if (action === 'approve') {
      if (!['review', 'failed', 'pending_delay'].includes(w.status)) throw new WithdrawalError(409, `Cannot approve from ${w.status}`);
      await c.query(`UPDATE withdrawals SET status = 'approved', reviewed_by = $2, error = NULL, signed_boc = NULL,
                       ext_msg_hash = NULL, seqno = NULL, valid_until = NULL WHERE id = $1`, [w.id, adminUid]);
      await addEvent(c, w.id, w.status, 'approved', adminUid, note);
    } else if (action === 'reject') {
      if (!['review', 'failed', 'pending_delay', 'approved'].includes(w.status)) {
        throw new WithdrawalError(409, `Cannot reject from ${w.status}`);
      }
      await c.query(`UPDATE withdrawals SET status = 'rejected', reviewed_by = $2 WHERE id = $1`, [w.id, adminUid]);
      await addEvent(c, w.id, w.status, 'rejected', adminUid, note);
      await refundInTx(c, w, note || 'rejected by admin', adminUid);
    } else {
      if (w.status !== 'failed') throw new WithdrawalError(409, 'Only a failed withdrawal can be marked as paid');
      if (!txHash) throw new WithdrawalError(400, 'txHash is required');
      await completeInTx(c, w, txHash, adminUid);
    }
  });
}

/**
 * Can the hot wallet pay this withdrawal without an admin? Both limits must hold:
 *  - the withdrawal is at most `auto_approve_max` (gross), and
 *  - everything auto-approved for this asset in the last 24h, ALL users together, plus this
 *    payout stays within `hot_daily_cap` (net, what actually leaves the hot wallet).
 * Each network has its own hot wallet, so the 24h sum is per asset AND network.
 * Takes a per-asset lock so parallel requests from different users cannot overshoot the cap.
 */
export async function autoApprovable(
  c: pg.PoolClient,
  asset: string,
  net: bigint,
  gross: bigint,
  autoApproveMax: string | bigint,
  hotDailyCap: string | bigint,
  network: Network = 'TON',
): Promise<boolean> {
  if (gross > BigInt(autoApproveMax) || net > BigInt(hotDailyCap)) return false;
  await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`wd_hot:${network}:${asset}`]);
  const used = await c.query<{ total: string }>(
    `SELECT coalesce(sum(net_amount), 0)::text AS total FROM withdrawals
      WHERE asset = $1 AND network = $2 AND auto_approved_at > now() - interval '24 hours'
        AND status NOT IN ('cancelled', 'rejected')`,
    [asset, network],
  );
  return BigInt(used.rows[0].total) + net <= BigInt(hotDailyCap);
}

/** Moves pending_delay withdrawals whose delay has passed to approved (or review if over the hot-wallet limits). */
export async function promoteDelayed(pool: pg.Pool = getPool()): Promise<number> {
  return withTx(pool, async (c) => {
    const due = await c.query<WithdrawalRow & { auto_approve_max: string; hot_daily_cap: string }>(
      `SELECT w.*,
              (CASE WHEN w.network = 'TON' THEN a.auto_approve_max ELSE coalesce(n.auto_approve_max, 0) END)::text AS auto_approve_max,
              (CASE WHEN w.network = 'TON' THEN a.hot_daily_cap ELSE coalesce(n.hot_daily_cap, 0) END)::text AS hot_daily_cap
         FROM withdrawals w JOIN assets a ON a.code = w.asset
         LEFT JOIN asset_networks n ON n.asset = w.asset AND n.network = w.network
        WHERE w.status = 'pending_delay' AND w.available_at <= now() ORDER BY w.id FOR UPDATE OF w SKIP LOCKED`,
    );
    for (const w of due.rows) {
      const auto = await autoApprovable(c, w.asset, BigInt(w.net_amount), BigInt(w.amount), w.auto_approve_max, w.hot_daily_cap, w.network);
      const next = auto ? 'approved' : 'review';
      const saved = await c.query<{ status: string }>(
        `UPDATE withdrawals SET status = $2::text, auto_approved_at = CASE WHEN $2::text = 'approved' THEN now() END WHERE id = $1 RETURNING status`,
        [w.id, next],
      );
      await addEvent(c, w.id, 'pending_delay', saved.rows[0].status, 'system', 'security delay passed');
    }
    return due.rowCount || 0;
  });
}

/* ---------------- used by the signer ---------------- */

export async function completeInTx(c: pg.PoolClient, w: WithdrawalRow, txHash: string, actor: string) {
  await c.query(`UPDATE withdrawals SET status = 'completed', tx_hash = $2, error = NULL WHERE id = $1`, [w.id, txHash]);
  await addEvent(c, w.id, w.status, 'completed', actor, txHash);
  const legs = [
    { account: userAccount(w.uid, w.asset, 'locked', 'withdrawal'), amount: -BigInt(w.amount) },
    { account: SYSTEM.withdrawals(w.asset), amount: BigInt(w.net_amount) },
  ];
  if (BigInt(w.fee) > 0n) legs.push({ account: SYSTEM.fees(w.asset), amount: BigInt(w.fee) });
  await postTransactionInClient(c, {
    idempotencyKey: `wd_done:${w.public_id}`,
    type: 'withdrawal_complete',
    createdBy: actor,
    reference: { withdrawal: w.public_id, txHash },
    legs,
  });
}

export async function completeWithdrawal(id: string, txHash: string, pool: pg.Pool = getPool()) {
  await withTx(pool, async (c) => {
    const w = await lockRow(c, 'id = $1', [id]);
    if (!w || w.status !== 'signing') throw new LedgerError('bad_state', 'Withdrawal is not in signing state');
    await completeInTx(c, w, txHash, 'signer');
  });
}

/** Funds stay LOCKED: an admin must decide (retry, refund or mark paid). Never auto-refund. */
export async function failWithdrawal(id: string, reason: string, pool: pg.Pool = getPool()) {
  await withTx(pool, async (c) => {
    const w = await lockRow(c, 'id = $1', [id]);
    if (!w || w.status !== 'signing') return;
    await c.query(`UPDATE withdrawals SET status = 'failed', error = $2 WHERE id = $1`, [w.id, reason.slice(0, 500)]);
    await addEvent(c, w.id, 'signing', 'failed', 'signer', reason.slice(0, 500));
  });
}

export function publicView(w: WithdrawalRow) {
  return {
    id: w.public_id,
    asset: w.asset,
    network: w.network || 'TON',
    amount: w.amount,
    fee: w.fee,
    netAmount: w.net_amount,
    toAddress:
      (w.network || 'TON') === 'TON' ? Address.parseRaw(w.to_address).toString({ bounceable: false, urlSafe: true }) : w.to_address,
    toVerified: w.to_verified,
    status: w.status,
    availableAt: w.available_at,
    // a Futures transfer has a number, not a hash an explorer knows
    txHash: w.network === 'FUTURES' ? null : w.tx_hash,
    createdAt: w.created_at,
  };
}
