import type { Express, Request, Response } from 'express';
import { getApp as getAdminApp } from 'firebase-admin/app';
import { getAuth as getAdminAuth, type UserRecord } from 'firebase-admin/auth';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import {
  confirmTransfer,
  ensureAccountNo,
  listTransfers,
  loadSettings,
  previewTransfer,
  recentTransfers,
  TransferError,
  updateSettings,
  usage,
  type DirectoryUser,
  type UserDirectory,
} from './transfers.ts';
import { confirmable } from '../security/routes.ts';
import { listUserReturns } from '../partners/returns.ts';
import { confirmPayout, listPayoutBatches, listPayoutSenders, payoutInfo, previewPayout, setPayoutSender } from './payouts.ts';

export function confirmSecret(): string {
  const s = (process.env.INTERNAL_TRANSFER_SECRET || process.env.TON_PROOF_SECRET || '').trim();
  if (s.length < 32) throw new TransferError(503, 'Internal transfers are not configured (INTERNAL_TRANSFER_SECRET)');
  return s;
}

export function firebaseDirectory(deps: SecureRouteDeps): UserDirectory {
  const auth = () => {
    deps.getAdminFirestoreDb(); // makes sure the admin app is initialised
    return getAdminAuth(getAdminApp());
  };
  const map = (u: UserRecord): DirectoryUser => ({
    uid: u.uid,
    displayName: u.displayName,
    email: u.email,
    emailVerified: u.emailVerified,
    disabled: u.disabled,
  });
  const notFound = (err: unknown) => (err as { code?: string }).code === 'auth/user-not-found';
  return {
    async getUser(uid) {
      try {
        return map(await auth().getUser(uid));
      } catch (err) {
        if (notFound(err)) return null;
        throw err;
      }
    },
    async getUserByEmail(email) {
      try {
        return map(await auth().getUserByEmail(email));
      } catch (err) {
        if (notFound(err) || (err as { code?: string }).code === 'auth/invalid-email') return null;
        throw err;
      }
    },
    async linkedTelegramUid(telegramId) {
      const link = await deps.getAdminFirestoreDb().doc(`telegram_links/${telegramId}`).get();
      return (link.exists && String(link.get('uid') || '')) || null;
    },
  };
}

/** Per-instance limiter for recipient lookups (stops account-number guessing). */
const hits = new Map<string, number[]>();
export function limit(key: string, max: number, windowMs: number) {
  const now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (list.length >= max) throw new TransferError(429, 'Too many requests. Please wait and try again.');
  list.push(now);
  hits.set(key, list);
  if (hits.size > 50_000) for (const [k, v] of hits) if (v.every((t) => now - t >= windowMs)) hits.delete(k);
}

