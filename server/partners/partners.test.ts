/**
 * Partner API: keys, transfers that can be paid only once, and signed webhooks. Needs an EMPTY throwaway database:
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:partners
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import express from 'express';
import pg from 'pg';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { setPayoutSender } from '../transfers/payouts.ts';
import { ensureAccountNo, type DirectoryUser, type UserDirectory } from '../transfers/transfers.ts';
import {
  authenticateKey, createPartnerProject, createPartnerTransfer, deliverWebhooks, getPartnerTransfer, listPartnerProjects, lookupAccount, MAX_WEBHOOK_ATTEMPTS,
  newApiKey, parseWebhookUrl, partnerInfo, rotatePartnerKey, testPartnerWebhook, updatePartnerProject, type PartnerProject,
} from './partners.ts';
import { registerPartnerRoutes } from './routes.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 10 });
const SECRET = 's'.repeat(40);
const USDT = 1_000_000n;
const users = new Map<string, DirectoryUser>();
const links = new Map<string, string>();
const dir: UserDirectory = {
  getUser: async (uid) => users.get(uid) || null,
  getUserByEmail: async () => null,
  linkedTelegramUid: async (id) => links.get(id) || null,
};
const add = (uid: string, displayName: string, disabled = false) => users.set(uid, { uid, displayName, disabled });
const bal = (uid: string) => getBalance(userAccount(uid, 'USDT'), pool);
const code = (p: Promise<unknown>, status: number, want: string) =>
  assert.rejects(p, (e: unknown) => {
    assert.equal((e as { code?: string }).code, want, String(e));
    assert.equal((e as { status?: number }).status, status);
    return true;
  });
const body = (externalId: string, amount = '10', value = '700000001', type = 'telegram') => ({ externalId, asset: 'USDT', amount, recipient: { type, value } });

let project: PartnerProject;
let id = '';
let keys: { apiKey: string; webhookSecret: string };

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
  add('proj', 'Kabuli Paisa');
  add('tg_700000001', 'Ahmad');
  add('google1', 'Bibi');
  add('tg_700000003', 'Karim', true);
  await postTransaction(
    { idempotencyKey: 'fund:proj:1', type: 'deposit', createdBy: 'test', legs: [{ account: SYSTEM.deposits('USDT'), amount: -500n * USDT }, { account: userAccount('proj', 'USDT'), amount: 500n * USDT }] },
    pool,
  );
});
after(async () => {
  const r = await reconcile(pool);
  assert.deepEqual(r.unbalancedAssets, []);
  assert.deepEqual(r.driftedAccounts, []);
  await pool.end();
});

describe('project and keys', () => {
  test('one step creates the sender, its limit, the project (off) and the keys; one account, one project', async () => {
    const input = { name: 'Kabuli Paisa', account: await ensureAccountNo(pool, 'proj'), asset: 'USDT', dailyLimit: '200', webhookUrl: 'https://kp.example.org/hook' };
    await assert.rejects(createPartnerProject({ ...input, webhookUrl: 'http://x.com' }, 'admin', SECRET, pool), /public https/);
    await assert.rejects(createPartnerProject({ ...input, account: '99999999' }, 'admin', SECRET, pool), /No account/);
    const made = await createPartnerProject(input, 'admin', SECRET, pool);
    id = made.id;
    assert.match(id, /^kabuli-paisa-[0-9a-f]{6}$/);
    await assert.rejects(createPartnerProject(input, 'admin', SECRET, pool), /already belongs/);
    await code(authenticateKey(made.apiKey, SECRET, pool), 403, 'project_disabled');
    await updatePartnerProject({ id, enabled: true }, 'admin', pool);
    assert.equal((await authenticateKey(made.apiKey, SECRET, pool)).id, id);

    keys = await rotatePartnerKey(id, 'admin', SECRET, pool);
    assert.notEqual(keys.webhookSecret, made.webhookSecret);
    await code(authenticateKey(made.apiKey, SECRET, pool), 401, 'invalid_api_key');
    project = await authenticateKey(keys.apiKey, SECRET, pool);
    const stored = JSON.stringify((await pool.query('SELECT * FROM partner_projects')).rows);
    assert.ok(!stored.includes(keys.apiKey) && !stored.includes(keys.webhookSecret), 'secrets are not stored');
  });

  test('a made-up key is refused without a database query', async () => {
    const noDb = { query: () => assert.fail('database was used') } as unknown as pg.Pool;
    for (const k of ['', 'spx_x', newApiKey('o'.repeat(40)), keys.apiKey.replace(/.$/, (c) => (c === '0' ? '1' : '0'))]) {
      await code(authenticateKey(k, SECRET, noDb), 401, 'invalid_api_key');
    }
  });

  test('webhook addresses must be public https', () => {
    assert.equal(parseWebhookUrl(' '), null);
    assert.equal(parseWebhookUrl('https://ap.kabulipaisa.com/api/sepex'), 'https://ap.kabulipaisa.com/api/sepex');
    for (const u of ['http://a.com', 'https://localhost/x', 'https://127.0.0.1', 'https://2130706433', 'https://[::1]/', 'https://metadata.google.internal/', 'https://a.com:8443/', 'https://u:p@a.com/', 'x']) {
      assert.throws(() => parseWebhookUrl(u), /public https/, u);
    }
  });
});

describe('transfers', () => {
  test('pays once: retries, parallel retries and changed details', async () => {
    const r = await createPartnerTransfer(project, body('w1', '10.5'), dir, pool);
    assert.equal(r.created, true);
    assert.equal(r.transfer.amount, '10.5');
    assert.equal(r.transfer.recipient.name, 'Ah***d');
    const again = await createPartnerTransfer(project, body('w1', '10.50'), dir, pool);
    assert.deepEqual(again, { transfer: r.transfer, created: false });
    const many = await Promise.all(Array.from({ length: 6 }, () => createPartnerTransfer(project, body('w2', '2'), dir, pool)));
    assert.equal(many.filter((m) => m.created).length, 1);
    assert.equal(await bal('tg_700000001'), 12_500_000n);
    await code(createPartnerTransfer(project, body('w1', '11'), dir, pool), 409, 'external_id_conflict');
    await code(createPartnerTransfer(project, body('w1', '10.5', '700000009'), dir, pool), 409, 'external_id_conflict');
    assert.deepEqual(await getPartnerTransfer(project, 'w1', pool), r.transfer);
    await code(getPartnerTransfer(project, 'nope', pool), 404, 'transfer_not_found');
  });

  test('a linked Telegram id is paid to the linked account', async () => {
    links.set('700000002', 'google1');
    add('tg_700000002', 'Old', true); // linking disables the Telegram-only account
    await createPartnerTransfer(project, body('w3', '1', '700000002'), dir, pool);
    assert.equal(await bal('google1'), USDT);
    assert.equal(await bal('tg_700000002'), 0n);
  });

  test('account numbers and Telegram ids are never mixed up', async () => {
    const no = await ensureAccountNo(pool, 'google1');
    await createPartnerTransfer(project, body('w4', '1', no, 'account'), dir, pool);
    assert.equal(await bal('google1'), 2n * USDT);
    await code(createPartnerTransfer(project, body('w5', '1', no, 'telegram'), dir, pool), 404, 'account_not_found');
    for (const recipient of [undefined, { value: no }, { type: 'account', value: '2501234567' }, { type: 'wallet', value: no }]) {
      await code(createPartnerTransfer(project, { ...body('w5'), recipient }, dir, pool), 400, 'invalid_recipient');
    }
  });

  test('refusals move nothing, and the same id can be paid later', async () => {
    const before = await bal('proj');
    await code(createPartnerTransfer(project, body('w6', '1', '799999999'), dir, pool), 404, 'account_not_found');
    await code(createPartnerTransfer(project, body('w6', '1', '700000003'), dir, pool), 400, 'account_disabled');
    await code(createPartnerTransfer(project, body('w6', '190'), dir, pool), 400, 'daily_amount_limit');
    await code(createPartnerTransfer(project, { ...body('w6'), asset: 'PAISA' }, dir, pool), 400, 'asset_not_allowed');
    await code(createPartnerTransfer(project, { ...body('w6'), asset: 'NOPE' }, dir, pool), 400, 'unknown_asset');
    for (const amount of ['0', '-1', '1e3', '0.0000001', 5]) await code(createPartnerTransfer(project, { ...body('w6'), amount }, dir, pool), 400, 'invalid_amount');
    await code(createPartnerTransfer(project, body('bad id'), dir, pool), 400, 'invalid_external_id');
    await setPayoutSender({ user: 'proj', caps: [{ asset: 'USDT', dailyCap: '100000' }] }, 'admin', pool);
    await code(createPartnerTransfer(project, body('w6', '5000'), dir, pool), 400, 'insufficient_balance');
    await setPayoutSender({ user: 'proj', enabled: false }, 'admin', pool);
    await code(createPartnerTransfer(project, body('w6'), dir, pool), 403, 'sender_disabled');
    await setPayoutSender({ user: 'proj', enabled: true }, 'admin', pool);
    assert.equal(await bal('proj'), before);
    assert.equal((await createPartnerTransfer(project, body('w6', '1'), dir, pool)).created, true);
  });

  test('lookup and project info', async () => {
    assert.deepEqual(await lookupAccount({ type: 'telegram', value: '700000001' }, dir, pool), { exists: true, name: 'Ah***d' });
    assert.deepEqual(await lookupAccount({ type: 'telegram', value: '799999999' }, dir, pool), { exists: false, name: null });
    const me = await partnerInfo(project, pool);
    assert.deepEqual(me.assets, [{ asset: 'USDT', balance: '484.5', dailyLimit: '100000', usedToday: '15.5' }]);
  });
});

describe('webhooks', () => {
  const sent: { url: string; body: string; headers: Record<string, string> }[] = [];
  let answer = 500;
  const send = (async (u: string, init: RequestInit) => {
    sent.push({ url: u, body: String(init.body), headers: init.headers as Record<string, string> });
    return new Response('x', { status: answer });
  }) as unknown as typeof fetch;

  test('one event per paid transfer; a failure is kept and sent again, correctly signed', async () => {
    const paid = Number((await pool.query('SELECT count(*) n FROM partner_transfers')).rows[0].n);
    assert.deepEqual(await deliverWebhooks(pool, SECRET, send), { delivered: 0, failed: paid });
    assert.equal((await deliverWebhooks(pool, SECRET, send)).failed, 0, 'waits before trying again');
    await pool.query('UPDATE partner_webhooks SET next_at = now()');
    answer = 200;
    sent.length = 0;
    const both = await Promise.all([deliverWebhooks(pool, SECRET, send), deliverWebhooks(pool, SECRET, send)]);
    assert.equal(both[0].delivered + both[1].delivered, paid);
    assert.equal(sent.length, paid, 'two callers do not send the same event');
    const { t, v1 } = Object.fromEntries(sent[0].headers['Sepex-Signature'].split(',').map((p) => p.split('=')));
    assert.equal(v1, crypto.createHmac('sha256', keys.webhookSecret).update(`${t}.${sent[0].body}`).digest('hex'));
    const ev = JSON.parse(sent[0].body);
    assert.equal(ev.type, 'transfer.completed');
    assert.deepEqual(ev.data, await getPartnerTransfer(project, ev.data.externalId, pool));
  });

  test('gives up after the last attempt; the admin test sends it again', async () => {
    answer = 302; // redirects are not followed
    await createPartnerTransfer(project, body('w7', '1'), dir, pool);
    await pool.query(`UPDATE partner_webhooks SET attempts = $1 WHERE state = 'pending'`, [MAX_WEBHOOK_ATTEMPTS - 1]);
    await deliverWebhooks(pool, SECRET, send);
    let [p] = await listPartnerProjects(pool);
    assert.deepEqual([p.webhooksFailed, p.webhookError], [1, 'HTTP 302']);
    answer = 200;
    assert.deepEqual(await testPartnerWebhook(id, SECRET, pool, send), { delivered: true, error: null });
    [p] = await listPartnerProjects(pool);
    assert.deepEqual([p.webhooksFailed, p.webhooksWaiting], [0, 0]);
  });
});

test('HTTP: no or wrong key is 401 in the documented shape, admin routes need sign-in', async () => {
  process.env.DATABASE_URL ||= url;
  process.env.INTERNAL_TRANSFER_SECRET = SECRET;
  const app = express();
  app.use(express.json());
  registerPartnerRoutes(app, { getAdminFirestoreDb: () => assert.fail('no Firebase in tests'), fetchJsonWithTimeout: async () => ({}) } as never);
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const [method, path] of [['GET', 'me'], ['GET', 'accounts'], ['POST', 'transfers'], ['GET', 'transfers/x']]) {
      const r = await fetch(`${base}/api/partner/v1/${path}`, { method, headers: { Authorization: 'Bearer spx_no' } });
      assert.equal(r.status, 401);
      assert.equal(((await r.json()) as { error: { code: string } }).error.code, 'invalid_api_key');
    }
    const ok = await fetch(`${base}/api/partner/v1/transfers/w1`, { headers: { Authorization: `Bearer ${keys.apiKey}` } });
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { transfer: { externalId: string } }).transfer.externalId, 'w1');
    assert.equal((await fetch(`${base}/api/admin/partners`)).status, 401);
  } finally {
    server.close();
    const { getPool } = await import('../ledger/db.ts');
    await getPool().end();
  }
});
