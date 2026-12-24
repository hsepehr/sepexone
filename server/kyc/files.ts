/**
 * Identity document files (photos and the selfie video).
 *
 *  - Encrypted here with AES-256-GCM (KYC_FILE_KEY) before they leave the server, so the bucket alone is useless.
 *  - Kept in a private Cloud Storage bucket (KYC_BUCKET) that refuses public access. There are no public links:
 *    a file only comes back through the admin route, which checks the admin and records the view.
 *  - The type is read from the file's own bytes, never from what the sender claims.
 * Setup: scripts/kyc-setup.sh
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { assertMaySend, getKyc } from './kyc.ts';

export class KycError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type FileKind = 'id_front' | 'id_back' | 'selfie';
export const FILE_KINDS: readonly FileKind[] = ['id_front', 'id_back', 'selfie'];
export type Via = 'web' | 'telegram';

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
const DRAFT_DAYS = 7;

/* ------------------------------------------------------------------ */
/* Storage                                                             */
/* ------------------------------------------------------------------ */

export interface FileStore {
  put(id: string, data: Buffer): Promise<void>;
  get(id: string): Promise<Buffer>;
  remove(id: string): Promise<void>;
}

let token: { value: string; until: number } | null = null;
async function accessToken(): Promise<string> {
  if (token && token.until > Date.now()) return token.value;
  const r = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
    headers: { 'Metadata-Flavor': 'Google' },
    signal: AbortSignal.timeout(5000),
  });
  if (!r.ok) throw new Error(`metadata token: HTTP ${r.status}`);
  const j = (await r.json()) as { access_token: string; expires_in: number };
  token = { value: j.access_token, until: Date.now() + (j.expires_in - 120) * 1000 };
  return j.access_token;
}

function bucketStore(bucket: string): FileStore {
  const b = encodeURIComponent(bucket);
  const call = async (url: string, init: RequestInit = {}) =>
    fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${await accessToken()}` }, signal: AbortSignal.timeout(60_000) });
  const object = (id: string) => `https://storage.googleapis.com/storage/v1/b/${b}/o/${encodeURIComponent(`kyc/${id}`)}`;
  return {
    async put(id, data) {
      const r = await call(`https://storage.googleapis.com/upload/storage/v1/b/${b}/o?uploadType=media&ifGenerationMatch=0&name=${encodeURIComponent(`kyc/${id}`)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(data),
      });
      if (!r.ok) throw new Error(`kyc bucket write: HTTP ${r.status} ${(await r.text()).slice(0, 200)}`);
    },
    async get(id) {
      const r = await call(`${object(id)}?alt=media`);
      if (!r.ok) throw new Error(`kyc bucket read: HTTP ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    },
    async remove(id) {
      const r = await call(object(id), { method: 'DELETE' });
      if (!r.ok && r.status !== 404) throw new Error(`kyc bucket delete: HTTP ${r.status}`);
    },
  };
}

/** For development and tests only. */
export function folderStore(dir: string): FileStore {
  return {
    async put(id, data) {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(dir, id), data, { mode: 0o600 });
    },
    get: (id) => fs.readFile(path.join(dir, id)),
    remove: (id) => fs.rm(path.join(dir, id), { force: true }),
  };
}

function configuredStore(): FileStore | null {
  const bucket = (process.env.KYC_BUCKET || '').trim();
  if (bucket) return bucketStore(bucket);
  const dir = (process.env.KYC_LOCAL_DIR || '').trim();
  return dir && !process.env.K_SERVICE ? folderStore(dir) : null; // a server's own disk is not a safe place
}

function fileKey(): Buffer | null {
  const k = (process.env.KYC_FILE_KEY || '').trim();
  return /^[0-9a-f]{64}$/i.test(k) ? Buffer.from(k, 'hex') : null;
}

/** False until scripts/kyc-setup.sh has made the bucket and the key. */
export const isKycReady = () => Boolean(fileKey() && configuredStore());

function need(): { store: FileStore; key: Buffer } {
  const store = configuredStore();
  const key = fileKey();
  if (!store || !key) throw new KycError(503, 'Identity verification is not open yet. Please try again later.');
  return { store, key };
}

