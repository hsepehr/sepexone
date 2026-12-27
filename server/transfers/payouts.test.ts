/**
 * Optional KYC (admin can require it for one user -> sending out blocked) and fee-free project payouts.
 * Needs an EMPTY throwaway PostgreSQL database:
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:payouts
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { Address } from '@ton/core';
import pg from 'pg';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { getKyc, KycError, listKyc, reviewKyc, setRequired, submitKyc, userView } from '../kyc/kyc.ts';
import { saveDraftFile } from '../kyc/files.ts';
import { withPin } from '../security/testPin.ts';
import { requestWithdrawal, WithdrawalError } from '../payments/withdrawals.ts';
import { confirmPayout as confirmAs, listPayoutBatches, parseCsv, payoutInfo, previewPayout, setPayoutSender } from './payouts.ts';
import { ensureAccountNo, listTransfers, previewTransfer, TransferError, updateSettings, type DirectoryUser, type UserDirectory } from './transfers.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 10 });
const confirmPayout = async (uid: string, token: unknown, d: UserDirectory, secret: string, p: pg.Pool) => confirmAs(uid, token, d, secret, p, await withPin(uid, p));
const SECRET = 'p'.repeat(40);
const USDT = 1_000_000n;

const users = new Map<string, DirectoryUser>();
const dir: UserDirectory = {
  getUser: async (uid) => users.get(uid) || null,
  getUserByEmail: async (email) => [...users.values()].find((u) => u.email === email) || null,
};
const add = (uid: string, displayName: string, email?: string) => users.set(uid, { uid, displayName, email, emailVerified: true });

async function fund(uid: string, asset: string, amount: bigint) {
  await postTransaction(
    {
      idempotencyKey: `t:${crypto.randomUUID()}`,
      type: 'deposit',
      createdBy: 'test',
      legs: [
        { account: SYSTEM.deposits(asset), amount: -amount },
        { account: userAccount(uid, asset), amount },
      ],
    },
    pool,
  );
}

process.env.KYC_FILE_KEY = 'ab'.repeat(32);
process.env.KYC_LOCAL_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kyc-'));
delete process.env.KYC_BUCKET;
const DETAILS = { fullName: 'Ahmad Khan', country: 'AF', idType: 'passport', idNumber: 'P123456', birthDate: '1990-01-02', idExpiry: '2090-01-01', residenceCountry: 'AF', address: 'Street 4, Kabul', phone: '+93700000001', email: 'a@example.org', nationality: 'AF' };
/** Uploads the files a passport needs, then sends the request. */
async function sendKyc(uid: string, more: Record<string, unknown> = {}) {
  await saveDraftFile(uid, 'id_front', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(40)]), 'web', pool);
  await saveDraftFile(uid, 'selfie', Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(40)]), 'web', pool);
  return submitKyc(uid, { ...DETAILS, ...more }, 'web', pool);
}

const status = async (p: Promise<unknown>, code: number, re?: RegExp) =>
  assert.rejects(p, (err: unknown) => {
    assert.equal((err as { status?: number }).status, code, String(err));
    if (re) assert.match((err as Error).message, re);
    return true;
  });

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
  for (const [uid, name] of [
    ['proj', 'ANTS Owner'],
    ['u1', 'Ahmad'],
    ['u2', 'Bibi'],
    ['u3', 'Karim'],
  ]) add(uid, name, `${uid}@example.org`);
  await updateSettings({ enabled: true, maxPerDay: 20, assets: [{ asset: 'USDT', enabled: true, minAmount: '1', dailyCap: '100' }] }, 'admin', pool);
});
after(async () => {
  const r = await reconcile(pool);
  assert.deepEqual(r.unbalancedAssets, []);
  assert.deepEqual(r.driftedAccounts, []);
  await pool.end();
});

