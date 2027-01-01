import express, { type Express, type Request, type Response } from 'express';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import { uidFromAccount } from '../transfers/payouts.ts';
import { alertAdminChat } from '../p2p/p2p.ts';
import { answerInline } from '../telegram/inline.ts';
import { botStatus, connectBot, isFromTelegram, telegram } from '../telegram/api.ts';
import { handleConfirmTap } from '../security/routes.ts';
import { handleUpdate, tellResult, type TgUpdate } from './bot.ts';
import { FILE_KINDS, KycError, limitUploads, MAX_VIDEO_BYTES, openForAdmin, saveDraftFile, withUploadSlot, type FileKind } from './files.ts';
import { deleteKycFile, editKycDetails, getKyc, listKyc, myKyc, replaceKycFile, resendFiles, reviewKyc, setRequired, submitKyc, withdrawKyc, type AdminKycRow, type KycRow } from './kyc.ts';

const adminView = (k: KycRow & Partial<AdminKycRow>) => ({
  uid: k.uid,
  accountNo: k.account_no ?? null,
  status: k.status,
  required: k.required,
  requiredReason: k.required_reason,
  fullName: k.full_name,
  country: k.country,
  idType: k.id_type,
  idNumber: k.id_number,
  idExpiry: k.id_expiry,
  birthDate: k.birth_date,
  residenceCountry: k.residence_country,
  address: k.address,
  phone: k.phone,
  email: k.email,
  emailVerified: k.email_verified,
  nationality: k.nationality,
  contact: k.contact,
  submittedVia: k.submitted_via,
  userNote: k.user_note,
  verifiedAt: k.verified_at,
  verifiedUntil: k.verified_until,
  files: k.files ?? [],
  deletions: k.deletions ?? [],
  edits: k.edits ?? [],
  revoked: k.revoked,
  sameId: k.same_id ?? [],
  submittedAt: k.submitted_at,
  reviewNote: k.review_note,
  reviewedBy: k.reviewed_by,
  reviewedAt: k.reviewed_at,
});

const readBody = express.raw({ type: () => true, limit: MAX_VIDEO_BYTES });
/** The raw file of an upload. Read only after the sender is known and allowed. */
const fileBody = (req: Request, res: Response) =>
  new Promise<Buffer>((resolve, reject) =>
    readBody(req, res, (err?: unknown) => {
      if (err) return reject((err as { status?: number }).status === 413 ? new KycError(413, 'The file is too large (max 25 MB)') : new KycError(400, 'The upload was interrupted. Please try again.'));
      if (!Buffer.isBuffer(req.body) || !req.body.length) return reject(new KycError(400, 'The file is empty'));
      resolve(req.body);
    }),
  );