/* ------------------------------------------------------------------ */
/* Encryption: 1 version byte, 12 iv, 16 tag, data. Bound to the file id. */
/* ------------------------------------------------------------------ */

export function encryptFile(data: Buffer, id: string, key: Buffer): Buffer {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(id));
  const body = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([Buffer.from([1]), iv, c.getAuthTag(), body]);
}

export function decryptFile(blob: Buffer, id: string, key: Buffer): Buffer {
  if (blob.length < 30 || blob[0] !== 1) throw new Error('Unknown file format');
  const d = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(1, 13));
  d.setAAD(Buffer.from(id));
  d.setAuthTag(blob.subarray(13, 29));
  return Buffer.concat([d.update(blob.subarray(29)), d.final()]);
}

/* ------------------------------------------------------------------ */
/* File checks                                                         */
/* ------------------------------------------------------------------ */

/** The real type from the first bytes, or null when it is not a photo or video we accept. */
export function sniffType(b: Buffer): string | null {
  if (b.length < 16) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (b.readUInt32BE(0) === 0x1a45dfa3) return 'video/webm';
  if (b.toString('latin1', 4, 8) === 'ftyp') {
    const brand = b.toString('latin1', 8, 12);
    if (/^(heic|heix|hevc|mif1|msf1|avif)/.test(brand)) return null; // photo formats many browsers can't show
    return brand === 'qt  ' ? 'video/quicktime' : 'video/mp4';
  }
  return null;
}

export function checkFile(kind: FileKind, data: Buffer): string {
  const mime = sniffType(data);
  if (kind === 'selfie') {
    if (!mime?.startsWith('video/')) throw new KycError(400, 'The selfie must be a video (MP4, MOV or WebM)');
    if (data.length > MAX_VIDEO_BYTES) throw new KycError(413, 'The video is too large (max 25 MB)');
  } else {
    if (!mime?.startsWith('image/')) throw new KycError(400, 'The document must be a photo (JPG, PNG or WebP)');
    if (data.length > MAX_IMAGE_BYTES) throw new KycError(413, 'The photo is too large (max 8 MB)');
  }
  return mime;
}

/** Digits the person says in the selfie video, so an old video can't be used. New ones after every submission. */
export function selfieCode(uid: string, lastSubmission: string | null): string {
  const h = crypto.createHmac('sha256', need().key).update(`selfie:${uid}:${lastSubmission || 'first'}`).digest();
  return String(h.readUInt32BE(0) % 10_000).padStart(4, '0');
}

/* ------------------------------------------------------------------ */
/* Files of one user                                                   */
/* ------------------------------------------------------------------ */

export interface FileRow {
  id: string;
  uid: string;
  kind: FileKind;
  mime: string;
  size: number;
  code: string | null;
  submission: string | null;
}

const uploads = new Map<string, number[]>();
/** 40 files an hour for one person: enough for retakes, too few to fill the bucket. */
export function limitUploads(uid: string) {
  const now = Date.now();
  const list = (uploads.get(uid) || []).filter((t) => now - t < 3_600_000);
  if (list.length >= 40) throw new KycError(429, 'Too many uploads. Please try again in an hour.');
  list.push(now);
  uploads.set(uid, list);
  if (uploads.size > 20_000) for (const [k, v] of uploads) if (v.every((t) => now - t >= 3_600_000)) uploads.delete(k);
}

const MAX_BYTES_IN_MEMORY = 100 * 1024 * 1024;
let inMemory = 0;
const active = new Map<string, number>();
/** Whole files sit in memory while they are encrypted, so the total is capped (the instance has 1 GB). */
export async function withUploadSlot<T>(uid: string, bytes: number, fn: () => Promise<T>): Promise<T> {
  if (!(bytes > 0)) throw new KycError(411, 'The size of the file is missing');
  if (bytes > MAX_VIDEO_BYTES) throw new KycError(413, 'The file is too large (max 25 MB)');
  const mine = active.get(uid) || 0;
  if (mine >= 3) throw new KycError(429, 'Please wait until your other uploads are finished.');
  if (inMemory + bytes > MAX_BYTES_IN_MEMORY) throw new KycError(503, 'Many people are uploading right now. Please try again in a few seconds.');
  inMemory += bytes;
  active.set(uid, mine + 1);
  try {
    return await fn();
  } finally {
    inMemory -= bytes;
    const left = active.get(uid)! - 1;
    if (left) active.set(uid, left);
    else active.delete(uid);
  }
}

