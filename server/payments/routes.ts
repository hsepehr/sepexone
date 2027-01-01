import crypto from 'node:crypto';
import { Address, toNano } from '@ton/core';
import type { Express, Request, Response } from 'express';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { TonClient } from '../chain/tonClient.ts';
import { createProofPayload, verifyTonProof, type TonProofInput } from '../chain/tonProof.ts';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import { siteHosts } from '../site.ts';

import { runSigner, wakeSigner, type SignerRun } from './signerWake.ts';
import { expireGifts } from '../gifts/gifts.ts';
import { deliverWebhooks, expireHeldTransfers } from '../partners/partners.ts';
import { expireReturns } from '../partners/returns.ts';
import { bscWalletBalances, registerBscRoutes } from './bscRoutes.ts';
import { futuresScanDue } from './futures.ts';
import { assertFuturesAccount, registerFuturesRoutes } from './futuresRoutes.ts';
import { claimUnmatchedDeposits, isNativeTon, loadAssets, scanDeposits, tonWalletBalances } from './deposits.ts';
import { CRON_HEARTBEAT_KEY, hotAssets, hotBalance, isPaused, PAYOUT_COST, readHeartbeat, setPaused } from './hotWallet.ts';
import { buildJettonTransfer } from './tonPayloads.ts';
import {
  adminDecide,
  cancelWithdrawal,
  linkWallet,
  parseAmount,
  promoteDelayed,
  publicView,
  requestWithdrawal,
  walletReadyAt,
  WithdrawalError,
  type WithdrawalRow,
} from './withdrawals.ts';
import { confirmable } from '../security/routes.ts';
import { alertReviews, isTrusted, KYC_WINDOW_DAYS, loadRules, saveRules } from './withdrawalRules.ts';
import { alertUser, heldWithdrawalAlert, newWalletAlert } from '../auth/securityAlerts.ts';

export function fail(res: Response, err: unknown, fallback: string) {
  const status = (err as { status?: number }).status;
  if (status && (status < 500 || status === 503)) {
    res.status(status).json({ error: (err as Error).message, ...(err as { info?: Record<string, unknown> }).info });
    return;
  }
  console.error(`[payments] ${fallback}`, err);
  res.status(500).json({ error: fallback });
}

export function proofSecret(): string {
  const s = (process.env.TON_PROOF_SECRET || '').trim();
  if (s.length < 32) throw new WithdrawalError(503, 'Wallet verification is not configured (TON_PROOF_SECRET)');
  return s;
}

function depositAddress(): Address {
  const a = (process.env.DEPOSIT_TON_ADDRESS || '').trim();
  if (!a) throw new WithdrawalError(503, 'Deposits are not configured (DEPOSIT_TON_ADDRESS)');
  return Address.parse(a);
}

const tonClient = () => new TonClient({ apiKey: process.env.TONCENTER_API_KEY || undefined });

// Deposit scan on demand: the signer scans only every 30 minutes (so Neon can sleep), and a user who just sent
// a deposit asks for a scan right away. One scan at a time per instance, at most one every 10 seconds.
let depositScan: Promise<unknown> | null = null;
let lastDepositScanAt = 0;
function scanDepositsNow(): Promise<unknown> {
  if (depositScan) return depositScan;
  if (Date.now() - lastDepositScanAt < 10_000) return Promise.resolve(null);
  lastDepositScanAt = Date.now();
  depositScan = scanDeposits(getPool(), tonClient(), depositAddress()).finally(() => {
    depositScan = null;
  });
  return depositScan;
}

/** Same bootstrap admin as firestore.rules and the web app (AuthBridgeContext). */
const BOOTSTRAPPED_ADMIN_EMAIL = 'hamayoon.sepehr@gmail.com';