export function registerTransferRoutes(app: Express, deps: SecureRouteDeps): void {
  const dir = firebaseDirectory(deps);
  const needLedger = (res: Response) => {
    if (isLedgerConfigured()) return true;
    res.status(503).json({ error: 'Ledger is not configured yet' });
    return false;
  };

  /** My account number, limits and today's usage. */
  app.get('/api/transfers/me', async (req: Request, res: Response) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const [accountNo, settings, used] = await Promise.all([ensureAccountNo(getPool(), user.uid), loadSettings(getPool()), usage(user.uid)]);
      res.json({
        accountNo,
        enabled: settings.global.enabled,
        maxPerDay: settings.global.max_per_day,
        assets: settings.assets
          .filter((a) => a.is_active && a.enabled)
          .map((a) => ({ code: a.asset, decimals: a.decimals, minAmount: a.min_amount, dailyCap: a.daily_cap })),
        usedToday: used,
      });
    } catch (err) {
      fail(res, err, 'Could not load transfer info');
    }
  });

  app.post('/api/transfers/preview', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      limit(`itx-preview:${user.uid}`, 30, 10 * 60 * 1000);
      const b = (req.body || {}) as Record<string, unknown>;
      const preview = await previewTransfer(
        {
          uid: user.uid,
          asset: String(b.asset ?? ''),
          amount: String(b.amount ?? ''),
          recipientType: b.recipientType === undefined ? undefined : String(b.recipientType),
          recipient: String(b.recipient ?? ''),
          note: b.note === undefined ? undefined : String(b.note),
        },
        dir,
        confirmSecret(),
      );
      res.json({ preview });
    } catch (err) {
      fail(res, err, 'Could not check the transfer');
    }
  });

  app.post('/api/transfers/confirm', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      limit(`itx-confirm:${user.uid}`, 20, 10 * 60 * 1000);
      const { transfer, created } = await confirmable(user.uid, req.body, deps, (proof) =>
        confirmTransfer(user.uid, (req.body || {}).confirmToken, dir, confirmSecret(), getPool(), proof),
      );
      res.status(created ? 201 : 200).json({ transfer: { id: transfer.public_id, asset: transfer.asset, amount: transfer.amount, createdAt: transfer.created_at } });
    } catch (err) {
      fail(res, err, 'Transfer failed');
    }
  });

  app.get('/api/transfers', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const limitRows = Number(req.query.limit) || 50;
      const [transfers, returns] = await Promise.all([listTransfers(user.uid, limitRows), listUserReturns(user.uid, 50)]);
      const sentBack = returns
        .filter((r) => r.status !== 'refunded')
        .map((r) => ({
          id: r.id, direction: 'out' as const, asset: r.asset, decimals: r.decimals, amount: r.amount, counterparty: { label: r.project, accountNo: '' },
          via: 'telegram' as const, note: null, status: r.status === 'pending' ? ('pending' as const) : ('completed' as const), createdAt: r.createdAt,
        }));
      res.json({ transfers: [...transfers, ...sentBack].sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt)).slice(0, limitRows) });
    } catch (err) {
      fail(res, err, 'Could not load transfers');
    }
  });

  /* ---------- project payouts (fee-free sending to many users) ---------- */
  app.get('/api/payouts/me', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const info = await payoutInfo(user.uid);
      res.json({ allowed: Boolean(info), info, batches: info ? await listPayoutBatches(user.uid) : [] });
    } catch (err) {
      fail(res, err, 'Could not load payouts');
    }
  });

  app.post('/api/payouts/preview', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      limit(`payout-preview:${user.uid}`, 20, 10 * 60 * 1000);
      res.json({ preview: await previewPayout(user.uid, req.body || {}, dir, confirmSecret()) });
    } catch (err) {
      fail(res, err, 'Could not check the payout');
    }
  });

  app.post('/api/payouts/confirm', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      limit(`payout-confirm:${user.uid}`, 20, 10 * 60 * 1000);
      const out = await confirmable(user.uid, req.body, deps, (proof) =>
        confirmPayout(user.uid, (req.body || {}).confirmToken, dir, confirmSecret(), getPool(), proof),
      );
      res.status(out.created ? 201 : 200).json(out);
    } catch (err) {
      fail(res, err, 'Payout failed');
    }
  });

  app.get('/api/admin/payouts/senders', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      await requireAdmin(req, deps);
      res.json({ senders: await listPayoutSenders() });
    } catch (err) {
      fail(res, err, 'Could not load payout senders');
    }
  });

  app.post('/api/admin/payouts/senders', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      res.json({ senders: await setPayoutSender(req.body || {}, admin.uid) });
    } catch (err) {
      fail(res, err, 'Could not save the payout sender');
    }
  });

  /* ---------- admin ---------- */
  app.get('/api/admin/transfers/settings', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      await requireAdmin(req, deps);
      res.json(await loadSettings(getPool()));
    } catch (err) {
      fail(res, err, 'Could not load transfer settings');
    }
  });

  app.post('/api/admin/transfers/settings', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      res.json(await updateSettings(req.body || {}, admin.uid));
    } catch (err) {
      fail(res, err, 'Could not save transfer settings');
    }
  });

  app.get('/api/admin/transfers', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      await requireAdmin(req, deps);
      const rows = await recentTransfers(Number(req.query.limit) || 100);
      res.json({
        transfers: rows.map((t) => ({
          id: t.public_id,
          asset: t.asset,
          decimals: t.decimals,
          amount: t.amount,
          from: { uid: t.from_uid, accountNo: t.from_account_no, label: t.from_label },
          to: { uid: t.to_uid, accountNo: t.to_account_no, label: t.to_label },
          via: t.recipient_via,
          note: t.note,
          createdAt: t.created_at,
        })),
      });
    } catch (err) {
      fail(res, err, 'Could not load transfers');
    }
  });
}