describe('optional KYC', () => {
  test('nobody has to verify: no record means not blocked', async () => {
    assert.deepEqual(userView(await getKyc('u1', pool)).blocked, false);
  });

  test('a user can verify whenever they like; admin verifies or rejects with a note', async () => {
    await status(submitKyc('u1', { ...DETAILS, idType: 'x' }, 'web', pool), 400, /ID type/);
    const v = await sendKyc('u1');
    assert.equal(v.status, 'submitted');
    assert.equal(v.idNumberEnd, '456');
    assert.ok((await listKyc(null, pool)).some((r) => r.uid === 'u1'));
    await status(reviewKyc('u1', 'rejected', '', 'admin', pool), 400, /Note/);
    await reviewKyc('u1', 'rejected', 'Name does not match', 'admin', pool);
    await sendKyc('u1');
    await reviewKyc('u1', 'verified', null, 'admin', pool);
    await status(submitKyc('u1', DETAILS, 'web', pool), 409);
    await status(reviewKyc('u1', 'verified', null, 'admin', pool), 409);
  });

  test('when the admin requires it, withdrawals and transfers out stop until verified; trading money stays', async () => {
    await fund('u2', 'USDT', 50n * USDT);
    await setRequired('u2', true, 'Large deposit, please verify', 'admin', pool);
    assert.equal(userView(await getKyc('u2', pool)).blocked, true);
    const dest = new Address(0, crypto.randomBytes(32)).toString();
    await status(requestWithdrawal({ uid: 'u2', asset: 'USDT', amount: '10', toAddress: dest }, pool), 403, /verification/);
    await assert.rejects(requestWithdrawal({ uid: 'u2', asset: 'USDT', amount: '10', toAddress: dest }, pool), WithdrawalError);
    await status(previewTransfer({ uid: 'u2', asset: 'USDT', amount: '5', recipient: await ensureAccountNo(pool, 'u3') }, dir, SECRET, pool), 403);
    // other users are not affected (they only hit the normal "not enabled" rule)
    await assert.rejects(
      requestWithdrawal({ uid: 'u3', asset: 'USDT', amount: '10', toAddress: dest }, pool),
      (e: unknown) => e instanceof WithdrawalError && e.status === 400,
    );
    // receiving still works
    await fund('u3', 'USDT', 10n * USDT);
    await sendKyc('u2', { fullName: 'Bibi Gul', idNumber: 'P654321' });
    assert.equal(userView(await getKyc('u2', pool)).blocked, true, 'still blocked until an admin verifies');
    await reviewKyc('u2', 'verified', null, 'admin', pool);
    assert.equal(userView(await getKyc('u2', pool)).blocked, false);
    const p = await previewTransfer({ uid: 'u2', asset: 'USDT', amount: '5', recipient: await ensureAccountNo(pool, 'u3') }, dir, SECRET, pool);
    assert.ok(p.confirmToken);
    // the admin can also lift the request without verification
    await setRequired('u3', true, 'check', 'admin', pool);
    await setRequired('u3', false, null, 'admin', pool);
    assert.equal(userView(await getKyc('u3', pool)).blocked, false);
    await status(setRequired('u3', true, '', 'admin', pool), 400, /Reason/);
    assert.ok(new KycError(1, 'x'));
  });
});

