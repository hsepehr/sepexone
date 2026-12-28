/**
 * Identity verification: files, submission, review and the Telegram bot.
 * Needs an EMPTY throwaway PostgreSQL database:
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:kyc
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { runMigrations } from '../ledger/migrate.ts';
import { connectBot, isFromTelegram, webhookSecret, type Tg } from '../telegram/api.ts';
import { handleUpdate, tellResult, type TgUpdate } from './bot.ts';
import { decryptFile, encryptFile, openForAdmin, saveDraftFile, selfieCode, sniffType, withUploadSlot } from './files.ts';
import { assertCanSendOut, check, deleteKycFile, editKycDetails, getKyc, identityOf, isVerified, listKyc, moveKyc, myKyc, replaceKycFile, resendFiles, reviewKyc, setRequired, submitKyc, withdrawKyc } from './kyc.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 10 });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kyc-'));
process.env.KYC_FILE_KEY = 'ab'.repeat(32);
process.env.KYC_LOCAL_DIR = dir;
delete process.env.KYC_BUCKET;
delete process.env.K_SERVICE;
process.env.TELEGRAM_BOT_TOKEN = '1:test';
process.env.APP_URL = 'https://sepex.test';

const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('a private document')]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('a private selfie video')]);
const DETAILS = {
  fullName: 'Maria  Silva',
  country: 'BR',
  idType: 'national_id',
  idNumber: 'AB 12-34',
  birthDate: '1990-05-06',
  idExpiry: '',
  residenceCountry: 'PT',
  address: 'Rua Augusta 10, Lisboa',
  phone: '00351 912 345 678',
  email: 'Maria@Example.org',
  nationality: 'BR',
};
const stored = () => fs.readdirSync(dir).length;
const status = (p: Promise<unknown>, code: number, re?: RegExp) =>
  assert.rejects(p, (e: unknown) => {
    assert.equal((e as { status?: number }).status, code, String(e));
    if (re) assert.match((e as Error).message, re);
    return true;
  });
const upload = async (uid: string) => {
  await saveDraftFile(uid, 'id_front', JPG, 'web', pool);
  await saveDraftFile(uid, 'id_back', JPG, 'web', pool);
  await saveDraftFile(uid, 'selfie', WEBM, 'web', pool);
};

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
});
after(async () => {
  await pool.end();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('files', () => {
  test('stored bytes are encrypted, bound to their id and tamper-proof', () => {
    const key = Buffer.alloc(32, 7);
    const blob = encryptFile(JPG, 'id-1', key);
    assert.ok(!blob.includes('private'));
    assert.deepEqual(decryptFile(blob, 'id-1', key), JPG);
    assert.throws(() => decryptFile(blob, 'id-2', key));
    assert.throws(() => decryptFile(blob, 'id-1', Buffer.alloc(32, 8)));
    blob[blob.length - 1] ^= 1;
    assert.throws(() => decryptFile(blob, 'id-1', key));
  });
  test('the type comes from the bytes', async () => {
    assert.equal(sniffType(JPG), 'image/jpeg');
    assert.equal(sniffType(Buffer.from('<svg onload=alert(1)></svg>')), null);
    assert.equal(sniffType(Buffer.from('<html><script>alert(1)</script>')), null);
    await status(saveDraftFile('f1', 'id_front', Buffer.from('<html><script>alert(1)</script>'), 'web', pool), 400);
    await status(saveDraftFile('f1', 'id_front', WEBM, 'web', pool), 400);
    await status(saveDraftFile('f1', 'selfie', JPG, 'web', pool), 400);
    assert.equal(stored(), 0);
  });
  test('upload size and count limits', async () => {
    await status(withUploadSlot('a', NaN, async () => 1), 411);
    await status(withUploadSlot('a', 26 * 1024 * 1024, async () => 1), 413);
    let free = () => {};
    const wait = new Promise<void>((r) => (free = r));
    const held = [1, 2, 3].map(() => withUploadSlot('a', 10, () => wait));
    await status(withUploadSlot('a', 10, async () => 1), 429);
    assert.equal(await withUploadSlot('b', 10, async () => 1), 1);
    free();
    await Promise.all(held);
    assert.equal(await withUploadSlot('a', 10, async () => 1), 1);
  });
  test('never on the disk of a server', async () => {
    process.env.K_SERVICE = 'x';
    try {
      assert.equal((await myKyc('f1', pool)).ready, false);
      await status(saveDraftFile('f1', 'id_front', JPG, 'web', pool), 503);
    } finally {
      delete process.env.K_SERVICE;
    }
  });
});

describe('checks', () => {
  test('details', () => {
    assert.equal(check.birthDate('۱۹۹۵/۷/۴'), '1995-07-04');
    for (const bad of ['1995-02-30', '1370-01-01', '2020-01-01', 'x', '']) assert.throws(() => check.birthDate(bad), bad);
    assert.equal(check.phone('0093 (700) 123-456'), '+93700123456');
    for (const bad of ['0700123456', '+0123456789', 'abc']) assert.throws(() => check.phone(bad), bad);
    assert.throws(() => check.idExpiry('2001-01-01'), /expired/);
    assert.equal(check.idExpiry(''), null);
    assert.throws(() => check.country('Atlantis'));
    assert.throws(() => check.fullName('12'));
    assert.equal(check.fullName('محمد  کریمی'), 'محمد کریمی');
  });
});

describe('submission and review', () => {
  test('every needed file must be there; a passport needs no back', async () => {
    await status(submitKyc('u1', DETAILS, 'web', pool), 400, /photo of your document/);
    await saveDraftFile('u1', 'id_front', JPG, 'web', pool);
    await saveDraftFile('u1', 'selfie', WEBM, 'web', pool);
    await status(submitKyc('u1', DETAILS, 'web', pool), 400, /back/);
    await status(submitKyc('u1', { ...DETAILS, idType: 'passport' }, 'web', pool), 400, /expiry/);
    const v = await submitKyc('u1', { ...DETAILS, idType: 'passport', idExpiry: '2090-01-01' }, 'web', pool);
    assert.equal(v.status, 'submitted');
    assert.equal(v.selfieCode, null);
    assert.equal((await getKyc('u1', pool))!.email_verified, false, 'an address that was only typed');
  });
  test('replacing a photo deletes the old one', async () => {
    const n = stored();
    await saveDraftFile('u2', 'id_front', JPG, 'web', pool);
    await saveDraftFile('u2', 'id_front', JPG, 'web', pool);
    assert.equal(stored(), n + 1);
  });
  test('two sends at the same time: one wins', async () => {
    await upload('u2');
    const r = await Promise.allSettled([submitKyc('u2', DETAILS, 'web', pool), submitKyc('u2', DETAILS, 'web', pool)]);
    assert.deepEqual(r.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
    await status(saveDraftFile('u2', 'id_front', JPG, 'web', pool), 409);
  });
  test('admin sees files, the digits and other accounts with the same number; every view is recorded', async () => {
    await upload('u3');
    const code = selfieCode('u3', null);
    await submitKyc('u3', { ...DETAILS, idNumber: 'ab1234' }, 'web', pool);
    const row = (await listKyc('submitted', pool)).find((r) => r.uid === 'u3')!;
    assert.deepEqual(row.files.map((f) => f.kind).sort(), ['id_back', 'id_front', 'selfie']);
    const selfie = row.files.find((f) => f.kind === 'selfie')!;
    assert.equal(selfie.code, code);
    assert.equal(row.phone, '+351912345678');
    assert.deepEqual([...row.same_id].sort(), ['u1', 'u2']);
    const f = await openForAdmin(selfie.id, 'boss', pool);
    assert.deepEqual(f.data, WEBM);
    const views = await pool.query('SELECT admin_uid, uid FROM kyc_file_views WHERE file_id = $1', [selfie.id]);
    assert.deepEqual(views.rows, [{ admin_uid: 'boss', uid: 'u3' }]);
    await assert.rejects(pool.query('DELETE FROM kyc_file_views'));
  });
  test('files not sent for review cannot be opened', async () => {
    await saveDraftFile('u4', 'id_front', JPG, 'web', pool);
    const id = (await pool.query("SELECT id FROM kyc_files WHERE uid = 'u4'")).rows[0].id;
    await status(openForAdmin(id, 'boss', pool), 404);
    await status(openForAdmin('../../etc/passwd', 'boss', pool), 404);
  });
  test('reject, send again with new digits, verify', async () => {
    const first = selfieCode('u3', null);
    await reviewKyc('u3', 'rejected', 'Photo is blurred', 'boss', pool);
    const again = await myKyc('u3', pool);
    assert.equal(again.reviewNote, 'Photo is blurred');
    assert.notEqual(selfieCode('u3', (await getKyc('u3', pool))!.submission), undefined);
    assert.ok(again.selfieCode && first);
    assert.deepEqual(again.files, []);
    const n = stored();
    await upload('u3');
    await submitKyc('u3', DETAILS, 'web', pool);
    assert.equal(stored(), n, 'files of the rejected request are gone');
    await reviewKyc('u3', 'verified', null, 'boss', pool);
    await status(submitKyc('u3', DETAILS, 'web', pool), 409);
  });
  test('an old request without documents cannot be verified', async () => {
    await pool.query("INSERT INTO user_kyc (uid, status, full_name, updated_by) VALUES ('old', 'submitted', 'Old', 'test')");
    await status(reviewKyc('old', 'verified', null, 'boss', pool), 409, /without documents/);
    await reviewKyc('old', 'rejected', 'Please send documents', 'boss', pool);
  });
  test('a verification ends with the document and can be renewed without a gap', async () => {
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    const is = async (want: string) => assert.equal((await identityOf(pool, 'r1')).status, want);
    const setEnd = (d: string) => pool.query("UPDATE user_kyc SET verified_until = $1 WHERE uid = 'r1'", [d]);
    const passport = { ...DETAILS, idType: 'passport', idExpiry: day(400) };
    await upload('r1');
    await submitKyc('r1', passport, 'web', pool);
    await reviewKyc('r1', 'verified', null, 'boss', pool);
    assert.equal((await identityOf(pool, 'r1')).verifiedUntil, day(400));
    await status(saveDraftFile('r1', 'id_front', JPG, 'web', pool), 409);

    // soon: a renewal under another name may be sent, the old verification and name stay until it is accepted
    await setEnd(day(20));
    const firstFiles = (await pool.query("SELECT id FROM kyc_files WHERE uid = 'r1'")).rows.map((r) => r.id);
    await upload('r1');
    const mine = await submitKyc('r1', { ...passport, fullName: 'Someone Else' }, 'web', pool);
    assert.deepEqual([mine.status, mine.request, mine.canSend], ['verified', 'submitted', false]);
    assert.equal((await identityOf(pool, 'r1')).fullName, 'Maria Silva');
    assert.equal((await pool.query('SELECT 1 FROM kyc_files WHERE id = ANY($1::uuid[])', [firstFiles])).rowCount, firstFiles.length);
    await reviewKyc('r1', 'rejected', 'Another person', 'boss', pool);
    await is('verified');

    // the document ends: no longer verified, and an account asked to verify is blocked again
    await setRequired('r1', true, 'Large sum', 'boss', pool);
    assert.equal((await myKyc('r1', pool)).blocked, false);
    await setEnd(day(-1));
    await is('rejected');
    assert.equal(await isVerified(pool, 'r1'), false);
    await setRequired('r1', false, null, 'boss', pool);
    await status(assertCanSendOut(pool, 'r1'), 403, /expired/); // even when nobody asked
    await assertCanSendOut(pool, 'never-verified');
    assert.equal((await myKyc('r1', pool)).blocked, true);

    // no passport any more: another official ID with a note; it has no end date, so the admin picks one
    await upload('r1');
    await submitKyc('r1', { ...DETAILS, idType: 'refugee_document', note: 'My passport ended, I am a refugee' }, 'web', pool);
    await is('submitted');
    await status(reviewKyc('r1', 'verified', null, 'boss', pool, day(-3)), 400);
    await reviewKyc('r1', 'verified', null, 'boss', pool, day(365));
    await is('verified');
    assert.equal((await identityOf(pool, 'r1')).verifiedUntil, day(365));
    assert.equal((await pool.query("SELECT 1 FROM kyc_files WHERE uid = 'r1'")).rowCount, 3, 'only the accepted files are kept');
    await setRequired('r1', true, 'Large sum', 'boss', pool);
    await setEnd(day(-1));
    await is('expired');
    assert.equal((await myKyc('r1', pool)).canSend, true);
    assert.ok((await listKyc('expired', pool)).some((r) => r.uid === 'r1'));
    assert.ok((await listKyc(null, pool)).some((r) => r.uid === 'r1'), 'required and expired: in the queue');
  });
  test('an admin cannot make a verification outlive the document', async () => {
    await upload('r2');
    await submitKyc('r2', { ...DETAILS, idExpiry: '2090-01-01' }, 'web', pool, 'maria@example.org');
    assert.equal((await getKyc('r2', pool))!.email_verified, true, 'the address they sign in with');
    await reviewKyc('r2', 'verified', null, 'boss', pool, '2095-01-01');
    assert.equal((await identityOf(pool, 'r2')).verifiedUntil, '2090-01-01');
  });
  test('one photo asked for again: only that one is deleted and sent, the rest is kept', async () => {
    await upload('c1');
    await submitKyc('c1', DETAILS, 'web', pool);
    const files = async () => (await pool.query("SELECT id, kind FROM kyc_files WHERE uid = 'c1' ORDER BY kind")).rows as Array<{ id: string; kind: string }>;
    const first = await files();
    const n = stored();
    await status(reviewKyc('c1', 'rejected', 'x', 'boss', pool, undefined, ['nothing']), 400);
    await status(reviewKyc('c1', 'rejected', 'x', 'boss', pool, undefined, 'selfie'), 400);
    await reviewKyc('c1', 'rejected', 'The back is blurred', 'boss', pool, undefined, ['id_back']);
    assert.equal(stored(), n - 1);
    assert.deepEqual((await myKyc('c1', pool)).resend, ['id_back']);
    await status(resendFiles('c1', 'web', pool), 400);
    await saveDraftFile('c1', 'id_back', JPG, 'web', pool);
    await saveDraftFile('c1', 'selfie', WEBM, 'web', pool); // not asked for: ignored
    assert.equal((await resendFiles('c1', 'web', pool)).status, 'submitted');
    assert.equal(stored(), n);
    const now = await files();
    assert.deepEqual(now.map((f) => f.kind), ['id_back', 'id_front', 'selfie']);
    assert.deepEqual(now.slice(1), first.slice(1), 'the same files as before');
    const row = (await listKyc('submitted', pool)).find((r) => r.uid === 'c1')!;
    assert.deepEqual([row.files.length, row.full_name, row.review_note, row.deletions[0].reason], [3, 'Maria Silva', null, 'The back is blurred']);
    await status(resendFiles('c1', 'web', pool), 409);

    // an ordinary rejection still means the whole form
    await reviewKyc('c1', 'rejected', 'Wrong name', 'boss', pool);
    const mine = await myKyc('c1', pool);
    assert.equal(mine.resend, null);
    await status(resendFiles('c1', 'web', pool), 409);
    // but it still holds everything: the user corrects the name and sends, without new photos
    assert.deepEqual([mine.kept, 'idNumber' in mine && mine.idNumber], [['id_back', 'id_front', 'selfie'], 'AB 12-34']);
    const before = await files();
    await status(submitKyc('c1', { ...DETAILS, idType: 'other' }, 'web', pool), 400, /photo of your document/); // another document needs its own photos
    await submitKyc('c1', { ...DETAILS, fullName: 'Maria Souza' }, 'web', pool);
    assert.deepEqual(await files(), before);
    assert.equal((await myKyc('c1', pool) as { idNumber?: string | null }).idNumber, null, 'hidden again after sending');
  });
  test('an admin corrects a request before approval: marked, logged, the old photo stays until the decision', async () => {
    await upload('e1');
    await submitKyc('e1', DETAILS, 'web', pool, 'maria@example.org');
    const row = async () => (await listKyc('submitted', pool)).find((r) => r.uid === 'e1')!;
    const old = (await row()).files.find((f) => f.kind === 'id_front')!.id;
    const n = stored();
    const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('sent by chat')]);
    await status(replaceKycFile('e1', 'id_front', PNG, '', 'boss', pool), 400, /Reason/);
    await status(replaceKycFile('e1', 'id_front', WEBM, 'chat', 'boss', pool), 400);
    await status(replaceKycFile('nobody', 'id_front', PNG, 'chat', 'boss', pool), 409);
    assert.equal(stored(), n, 'a refused file is not left in storage');
    await replaceKycFile('e1', 'id_front', PNG, 'Sent by chat', 'boss', pool);
    assert.equal(stored(), n + 1);
    const fronts = (await row()).files.filter((f) => f.kind === 'id_front');
    assert.deepEqual(fronts.map((f) => [f.byAdmin, f.replaced]), [[true, false], [false, true]]);
    assert.equal(fronts[1].id, old);
    assert.deepEqual((await openForAdmin(old, 'boss', pool)).data, JPG);
    assert.deepEqual((await openForAdmin(fronts[0].id, 'boss', pool)).data, PNG);

    await status(editKycDetails('e1', { fullName: '12' }, 'typo', 'boss', pool), 400);
    await status(editKycDetails('e1', { fullName: 'Maria Silva', status: 'verified', verified_at: '2020-01-01' }, 'x', 'boss', pool), 400, /Nothing/);
    await status(editKycDetails('e1', { idType: 'passport' }, 'x', 'boss', pool), 400, /expiry/);
    await editKycDetails('e1', { fullName: 'Maria Souza', email: 'other@example.org' }, 'Typing mistake', 'boss', pool);
    const k = (await getKyc('e1', pool))!;
    assert.deepEqual([k.full_name, k.email_verified, k.id_type, k.status], ['Maria Souza', false, 'national_id', 'submitted']);
    assert.deepEqual((await row()).edits.map((e) => [e.field, e.from, e.to, e.by, e.reason]), [
      ['email', 'maria@example.org', 'other@example.org', 'boss', 'Typing mistake'],
      ['fullName', 'Maria Silva', 'Maria Souza', 'boss', 'Typing mistake'],
      ['id_front', null, null, 'boss', 'Sent by chat'],
    ]);
    await assert.rejects(pool.query('DELETE FROM kyc_admin_edits'));

    await reviewKyc('e1', 'verified', null, 'boss', pool);
    assert.equal(stored(), n, 'the replaced photo is gone after the decision');
    assert.equal((await identityOf(pool, 'e1')).fullName, 'Maria Souza');
  });
  const history = async (uid: string) => Number((await pool.query('SELECT count(*) FROM user_kyc_history WHERE uid = $1', [uid])).rows[0].count);
  test('after approval an admin corrects details and photos; the user stays verified', async () => {
    await upload('v1');
    await submitKyc('v1', { ...DETAILS, idExpiry: '2090-01-01' }, 'web', pool);
    await reviewKyc('v1', 'verified', null, 'boss', pool);
    const h = await history('v1');
    await editKycDetails('v1', { phone: '+93 700 111 222', fullName: 'Maria Souza', country: 'PT', idExpiry: '2080-01-01' }, 'User asked', 'boss', pool);
    assert.ok((await history('v1')) > h);
    const id = await identityOf(pool, 'v1');
    assert.deepEqual([id.status, id.fullName, id.country, id.verifiedUntil], ['verified', 'Maria Souza', 'PT', '2080-01-01']);
    assert.equal((await getKyc('v1', pool))!.phone, '+93700111222');
    const h2 = await history('v1');
    await replaceKycFile('v1', 'id_front', JPG, 'Sharper photo', 'boss', pool);
    assert.ok((await history('v1')) > h2, 'a file change is in the history too');
    assert.equal(await isVerified(pool, 'v1'), true);
    assert.equal((await listKyc('verified', pool)).find((r) => r.uid === 'v1')!.files.length, 4);
    // an earlier last day chosen by an admin is not moved by a later document date
    await pool.query("UPDATE user_kyc SET verified_until = '2050-01-01' WHERE uid = 'v1'");
    await editKycDetails('v1', { idExpiry: '2085-01-01' }, 'x', 'boss', pool);
    assert.equal((await identityOf(pool, 'v1')).verifiedUntil, '2050-01-01');
  });
  test('an approved record from before documents were kept can be corrected and given a photo', async () => {
    await pool.query("INSERT INTO user_kyc (uid, status, full_name, country, contact, verified_at, verified_name, verified_country, updated_by) VALUES ('leg', 'verified', 'Old Name', 'AFGHANISTAN', '0700', now(), 'Old Name', 'AFGHANISTAN', 'test')");
    await editKycDetails('leg', { fullName: 'New Name' }, 'x', 'boss', pool);
    await replaceKycFile('leg', 'id_front', JPG, 'x', 'boss', pool);
    assert.equal((await identityOf(pool, 'leg')).fullName, 'New Name');
    assert.equal((await listKyc('verified', pool)).find((r) => r.uid === 'leg')!.files.length, 1);
  });
  test('revoke: no longer verified, sending paused, the form still filled in', async () => {
    await status(withdrawKyc('v1', 'revoke', '', true, 'boss', pool), 400);
    await status(withdrawKyc('v1', 'other', 'x', true, 'boss', pool), 400);
    await status(withdrawKyc('nobody', 'reset', 'x', true, 'boss', pool), 409);
    const h = await history('v1');
    await withdrawKyc('v1', 'revoke', 'Name does not match', true, 'boss', pool);
    assert.ok((await history('v1')) > h);
    assert.equal(await isVerified(pool, 'v1'), false);
    await status(assertCanSendOut(pool, 'v1'), 403);
    const mine = (await myKyc('v1', pool)) as Awaited<ReturnType<typeof myKyc>> & { fullName?: string | null };
    assert.deepEqual([mine.status, mine.revoked, mine.canSend, mine.reviewNote, mine.fullName, mine.kept], ['rejected', true, true, 'Name does not match', 'Maria Souza', ['id_back', 'id_front', 'selfie']]);
    assert.ok((await listKyc('revoked', pool)).some((r) => r.uid === 'v1'));
    await status(withdrawKyc('v1', 'revoke', 'x', false, 'boss', pool), 409, /not verified/);
    await submitKyc('v1', DETAILS, 'web', pool);
    assert.equal((await getKyc('v1', pool))!.revoked, false);
    await reviewKyc('v1', 'verified', null, 'boss', pool);
    await assertCanSendOut(pool, 'v1');
  });
  test('reset: everything is emptied and deleted, a new video code, and the user can register again', async () => {
    const n = stored();
    const code = (await getKyc('v1', pool))!.submission;
    await withdrawKyc('v1', 'reset', 'Register again', false, 'boss', pool);
    assert.equal(stored(), n - 3);
    const k = (await getKyc('v1', pool))!;
    assert.deepEqual([k.status, k.full_name, k.id_number, k.phone, k.revoked, k.review_note], ['none', null, null, null, true, 'Register again']);
    assert.equal(k.submission, code, 'kept, so an old selfie video does not fit again');
    assert.equal((await identityOf(pool, 'v1')).status, 'none');
    assert.equal((await pool.query("SELECT 1 FROM kyc_file_deletions WHERE uid = 'v1'")).rowCount, 3);
    assert.equal((await listKyc('revoked', pool)).find((r) => r.uid === 'v1')!.edits[0].field, 'reset');
    await upload('v1');
    await submitKyc('v1', DETAILS, 'web', pool);
    await reviewKyc('v1', 'verified', null, 'boss', pool);
    assert.equal(await isVerified(pool, 'v1'), true);
  });
  test('taking back an ended verification does not free the account; a waiting renewal stays', async () => {
    await pool.query("UPDATE user_kyc SET verified_until = current_date - 1, required = false WHERE uid = 'v1'");
    await status(assertCanSendOut(pool, 'v1'), 403, /expired/);
    await upload('v1');
    await submitKyc('v1', DETAILS, 'web', pool);
    await withdrawKyc('v1', 'revoke', 'Old one was wrong', false, 'boss', pool);
    assert.equal((await getKyc('v1', pool))!.status, 'submitted');
    assert.equal((await pool.query("SELECT 1 FROM kyc_files WHERE uid = 'v1'")).rowCount, 3);
    await status(assertCanSendOut(pool, 'v1'), 403);
  });
  test('an admin adds the missing photo to a rejected request: back in the queue; incomplete is never approved', async () => {
    await upload('e2');
    await submitKyc('e2', { ...DETAILS, idExpiry: '2090-01-01' }, 'web', pool);
    await reviewKyc('e2', 'rejected', 'Back is dark', 'boss', pool, undefined, ['id_back']);
    await saveDraftFile('e2', 'id_back', JPG, 'web', pool);
    await editKycDetails('e2', { address: 'Rua Nova 12, Porto' }, 'Told us by chat', 'boss', pool);
    assert.equal((await getKyc('e2', pool))!.status, 'submitted');
    await status(reviewKyc('e2', 'verified', null, 'boss', pool), 409, /missing/);
    await replaceKycFile('e2', 'id_back', JPG, 'Sent by chat', 'boss', pool);
    await reviewKyc('e2', 'verified', null, 'boss', pool);
    assert.equal((await pool.query("SELECT 1 FROM kyc_files WHERE uid = 'e2'")).rowCount, 3);
  });
  test('a document that ended meanwhile cannot be kept', async () => {
    await upload('c2');
    await submitKyc('c2', { ...DETAILS, idExpiry: '2090-01-01' }, 'web', pool);
    await reviewKyc('c2', 'rejected', 'x', 'boss', pool, undefined, ['selfie']);
    await pool.query("UPDATE user_kyc SET id_expiry = '2020-01-01' WHERE uid = 'c2'");
    assert.equal((await myKyc('c2', pool)).resend, null);
  });
  test('an admin deletes a document: reason needed, recorded, not during review', async () => {
    await upload('d1');
    await submitKyc('d1', DETAILS, 'web', pool);
    const id = (await pool.query("SELECT id FROM kyc_files WHERE uid = 'd1' AND kind = 'selfie'")).rows[0].id;
    await status(deleteKycFile(id, 'asked', 'boss', pool), 409);
    await reviewKyc('d1', 'verified', null, 'boss', pool);
    await status(deleteKycFile(id, ' ', 'boss', pool), 400);
    const n = stored();
    // storage refuses: nothing changes
    const file = path.join(dir, id);
    fs.renameSync(file, `${file}.x`);
    fs.mkdirSync(file);
    await status(deleteKycFile(id, 'asked', 'boss', pool), 502);
    assert.equal((await pool.query('SELECT 1 FROM kyc_files WHERE id = $1', [id])).rowCount, 1);
    fs.rmdirSync(file);
    fs.renameSync(`${file}.x`, file);

    await deleteKycFile(id, 'The user asked', 'boss', pool);
    assert.equal(stored(), n - 1);
    await status(openForAdmin(id, 'boss', pool), 404);
    await status(deleteKycFile(id, 'again', 'boss', pool), 404);
    assert.equal(await isVerified(pool, 'd1'), true, 'the decision stays');
    const row = (await listKyc('verified', pool)).find((r) => r.uid === 'd1')!;
    assert.deepEqual([row.files.length, row.deletions[0].kind, row.deletions[0].reason], [2, 'selfie', 'The user asked']);
    await assert.rejects(pool.query('DELETE FROM kyc_file_deletions'));
  });
  test('during a renewal the admin sees the documents of the current verification too', async () => {
    await upload('d2');
    await submitKyc('d2', { ...DETAILS, idExpiry: '2090-01-01' }, 'web', pool);
    await reviewKyc('d2', 'verified', null, 'boss', pool);
    await pool.query("UPDATE user_kyc SET verified_until = current_date + 10 WHERE uid = 'd2'");
    await upload('d2');
    await submitKyc('d2', { ...DETAILS, idExpiry: '2091-01-01' }, 'web', pool);
    const row = (await listKyc('submitted', pool)).find((r) => r.uid === 'd2')!;
    assert.deepEqual(row.files.map((f) => f.previous), [false, false, false, true, true, true]);
    await deleteKycFile(row.files[3].id, 'old', 'boss', pool);
    // asking for a photo again leaves the current verification alone
    await reviewKyc('d2', 'rejected', 'x', 'boss', pool, undefined, ['id_front']);
    assert.equal(await isVerified(pool, 'd2'), true);
    assert.equal((await pool.query("SELECT 1 FROM kyc_files WHERE uid = 'd2'")).rowCount, 4);
    await saveDraftFile('d2', 'id_front', JPG, 'web', pool);
    await resendFiles('d2', 'web', pool);
    await reviewKyc('d2', 'verified', null, 'boss', pool);
    assert.equal((await pool.query("SELECT 1 FROM kyc_files WHERE uid = 'd2'")).rowCount, 3);
  });
  test('linking Telegram carries the verification and the request to verify', async () => {
    await upload('tg_50');
    await submitKyc('tg_50', DETAILS, 'telegram', pool);
    await moveKyc('tg_50', 'google50', pool);
    assert.equal((await getKyc('google50', pool))?.status, 'submitted');
    assert.equal(await getKyc('tg_50', pool), null);
    const row = (await listKyc('submitted', pool)).find((r) => r.uid === 'google50')!;
    assert.deepEqual((await openForAdmin(row.files.find((f) => f.kind === 'selfie')!.id, 'boss', pool)).data, WEBM);
    await setRequired('tg_51', true, 'Report', 'boss', pool);
    await pool.query("INSERT INTO user_kyc (uid, updated_by) VALUES ('google51', 'test')");
    await moveKyc('tg_51', 'google51', pool);
    assert.equal((await getKyc('google51', pool))?.required, true);
  });
});

describe('Telegram bot', () => {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let hook = '';
  const tg: Tg = {
    async call<T>(method: string, params: Record<string, unknown> = {}) {
      calls.push({ method, params });
      if (method === 'getMe') return { username: 'test_bot' } as T;
      if (method === 'getWebhookInfo') return { url: hook } as T;
      if (method === 'setWebhook') hook = String(params.url);
      if (method === 'getMyCommands') return [{ command: 'start', description: 'Start' }] as T;
      return true as T;
    },
    file: async (id) => (id === 'video' ? WEBM : id === 'photo' ? JPG : Buffer.from('not a real picture file')),
  };
  let n = 0;
  let notified = 0;
  const deps = { tg, pool, uidFor: async (id: string) => `tg_${id}`, onSubmitted: async () => void notified++ };
  const send = (from: number, m: Record<string, unknown>, type = 'private') =>
    handleUpdate({ update_id: ++n, message: { message_id: n, chat: { id: from, type }, from: { id: from, language_code: 'en' }, ...m } } as TgUpdate, deps);
  const tap = (from: number, data: string) =>
    handleUpdate({ update_id: ++n, callback_query: { id: 'c', from: { id: from }, data, message: { message_id: 1, chat: { id: from, type: 'private' } } } }, deps);
  const last = () => String(calls.filter((c) => c.method === 'sendMessage').at(-1)?.params.text);
  const step = async (id: number) => (await pool.query('SELECT step FROM kyc_bot_sessions WHERE tg_id = $1', [String(id)])).rows[0]?.step;

  test('only Telegram may call the webhook', () => {
    assert.equal(isFromTelegram(webhookSecret()), true);
    for (const bad of [undefined, '', 'x', 'f'.repeat(64)]) assert.equal(isFromTelegram(bad), false);
  });

  test('the whole conversation ends in the same admin queue', async () => {
    await send(7, { text: '/start kyc' });
    assert.equal(await step(7), 'idType');
    await tap(7, 'type:national_id');
    await send(7, { text: 'united' });
    assert.match(last(), /Which one/);
    await tap(7, 'country:GB');
    await tap(7, 'country:GB'); // nationality, offered as a button
    await send(7, { text: 'John Smith' });
    await send(7, { text: 'nothing' });
    assert.equal(await step(7), 'idNumber', 'a wrong answer does not move on');
    const numberMessage = n + 1;
    await send(7, { text: 'X 998877' });
    assert.ok(calls.some((c) => c.method === 'deleteMessage' && c.params.message_id === numberMessage), 'the number leaves the chat');
    await send(7, { text: '2015-01-01' });
    assert.equal(await step(7), 'birthDate', 'under 18');
    await send(7, { text: '1988-03-04' });
    await tap(7, 'noexpiry');
    await send(7, { text: 'here' });
    await send(7, { document: { file_id: 'fake', mime_type: 'image/png' } });
    assert.equal(await step(7), 'id_front', 'a file that is not a photo is refused');
    await Promise.all([send(7, { photo: [{ file_id: 'small' }, { file_id: 'photo' }] }), send(7, { photo: [{ file_id: 'photo' }] })]); // an album
    assert.equal(await step(7), 'selfie');
    assert.ok(last().includes(selfieCode('tg_7', null)));
    await send(7, { video: { file_id: 'video', duration: 99 } });
    assert.equal(await step(7), 'selfie', 'too long');
    await send(7, { video_note: { file_id: 'video', duration: 9 } });
    await send(7, { text: 'Portugal' });
    await send(7, { text: 'Rua Augusta 10, Lisboa' });
    await send(7, { text: '+351 912 345 678' });
    await send(7, { text: 'not an email' });
    assert.equal(await step(7), 'email');
    await send(7, { text: 'john@example.org' });
    await tap(7, 'nonote');
    assert.match(last(), /John Smith/);
    assert.ok(!last().includes('998877'), 'the summary hides the number');
    await tap(7, 'send');
    const k = (await getKyc('tg_7', pool))!;
    assert.deepEqual([k.status, k.submitted_via, k.country, k.id_number, k.nationality, k.email, k.email_verified], ['submitted', 'telegram', 'GB', 'X 998877', 'GB', 'john@example.org', false]);
    assert.equal(notified, 1);
    const s = (await pool.query("SELECT step, data FROM kyc_bot_sessions WHERE tg_id = '7'")).rows[0];
    assert.deepEqual(s, { step: null, data: {} }, 'answers are not kept after sending');
    await send(7, { text: '/kyc' });
    assert.match(last(), /under review/);
  });

  test('after a partial rejection the bot asks only for that file', async () => {
    await reviewKyc('tg_7', 'rejected', 'No voice in the video', 'boss', pool, undefined, ['selfie']);
    await send(7, { text: '/kyc' });
    assert.equal(await step(7), 'selfie');
    await send(7, { video_note: { file_id: 'video', duration: 9 } });
    assert.equal(await step(7), 'confirm');
    await tap(7, 'send');
    const k = (await getKyc('tg_7', pool))!;
    assert.deepEqual([k.status, k.id_number, k.resend], ['submitted', 'X 998877', null]);
    assert.equal(await step(7), null);
    // or everything again, when the person prefers
    await reviewKyc('tg_7', 'rejected', 'Again', 'boss', pool, undefined, ['selfie']);
    await send(7, { text: '/kyc' });
    await tap(7, 'whole');
    assert.equal(await step(7), 'idType');
    await tap(7, 'same:country'); // a button of another question does nothing
    assert.equal(await step(7), 'idType');
    for (const q of ['idType', 'country', 'nationality', 'fullName', 'idNumber', 'birthDate']) await tap(7, `same:${q}`);
    await tap(7, 'noexpiry');
    await tap(7, 'same:id_front');
    await tap(7, 'same:id_back');
    assert.equal(await step(7), 'selfie', 'the video was asked for again, so it cannot be skipped');
    await tap(7, 'same:selfie');
    assert.equal(await step(7), 'selfie');
    await send(7, { video_note: { file_id: 'video', duration: 9 } });
    for (const q of ['residenceCountry', 'address', 'phone', 'email']) await tap(7, `same:${q}`);
    await tap(7, 'nonote');
    await tap(7, 'send');
    const again = (await getKyc('tg_7', pool))!;
    assert.deepEqual([again.status, again.id_number, again.full_name], ['submitted', 'X 998877', 'John Smith']);
  });

  test('groups are ignored, /cancel forgets, repeats are ignored', async () => {
    const before = calls.length;
    await send(8, { text: '/kyc' }, 'group');
    assert.equal(calls.length, before);
    await send(8, { text: '/kyc' });
    await tap(8, 'type:passport');
    await send(8, { text: '/cancel' });
    assert.deepEqual((await pool.query("SELECT step, data FROM kyc_bot_sessions WHERE tg_id = '8'")).rows[0], { step: null, data: {} });
    const u: TgUpdate = { update_id: 999_999, message: { message_id: 1, chat: { id: 8, type: 'private' }, from: { id: 8 }, text: 'hi' } };
    await handleUpdate(u, deps);
    const count = calls.length;
    await handleUpdate(u, deps);
    assert.equal(calls.length, count);
  });

  test('the result arrives in English, whatever the phone\'s language is', async () => {
    await handleUpdate({ update_id: ++n, message: { message_id: n, chat: { id: 9, type: 'private' }, from: { id: 9, language_code: 'fa' }, text: '/start' } }, deps);
    assert.match(last(), /^Welcome to Sepex/);
    await tellResult(tg, '9', 'revoked', 'The name is wrong');
    assert.match(last(), /withdrawn[\s\S]*The name is wrong/);
    await tellResult(tg, '9', 'rejected', 'The photo is blurred');
    assert.match(last(), /not accepted[\s\S]*The photo is blurred/);
  });

  test('connecting never takes the bot away from another program', async () => {
    hook = 'https://other.example/hook';
    await status(connectBot(tg), 409, /other\.example/);
    assert.equal(hook, 'https://other.example/hook');
    hook = '';
    const s = await connectBot(tg);
    assert.equal(s.connected, true);
    const set = calls.filter((c) => c.method === 'setWebhook').at(-1)!;
    assert.equal(set.params.secret_token, webhookSecret());
    const menu = calls.filter((c) => c.method === 'setMyCommands').at(-1)!.params.commands as Array<{ command: string }>;
    assert.deepEqual(menu.map((c) => c.command), ['start', 'kyc', 'support']);
  });
});
