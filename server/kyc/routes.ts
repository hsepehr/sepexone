import type { Express, Response } from 'express';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import { uidFromAccount } from '../transfers/payouts.ts';
import { getKyc, listKyc, reviewKyc, setRequired, submitKyc, userView, type KycRow } from './kyc.ts';

const adminView = (k: KycRow & { account_no?: string | null }) => ({
  uid: k.uid,
  accountNo: k.account_no ?? null,
  status: k.status,
  required: k.required,
  requiredReason: k.required_reason,
  fullName: k.full_name,
  country: k.country,
  idType: k.id_type,
  idNumber: k.id_number,
  birthDate: k.birth_date,
  contact: k.contact,
  submittedAt: k.submitted_at,
  reviewNote: k.review_note,
  reviewedBy: k.reviewed_by,
  reviewedAt: k.reviewed_at,
});

export function registerKycRoutes(app: Express, deps: SecureRouteDeps): void {
  const needLedger = (res: Response) => {
    if (isLedgerConfigured()) return true;
    res.status(503).json({ error: 'Exchange is not configured yet' });
    return false;
  };

  app.get('/api/kyc', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      res.json({ kyc: userView(await getKyc(user.uid)) });
    } catch (err) {
      fail(res, err, 'Could not load verification');
    }
  });

  app.post('/api/kyc', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      res.json({ kyc: await submitKyc(user.uid, req.body || {}) });
    } catch (err) {
      fail(res, err, 'Could not send verification');
    }
  });

  app.get('/api/admin/kyc', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      await requireAdmin(req, deps);
      const rows = await listKyc(req.query.filter ? String(req.query.filter) : null);
      res.json({ records: rows.map(adminView) });
    } catch (err) {
      fail(res, err, 'Could not load verifications');
    }
  });

  // ask a user to verify (blocks sending out) or lift it; `user` = 8-digit account number or uid
  app.post('/api/admin/kyc/require', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const b = req.body || {};
      const uid = await uidFromAccount(getPool(), b.user);
      const row = await setRequired(uid, b.required !== false, b.reason, admin.uid);
      res.json({ record: row ? adminView(row) : null });
    } catch (err) {
      fail(res, err, 'Could not change the verification request');
    }
  });

  app.post('/api/admin/kyc/review', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const b = req.body || {};
      const row = await reviewKyc(String(b.uid || ''), b.decision, b.note, admin.uid);
      res.json({ record: row ? adminView(row) : null });
    } catch (err) {
      fail(res, err, 'Could not save the review');
    }
  });
}
