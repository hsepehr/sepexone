import express, { type Express, type Request, type Response } from 'express';
import { getApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { getKyc } from '../kyc/kyc.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import { uidFromAccount } from '../transfers/payouts.ts';
import { limit } from '../transfers/routes.ts';
import { getProfile, MAX_PHOTO_BYTES, ProfileError, readPhoto, removePhoto, setName, setPhoto } from './profile.ts';

const readBody = express.raw({ type: () => true, limit: MAX_PHOTO_BYTES });
const photoBody = (req: Request, res: Response) =>
  new Promise<Buffer>((resolve, reject) =>
    readBody(req, res, (err?: unknown) => {
      if (err) return reject((err as { status?: number }).status === 413 ? new ProfileError(413, 'The photo is too large') : new ProfileError(400, 'The upload was interrupted. Please try again.'));
      if (!Buffer.isBuffer(req.body) || !req.body.length) return reject(new ProfileError(400, 'The photo is empty'));
      resolve(req.body);
    }),
  );

const HOUR = 60 * 60 * 1000;

/** The uid of the user an admin typed: 8-digit account number, email, numeric Telegram id or user id. */
export async function findUser(who: string, db: SecureRouteDeps['getAdminFirestoreDb']): Promise<string> {
  if (!who || who.length > 160) throw new ProfileError(400, 'Enter an account number, email, Telegram id or user id');
  if (who.includes('@')) {
    const u = await getAuth(getApp())
      .getUserByEmail(who.toLowerCase())
      .catch((err: { code?: string }) => {
        if (err.code === 'auth/user-not-found' || err.code === 'auth/invalid-email') throw new ProfileError(404, 'No account with this email');
        throw err;
      });
    return u.uid;
  }
  if (/^\d{8}$/.test(who) && isLedgerConfigured()) return uidFromAccount(getPool(), who);
  if (/^\d{5,20}$/.test(who)) {
    const link = await db().doc(`telegram_links/${who}`).get();
    return (link.exists && String(link.get('uid') || '')) || `tg_${who}`;
  }
  if (!/^[\w-]{1,128}$/.test(who)) throw new ProfileError(400, 'Enter an account number, email, Telegram id or user id');
  return who;
}

export function registerProfileRoutes(app: Express, deps: SecureRouteDeps): void {
  const db = deps.getAdminFirestoreDb;

  // Asked once per sign-in. It never touches Neon, so opening the site does not wake it.
  app.get('/api/profile', async (req, res) => {
    try {
      const user = await requireUser(req, deps);
      res.setHeader('Cache-Control', 'private, no-store');
      res.json(await getProfile(db(), user.uid));
    } catch (err) {
      fail(res, err, 'Could not load the profile');
    }
  });

  app.post('/api/profile/name', async (req, res) => {
    try {
      const user = await requireUser(req, deps);
      limit(`profile-name:${user.uid}`, 10, HOUR);
      res.json({ name: await setName(db(), user.uid, req.body?.name, user.uid) });
    } catch (err) {
      fail(res, err, 'Could not save the name');
    }
  });

  // the image itself as the body
  app.post('/api/profile/photo', async (req, res) => {
    try {
      const user = await requireUser(req, deps);
      limit(`profile-photo:${user.uid}`, 20, HOUR);
      res.json({ photoUrl: await setPhoto(db(), user.uid, await photoBody(req, res)) });
    } catch (err) {
      fail(res, err, 'Could not save the photo');
    }
  });

  app.delete('/api/profile/photo', async (req, res) => {
    try {
      const user = await requireUser(req, deps);
      limit(`profile-photo:${user.uid}`, 20, HOUR);
      await removePhoto(db(), user.uid, user.uid);
      res.json({ photoUrl: '' });
    } catch (err) {
      fail(res, err, 'Could not remove the photo');
    }
  });

  app.get('/api/avatars/:id', async (req, res) => {
    try {
      const photo = await readPhoto(db(), String(req.params.id));
      if (!photo) return void res.status(404).set('Cache-Control', 'no-store').end();
      res.set({
        'Content-Type': photo.mime,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
      });
      res.send(photo.data);
    } catch (err) {
      fail(res, err, 'Could not load the photo');
    }
  });

  /* ---------------- admin ---------------- */
  const adminView = async (uid: string) => {
    const [profile, account, kyc] = await Promise.all([
      getProfile(db(), uid),
      getAuth(getApp())
        .getUser(uid)
        .catch(() => null),
      isLedgerConfigured() ? getKyc(uid) : null,
    ]);
    if (!profile.name && !account) throw new ProfileError(404, 'No such user');
    return { uid, ...profile, signInName: account?.displayName || '', email: account?.email || '', legalName: kyc?.full_name || '', kycStatus: kyc?.status || 'none' };
  };

  app.get('/api/admin/profile', async (req, res) => {
    try {
      await requireAdmin(req, deps);
      res.json({ profile: await adminView(await findUser(String(req.query.user || '').trim(), db)) });
    } catch (err) {
      fail(res, err, 'Could not load the profile');
    }
  });

  app.post('/api/admin/profile', async (req, res) => {
    try {
      const admin = await requireAdmin(req, deps);
      const b = (req.body || {}) as { uid?: unknown; name?: unknown; removePhoto?: unknown; reason?: unknown };
      const uid = String(b.uid || '');
      if (!/^[\w-]{1,128}$/.test(uid)) throw new ProfileError(400, 'Unknown user');
      const reason = String(b.reason ?? '').trim().slice(0, 200);
      if (b.name !== undefined) await setName(db(), uid, b.name, admin.uid, reason);
      if (b.removePhoto === true) await removePhoto(db(), uid, admin.uid, reason);
      res.json({ profile: await adminView(uid) });
    } catch (err) {
      fail(res, err, 'Could not save the profile');
    }
  });
}
