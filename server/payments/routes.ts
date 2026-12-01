import crypto from 'node:crypto';
import { Address } from '@ton/core';
import type { Express, Request, Response } from 'express';
import { getApp as getAdminApp } from 'firebase-admin/app';
import { getFirestore as getAdminFs } from 'firebase-admin/firestore';
import type { DecodedIdToken } from 'firebase-admin/auth';
import { TonClient } from '../chain/tonClient.ts';
import { createProofPayload, verifyTonProof, type TonProofInput } from '../chain/tonProof.ts';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import { getOrCreateDepositMemo, loadAssets, scanDeposits } from './deposits.ts';
import {
  adminDecide,
  cancelWithdrawal,
  promoteDelayed,
  publicView,
  requestWithdrawal,
  WithdrawalError,
  type WithdrawalRow,
} from './withdrawals.ts';


function fail(res: Response, err: unknown, fallback: string) {
  const status = (err as { status?: number }).status;
  if (status && (status < 500 || status === 503)) {
    res.status(status).json({ error: (err as Error).message });
    return;
  }
  console.error(`[payments] ${fallback}`, err);
  res.status(500).json({ error: fallback });
}

function proofSecret(): string {
  const s = (process.env.TON_PROOF_SECRET || '').trim();
  if (s.length < 32) throw new WithdrawalError(503, 'Wallet verification is not configured (TON_PROOF_SECRET)');
  return s;
}

function allowedDomains(): string[] {
  const list = (process.env.TON_PROOF_DOMAINS || '').split(',').map((d) => d.trim()).filter(Boolean);
  if (list.length) return list;
  try {
    return process.env.APP_URL ? [new URL(process.env.APP_URL).host] : [];
  } catch {
    return [];
  }
}

function depositAddress(): Address {
  const a = (process.env.DEPOSIT_TON_ADDRESS || '').trim();
  if (!a) throw new WithdrawalError(503, 'Deposits are not configured (DEPOSIT_TON_ADDRESS)');
  return Address.parse(a);
}

const tonClient = () => new TonClient({ apiKey: process.env.TONCENTER_API_KEY || undefined });

async function requireAdmin(req: Request, deps: SecureRouteDeps): Promise<DecodedIdToken> {
  const user = await requireUser(req, deps);
  if (user.admin === true) return user;
  const adminEmails = (process.env.ADMIN_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (user.email && user.email_verified && adminEmails.includes(user.email.toLowerCase())) return user;
  deps.getAdminFirestoreDb();
  const snap = await getAdminFs(getAdminApp()).doc(`admins/${user.uid}`).get().catch(() => null);
  if (snap?.exists) return user;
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
        allowedDomains: allowedDomains(),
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
      const ins = await getPool().query(
        `INSERT INTO wallet_links (uid, chain, address, public_key) VALUES ($1, 'TON', $2, $3)
         ON CONFLICT (chain, address) DO NOTHING`,
        [user.uid, raw, result.publicKey],
      );
      if (!ins.rowCount) {
        const owner = await getPool().query<{ uid: string }>(`SELECT uid FROM wallet_links WHERE chain = 'TON' AND address = $1`, [raw]);
        if (owner.rows[0]?.uid !== user.uid) throw new WithdrawalError(409, 'This wallet is already linked to another account');
      }
      res.json({ verified: true, address: result.address.toString({ bounceable: false, urlSafe: true }) });
    } catch (err) {
      fail(res, err, 'Wallet verification failed');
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
          address: Address.parseRaw(w.address).toString({ bounceable: false, urlSafe: true }),
          verifiedAt: w.verified_at,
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
      const user = await requireUser(req, deps);
      const pool = getPool();
      const [memo, assets] = await Promise.all([getOrCreateDepositMemo(pool, user.uid), loadAssets(pool)]);
      res.json({
        address: depositAddress().toString({ bounceable: false, urlSafe: true }),
        memo,
        assets: assets
          .filter((a) => a.deposits_enabled)
          .map((a) => ({ code: a.code, decimals: a.decimals, contract: a.contract_address, minDeposit: a.min_deposit })),
      });
    } catch (err) {
      fail(res, err, 'Could not load deposit info');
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
      await requireUser(req, deps);
      const assets = await loadAssets(getPool());
      res.json({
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
      const body = req.body as { asset?: unknown; amount?: unknown; toAddress?: unknown };
      const w = await requestWithdrawal({
        uid: user.uid,
        asset: String(body.asset || ''),
        amount: String(body.amount || ''),
        toAddress: String(body.toAddress || ''),
      });
      res.json({ withdrawal: publicView(w) });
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
      const r = await getPool().query<WithdrawalRow>('SELECT * FROM withdrawals WHERE status = $1 ORDER BY id LIMIT 200', [status]);
      res.json({ withdrawals: r.rows.map((w) => ({ ...publicView(w), uid: w.uid, error: w.error })) });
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
      res.json({ ok: true });
    } catch (err) {
      fail(res, err, 'Decision failed');
    }
  });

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
      res.json({ scan, promoted });
    } catch (err) {
      fail(res, err, 'Payments tick failed');
    }
  });
}