export async function lockUser(c: pg.PoolClient, uid: string) {
  await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 22))', [`kyc:${uid}`]);
}

/** Deletes file rows and then their stored bytes. A failed delete leaves only an unreadable, unlinked object. */
export async function removeStored(ids: string[]) {
  if (!ids.length) return;
  const { store } = need();
  await Promise.all(ids.map((id) => store.remove(id).catch((e) => console.error('[kyc] could not delete stored file', id, e))));
}

/** Saves one file of the user's not-yet-sent request; it replaces an earlier file of the same kind. */
export async function saveDraftFile(uid: string, kind: FileKind, data: Buffer, via: Via, pool: pg.Pool = getPool()) {
  if (!FILE_KINDS.includes(kind)) throw new KycError(400, 'Unknown file');
  const mime = checkFile(kind, data);
  const id = await storeNew(data);
  const client = await pool.connect();
  let old: string[] = [];
  try {
    await client.query('BEGIN');
    await lockUser(client, uid);
    const cur = await getKyc(uid, client);
    assertMaySend(cur);
    const del = await client.query<{ id: string }>('DELETE FROM kyc_files WHERE uid = $1 AND kind = $2 AND submission IS NULL RETURNING id', [uid, kind]);
    // also sweep a few files nobody ever sent for review
    const stale = await client.query<{ id: string }>(
      `DELETE FROM kyc_files WHERE id IN (SELECT id FROM kyc_files WHERE submission IS NULL AND created_at < now() - $1::interval
         ORDER BY created_at LIMIT 10 FOR UPDATE SKIP LOCKED) RETURNING id`,
      [`${DRAFT_DAYS} days`],
    );
    old = [...del.rows, ...stale.rows].map((r) => r.id);
    await client.query('INSERT INTO kyc_files (id, uid, kind, mime, size, code, via) VALUES ($1, $2, $3, $4, $5, $6, $7)', [
      id,
      uid,
      kind,
      mime,
      data.length,
      kind === 'selfie' ? selfieCode(uid, cur?.submission ?? null) : null,
      via,
    ]);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    await removeStored([id]);
    throw e;
  } finally {
    client.release();
  }
  await removeStored(old);
  return { kind, mime, size: data.length };
}

/** Encrypts and stores a file under a new id. The caller writes its row, or removes it again. */
export async function storeNew(data: Buffer): Promise<string> {
  const { store, key } = need();
  const id = crypto.randomUUID();
  await store.put(id, encryptFile(data, id, key));
  return id;
}

/** Deletes one stored file for good. Unlike removeStored, a failure is reported, so nobody is told it is gone when it is not. */
export async function destroyStored(id: string) {
  try {
    await need().store.remove(id);
  } catch (e) {
    if (e instanceof KycError) throw e;
    console.error('[kyc] could not delete stored file', id, e);
    throw new KycError(502, 'The file could not be deleted from storage. Nothing was changed; please try again.');
  }
}

export async function draftKinds(uid: string, pool: pg.Pool = getPool()): Promise<FileKind[]> {
  const r = await pool.query<{ kind: FileKind }>('SELECT kind FROM kyc_files WHERE uid = $1 AND submission IS NULL ORDER BY kind', [uid]);
  return r.rows.map((x) => x.kind);
}

/** One submitted file for an admin. The view is recorded before the file is handed over. */
export async function openForAdmin(fileId: string, adminUid: string, pool: pg.Pool = getPool()) {
  if (!/^[0-9a-f-]{36}$/.test(fileId)) throw new KycError(404, 'File not found');
  const { store, key } = need();
  const f = (await pool.query<FileRow>('SELECT id, uid, kind, mime, size, code, submission FROM kyc_files WHERE id = $1 AND submission IS NOT NULL', [fileId])).rows[0];
  if (!f) throw new KycError(404, 'File not found');
  await pool.query('INSERT INTO kyc_file_views (file_id, uid, kind, admin_uid) VALUES ($1, $2, $3, $4)', [f.id, f.uid, f.kind, adminUid]);
  return { mime: f.mime, data: decryptFile(await store.get(f.id), f.id, key) };
}