export function registerKycRoutes(app: Express, deps: SecureRouteDeps): void {
  // telegram_links and tg_ account ids are written by the server only, so nobody can point them at someone else.
  const uidFor = async (tgId: string) => {
    const link = await deps.getAdminFirestoreDb().doc(`telegram_links/${tgId}`).get();
    return (link.exists && String(link.get('uid') || '')) || `tg_${tgId}`;
  };
  const telegramOf = async (uid: string): Promise<string | null> => {
    if (uid.startsWith('tg_')) return uid.slice(3);
    const r = await deps.getAdminFirestoreDb().collection('telegram_links').where('uid', '==', uid).limit(1).get();
    return r.empty ? null : r.docs[0].id;
  };
  /** Waited for: the server may be paused as soon as it has answered. */
  const tell = (uid: string, result: Parameters<typeof tellResult>[2], note: string | null) =>
    telegramOf(uid)
      .then((tgId) => (tgId ? tellResult(telegram, tgId, result, note) : undefined))
      .catch((e: Error) => console.warn('[kyc] result not sent to Telegram:', e.message)); // e.g. never opened the bot
  /** The page must not wait for Telegram. */
  const quickBotStatus = () => Promise.race([botStatus().catch(() => null), new Promise<null>((r) => setTimeout(r, 2500, null))]);
  // no name or number in the message: the admin opens the panel to see them
  const onSubmitted = () => alertAdminChat('🪪 A new identity verification is waiting for review.', '/').catch(() => {});

  const needLedger = (res: Response) => {
    if (isLedgerConfigured()) return true;
    res.status(503).json({ error: 'Exchange is not configured yet' });
    return false;
  };

  app.get('/api/kyc', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const [kyc, bot, tgId] = await Promise.all([myKyc(user.uid), quickBotStatus(), telegramOf(user.uid).catch(() => null)]);
      res.setHeader('Cache-Control', 'private, no-store');
      res.json({ kyc: { ...kyc, bot: bot?.connected ? bot.username : null, telegramLinked: Boolean(tgId), signInEmail: user.email_verified ? user.email : null } });
    } catch (err) {
      fail(res, err, 'Could not load verification');
    }
  });

  /** The last decision, for the notice at the top of every page. Small: it is asked at every sign-in. */
  app.get('/api/kyc/notice', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const k = await getKyc(user.uid);
      res.setHeader('Cache-Control', 'private, no-store');
      res.json({ status: k?.status ?? 'none', revoked: k?.revoked ?? false, note: k?.status === 'rejected' || k?.revoked ? k.review_note : null, at: k?.reviewed_at ?? null });
    } catch (err) {
      fail(res, err, 'Could not load verification');
    }
  });

  app.post('/api/kyc', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const kyc = await submitKyc(user.uid, req.body || {}, 'web', getPool(), user.email_verified ? user.email : null);
      await onSubmitted();
      res.json({ kyc });
    } catch (err) {
      fail(res, err, 'Could not send verification');
    }
  });

  // only the files an admin asked for again; everything else of the request stays as it was
  app.post('/api/kyc/resend', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const kyc = await resendFiles(user.uid);
      await onSubmitted();
      res.json({ kyc });
    } catch (err) {
      fail(res, err, 'Could not send the files');
    }
  });

  // one file, as the raw request body: id_front, id_back or selfie
  app.post('/api/kyc/files/:kind', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const kind = req.params.kind as FileKind;
      if (!FILE_KINDS.includes(kind)) throw new KycError(404, 'Unknown file');
      limitUploads(user.uid);
      res.json({ file: await withUploadSlot(user.uid, Number(req.headers['content-length']), async () => saveDraftFile(user.uid, kind, await fileBody(req, res), 'web')) });
    } catch (err) {
      fail(res, err, 'Could not save the file');
    }
  });

  /* ---------------- Telegram bot ---------------- */
  app.post('/api/telegram/webhook', async (req, res) => {
    if (!isFromTelegram(req.headers['x-telegram-bot-api-secret-token'])) return void res.status(401).end();
    try {
      const update = req.body as TgUpdate;
      if (!isLedgerConfigured()) {
        // nothing to answer from
      } else if (update.inline_query) await answerInline(update.inline_query, { tg: telegram, uidFor });
      else if (!(await handleConfirmTap(update))) {
        await handleUpdate(update, { tg: telegram, uidFor, onSubmitted });
        await quickBotStatus(); // at most every 10 minutes: keeps the bot's settings at Telegram up to date
      }
    } catch (err) {
      console.error('[kyc bot]', err);
    }
    res.json({ ok: true }); // always 200, or Telegram would send the same message again and again
  });

  app.get('/api/admin/kyc/bot', async (req, res) => {
    try {
      await requireAdmin(req, deps);
      res.json({ bot: await botStatus(true) });
    } catch (err) {
      fail(res, err, 'Could not reach Telegram');
    }
  });

  app.post('/api/admin/kyc/bot', async (req, res) => {
    try {
      await requireAdmin(req, deps);
      res.json({ bot: await connectBot() });
    } catch (err) {
      fail(res, err, 'Could not connect the bot');
    }
  });

  /* ---------------- admin ---------------- */
  // a document, decrypted for this admin; every view is recorded
  app.get('/api/admin/kyc/files/:id', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const f = await openForAdmin(String(req.params.id), admin.uid);
      res.set({
        'Content-Type': f.mime,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Content-Disposition': 'inline',
      });
      res.send(f.data);
    } catch (err) {
      fail(res, err, 'Could not open the file');
    }
  });

  // take an approved verification back, or empty the form for a new one
  app.post('/api/admin/kyc/withdraw', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const b = req.body || {};
      const row = await withdrawKyc(String(b.uid || ''), b.mode, b.reason, b.block === true, admin.uid);
      if (row) await tell(row.uid, b.mode === 'reset' ? 'reset' : 'revoked', String(b.reason).trim());
      res.json({ record: row ? adminView(row) : null });
    } catch (err) {
      fail(res, err, 'Could not change the verification');
    }
  });

  // corrections, for people who can only send a photo by chat or ask for a new mobile number; marked and logged
  app.post('/api/admin/kyc/details', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const b = req.body || {};
      await editKycDetails(String(b.uid || ''), b.changes, b.reason, admin.uid);
      res.json({ ok: true });
    } catch (err) {
      fail(res, err, 'Could not save the changes');
    }
  });

  // the raw file as the body; the reason, percent-encoded, in X-Reason
  app.post('/api/admin/kyc/users/:uid/files/:kind', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      let reason = '';
      try {
        reason = decodeURIComponent(String(req.headers['x-reason'] || ''));
      } catch {
        throw new KycError(400, 'Reason is required');
      }
      await withUploadSlot(admin.uid, Number(req.headers['content-length']), async () => replaceKycFile(String(req.params.uid), req.params.kind as FileKind, await fileBody(req, res), reason, admin.uid));
      res.json({ ok: true });
    } catch (err) {
      fail(res, err, 'Could not save the file');
    }
  });

  app.post('/api/admin/kyc/files/:id/delete', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      await deleteKycFile(String(req.params.id), req.body?.reason, admin.uid);
      res.json({ ok: true });
    } catch (err) {
      fail(res, err, 'Could not delete the file');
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
      const row = await reviewKyc(String(b.uid || ''), b.decision, b.note, admin.uid, undefined, b.validUntil, b.resend);
      if (row && (row.status === 'verified' || row.status === 'rejected')) {
        await tell(row.uid, row.status, row.review_note);
      }
      res.json({ record: row ? adminView(row) : null });
    } catch (err) {
      fail(res, err, 'Could not save the review');
    }
  });
}
