/**
 * The second step before money leaves (authenticator codes, Telegram confirmation) and the admin's switch per account.
 * Needs an EMPTY throwaway PostgreSQL database:
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:security
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { Address } from '@ton/core';
import pg from 'pg';
import { postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { setWithdrawalUsd } from '../payments/withdrawalRules.ts';
import { adminDecide, linkWallet, promoteDelayed, requestWithdrawal } from '../payments/withdrawals.ts';
import * as p2p from '../p2p/p2p.ts';
import type { SecureRouteDeps } from '../secureRoutes.ts';
import type { Tg } from '../telegram/api.ts';
import { confirmTransfer, previewTransfer, updateSettings, type UserDirectory } from '../transfers/transfers.ts';
import { loadControls, moveControls, SecurityError, setBlocked } from './controls.ts';
import { confirmationStatus, guardByCode, readProof, saveSendLimit, TelegramNeeded, type Proof } from './guard.ts';
import { askInTelegram, assertFreshLogin, canConfirm, handleConfirmTap, resetForgottenPin } from './routes.ts';
import { changePin, checkPin, createPin, removePin } from './pin.ts';
import { withPin } from './testPin.ts';
import { base32, checkCode, disableTotp, enableTotp, matchStep, renewBackupCodes, resetTotp, startTotp, stepNow, totpAt } from './totp.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
process.env.KYC_FILE_KEY = 'ab'.repeat(32);
process.env.TELEGRAM_BOT_TOKEN = '1:test';
process.env.APP_URL = 'https://sepex.test';
const pool = new pg.Pool({ connectionString: url, max: 20 });
const USDT = 1_000_000n;
const SECRET = 's'.repeat(40);
const dir: UserDirectory = {
  getUser: async (uid) => ({ uid, displayName: `Name ${uid}`, email: `${uid}@example.org`, emailVerified: true }),
  getUserByEmail: async (email) => ({ uid: email.split('@')[0], email, emailVerified: true }),
};

const fails = (p: Promise<unknown>, status: number, need?: string) =>
  assert.rejects(p, (e: unknown) => {
    const x = e as SecurityError;
    assert.equal(x.status, status, String(e));
    if (need) assert.equal(x.info?.need, need);
    return true;
  });
const failure = async (p: Promise<unknown>) => p.then(() => assert.fail('should fail'), (e: unknown) => e as SecurityError);

async function fund(uid: string, amount = 1000n * USDT) {
  await postTransaction(
    {
      idempotencyKey: `fund:${crypto.randomUUID()}`,
      type: 'deposit',
      createdBy: 'test',
      legs: [{ account: SYSTEM.deposits('USDT'), amount: -amount }, { account: userAccount(uid, 'USDT'), amount }],
    },
    pool,
  );
}
async function wallet(uid: string) {
  const a = new Address(0, crypto.randomBytes(32));
  await pool.query(`INSERT INTO wallet_links (uid, chain, address, verified_at) VALUES ($1, 'TON', $2, now() - interval '3 days')`, [uid, a.toRawString()]);
  return a.toString();
}
/** These helpers bring the right PIN too, unless `proof` says `pin: undefined`. */
const withdraw = (uid: string, amount: string, toAddress: string, proof?: Proof) => withPin(uid, pool, proof).then((p) => requestWithdrawal({ uid, asset: 'USDT', amount, toAddress, proof: p }, pool));
async function transfer(uid: string, amount: string, proof?: Proof, to = 'friend') {
  const p = await previewTransfer({ uid, asset: 'USDT', amount, recipientType: 'email', recipient: `${to}@example.org` }, dir, SECRET, pool);
  return { token: p.confirmToken, done: withPin(uid, pool, proof).then((x) => confirmTransfer(uid, p.confirmToken, dir, SECRET, pool, x)) };
}
const send = async (uid: string, amount: string, proof?: Proof) => (await transfer(uid, amount, proof)).done;

const secrets = new Map<string, Buffer>();
/** Turns an authenticator on. `old`: long enough ago to count for large sends. */
async function authenticator(uid: string, old = true): Promise<string[]> {
  const { secret } = await startTotp(uid, uid, pool);
  secrets.set(uid, fromBase32(secret));
  const codes = await enableTotp(uid, totpAt(secrets.get(uid)!, stepNow()), pool);
  await pool.query(`UPDATE user_totp SET last_step = 0, enabled_at = now() - make_interval(hours => $2) WHERE uid = $1`, [uid, old ? 25 : 1]);
  return codes;
}
function fromBase32(s: string): Buffer {
  const bits = [...s].map((ch) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(ch).toString(2).padStart(5, '0')).join('');
  return Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
}
/** A fresh proof with the current code; earlier use is forgotten so tests need not wait 30 seconds. */
async function code(uid: string): Promise<Proof> {
  await pool.query('UPDATE user_totp SET last_step = 0 WHERE uid = $1', [uid]);
  return typed(uid, totpAt(secrets.get(uid)!, stepNow()));
}
/** Only the code, so that the helpers above add the PIN. */
const typed = async (uid: string, sfCode: string): Promise<Proof> => ({ code: (await readProof(uid, { sfCode }, pool)).code });