describe('project payouts', () => {
  test('CSV parsing: header, separators, notes', () => {
    const rows = parseCsv('﻿recipient,amount,note\n12345678, 1.5 ,thanks, friend\n\n# comment\nu@x.org;2\n');
    assert.deepEqual(rows, [
      { recipient: '12345678', amount: '1.5', note: 'thanks, friend' },
      { recipient: 'u@x.org', amount: '2', note: undefined },
    ]);
  });

  test('only a sender the admin allowed, only allowed assets', async () => {
    await status(previewPayout('proj', { asset: 'USDT', lines: [{ recipient: 'u1@example.org', amount: '1' }] }, dir, SECRET, pool), 403);
    assert.equal(await payoutInfo('proj', pool), null);
    const acct = await ensureAccountNo(pool, 'proj');
    await setPayoutSender({ user: acct, label: 'ANTS Project', maxPerDay: 5, caps: [{ asset: 'USDT', dailyCap: '100' }] }, 'admin', pool);
    await status(previewPayout('proj', { asset: 'GRAM', lines: [{ recipient: 'u1@example.org', amount: '1' }] }, dir, SECRET, pool), 400, /not enabled/);
    const info = await payoutInfo('proj', pool);
    assert.equal(info?.label, 'ANTS Project');
    assert.equal(info?.assets[0].code, 'USDT');
  });

  test('preview lists errors per line and gives no token until all lines are right', async () => {
    await fund('proj', 'USDT', 200n * USDT);
    const a1 = await ensureAccountNo(pool, 'u1');
    const bad = await previewPayout(
      'proj',
      { asset: 'USDT', csv: `${a1},10\nnobody@example.org,5\nu2@example.org,abc\n${await ensureAccountNo(pool, 'proj')},1` },
      dir,
      SECRET,
      pool,
    );
    assert.equal(bad.confirmToken, null);
    assert.equal(bad.errors, 3);
    assert.equal(bad.lines[0].ok, true);
    assert.match(bad.lines[1].error!, /No Sepex account/);
    assert.match(bad.lines[3].error!, /own account/);
  });

  test('a good batch goes out fee-free in one go, once; recipients see the project name', async () => {
    const a1 = await ensureAccountNo(pool, 'u1');
    const a3 = await ensureAccountNo(pool, 'u3');
    const before1 = await getBalance(userAccount('u1', 'USDT'), pool);
    const p = await previewPayout('proj', { asset: 'USDT', csv: `${a1},10,Airdrop\n${a3},2.5\nu2@example.org,7.5` }, dir, SECRET, pool);
    assert.ok(p.confirmToken);
    assert.equal(p.total, (20n * USDT).toString());
    assert.equal(p.fee, '0');
    const out = await confirmPayout('proj', p.confirmToken, dir, SECRET, pool);
    assert.equal(out.created, true);
    assert.equal(out.batch.lines, 3);
    const again = await confirmPayout('proj', p.confirmToken, dir, SECRET, pool);
    assert.equal(again.created, false, 'a batch is never sent twice');
    assert.equal(await getBalance(userAccount('proj', 'USDT'), pool), 180n * USDT);
    assert.equal((await getBalance(userAccount('u1', 'USDT'), pool)) - before1, 10n * USDT);
    const hist = await listTransfers('u1', 10, pool);
    assert.equal(hist[0].counterparty.label, 'ANTS Project');
    assert.equal(hist[0].note, 'Airdrop');
    assert.equal((await listPayoutBatches('proj', pool)).length, 1);
    // payouts do not use up the sender's normal internal-transfer limit (100 USDT/day)
    const normal = await previewTransfer({ uid: 'proj', asset: 'USDT', amount: '100', recipient: a1 }, dir, SECRET, pool);
    assert.ok(normal.confirmToken);
  });

  test('daily limits and balance are checked again at confirm', async () => {
    const a1 = await ensureAccountNo(pool, 'u1');
    await status(previewPayout('proj', { asset: 'USDT', csv: `${a1},81` }, dir, SECRET, pool), 400, /Daily payout limit/);
    const p = await previewPayout('proj', { asset: 'USDT', csv: `${a1},1\n${a1},1` }, dir, SECRET, pool);
    // lines per day: 5 -> 3 used, 2 more allowed; a second 2-line batch fails at confirm time
    const q = await previewPayout('proj', { asset: 'USDT', csv: `${a1},1\n${a1},1` }, dir, SECRET, pool);
    await confirmPayout('proj', p.confirmToken, dir, SECRET, pool);
    await status(confirmPayout('proj', q.confirmToken, dir, SECRET, pool), 400, /lines reached/);
    // a project asked to verify cannot pay out either
    await setPayoutSender({ user: 'proj', maxPerDay: 100 }, 'admin', pool);
    await setRequired('proj', true, 'verify the project owner', 'admin', pool);
    await status(previewPayout('proj', { asset: 'USDT', csv: `${a1},1` }, dir, SECRET, pool), 403);
    await setRequired('proj', false, null, 'admin', pool);
    // not enough balance -> no token
    await setPayoutSender({ user: 'proj', caps: [{ asset: 'USDT', dailyCap: '100000' }] }, 'admin', pool);
    const big = await previewPayout('proj', { asset: 'USDT', csv: `${a1},5000` }, dir, SECRET, pool);
    assert.equal(big.confirmToken, null);
    assert.deepEqual(big.problems, ['Insufficient balance']);
    // switched off
    await setPayoutSender({ user: 'proj', enabled: false }, 'admin', pool);
    await assert.rejects(previewPayout('proj', { asset: 'USDT', csv: `${a1},1` }, dir, SECRET, pool), TransferError);
  });
});