export async function requireAdmin(req: Request, deps: SecureRouteDeps): Promise<DecodedIdToken> {
  const user = await requireUser(req, deps);
  if (user.admin === true) return user;
  const adminEmails = (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  adminEmails.push(BOOTSTRAPPED_ADMIN_EMAIL);
  if (user.email && user.email_verified && adminEmails.includes(user.email.toLowerCase())) return user;
  // admins/{uid} lives in the app's (named) Firestore database, not necessarily "(default)"
  const snap = await deps
    .getAdminFirestoreDb()
    .doc(`admins/${user.uid}`)
    .get()
    .catch((err: unknown) => {
      console.error('[admin] could not read admins doc', err);
      return null;
    });
  if (snap?.exists) return user;
  console.warn('[admin] denied', JSON.stringify({ uid: user.uid, email: user.email ?? null, provider: user.firebase?.sign_in_provider }));
  throw new WithdrawalError(403, 'Admin only');
}

function cronAuthorized(req: Request): boolean {
  const expected = (process.env.CRON_SECRET || '').trim();
  const header = String(req.headers.authorization || '');
  const provided = header.startsWith('Bearer ') ? header.slice(7).trim() : String(req.headers['x-cron-secret'] || '');
  if (!expected || !provided) return false;
  const a = crypto.createHash('sha256').update(expected).digest();
  const b = crypto.createHash('sha256').update(provided).digest();
  return crypto.timingSafeEqual(a, b);
}

export function registerPaymentRoutes(app: Express, deps: SecureRouteDeps): void {
  const needLedger = (res: Response) => {
    if (isLedgerConfigured()) return true;
    res.status(503).json({ error: 'Ledger is not configured yet' });
    return false;
  };

  /* ---------- wallet verification (TON Connect ton_proof) ---------- */
  app.get('/api/wallet/ton-proof/payload', async (req, res) => {
    try {
      const user = await requireUser(req, deps);
      res.json({ payload: createProofPayload(proofSecret(), user.uid) });
    } catch (err) {
      fail(res, err, 'Could not create proof payload');
    }
  });

  app.post('/api/wallet/ton-proof/verify', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const client = tonClient();
      const result = await verifyTonProof(req.body as TonProofInput, {
        secret: proofSecret(),
        uid: user.uid,
        allowedDomains: siteHosts(),
        fetchPublicKey: async (addr) => {
          try {
            const stack = await client.runGetMethod(addr, 'get_public_key');
            const v = BigInt(stack[0]?.value || '0');
            return v ? Buffer.from(v.toString(16).padStart(64, '0'), 'hex') : null;
          } catch {
            return null;
          }
        },
      });
      if (!result.ok) throw new WithdrawalError(400, result.reason);
      const raw = result.address.toRawString();
      const publicKey = result.publicKey;
      const isNew = await confirmable(user.uid, req.body, deps, (proof) => linkWallet(user.uid, 'TON', raw, publicKey, proof));
      if (!isNew) {
        const owner = await getPool().query<{ uid: string }>(`SELECT uid FROM wallet_links WHERE chain = 'TON' AND address = $1`, [raw]);
        if (owner.rows[0]?.uid !== user.uid) throw new WithdrawalError(409, 'This wallet is already linked to another account');
      } else {
        await alertUser(user.uid, newWalletAlert('TON', result.address.toString({ bounceable: false, urlSafe: true })), deps);
      }
      // Deposits that arrived from this wallet before it was verified now belong to this user.
      const claimed = await claimUnmatchedDeposits(getPool(), user.uid, raw);
      res.json({ verified: true, address: result.address.toString({ bounceable: false, urlSafe: true }), claimedDeposits: claimed });
    } catch (err) {
      fail(res, err, 'Wallet verification failed');
    }
  });

  // Removes a verified wallet from this account, so it can be verified again later (by this or another account).
  app.post('/api/wallet/unlink', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const body = req.body as { chain?: unknown; raw?: unknown };
      const chain = body.chain === 'BSC' ? 'BSC' : 'TON';
      const raw = typeof body.raw === 'string' ? body.raw.trim() : '';
      if (!raw || raw.length > 128) throw new WithdrawalError(400, 'Wallet address is required');
      const del = await getPool().query(
        chain === 'BSC'
          ? 'DELETE FROM wallet_links WHERE uid = $1 AND chain = $2 AND lower(address) = lower($3)'
          : 'DELETE FROM wallet_links WHERE uid = $1 AND chain = $2 AND address = $3',
        [user.uid, chain, raw],
      );
      if (!del.rowCount) throw new WithdrawalError(404, 'This wallet is not linked to your account');
      res.json({ unlinked: true });
    } catch (err) {
      fail(res, err, 'Could not unlink wallet');
    }
  });

  app.get('/api/wallet/links', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const r = await getPool().query<{ chain: string; address: string; verified_at: Date }>(
        'SELECT chain, address, verified_at FROM wallet_links WHERE uid = $1 ORDER BY id',
        [user.uid],
      );
      res.json({
        wallets: r.rows.map((w) => ({
          chain: w.chain,
          raw: w.address,
          address: w.chain === 'TON' ? Address.parseRaw(w.address).toString({ bounceable: false, urlSafe: true }) : w.address,
          verifiedAt: w.verified_at,
          // payouts to it are instant from this time on
          readyAt: walletReadyAt(w.verified_at),
        })),
      });
    } catch (err) {
      fail(res, err, 'Could not load wallets');
    }
  });

  /* ---------- deposits ---------- */
  app.get('/api/deposit/info', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      await requireUser(req, deps);
      const assets = await loadAssets(getPool());
      res.json({
        address: depositAddress().toString({ bounceable: false, urlSafe: true }),
        assets: assets
          .filter((a) => a.deposits_enabled)
          .map((a) => ({ code: a.code, decimals: a.decimals, contract: a.contract_address, minDeposit: a.min_deposit })),
      });
    } catch (err) {
      fail(res, err, 'Could not load deposit info');
    }
  });

  /**
   * Builds a plain, comment-free TON Connect message that deposits from the user's VERIFIED wallet.
   * The scanner credits it by the sender address, so no memo is needed.
   */
  app.post('/api/deposit/prepare', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const body = req.body as { asset?: unknown; amount?: unknown; walletAddress?: unknown };
      let wallet: Address;
      try {
        wallet = Address.parse(String(body.walletAddress || ''));
      } catch {
        throw new WithdrawalError(400, 'Invalid wallet address');
      }
      const linked = await getPool().query(`SELECT 1 FROM wallet_links WHERE uid = $1 AND chain = 'TON' AND address = $2`, [
        user.uid,
        wallet.toRawString(),
      ]);
      if (!linked.rowCount) throw new WithdrawalError(400, 'Verify this wallet first, so the deposit can be credited to you');
      const asset = (await loadAssets(getPool())).find((a) => a.code === String(body.asset || ''));
      if (!asset || !asset.deposits_enabled) throw new WithdrawalError(400, 'Deposits of this asset are not enabled');
      const amount = parseAmount(String(body.amount || ''), asset.decimals);
      if (amount < BigInt(asset.min_deposit)) throw new WithdrawalError(400, 'Amount is below the minimum deposit');
      const dest = depositAddress();
      if (isNativeTon(asset)) {
        res.json({ message: { address: dest.toString({ bounceable: false, urlSafe: true }), amount: amount.toString() } });
        return;
      }
      if (!asset.contract_address) throw new WithdrawalError(400, 'Asset has no jetton master');
      const userJettonWallet = await tonClient().jettonWalletOf(Address.parse(asset.contract_address), wallet);
      const payload = buildJettonTransfer({
        queryId: BigInt(Date.now()),
        amount,
        destination: dest,
        responseAddress: wallet,
      });
      res.json({
        message: {
          address: userJettonWallet.toString({ bounceable: true, urlSafe: true }),
          amount: toNano('0.05').toString(),
          payload: payload.toBoc().toString('base64'),
        },
      });
    } catch (err) {
      fail(res, err, 'Could not prepare deposit');
    }
  });

  /** What a wallet holds of every token that can be deposited, read from the chain (no answer rather than a wrong 0). */
  app.get('/api/deposit/wallet-balances', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      await requireUser(req, deps);
      const address = String(req.query.address || '');
      if (req.query.network === 'BSC') {
        res.json({ balances: await bscWalletBalances(address) });
        return;
      }
      let owner: Address;
      try {
        owner = Address.parse(address);
      } catch {
        throw new WithdrawalError(400, 'Invalid wallet address');
      }
      res.json({ balances: await tonWalletBalances(tonClient(), await loadAssets(getPool()), owner) });
    } catch (err) {
      fail(res, err, 'Could not read the wallet balance');
    }
  });

  /** "I sent it": scan the deposit address now instead of waiting for the signer's next pass. */
  app.post('/api/deposits/check', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      await requireUser(req, deps);
      await scanDepositsNow();
      res.json({ ok: true });
    } catch (err) {
      fail(res, err, 'Could not check deposits');
    }
  });

  app.get('/api/deposits', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const r = await getPool().query(
        `SELECT asset, amount::text, tx_hash, status, created_at FROM chain_deposits WHERE uid = $1 ORDER BY id DESC LIMIT 50`,
        [user.uid],
      );
      res.json({ deposits: r.rows });
    } catch (err) {
      fail(res, err, 'Could not load deposits');
    }
  });

  /* ---------- withdrawals ---------- */
  app.get('/api/withdrawal/config', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const [assets, rules, trusted] = await Promise.all([loadAssets(getPool()), loadRules(getPool()), isTrusted(getPool(), user.uid)]);
      res.json({
        // this account's next withdrawal is checked by an admin
        needsApproval: rules.firstNeedsAdmin && !trusted,
        assets: assets
          .filter((a) => a.withdrawals_enabled)
          .map((a) => ({
            code: a.code,
            decimals: a.decimals,
            fee: a.withdrawal_fee,
            min: a.min_withdrawal,
            dailyCap: a.daily_withdrawal_cap,
          })),
      });
    } catch (err) {
      fail(res, err, 'Could not load withdrawal settings');
    }
  });

  app.post('/api/withdrawals', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const body = req.body as { asset?: unknown; amount?: unknown; toAddress?: unknown; network?: unknown };
      const network = body.network === 'BSC' || body.network === 'FUTURES' ? body.network : 'TON';
      if (network === 'FUTURES') await assertFuturesAccount(String(body.toAddress || ''));
      const w = await confirmable(user.uid, req.body, deps, (proof) =>
        requestWithdrawal({
          uid: user.uid,
          asset: String(body.asset || ''),
          amount: String(body.amount || ''),
          toAddress: String(body.toAddress || ''),
          network,
          proof,
        }),
      );
      if (w.status === 'approved') wakeSigner('withdrawal approved automatically');
      if (w.status === 'review') await alertReviews(getPool()).catch((err: unknown) => console.error('[payments] review alert', err));
      const view = publicView(w);
      if (w.status === 'pending_delay') {
        await alertUser(user.uid, heldWithdrawalAlert(String(body.amount).trim(), w.asset, view.toAddress, new Date(w.available_at)), deps);
      }
      res.json({ withdrawal: view });
    } catch (err) {
      fail(res, err, 'Could not create withdrawal');
    }
  });

  app.get('/api/withdrawals', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const r = await getPool().query<WithdrawalRow>('SELECT * FROM withdrawals WHERE uid = $1 ORDER BY id DESC LIMIT 50', [user.uid]);
      res.json({ withdrawals: r.rows.map(publicView) });
    } catch (err) {
      fail(res, err, 'Could not load withdrawals');
    }
  });

  app.post('/api/withdrawals/:id/cancel', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      await cancelWithdrawal(user.uid, String(req.params.id));
      res.json({ cancelled: true });
    } catch (err) {
      fail(res, err, 'Could not cancel withdrawal');
    }
  });

  /* ---------- admin ---------- */
  app.get('/api/admin/withdrawals', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      await requireAdmin(req, deps);
      const status = String(req.query.status || 'review');
      const r = await getPool().query<WithdrawalRow & { decimals: number; first: boolean; kyc: string | null; blocked: boolean }>(
        `SELECT w.*, a.decimals, k.status AS kyc,
                EXISTS (SELECT 1 FROM user_security s WHERE s.uid = w.uid AND (s.blocked OR s.hold_until > now())) AS blocked,
                NOT EXISTS (SELECT 1 FROM withdrawals d WHERE d.uid = w.uid AND d.status = 'completed' AND d.reviewed_by IS NOT NULL) AS first
           FROM withdrawals w JOIN assets a ON a.code = w.asset LEFT JOIN user_identity k ON k.uid = w.uid WHERE w.status = $1 ORDER BY w.id LIMIT 200`,
        [status],
      );
      res.json({ withdrawals: r.rows.map((w) => ({ ...publicView(w), uid: w.uid, error: w.error, decimals: w.decimals, first: w.first, blocked: w.blocked, kycVerified: w.kyc === 'verified' })) });
    } catch (err) {
      fail(res, err, 'Could not load withdrawals');
    }
  });

  app.post('/api/admin/withdrawals/:id/decision', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const body = req.body as { action?: string; note?: string; txHash?: string };
      if (body.action !== 'approve' && body.action !== 'reject' && body.action !== 'mark_paid') {
        throw new WithdrawalError(400, 'action must be approve, reject or mark_paid');
      }
      await adminDecide(String(req.params.id), body.action, admin.uid, String(body.note || '').slice(0, 240), getPool(), body.txHash);
      if (body.action === 'approve') wakeSigner('withdrawal approved by admin');
      res.json({ ok: true });
    } catch (err) {
      fail(res, err, 'Decision failed');
    }
  });

  /** Hot wallet overview for the admin: address, emergency stop, balances, limits and today's usage. No key here. */
  app.get('/api/admin/hot-wallet', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      await requireAdmin(req, deps);
      const pool = getPool();
      const addrText = (process.env.HOT_WALLET_ADDRESS || '').trim();
      let address: Address | null = null;
      try {
        address = addrText ? Address.parse(addrText) : null;
      } catch {
        address = null;
      }
      const settings = await pool.query<{ paused: boolean; updated_by: string | null; updated_at: Date }>(
        'SELECT paused, updated_by, updated_at FROM hot_wallet_settings WHERE id',
      );
      const limits = await pool.query<{ code: string; auto_approve_max: string; hot_daily_cap: string; withdrawal_fee: string; min_withdrawal: string }>(
        `SELECT code, auto_approve_max::text, hot_daily_cap::text, withdrawal_fee::text, min_withdrawal::text FROM assets WHERE chain = 'TON' AND is_active`,
      );
      const usage = await pool.query<{ asset: string; used: string }>(
        `SELECT asset, coalesce(sum(net_amount), 0)::text AS used FROM withdrawals
          WHERE network = 'TON' AND auto_approved_at > now() - interval '24 hours' AND status NOT IN ('cancelled', 'rejected') GROUP BY asset`,
      );
      const waiting = await pool.query<{ asset: string; n: string }>(
        `SELECT asset, count(*)::text AS n FROM withdrawals WHERE network = 'TON' AND status IN ('approved', 'signing') GROUP BY asset`,
      );
      const client = tonClient();
      const cache = new Map<string, bigint>();
      let balanceError: string | null = null;
      const assets = [];
      for (const a of await hotAssets(pool)) {
        let balance: string | null = null;
        if (address && !balanceError) {
          try {
            balance = (await hotBalance(client, address, a, cache)).toString();
          } catch (err) {
            balanceError = String((err as Error).message || err).slice(0, 200);
          }
        }
        const l = limits.rows.find((r) => r.code === a.code);
        assets.push({
          code: a.code,
          decimals: a.decimals,
          withdrawalsEnabled: a.withdrawals_enabled,
          balance,
          native: isNativeTon(a),
          withdrawalFee: l?.withdrawal_fee || '0',
          minWithdrawal: l?.min_withdrawal || '0',
          autoApproveMax: l?.auto_approve_max || '0',
          hotDailyCap: l?.hot_daily_cap || '0',
          lowBalance: a.hot_low_balance,
          usedToday: usage.rows.find((r) => r.asset === a.code)?.used || '0',
          queued: Number(waiting.rows.find((r) => r.asset === a.code)?.n || 0),
        });
      }
      const hb = await readHeartbeat(pool);
      const cron = await readHeartbeat(pool, CRON_HEARTBEAT_KEY);
      res.json({
        address: address ? address.toString({ bounceable: false, urlSafe: true }) : null,
        paused: settings.rows[0]?.paused ?? true,
        payoutCost: PAYOUT_COST,
        signer: hb
          ? {
              lastSeen: hb.at,
              secondsAgo: Math.max(0, Math.round((Date.now() - new Date(hb.at).getTime()) / 1000)),
              result: hb.result,
              error: hb.error,
              version: hb.version || null,
              startedAt: hb.startedAt || null,
              intervalSeconds: Math.round((hb.intervalMs || 10_000) / 1000),
              cronSecondsAgo: cron?.at ? Math.max(0, Math.round((Date.now() - new Date(cron.at).getTime()) / 1000)) : null,
              address: hb.address,
              addressMatches: !address || !hb.address || (() => {
                try {
                  return Address.parse(hb.address).equals(address);
                } catch {
                  return false;
                }
              })(),
            }
          : null,
        updatedBy: settings.rows[0]?.updated_by || null,
        updatedAt: settings.rows[0]?.updated_at || null,
        balanceError,
        assets,
        rules: { ...(await loadRules(pool)), windowDays: KYC_WINDOW_DAYS },
      });
    } catch (err) {
      fail(res, err, 'Could not load hot wallet');
    }
  });

  /** Admin "Run now": wakes the sleeping signer for one pass (deposits + payouts) and returns what it did. */
  app.post('/api/admin/signer/run', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      await requireAdmin(req, deps);
      const promoted = await promoteDelayed(getPool());
      await alertReviews(getPool()).catch((err: unknown) => console.error('[payments] review alert', err));
      const run = await runSigner('admin pressed Run now');
      res.status(run.ok ? 200 : 502).json({ promoted, ...run });
    } catch (err) {
      fail(res, err, 'Could not run the signer');
    }
  });

  app.post('/api/admin/withdrawal-rules', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const b = req.body as { firstNeedsAdmin?: unknown; kycAboveUsd?: unknown };
      if (typeof b.firstNeedsAdmin !== 'boolean') throw new WithdrawalError(400, 'firstNeedsAdmin must be true or false');
      const usd = b.kycAboveUsd;
      if (usd !== null && !(typeof usd === 'number' && Number.isFinite(usd) && usd >= 0 && usd <= 1_000_000)) {
        throw new WithdrawalError(400, 'kycAboveUsd must be null or a number from 0 to 1,000,000');
      }
      res.json({ rules: await saveRules(getPool(), { firstNeedsAdmin: b.firstNeedsAdmin, kycAboveUsd: usd }, admin.uid) });
    } catch (err) {
      fail(res, err, 'Could not save the withdrawal rules');
    }
  });

  /** Emergency stop: paused = true stops NEW payouts at once (one already in flight still finishes). */
  app.post('/api/admin/hot-wallet/pause', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const paused = (req.body as { paused?: unknown }).paused;
      if (typeof paused !== 'boolean') throw new WithdrawalError(400, 'paused must be true or false');
      await setPaused(getPool(), paused, admin.uid);
      if (!paused) wakeSigner('payouts switched on');
      res.json({ paused: await isPaused(getPool()) });
    } catch (err) {
      fail(res, err, 'Could not change the hot wallet switch');
    }
  });

  registerBscRoutes(app, deps, needLedger);
  registerFuturesRoutes(app, deps, needLedger);

  /* ---------- cron: deposits scan + delayed withdrawals (no keys here) ---------- */
  app.all('/api/cron/payments-tick', async (req, res) => {
    if (!cronAuthorized(req)) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    try {
      if (!needLedger(res)) return;
      const scan = await scanDeposits(getPool(), tonClient(), depositAddress());
      const promoted = await promoteDelayed(getPool());
      await alertReviews(getPool()).catch((err: unknown) => console.error('[payments] review alert', err));
      // Wake the (sleeping) signer only when a payout is waiting, so an empty queue costs nothing more.
      const queued = Number(
        (await getPool().query<{ n: string }>(`SELECT count(*)::text AS n FROM withdrawals WHERE status IN ('approved', 'signing')`)).rows[0]?.n || 0,
      );
      const giftsEnded = await expireGifts(getPool()).catch((err: unknown) => {
        console.error('[gifts] expiry failed', err);
        return null;
      });
      // Held project transfers nobody claimed go back, and returns the project did not answer; then webhooks, new and failed before (the database is awake anyway).
      const webhooks = Promise.all([expireHeldTransfers(getPool()), expireReturns(getPool())]).then(([expired, returnsExpired]) => deliverWebhooks(getPool()).then((w) => ({ expired, returnsExpired, ...w }))).catch((err: unknown) => {
        console.error('[partners] webhook retry', err);
        return null;
      });
      let signer: SignerRun | 'not_needed' | 'still_running' = 'not_needed';
      // or when someone sent money from Futures, which only the signer can see
      if (queued > 0 || (await futuresScanDue(getPool()))) {
        // cron-job.org gives up after 30 s; the pass goes on in the background if it takes longer
        signer = await Promise.race([runSigner('cron: payouts or Futures transfers waiting'), new Promise<'still_running'>((r) => setTimeout(() => r('still_running'), 20_000))]);
      }
      await getPool()
        .query(
          `INSERT INTO chain_cursors (name, value, updated_at) VALUES ($1, $2, now())
           ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
          [CRON_HEARTBEAT_KEY, JSON.stringify({ at: new Date().toISOString(), queued })],
        )
        .catch(() => undefined);
      res.json({ scan, promoted, queued, signer, giftsEnded, webhooks: await webhooks });
    } catch (err) {
      fail(res, err, 'Payments tick failed');
    }
  });
}
