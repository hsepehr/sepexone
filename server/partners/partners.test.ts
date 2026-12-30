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
import { listTransactions } from '../admin/transactions.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { withPin } from '../security/testPin.ts';
import { setPayoutSender } from '../transfers/payouts.ts';
import { ensureAccountNo, type DirectoryUser, type UserDirectory } from '../transfers/transfers.ts';
import {
  authenticateKey, CLAIM_DAYS, claimHeldTransfers, createPartnerProject, createPartnerTransfer, deliverWebhooks, expireHeldTransfers, getPartnerTransfer, listPartnerProjects, lookupAccount, MAX_WEBHOOK_ATTEMPTS,
  MAX_HOLDINGS_IDS, newApiKey, parseWebhookUrl, partnerHoldings, partnerInfo, rotatePartnerKey, testPartnerWebhook, updatePartnerProject, type PartnerProject,
} from './partners.ts';
import { acceptReturn, createReturn, expireReturns, getReturn, listReturnUsers, listUserReturns, pickTelegramId, rejectReturn, returnOptions, RETURNS_PER_DAY, setReturnLimit, setReturnUser } from './returns.ts';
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
    await code(createPartnerTransfer(project, body('w5', '1', '99999999', 'account'), dir, pool), 404, 'account_not_found');
    for (const recipient of [undefined, { value: no }, { type: 'account', value: '2501234567' }, { type: 'wallet', value: no }]) {
      await code(createPartnerTransfer(project, { ...body('w5'), recipient }, dir, pool), 400, 'invalid_recipient');
    }
  });

  test('refusals move nothing, and the same id can be paid later', async () => {
    const before = await bal('proj');
    await code(createPartnerTransfer(project, body('w6', '1000', '799999999'), dir, pool), 400, 'daily_amount_limit');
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

describe('Telegram users without an account', () => {
  const held = () => getBalance(userAccount('proj', 'USDT', 'locked', 'partner_claim'), pool);
  const events = async (type: string) => Number((await pool.query(`SELECT count(*) n FROM partner_webhooks WHERE payload->>'type' = $1`, [type])).rows[0].n);
  const state = async (x: string) => (await getPartnerTransfer(project, x, pool)).status;

  test('the money is held once, counts toward the limit once, and nobody has it yet', async () => {
    const before = await bal('proj');
    const used = async () => (await partnerInfo(project, pool)).assets[0].usedToday;
    const usedBefore = Number(await used());
    const done = await events('transfer.completed');
    const all = await Promise.all(Array.from({ length: 4 }, () => createPartnerTransfer(project, body('h1', '5', '710000001'), dir, pool)));
    assert.equal(all.filter((a) => a.created).length, 1);
    const t = all[0].transfer;
    assert.deepEqual([t.status, t.transferId, t.recipient.name], ['pending', null, null]);
    assert.ok(Math.abs(Date.parse(t.expiresAt!) - Date.now() - CLAIM_DAYS * 86_400_000) < 60_000);
    assert.equal(await bal('proj'), before - 5n * USDT);
    assert.equal(await held(), 5n * USDT);
    assert.equal(await events('transfer.completed'), done, 'no event before it is paid');
    await code(createPartnerTransfer(project, body('h1', '6', '710000001'), dir, pool), 409, 'external_id_conflict');
    assert.equal((await listPartnerProjects(pool))[0].transfersWaiting, 1);

    assert.deepEqual(await claimHeldTransfers('710000002', 'tg_710000002', 'Other', pool), [], 'another Telegram id gets nothing');
    const claims = await Promise.all(Array.from({ length: 5 }, () => claimHeldTransfers('710000001', 'tg_710000001', 'Zahra', pool)));
    assert.deepEqual(claims.flat(), [{ asset: 'USDT', amount: '5', from: 'Kabuli Paisa' }]);
    assert.equal(await bal('tg_710000001'), 5n * USDT);
    assert.equal(await held(), 0n);
    const paid = await getPartnerTransfer(project, 'h1', pool);
    assert.deepEqual([paid.status, paid.recipient.name, paid.expiresAt], ['completed', 'Za***a', null]);
    assert.equal(await events('transfer.completed'), done + 1);
    assert.equal(Number(await used()), usedBefore + 5, 'claiming does not count a second time');
    const row = await pool.query(`SELECT from_label, to_uid FROM internal_transfers WHERE payout_batch = $1`, [paid.transferId]);
    assert.deepEqual(row.rows, [{ from_label: 'Kabuli Paisa', to_uid: 'tg_710000001' }]);
  });

  test('after the deadline it returns to the project and can no longer be claimed', async () => {
    const before = await bal('proj');
    await createPartnerTransfer(project, body('h2', '3', '710000003'), dir, pool);
    assert.equal(await expireHeldTransfers(pool), 0, 'not before the deadline');
    await pool.query(`UPDATE partner_transfers SET expires_at = now() - interval '1 second' WHERE external_id = 'h2'`);
    const [a, b, claimed] = await Promise.all([expireHeldTransfers(pool), expireHeldTransfers(pool), claimHeldTransfers('710000003', 'tg_710000003', 'Late', pool)]);
    assert.deepEqual([a + b, claimed], [1, []]);
    assert.equal(await state('h2'), 'expired');
    assert.equal(await bal('proj'), before);
    assert.equal(await held(), 0n);
    assert.equal(await bal('tg_710000003'), 0n);
    assert.equal(await events('transfer.expired'), 1);
    const again = await createPartnerTransfer(project, body('h2', '3', '710000003'), dir, pool);
    assert.deepEqual([again.created, again.transfer.status], [false, 'expired']);
  });

  test('someone who signs up while the transfer is being held is paid at once', async () => {
    let calls = 0;
    const racing: UserDirectory = { ...dir, getUser: async (uid) => (uid === 'tg_710000004' ? (calls++ ? { uid, displayName: 'Nur' } : null) : dir.getUser(uid)) };
    const r = await createPartnerTransfer(project, body('h3', '1', '710000004'), racing, pool);
    assert.equal(r.transfer.status, 'completed');
    assert.equal(await bal('tg_710000004'), USDT);
  });

  test('turning the project off does not take back what was promised', async () => {
    await createPartnerTransfer(project, body('h4', '2', '710000005'), dir, pool);
    await updatePartnerProject({ id, enabled: false }, 'admin', pool);
    await setPayoutSender({ user: 'proj', enabled: false }, 'admin', pool);
    assert.equal((await claimHeldTransfers('710000005', 'google1', 'Bibi', pool)).length, 1);
    await setPayoutSender({ user: 'proj', enabled: true }, 'admin', pool);
    await updatePartnerProject({ id, enabled: true }, 'admin', pool);
  });
});

describe('returns: from Sepex back to the project', () => {
  const locked = (uid: string) => getBalance(userAccount(uid, 'USDT', 'locked', 'partner_return'), pool);
  let n = 0;
  const send = async (amount: string, uid = 'tg_720000001', extra: Record<string, unknown> = {}) => {
    const requestKey = `request-${++n}`;
    return createReturn({ uid, telegramId: uid.slice(3), projectId: id, asset: 'USDT', amount, requestKey, proof: await withPin(uid, pool), ...extra } as never, dir, pool);
  };

  before(async () => {
    for (const [i, uid] of ['tg_720000001', 'tg_720000002'].entries()) {
      add(uid, 'Laila');
      await postTransaction(
        { idempotencyKey: `fund:ret:${i}`, type: 'deposit', createdBy: 'test', legs: [{ account: SYSTEM.deposits('USDT'), amount: -100n * USDT }, { account: userAccount(uid, 'USDT'), amount: 100n * USDT }] },
        pool,
      );
    }
  });

  test('off until the admin sets a limit; needs a proved Telegram id', async () => {
    assert.deepEqual(await returnOptions('tg_720000001', pool), []);
    await code(send('1'), 400, 'not_available');
    await assert.rejects(setReturnLimit('nope', { asset: 'USDT', dailyLimit: '1' }, 'admin', pool), /not found/);
    await setReturnLimit(id, { asset: 'USDT', dailyLimit: '50' }, 'admin', pool);
    assert.deepEqual(await returnOptions('tg_720000001', pool), [], 'a limit alone shows it to nobody');
    await code(send('1'), 400, 'not_available');
    for (const uid of ['tg_720000001', 'tg_720000002', 'proj']) await setReturnUser(id, { account: await ensureAccountNo(pool, uid), allowed: true }, 'admin', pool);
    assert.deepEqual(await returnOptions('tg_720000001', pool), [{ id, name: 'Kabuli Paisa', assets: [{ code: 'USDT', decimals: 6, leftToday: '50000000' }] }]);
    await code(send('1', 'tg_720000001', { telegramId: null }), 400, 'telegram_required');
    for (const amount of ['0', '-1', '1.00001', 'x', '']) await code(send(amount), 400, 'invalid_amount');
    await code(send('1000', 'tg_720000001'), 400, 'daily_amount_limit');
    await code(send('1', 'proj', { telegramId: '720000009' }), 400, 'invalid_request');
    assert.equal(await bal('tg_720000001'), 100n * USDT);
  });

  test('only users an admin allowed see it or can use it', async () => {
    const no = await ensureAccountNo(pool, 'tg_700000001'); // received tokens from the project, not allowed
    assert.deepEqual(await returnOptions('tg_700000001', pool), []);
    await code(send('1', 'tg_700000001'), 400, 'not_available');
    assert.ok((await listReturnUsers(id, pool)).candidates.some((u) => u.account === no && u.name === 'Ah***d'));
    await setReturnUser(id, { account: no, allowed: true }, 'admin', pool);
    assert.equal((await returnOptions('tg_700000001', pool)).length, 1);
    let list = await listReturnUsers(id, pool);
    assert.ok(list.allowed.some((u) => u.account === no) && !list.candidates.some((u) => u.account === no));
    await setReturnUser(id, { account: no, allowed: false }, 'admin', pool);
    list = await listReturnUsers(id, pool);
    assert.ok(!list.allowed.some((u) => u.account === no) && list.candidates.some((u) => u.account === no));
    assert.deepEqual(await returnOptions('tg_700000001', pool), []);
    await code(send('1', 'tg_700000001'), 400, 'not_available');
    await assert.rejects(setReturnUser(id, { account: '99999999', allowed: true }, 'admin', pool), /No account/);
    await assert.rejects(setReturnUser(id, { account: 'tg_700000001', allowed: true }, 'admin', pool), /8-digit/);
    await assert.rejects(setReturnUser('nope', { account: no, allowed: true }, 'admin', pool), /Project not found/);
  });

  test('one request locks once; accepting pays the project once; it cannot be refunded afterwards', async () => {
    const before = await bal('proj');
    const made = await Promise.all(Array.from({ length: 5 }, () => send('10', 'tg_720000001', { requestKey: 'same-request' })));
    assert.equal(made.filter((m) => m.created).length, 1);
    const rid = made[0].transfer.id;
    assert.deepEqual([await bal('tg_720000001'), await locked('tg_720000001'), await bal('proj')], [90n * USDT, 10n * USDT, before]);
    const seen = await getReturn(project, rid, pool);
    assert.deepEqual([seen.status, seen.amount, seen.asset, seen.telegramId], ['pending', '10', 'USDT', '720000001']);
    const ev = await pool.query(`SELECT payload FROM partner_webhooks WHERE payload->>'type' = 'return.created'`);
    assert.deepEqual(ev.rows.map((r) => r.payload.data), [seen]);

    const done = await Promise.all(Array.from({ length: 5 }, () => acceptReturn(project, rid, pool)));
    assert.ok(done.every((d) => d.status === 'accepted'));
    assert.deepEqual([await bal('tg_720000001'), await locked('tg_720000001'), await bal('proj')], [90n * USDT, 0n, before + 10n * USDT]);
    await code(rejectReturn(project, rid, 'x', pool), 409, 'return_accepted');
    assert.equal((await returnOptions('tg_720000001', pool))[0].assets[0].leftToday, '40000000');
  });

  test('a refusal or no answer gives the tokens back, and it can no longer be accepted', async () => {
    const before = await bal('proj');
    const a = (await send('5')).transfer.id;
    assert.equal((await rejectReturn(project, a, 'user_not_found', pool)).reason, 'user_not_found');
    await code(acceptReturn(project, a, pool), 409, 'return_refunded');
    const b = (await send('5')).transfer.id;
    assert.equal(await expireReturns(pool), 0, 'not before the deadline');
    await pool.query(`UPDATE partner_returns SET expires_at = now() WHERE public_id = $1`, [b]);
    const [x, y] = await Promise.all([expireReturns(pool), expireReturns(pool)]);
    assert.ok(x + y >= 1);
    await code(acceptReturn(project, b, pool), 409, 'return_refunded');
    assert.deepEqual([await bal('tg_720000001'), await locked('tg_720000001'), await bal('proj')], [90n * USDT, 0n, before]);
    assert.equal((await listUserReturns('tg_720000001', 1, pool))[0].reason, 'no_answer');
    assert.equal((await returnOptions('tg_720000001', pool))[0].assets[0].leftToday, '40000000', 'refunded amounts do not use the limit');
  });

  test('the admin sees which Telegram id was asked for and why it failed', async () => {
    const { rows } = await listTransactions({ kind: 'return', project: id }, pool);
    const r = rows.find((x) => x.note === 'user_not_found')!;
    assert.deepEqual([r.address, r.status, r.amount, r.from?.accountNo], ['720000001', 'refunded', (5n * USDT).toString(), await ensureAccountNo(pool, 'tg_720000001')]);
    assert.deepEqual((await listTransactions({ kind: 'return', project: 'nope' }, pool)).rows, []);
  });

  test('several linked Telegram ids: the one the project already paid is used, never an unlinked one', async () => {
    assert.equal(await pickTelegramId('google1', [], pool), null);
    assert.equal(await pickTelegramId('google1', ['799000001'], pool), '799000001');
    assert.equal(await pickTelegramId('google1', ['799000001', '700000002'], pool), '700000002');
    assert.equal(await pickTelegramId('google1', ['799000001', '799000002'], pool), '799000001');
  });

  test('accept and refund at the same moment: only one wins', async () => {
    const r = (await send('1')).transfer.id;
    const before = (await bal('proj')) + (await bal('tg_720000001'));
    const both = await Promise.allSettled([acceptReturn(project, r, pool), rejectReturn(project, r, 'x', pool)]);
    assert.equal(both.filter((b) => b.status === 'fulfilled').length, 1);
    assert.equal((await bal('proj')) + (await bal('tg_720000001')), before + USDT);
    assert.equal(await locked('tg_720000001'), 0n);
  });

  test('limits hold under parallel requests, and another project cannot touch a return', async () => {
    const many = await Promise.allSettled(Array.from({ length: 4 }, () => send('20', 'tg_720000002')));
    const made = many.filter((m) => m.status === 'fulfilled').map((m) => (m as PromiseFulfilledResult<Awaited<ReturnType<typeof send>>>).value.transfer.id);
    assert.ok(made.length === 1 || made.length === 2, `the limit is 50, ${made.length} x 20 passed`);
    const other = { ...project, id: 'other-project', sender_uid: 'google1' };
    for (const f of [getReturn, acceptReturn]) await code(f(other, made[0], pool), 404, 'return_not_found');
    await code(rejectReturn(other, made[0], 'x', pool), 404, 'return_not_found');
    for (const r of made) await rejectReturn(project, r, 'x', pool);
    for (let i = made.length; i < RETURNS_PER_DAY; i++) await send('1', 'tg_720000002');
    await code(send('1', 'tg_720000002'), 400, 'daily_count_limit');
    await setReturnLimit(id, { asset: 'USDT', dailyLimit: '0' }, 'admin', pool);
    assert.deepEqual(await returnOptions('tg_720000001', pool), []);
    assert.deepEqual((await listPartnerProjects(pool))[0].returnLimits, []);
  });
});

test('holdings: only an allowed project, only its token, only the ids it asks for; linked ids share one account', async () => {
  const ask = (telegramIds: unknown, asset = 'USDT') => partnerHoldings(project, { asset, telegramIds }, dir, SECRET, pool);
  add('hold1', 'Holder');
  await postTransaction(
    {
      idempotencyKey: 'fund:holdings', type: 'deposit', createdBy: 'test',
      legs: [
        { account: SYSTEM.deposits('USDT'), amount: -100n * USDT },
        { account: userAccount('hold1', 'USDT'), amount: 25_500_000n },
        { account: userAccount('hold1', 'USDT', 'staked'), amount: 60n * USDT },
        { account: userAccount('hold1', 'USDT', 'locked', 'withdrawal:1'), amount: 14_500_000n },
      ],
    },
    pool,
  );
  links.set('810000001', 'hold1');
  links.set('810000002', 'hold1');
  links.set('810000009', 'proj');
  await code(ask(['810000001']), 403, 'holdings_disabled');
  assert.equal((await updatePartnerProject({ id, readHoldings: true }, 'admin', pool)).find((p) => p.id === id)?.readHoldings, true);
  await updatePartnerProject({ id, enabled: true }, 'admin', pool);

  const r = await ask(['810000001', '810000002', '810000001', '810000009', '899999999']);
  assert.deepEqual(r.holdings.map((h) => [h.telegramId, h.available, h.staked]), [['810000001', '25.5', '60'], ['810000002', '25.5', '60']], 'locked tokens, the project itself and unknown ids are left out');
  assert.equal(r.holdings[0].account, r.holdings[1].account);
  assert.ok(!JSON.stringify(r).includes('hold1'), 'the uid is not given away');

  await code(ask(['810000001'], 'TON'), 403, 'asset_not_enabled');
  for (const bad of [undefined, [], [810000001], ['x'], Array(MAX_HOLDINGS_IDS + 1).fill('810000001')]) await code(ask(bad), 400, 'invalid_request');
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
    for (const [method, path] of [['GET', 'me'], ['GET', 'accounts'], ['POST', 'transfers'], ['GET', 'transfers/x'], ['GET', 'returns/x'], ['POST', 'holdings'], ['POST', 'returns/x/accept'], ['POST', 'returns/x/reject']]) {
      const r = await fetch(`${base}/api/partner/v1/${path}`, { method, headers: { Authorization: 'Bearer spx_no' } });
      assert.equal(r.status, 401);
      assert.equal(((await r.json()) as { error: { code: string } }).error.code, 'invalid_api_key');
    }
    const ok = await fetch(`${base}/api/partner/v1/transfers/w1`, { headers: { Authorization: `Bearer ${keys.apiKey}` } });
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as { transfer: { externalId: string } }).transfer.externalId, 'w1');
    for (const path of ['partners', 'partners/return-users?id=x']) assert.equal((await fetch(`${base}/api/admin/${path}`)).status, 401);
    for (const method of ['GET', 'POST']) assert.equal((await fetch(`${base}/api/returns`, { method })).status, 401);
  } finally {
    server.close();
    const { getPool } = await import('../ledger/db.ts');
    await getPool().end();
  }
});
