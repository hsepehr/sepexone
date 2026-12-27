/**
 * What a user chooses to show: nickname and photo.
 *
 *  - Nickname: users/{uid}.displayName in Firestore. Sign-in never overwrites it.
 *  - Photo: user_photos/{uid}, server only. It is not a field of users/{uid}, because the security rules refuse
 *    unknown fields there, which would also stop the browser from saving wallets to that document.
 *  - profile_changes: who changed what, for support and fraud checks. Server only.
 * The legal name is separate: user_kyc.full_name in Neon.
 */
import crypto from 'node:crypto';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';

export class ProfileError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const NAME_MIN = 2;
export const NAME_MAX = 40;
/** The browser sends a 320 px JPEG, normally 15-40 KB. */
export const MAX_PHOTO_BYTES = 200 * 1024;

/** Drops control and text-direction characters, which can disguise a name. */
export function plainName(input: unknown): string {
  return String(input ?? '')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    // \u200c and \u200d stay: Persian spelling and joined emoji need them
    .replace(/[\p{Cc}\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/gu, '')
    .trim();
}

/** Letters of any language and emoji. */
export function cleanName(input: unknown): string {
  const name = plainName(input);
  const length = Array.from(name).length;
  if (length < NAME_MIN || length > NAME_MAX) throw new ProfileError(400, `The name must have ${NAME_MIN} to ${NAME_MAX} characters`);
  if (!/[\p{L}\p{N}]/u.test(name)) throw new ProfileError(400, 'The name needs at least one letter or number');
  return name;
}

/** Read from the file's own bytes, never from what the sender claims. */
export function photoType(data: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

const photoUrl = (id: unknown) => (typeof id === 'string' && id ? `/api/avatars/${id}` : '');

export interface PublicProfile {
  name: string;
  /** '' when the user has not chosen one; the page then shows the Telegram or Google photo. */
  photoUrl: string;
}

export async function getProfile(db: Firestore, uid: string): Promise<PublicProfile> {
  const [user, photo] = await db.getAll(db.collection('users').doc(uid), db.collection('user_photos').doc(uid), { fieldMask: ['displayName', 'id'] });
  return { name: String(user.get('displayName') || ''), photoUrl: photoUrl(photo.get('id')) };
}

export async function setName(db: Firestore, uid: string, input: unknown, by: string, reason = ''): Promise<string> {
  const name = cleanName(input);
  const ref = db.collection('users').doc(uid);
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) throw new ProfileError(404, 'This account has no profile yet');
    const old = String(snap.get('displayName') || '');
    if (old === name) return;
    tx.update(ref, { displayName: name, updatedAt: FieldValue.serverTimestamp() });
    tx.create(db.collection('profile_changes').doc(), { uid, by, field: 'name', from: old, to: name, reason, at: FieldValue.serverTimestamp() });
  });
  return name;
}

export async function setPhoto(db: Firestore, uid: string, data: Buffer): Promise<string> {
  if (data.length > MAX_PHOTO_BYTES) throw new ProfileError(413, 'The photo is too large');
  const mime = photoType(data);
  if (!mime) throw new ProfileError(400, 'Choose a JPG, PNG or WebP photo');
  // a new random id each time: the address can be cached for ever, and says nothing about the user
  const id = crypto.randomBytes(16).toString('hex');
  const batch = db.batch();
  batch.set(db.collection('user_photos').doc(uid), { id, mime, data, updatedAt: FieldValue.serverTimestamp() });
  batch.create(db.collection('profile_changes').doc(), { uid, by: uid, field: 'photo', to: id, reason: '', at: FieldValue.serverTimestamp() });
  await batch.commit();
  return photoUrl(id);
}

export async function removePhoto(db: Firestore, uid: string, by: string, reason = ''): Promise<void> {
  const batch = db.batch();
  batch.delete(db.collection('user_photos').doc(uid));
  batch.create(db.collection('profile_changes').doc(), { uid, by, field: 'photo', to: null, reason, at: FieldValue.serverTimestamp() });
  await batch.commit();
}

export async function readPhoto(db: Firestore, id: string): Promise<{ mime: string; data: Buffer } | null> {
  if (!/^[0-9a-f]{32}$/.test(id)) return null;
  const r = await db.collection('user_photos').where('id', '==', id).limit(1).get();
  return r.empty ? null : { mime: String(r.docs[0].get('mime')), data: r.docs[0].get('data') as Buffer };
}