/* ---------------- a Telegram and a Firestore for tests ---------------- */
const links = new Map<string, { uid: string; at: number }>();
const DAY = 86_400_000;
const deps = {
  getAdminFirestoreDb: () => ({
    collection: () => ({
      where: (_f: string, _o: string, uid: string) => ({
        get: async () => ({
          docs: [...links].filter(([, l]) => l.uid === uid).map(([id, l]) => ({ id, get: () => ({ toMillis: () => l.at }) })),
        }),
      }),
    }),
  }),
} as unknown as SecureRouteDeps;
let calls: Array<{ method: string; params: Record<string, unknown> }> = [];
let refuse = false;
const tg: Tg = {
  async call<T>(method: string, params: Record<string, unknown> = {}) {
    calls.push({ method, params });
    if (method === 'getMe') return { username: 'sepex_bot' } as T;
    if (method === 'getWebhookInfo') return { url: 'https://sepex.test/api/telegram/webhook' } as T;
    if (method === 'sendMessage' && refuse) throw new Error('bot was blocked by the user');
    return {} as T;
  },
  file: async () => Buffer.alloc(0),
};
const tap = (id: string, from: number, yes = true) =>
  handleConfirmTap(
    { update_id: 1, callback_query: { id: 'c', from: { id: from }, data: `sf:${yes ? 'y' : 'n'}:${id}`, message: { message_id: 5, chat: { id: from, type: 'private' } } } },
    tg,
    pool,
  );

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
  await pool.query(`UPDATE assets SET withdrawals_enabled = true, auto_approve_max = $1, hot_daily_cap = $2, daily_withdrawal_cap = $2 WHERE code = 'USDT'`, [String(1000n * USDT), String(100_000n * USDT)]);
  await pool.query('UPDATE hot_wallet_settings SET first_needs_admin = false, kyc_above_usd = NULL');
  await updateSettings({ enabled: true, maxPerDay: 1000, assets: [{ asset: 'USDT', enabled: true, minAmount: '1', dailyCap: '100000' }] }, 'admin', pool);
  setWithdrawalUsd(async () => 1);
});
beforeEach(() => {
  calls = [];
  refuse = false;
});
after(async () => {
  setWithdrawalUsd(null);
  const r = await reconcile(pool);
  assert.deepEqual(r.unbalancedAssets, []);
  assert.deepEqual(r.driftedAccounts, []);
  await pool.end();
});

describe('authenticator codes', () => {
  test('match RFC 6238 and RFC 4648', () => {
    const s = Buffer.from('12345678901234567890');
    for (const [t, want] of [[59, '94287082'], [1111111109, '07081804'], [1234567890, '89005924'], [20000000000, '65353130']] as const) {
      assert.equal(totpAt(s, stepNow(t * 1000), 8), want);
    }
    assert.equal(base32(s), 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    assert.equal(matchStep(s, totpAt(s, 99), 0, 100), 99);
    assert.equal(matchStep(s, totpAt(s, 98), 0, 100), null, 'older than one step');
    assert.equal(matchStep(s, totpAt(s, 100), 100, 100), null, 'used before');
  });

  test('turn on only with a code of the new secret, which is not readable in the database', async () => {
    const { secret, uri } = await startTotp('a1', 'a1@example.org', pool);
    assert.match(uri, new RegExp(`^otpauth://totp/Sepex%3Aa1%40example.org\\?secret=${secret}&issuer=Sepex`));
    const raw = fromBase32(secret);
    const stored = (await pool.query<{ secret: Buffer }>(`SELECT secret FROM user_totp WHERE uid = 'a1'`)).rows[0].secret;
    assert.equal(stored.includes(raw), false);
    assert.equal(await checkCode('a1', '123456', pool), null, 'not on yet, so it asks for nothing');
    const right = totpAt(raw, stepNow());
    await fails(enableTotp('a1', right === '000000' ? '000001' : '000000', pool), 428, 'code');
    const codes = await enableTotp('a1', right.replace(/\d/g, (d) => '۰۱۲۳۴۵۶۷۸۹'[Number(d)]), pool);
    assert.equal(codes.length, 10);
    assert.match(codes[0], /^[A-Z2-7]{5}-[A-Z2-7]{5}$/);
    await fails(startTotp('a1', 'x', pool), 409);
    await fails(checkCode('a1', right, pool), 428, 'code');
    await pool.query(`UPDATE user_totp SET uid = 'a2' WHERE uid = 'a1' AND NOT EXISTS (SELECT 1 FROM user_backup_codes WHERE uid = 'a1')`);
    await pool.query(`INSERT INTO user_totp (uid, secret, enabled_at) SELECT 'thief', secret, now() FROM user_totp WHERE uid = 'a1'`);
    await assert.rejects(checkCode('thief', right, pool), 'a secret copied to another account does not open');
  });

  test('five wrong codes close it, also when sent together, and each round is longer', async () => {
    await authenticator('guess');
    const good = totpAt(secrets.get('guess')!, stepNow());
    const wrong = good === '111111' ? '222222' : '111111';
    const out = await Promise.all(Array.from({ length: 12 }, () => failure(checkCode('guess', wrong, pool))));
    assert.equal(out.filter((e) => e.status === 428).length, 4);
    assert.equal(out.filter((e) => e.info?.need === 'locked').length, 8);
    await fails(checkCode('guess', good, pool), 429, 'locked');
    await pool.query(`UPDATE user_totp SET locked_until = now() - interval '1 second' WHERE uid = 'guess'`);
    for (let i = 0; i < 4; i++) await fails(checkCode('guess', wrong, pool), 428);
    const e = await failure(checkCode('guess', wrong, pool));
    const minutes = (new Date(e.info!.until as Date).getTime() - Date.now()) / 60_000;
    assert.ok(minutes > 29 && minutes < 31, String(minutes));
    await pool.query(`UPDATE user_totp SET locked_until = NULL WHERE uid = 'guess'`);
    assert.ok(await checkCode('guess', good, pool));
    assert.equal((await pool.query(`SELECT failures FROM user_totp WHERE uid = 'guess'`)).rows[0].failures, 0);
  });

  test('backup codes work once, new ones replace the old, and turning off needs a code', async () => {
    const codes = await authenticator('lost');
    await fund('lost');
    const to = await wallet('lost');
    await withdraw('lost', '5', to, await typed('lost', codes[0].toLowerCase()));
    await fails(readProof('lost', { sfCode: codes[0] }, pool), 428, 'code');
    const fresh = await renewBackupCodes('lost', codes[1], pool);
    await fails(readProof('lost', { sfCode: codes[2] }, pool), 428, 'code');
    await fails(disableTotp('lost', 'AAAAA-AAAAA', pool), 428, 'code');
    await disableTotp('lost', fresh[0], pool);
    assert.equal((await withdraw('lost', '5', to)).status, 'approved');
  });
});

describe('the PIN', () => {
  const PIN = '482915';
  const noOne = async () => {};
  const enter = (uid: string, pin = PIN) => readProof(uid, { sfPin: pin }, pool);
  const forget = (uid: string, body: Record<string, unknown> = {}) => resetForgottenPin(uid, { pin: '739164', ...body }, deps, tg, pool);

  test('nothing is sent without one; it must not be easy, and is not readable in the database', async () => {
    await fund('p1');
    const to = await wallet('p1');
    const bare = (proof: Proof = {}) => requestWithdrawal({ uid: 'p1', asset: 'USDT', amount: '5', toAddress: to, proof }, pool);
    await fails(bare(), 428, 'pin_setup');
    await fails(bare(await enter('p1')), 428, 'pin_setup');
    for (const easy of ['000000', '123456', '654321', '567890']) await fails(createPin('p1', easy, noOne, pool), 400, 'pin_easy');
    for (const bad of ['12345', '1234567', 'abcdef', '', null]) await fails(createPin('p1', bad, noOne, pool), 400);
    await createPin('p1', '۴۸۲۹۱۵', noOne, pool);
    await fails(createPin('p1', '739164', noOne, pool), 409);
    await fails(bare(), 428, 'pin');
    assert.equal((await bare(await enter('p1'))).status, 'approved');
    await createPin('p1b', PIN, noOne, pool);
    const rows = (await pool.query<{ hash: Buffer }>(`SELECT hash FROM user_pins WHERE uid IN ('p1', 'p1b')`)).rows;
    assert.equal(rows[0].hash.equals(rows[1].hash), false, 'the same PIN looks different per account');
    await pool.query(`UPDATE user_pins SET (salt, hash) = (SELECT salt, hash FROM user_pins WHERE uid = 'p1') WHERE uid = 'p1b'`);
    await fails(checkPin('p1b', PIN, pool), 428, 'pin'); // a hash copied to another account does not work there
  });

  test('five wrong PINs close it, also when sent together', async () => {
    await createPin('p2', PIN, noOne, pool);
    const out = await Promise.all(Array.from({ length: 9 }, () => failure(enter('p2', '111112'))));
    assert.deepEqual(out.filter((e) => e.status === 428).map((e) => e.info?.left).sort(), [1, 2, 3, 4]);
    assert.equal(out.filter((e) => e.info?.need === 'pin_locked').length, 5);
    await fails(enter('p2'), 429, 'pin_locked');
    await pool.query(`UPDATE user_pins SET locked_until = now() - interval '1 second' WHERE uid = 'p2'`);
    assert.ok((await enter('p2')).pin);
  });

  test('a PIN changed in the meantime no longer confirms', async () => {
    await fund('p3');
    await createPin('p3', PIN, noOne, pool);
    const old = await enter('p3');
    await fails(changePin('p3', '111112', '739164', pool), 428, 'pin');
    await changePin('p3', PIN, '739164', pool);
    await fails(send('p3', '1', old), 428, 'pin');
    await send('p3', '1', await enter('p3', '739164'));
  });

  test('a code stands in for a forgotten PIN only where the PIN alone would do', async () => {
    await fund('p4');
    const to = await wallet('p4');
    await authenticator('p4');
    const only = async () => ({ ...(await code('p4')), pin: undefined });
    const ask = await failure(send('p4', '1', { pin: undefined }));
    assert.equal(ask.info?.codeInstead, true);
    await send('p4', '1', await only());
    await fails(withdraw('p4', '5', to, await only()), 428, 'pin'); // first of the day: both
    await withdraw('p4', '5', to, await code('p4'));
    await withdraw('p4', '5', to, await only());
    await fails(send('p4', '150', await only()), 428, 'pin');
    await pool.query(`UPDATE user_pins SET locked_until = now() + interval '10 minutes' WHERE uid = 'p4'`);
    await send('p4', '1', await only());
    await fails(send('p4', '150', await only()), 429, 'pin_locked');
    await pool.query(`UPDATE user_totp SET enabled_at = now() - interval '1 hour' WHERE uid = 'p4'`);
    await fails(send('p4', '1', await only()), 429, 'pin_locked'); // an authenticator added today does not count
  });

  test('with an authenticator on, the first PIN needs its code', async () => {
    await authenticator('p5');
    await fails(createPin('p5', PIN, (c) => guardByCode(c, 'p5'), pool), 428, 'code');
    assert.equal(await checkPin('p5', PIN, pool), null, 'nothing was saved');
    const proof = await code('p5');
    await createPin('p5', PIN, (c) => guardByCode(c, 'p5', proof), pool);
  });

  test('forgotten: Telegram or an older authenticator proves the owner, and sends stay closed for a day', async () => {
    const now = Date.now();
    assertFreshLogin(now / 1000 - 60, now);
    assert.throws(() => assertFreshLogin(now / 1000 - 3600, now), (e: SecurityError) => e.info?.need === 'login');

    await fund('tg_810');
    await createPin('tg_810', PIN, noOne, pool);
    const queued = await withdraw('tg_810', '5', await wallet('tg_810'));
    const id = String((await failure(forget('tg_810'))).info?.confirmation);
    await fails(forget('tg_810', { sfConfirmation: id }), 428, 'telegram');
    await tap(id, 810);
    await forget('tg_810', { sfConfirmation: id });
    assert.ok((await enter('tg_810', '739164')).pin);
    await fails(send('tg_810', '1', await enter('tg_810', '739164')), 403, 'hold');
    assert.equal((await pool.query('SELECT status FROM withdrawals WHERE id = $1', [queued.id])).rows[0].status, 'review');

    await createPin('p6', PIN, noOne, pool);
    await fails(forget('p6'), 403, 'pin_owner');
    await authenticator('p6', false);
    await code('p6');
    await fails(forget('p6', { sfCode: totpAt(secrets.get('p6')!, stepNow()) }), 403, 'pin_owner');
    await pool.query(`UPDATE user_totp SET enabled_at = now() - interval '25 hours' WHERE uid = 'p6'`);
    await fails(forget('p6'), 428, 'code');
    await forget('p6', { sfCode: totpAt(secrets.get('p6')!, stepNow()) });
    assert.ok((await loadControls(pool, 'p6')).holdUntil);
  });

  test('an admin can remove it; sends stay closed for a day', async () => {
    await fund('p7');
    await createPin('p7', PIN, noOne, pool);
    await fails(removePin('p7', '', 'admin1', pool), 400);
    await removePin('p7', 'Checked by video', 'admin1', pool);
    await fails(send('p7', '1'), 403, 'hold');
    await fails(removePin('p7', 'again', 'admin1', pool), 409);
  });
});

describe('sends with an authenticator', () => {
  test('the first withdrawal of a day needs a code, the next small ones only the PIN', async () => {
    await authenticator('w1');
    await fund('w1');
    const to = await wallet('w1');
    await fails(withdraw('w1', '5', to), 428, 'code');
    await send('w1', '1'); // a transfer does not count as the first withdrawal
    await fails(withdraw('w1', '5', to), 428, 'code');
    await withdraw('w1', '5', to, await code('w1'));
    await withdraw('w1', '5', to);
    await fails(withdraw('w1', '5', new Address(0, crypto.randomBytes(32)).toString()), 428, 'code');
    const newLink = new Address(0, crypto.randomBytes(32)).toString();
    await pool.query(`INSERT INTO wallet_links (uid, chain, address, verified_at) VALUES ('w1', 'TON', $1, now() - interval '2 hours')`, [Address.parse(newLink).toRawString()]);
    await fails(withdraw('w1', '5', newLink), 428, 'code');
    await fails(withdraw('w1', '95', to), 428, 'code');
    await pool.query(`UPDATE user_security SET withdrawal_code_at = now() - interval '25 hours' WHERE uid = 'w1'`);
    await fails(withdraw('w1', '5', to), 428, 'code');
  });

  test('a code of an authenticator that was replaced does not open the day', async () => {
    const codes = await authenticator('w3');
    await fund('w3');
    const to = await wallet('w3');
    await withdraw('w3', '5', to, await code('w3'));
    await disableTotp('w3', codes[0], pool);
    await pool.query(`UPDATE user_security SET withdrawal_code_at = now() - interval '2 hours' WHERE uid = 'w3'`);
    await authenticator('w3', false);
    await fails(withdraw('w3', '5', to), 428, 'code');
  });

  test('one code pays one large withdrawal', async () => {
    await authenticator('w2');
    await fund('w2');
    const to = await wallet('w2');
    const proof = await code('w2');
    const out = await Promise.allSettled([withdraw('w2', '150', to, proof), withdraw('w2', '150', to, proof), withdraw('w2', '150', to, proof)]);
    assert.equal(out.filter((r) => r.status === 'fulfilled').length, 1);
    await fails(withdraw('w2', '999999', to, await code('w2')), 400);
    const kept = await typed('w2', totpAt(secrets.get('w2')!, stepNow()));
    assert.equal((await withdraw('w2', '500', to, kept)).status, 'approved', 'a withdrawal that failed did not use the code up');
  });

  test('a large transfer needs a code, a small one only the PIN', async () => {
    await authenticator('t1');
    await fund('t1');
    await send('t1', '60');
    await fails(send('t1', '41'), 428, 'code');
    await send('t1', '500', await code('t1'));
    await send('t1', '1');
  });

  test('small sends at the same time cannot slip over the limit together', async () => {
    await fund('par');
    const to = await wallet('par');
    const out = await Promise.allSettled([send('par', '40'), send('par', '40'), withdraw('par', '40', to), withdraw('par', '40', to)]);
    assert.equal(out.filter((r) => r.status === 'fulfilled').length, 2);
  });

  test('a transfer that went through is not asked about again', async () => {
    await authenticator('again');
    await fund('again');
    const { token, done } = await transfer('again', '200', await code('again'));
    const first = await done;
    const second = await confirmTransfer('again', token, dir, SECRET, pool);
    assert.deepEqual([second.created, second.transfer.public_id], [false, first.transfer.public_id]);
  });

  test('a new wallet needs a code; without an authenticator it only waits', async () => {
    const a = () => new Address(0, crypto.randomBytes(32)).toRawString();
    assert.equal(await linkWallet('plain', 'TON', a(), null, {}, pool), true);
    await authenticator('wl');
    const addr = a();
    await fails(linkWallet('wl', 'TON', addr, null, {}, pool), 428, 'code');
    assert.equal((await pool.query('SELECT 1 FROM wallet_links WHERE address = $1', [addr])).rowCount, 0);
    assert.equal(await linkWallet('wl', 'TON', addr, null, await code('wl'), pool), true);
    assert.equal(await linkWallet('wl', 'TON', addr, null, {}, pool), false, 'linked already: nothing to confirm');
  });

  test('an unknown price counts as large; the admin can change or stop the limit', async () => {
    await fund('np');
    setWithdrawalUsd(async () => null);
    await assert.rejects(send('np', '2'), TelegramNeeded);
    setWithdrawalUsd(async () => 1);
    await saveSendLimit(0, 'admin', pool);
    await assert.rejects(send('np', '2'), TelegramNeeded);
    await saveSendLimit(null, 'admin', pool);
    await send('np', '900');
    await fails(saveSendLimit(-1, 'admin', pool), 400);
    assert.equal(await saveSendLimit(100, 'admin', pool), 100);
  });
});

describe('sends without an authenticator', () => {
  const needed = async (p: Promise<unknown>) => {
    const e = await failure(p);
    assert.ok(e instanceof TelegramNeeded, String(e));
    return e;
  };
  const ask = async (uid: string, p: Promise<unknown>) => askInTelegram(uid, await needed(p), deps, tg, pool);

  test('nobody to ask: turn on an authenticator', async () => {
    await fund('none');
    const e = await ask('none', send('none', '150'));
    assert.deepEqual([e.status, e.info], [403, { need: 'setup', limitUsd: 100 }]);
    await send('none', '99');
  });

  test('a tap in the own Telegram confirms exactly that withdrawal, once', async () => {
    links.set('701', { uid: 'g1', at: Date.now() - 3 * DAY });
    links.set('702', { uid: 'g1', at: Date.now() - DAY / 2 });
    await fund('g1');
    const [to, other] = [await wallet('g1'), await wallet('g1')];
    const e = await ask('g1', withdraw('g1', '150', to));
    assert.deepEqual([e.status, e.info?.need, e.info?.bot], [428, 'telegram', 'sepex_bot']);
    const id = String(e.info?.confirmation);
    const sent = calls.filter((c) => c.method === 'sendMessage');
    assert.deepEqual(sent.map((c) => c.params.chat_id), ['701'], 'a Telegram linked today may not confirm');
    assert.ok(String(sent[0].params.text).includes(Address.parse(to).toString({ bounceable: false, urlSafe: true })), 'shows the whole address');
    assert.match(String(sent[0].params.text), /150 USDT/);
    const proof = { confirmation: id };
    await needed(withdraw('g1', '150', to, proof)); // not answered yet
    await tap(id, 702);
    await tap(id, 999);
    assert.equal(await confirmationStatus('g1', id, pool), 'pending', 'only the asked Telegram may answer');
    await tap(id, 701);
    assert.equal(await confirmationStatus('g1', id, pool), 'approved');
    await fails(confirmationStatus('someone', id, pool), 404);
    await needed(withdraw('g1', '151', to, proof));
    await needed(withdraw('g1', '150', other, proof));
    await needed(send('g1', '150', proof));
    const out = await Promise.allSettled([withdraw('g1', '150', to, proof), withdraw('g1', '150', to, proof)]);
    assert.equal(out.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(await confirmationStatus('g1', id, pool), 'used');
  });

  test('the total of a day counts, and a confirmed send starts it again', async () => {
    links.set('750', { uid: 'day', at: Date.now() - 3 * DAY });
    await fund('day');
    await send('day', '60');
    const t = await transfer('day', '41');
    const q = await ask('day', t.done);
    await tap(String(q.info!.confirmation), 750);
    await confirmTransfer('day', t.token, dir, SECRET, pool, await withPin('day', pool, { confirmation: String(q.info!.confirmation) }));
    await send('day', '90');
    await needed(send('day', '11'));
  });

  test('refused, late or unreachable: nothing is sent', async () => {
    await fund('tg_801');
    const { done } = await transfer('tg_801', '150');
    const e = await ask('tg_801', done);
    const id = String(e.info?.confirmation);
    await tap(id, 801, false);
    await tap(id, 801, true);
    assert.equal(await confirmationStatus('tg_801', id, pool), 'rejected');
    assert.match(String(calls.filter((c) => c.method === 'editMessageText')[0].params.text), /Stopped/);
    const late = String((await ask('tg_801', send('tg_801', '150'))).info?.confirmation);
    await pool.query(`UPDATE send_confirmations SET expires_at = now() - interval '1 second' WHERE id = $1`, [late]);
    await tap(late, 801);
    assert.equal(await confirmationStatus('tg_801', late, pool), 'expired');
    refuse = true;
    assert.deepEqual((await ask('tg_801', send('tg_801', '150'))).info, { need: 'open_bot', bot: 'sepex_bot' });
  });

  test('someone who got in cannot add their own Telegram or authenticator and take a large amount the same day', async () => {
    await fund('hacked');
    links.set('666', { uid: 'hacked', at: Date.now() });
    assert.equal((await ask('hacked', send('hacked', '150'))).info?.need, 'wait');
    await authenticator('hacked', false);
    const e = await ask('hacked', send('hacked', '150', await code('hacked')));
    assert.equal(e.info?.need, 'wait');
    assert.equal(calls.some((c) => c.method === 'sendMessage'), false);
  });

  test('a new authenticator with an older Telegram: Telegram for the amount, then the code', async () => {
    await fund('tg_901');
    const to = await wallet('tg_901');
    await authenticator('tg_901', false);
    const id = String((await ask('tg_901', withdraw('tg_901', '150', to))).info?.confirmation);
    await tap(id, 901);
    await fails(withdraw('tg_901', '150', to, { confirmation: id }), 428, 'code');
    assert.equal((await withdraw('tg_901', '150', to, { ...(await code('tg_901')), confirmation: id })).status, 'approved');
  });

  test('other buttons of the bot are left alone', async () => {
    assert.equal(await handleConfirmTap({ update_id: 1, callback_query: { id: 'c', from: { id: 1 }, data: 'start' } }, tg, pool), false);
    assert.equal(await handleConfirmTap({ update_id: 1 }, tg, pool), false);
  });
});

describe('P2P sales', () => {
  const can = canConfirm(deps, tg, pool);
  let method = '';
  const accounts = new Map<string, string>();
  const trader = async (uid: string) => {
    await pool.query(`INSERT INTO user_kyc (uid, status, full_name, country, updated_by) VALUES ($1, 'verified', $1, 'Afghanistan', 'test')`, [uid]);
    await p2p.setupProfile(uid, { nickname: uid }, pool);
    await p2p.adminSetProfile('admin', uid, { advertiser: 'approved' }, pool);
    await fund(uid);
    accounts.set(uid, (await p2p.addMyMethod(uid, { methodId: method, accountNumber: '0799123456' }, pool)).id);
  };
  const ad = (uid: string, amount: string) =>
    p2p.createAd(uid, { side: 'sell', asset: 'USDT', fiat: 'USD', price: '1', amount, minFiat: '1', maxFiat: '900', methodIds: [accounts.get(uid)] }, pool, can);
  const buy = (adId: string, amount: string, uid = 'pbuyer') => p2p.createOrder(uid, { adId, amount }, pool, can);
  const release = (uid: string, order: string, proof?: Proof) => withPin(uid, pool, proof).then((p) => p2p.releaseOrder(uid, order, { confirm: true }, pool, p));

  before(async () => {
    await p2p.updateGlobal({ enabled: true, maxOpenOrders: 20 }, 'admin', pool);
    await p2p.setCountry('AF', { enabled: true }, 'admin', pool);
    await p2p.setAsset('USDT', { enabled: true, minAmount: '1' }, 'admin', pool);
    await pool.query(`INSERT INTO user_kyc (uid, status, full_name, country, updated_by) VALUES ('pfirst', 'verified', 'pfirst', 'Afghanistan', 'test')`);
    await p2p.setupProfile('pfirst', { nickname: 'pfirst' }, pool);
    method = (await p2p.proposeMethod('pfirst', { country: 'AF', name: 'HesabPay', kind: 'mobile_wallet', accountLabel: 'Phone' }, pool)).id;
    await p2p.adminSaveMethod('admin', { id: method, status: 'approved' }, pool);
    await trader('pbuyer');
  });

  test('every release needs the PIN, a large one the code too, and a refused one releases nothing', async () => {
    await trader('pcode');
    await authenticator('pcode');
    const a = await ad('pcode', '600');
    const o = await buy(a.id, '5');
    await fails(release('pcode', o.public_id, { pin: undefined }), 428, 'pin');
    assert.equal((await p2p.getOrder('pcode', o.public_id, pool)).status, 'pending_payment');
    await release('pcode', o.public_id);
    assert.equal((await p2p.getOrder('pcode', o.public_id, pool)).status, 'completed');
    const big = await buy(a.id, '500');
    await fails(release('pcode', big.public_id), 428, 'code');
    await release('pcode', big.public_id, await code('pcode'));
  });

  test('without one, a large release is confirmed in Telegram, for that order only', async () => {
    links.set('760', { uid: 'ptg', at: Date.now() - 3 * DAY });
    await trader('ptg');
    const a = await ad('ptg', '800');
    const [small, big, other] = [await buy(a.id, '50'), await buy(a.id, '300'), await buy(a.id, '300')];
    await release('ptg', small.public_id);
    const e = await failure(release('ptg', big.public_id));
    assert.ok(e instanceof TelegramNeeded);
    const q = await askInTelegram('ptg', e, deps, tg, pool);
    assert.match(String(calls.at(-1)!.params.text), new RegExp(`Release of 300 USDT to pbuyer, P2P order ${big.public_id}`));
    const proof = { confirmation: String(q.info!.confirmation) };
    await tap(proof.confirmation, 760);
    await fails(release('ptg', other.public_id, proof), 428);
    await release('ptg', big.public_id, proof);
  });

  test('with neither, only the limit can be sold, and what was sold can always be released', async () => {
    await trader('pnone');
    await fails(ad('pnone', '101'), 403, 'setup');
    const a = await ad('pnone', '60');
    const b = await ad('pnone', '60');
    const o = await buy(a.id, '60');
    await assert.rejects(buy(b.id, '60'), /cannot sell this amount/);
    await assert.rejects(send('pnone', '41'), TelegramNeeded, 'an open sale counts');
    await send('pnone', '40');
    setWithdrawalUsd(async () => 3);
    await release('pnone', o.public_id); // the price rose since: the buyer still gets the crypto
    setWithdrawalUsd(async () => 1);
    await assert.rejects(send('pnone', '1'), TelegramNeeded, 'a finished sale counts');
    await fails(p2p.updateAd('pnone', b.id, { amount: '70' }, pool, can), 403, 'setup');
    await p2p.updateAd('pnone', b.id, { amount: '10' }, pool, can);
  });

  test('selling into a buy ad follows the same rule; an authenticator added today does not count yet', async () => {
    await trader('ptake');
    const a = await p2p.createAd('pbuyer', { side: 'buy', asset: 'USDT', fiat: 'USD', price: '1', amount: '800', minFiat: '1', maxFiat: '900', methodIds: [method] }, pool, can);
    await authenticator('ptake', false);
    await fails(buy(a.id, '150', 'ptake'), 403, 'wait');
    const o = await buy(a.id, '90', 'ptake');
    await fails(release('ptake', o.public_id, { pin: undefined }), 428, 'pin');
    setWithdrawalUsd(async () => 3);
    await fails(release('ptake', o.public_id), 428, 'code'); // grew above the limit since
    setWithdrawalUsd(async () => 1);
    await release('ptake', o.public_id); // the open sale is counted once, not twice
  });

  test('orders sold at the same time cannot slip over the limit together', async () => {
    await trader('ppar');
    const ads = [await ad('ppar', '60'), await ad('ppar', '60'), await ad('ppar', '60')];
    const out = await Promise.allSettled(ads.map((a) => buy(a.id, '60')));
    assert.equal(out.filter((r) => r.status === 'fulfilled').length, 1);
  });
});

describe('the admin switch', () => {
  const status = async (id: string) => (await pool.query(`SELECT status FROM withdrawals WHERE id = $1`, [id])).rows[0].status;

  test('closes sends with a reason, takes queued payouts back, and opens again', async () => {
    await fund('b1');
    const to = await wallet('b1');
    const queued = await withdraw('b1', '5', to);
    const waiting = await withdraw('b1', '5', new Address(0, crypto.randomBytes(32)).toString());
    assert.deepEqual([queued.status, waiting.status], ['approved', 'pending_delay']);
    await fails(setBlocked('b1', true, ' ', 'admin1', pool), 400);
    assert.equal(await setBlocked('b1', true, 'Looks stolen', 'admin1', pool), 1);
    assert.equal(await status(queued.id), 'review');
    const e = await failure(withdraw('b1', '5', to));
    assert.deepEqual([e.status, e.info], [403, { need: 'blocked', reason: 'Looks stolen' }]);
    await fails(send('b1', '5'), 403);

    await pool.query(`UPDATE withdrawals SET available_at = now() - interval '1 minute' WHERE id = $1`, [waiting.id]);
    await promoteDelayed(pool);
    assert.equal(await status(waiting.id), 'review', 'not paid by itself');
    await adminDecide(waiting.public_id, 'approve', 'admin1', 'checked', pool);
    assert.equal(await status(waiting.id), 'approved', 'an admin can still pay it');

    await setBlocked('b1', false, 'Owner proved it', 'admin1', pool);
    await send('b1', '5');
    const ev = await pool.query(`SELECT action, actor, note FROM user_security_events WHERE uid = 'b1' ORDER BY id`);
    assert.deepEqual(ev.rows, [{ action: 'blocked', actor: 'admin1', note: 'Looks stolen' }, { action: 'unblocked', actor: 'admin1', note: 'Owner proved it' }]);
  });

  test('a withdrawal made while the account is being closed is not paid', async () => {
    await fund('race');
    const to = await wallet('race');
    await Promise.allSettled([...Array.from({ length: 6 }, () => withdraw('race', '2', to)), setBlocked('race', true, 'stolen', 'admin1', pool)]);
    const r = await pool.query(`SELECT 1 FROM withdrawals WHERE uid = 'race' AND status = 'approved'`);
    assert.equal(r.rowCount, 0);
  });

  test('removing a lost authenticator closes sends for a day; linking accounts carries it along', async () => {
    await authenticator('lostphone');
    await fund('lostphone');
    const to = await wallet('lostphone');
    await withdraw('lostphone', '5', to, await code('lostphone'));
    const until = await resetTotp('lostphone', 'Checked by video', 'admin1', pool);
    assert.ok(Math.abs(until.getTime() - Date.now() - DAY) < 60_000);
    assert.equal((await pool.query(`SELECT 1 FROM withdrawals WHERE uid = 'lostphone' AND status = 'approved'`)).rowCount, 0);
    await fails(withdraw('lostphone', '5', to), 403, 'hold');
    await fails(resetTotp('lostphone', 'again', 'admin1', pool), 409);
    await moveControls('lostphone', 'newhome', pool);
    assert.ok((await loadControls(pool, 'newhome')).holdUntil);
    await pool.query(`UPDATE user_security SET hold_until = now() - interval '1 second' WHERE uid = 'lostphone'`);
    assert.equal((await withdraw('lostphone', '5', to)).status, 'approved');
  });
});
