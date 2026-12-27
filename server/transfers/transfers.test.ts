/**
 * Internal transfer tests. Needs an EMPTY throwaway PostgreSQL database (the schema is dropped):
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:transfers
 * Firebase is replaced by an in-memory directory.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { Address } from '@ton/core';
import pg from 'pg';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import {
  confirmTransfer,
  detectRecipientType,
  ensureAccountNo,
  fullNames,
  issueToken,
  listTransfers,
  maskName,
  MAX_NEW_LOOKUPS,
  previewTransfer,
  readToken,
  shownProfile,
  TransferError,
  updateSettings,
  type DirectoryUser,
  type UserDirectory,
} from './transfers.ts';
import { withPin } from '../security/testPin.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 20 });
const SECRET = 's'.repeat(40);
const USDT = 1_000_000n;

const users = new Map<string, DirectoryUser>();
const profiles = new Map<string, { name: string; photoUrl: string }>();
const dir: UserDirectory = {
  getProfile: async (uid) => profiles.get(uid) || { name: '', photoUrl: '' },
  getUser: async (uid) => users.get(uid) || null,
  getUserByEmail: async (email) => [...users.values()].find((u) => u.email === email) || null,
};
function addUser(u: DirectoryUser) {
  users.set(u.uid, u);
  return u.uid;
}

async function fund(uid: string, asset: string, amount: bigint) {
  await postTransaction(
    {
      idempotencyKey: `test:fund:${crypto.randomUUID()}`,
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

const confirm = async (uid: string, token: string) => confirmTransfer(uid, token, dir, SECRET, pool, await withPin(uid, pool));
async function send(from: string, recipient: string, amount: string, recipientType?: string, asset = 'USDT') {
  const p = await previewTransfer({ uid: from, asset, amount, recipient, recipientType }, dir, SECRET, pool);
  return { preview: p, result: await confirm(from, p.confirmToken) };
}

const rejects = (p: Promise<unknown>, re: RegExp) =>
  assert.rejects(p, (err: unknown) => err instanceof TransferError && re.test(err.message));

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
});
after(async () => {
  const r = await reconcile(pool);
  assert.deepEqual(r.unbalancedAssets, []);
  assert.deepEqual(r.driftedAccounts, []);
  await pool.end();
});

describe('helpers', () => {
  test('masks names and detects recipient types', () => {
    assert.equal(maskName('Mursal'), 'Mu***l');
    assert.equal(maskName('A'), 'A***');
    assert.equal(detectRecipientType('12345678'), 'account');
    assert.equal(detectRecipientType('a@b.co'), 'email');
    assert.equal(detectRecipientType('tg:123456789'), 'telegram');
    assert.equal(detectRecipientType('EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c'), 'wallet');
  });

  test('confirmation token is bound to the sender, signed and expires', () => {
    const { token } = issueToken(SECRET, { from: 'u1', to: 'u2', via: 'account', asset: 'USDT', amount: '1', note: '' }, 1000);
    assert.equal(readToken(SECRET, token, 'u1', 1000).to, 'u2');
    assert.throws(() => readToken(SECRET, token, 'u2', 1000), /Invalid confirmation/);
    assert.throws(() => readToken('x'.repeat(40), token, 'u1', 1000), /Invalid confirmation/);
    const [body, mac] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), amount: '999' })).toString('base64url');
    assert.throws(() => readToken(SECRET, `${forged}.${mac}`, 'u1', 1000), /Invalid confirmation/);
    assert.throws(() => readToken(SECRET, token, 'u1', 1000 + 6 * 60 * 1000), /expired/);
  });

  test('account numbers are 8 digits and stable', async () => {
    const a = await ensureAccountNo(pool, 'acct-user');
    assert.match(a, /^[1-9]\d{7}$/);
    assert.equal(await ensureAccountNo(pool, 'acct-user'), a);
  });
});

describe('the recipient shown to the sender', () => {
  const google = 'https://lh3.googleusercontent.com/a/x=s96-c';
  test('chosen nickname and photo first, then the sign-in ones', async () => {
    profiles.set('nick', { name: 'Kabuli Paisa', photoUrl: '/api/avatars/ab' });
    assert.deepEqual(await shownProfile({ uid: 'nick', displayName: 'Legal Person', photoUrl: google }, dir), { name: 'Kabuli Paisa', photoUrl: '/api/avatars/ab' });
    assert.deepEqual(await shownProfile({ uid: 'none', displayName: 'Sara Ahmadi', photoUrl: google }, dir), { name: 'Sara Ahmadi', photoUrl: google });
    const down: UserDirectory = { ...dir, getProfile: async () => Promise.reject(new Error('down')) };
    assert.equal((await shownProfile({ uid: 'nick', displayName: 'Sara' }, down)).name, 'Sara');
  });
  test('no disguised names, foreign photo addresses or email parts', async () => {
    assert.equal((await shownProfile({ uid: 'none', displayName: 'Ali\u202egnp' }, dir)).name, 'Alignp');
    for (const photoUrl of ['https://evil.example/t.me/x.png', 'http://t.me/x.png', 'https://evilt.me/x.png', 'javascript:alert(1)'])
      assert.equal((await shownProfile({ uid: 'none', displayName: 'A', photoUrl }, dir)).photoUrl, '', photoUrl);
    profiles.set('mail', { name: 'secret.address', photoUrl: '' });
    const user = { uid: 'mail', email: 'secret.address@example.com' };
    assert.equal((await shownProfile(user, dir)).name, 'se***s');
    assert.equal((await shownProfile({ ...user, displayName: 'X' }, dir)).name, 'secret.address', 'a nickname they chose themselves');
  });
});

test('old transfers show the full name; payouts and unknown users keep the saved one', async () => {
  addUser({ uid: 'moner', displayName: 'Moner Qader' });
  const rows = [['T1', 'moner', 'Mo***r'], ['P1-1', 'moner', 'Mo***r'], ['T2', 'moner', 'Old Name'], ['T3', 'gone', 'Go***e']].map(([id, uid, label]) => ({ id, uid, label }));
  const nameOf = await fullNames(rows, dir);
  assert.deepEqual(rows.map((r) => nameOf(r.id, r.uid, r.label)), ['Moner Qader', 'Mo***r', 'Old Name', 'Go***e']);
  const down: UserDirectory = { ...dir, getUser: async () => Promise.reject(new Error('down')) };
  assert.equal((await fullNames([{ id: 'T4', uid: 'x', label: 'X***' }], down))('T4', 'x', 'X***'), 'X***');
});

describe('transfers', () => {
  const alice = addUser({ uid: 'alice', displayName: 'Alice Sender', email: 'alice@example.com', emailVerified: true });
  const bob = addUser({ uid: 'bob', displayName: 'Bobby', email: 'bob@example.com', emailVerified: true });
  const tg = addUser({ uid: 'tg_777000111', displayName: 'Telegram Tom' });
  const unverified = addUser({ uid: 'mallory', displayName: 'M', email: 'victim@example.com', emailVerified: false });

  test('everything is off until the admin enables it', async () => {
    await fund(alice, 'USDT', 1000n * USDT);
    const bobNo = await ensureAccountNo(pool, bob);
    await rejects(previewTransfer({ uid: alice, asset: 'USDT', amount: '1', recipient: bobNo }, dir, SECRET, pool), /not enabled yet/);
    await updateSettings({ enabled: true }, 'admin', pool);
    await rejects(previewTransfer({ uid: alice, asset: 'USDT', amount: '1', recipient: bobNo }, dir, SECRET, pool), /USDT are not enabled/);
    await updateSettings({ maxPerDay: 5, assets: [{ asset: 'USDT', enabled: true, minAmount: '1', dailyCap: '100' }] }, 'admin', pool);
    const hist = await pool.query(`SELECT count(*)::int AS n FROM internal_transfer_settings_history WHERE changed_by = 'admin'`);
    assert.ok(hist.rows[0].n >= 2, 'settings changes are audited');
  });

  test('sends by account number: instant, no fee, both histories', async () => {
    const bobNo = await ensureAccountNo(pool, bob);
    const { preview, result } = await send(alice, bobNo, '10.5');
    assert.equal(preview.recipient.name, 'Bobby', 'the sender sees the full name');
    assert.equal(preview.recipient.accountNo, bobNo);
    assert.equal(preview.fee, '0');
    assert.equal(result.created, true);
    assert.equal(await getBalance(userAccount(alice, 'USDT'), pool), 1000n * USDT - 10_500_000n);
    assert.equal(await getBalance(userAccount(bob, 'USDT'), pool), 10_500_000n);
    const mine = await listTransfers(alice, 50, pool);
    assert.equal(mine[0].direction, 'out');
    assert.equal(mine[0].counterparty.accountNo, bobNo);
    const theirs = await listTransfers(bob, 50, pool);
    assert.equal(theirs[0].direction, 'in');
    assert.equal(theirs[0].counterparty.label, 'Alice Sender', 'saved in full for both sides');
    assert.equal(mine[0].counterparty.label, 'Bobby');
  });

  test('the same confirmation never sends twice', async () => {
    const p = await previewTransfer({ uid: alice, asset: 'USDT', amount: '2', recipient: 'bob@example.com' }, dir, SECRET, pool);
    const before = await getBalance(userAccount(bob, 'USDT'), pool);
    const results = await Promise.all([1, 2, 3].map(() => confirm(alice, p.confirmToken).catch((e) => e)));
    const ok = results.filter((r) => !(r instanceof Error));
    assert.ok(ok.length >= 1);
    assert.equal(ok.filter((r) => r.created).length, 1);
    assert.equal(await getBalance(userAccount(bob, 'USDT'), pool), before + 2n * USDT);
  });

  test('finds recipients by verified email, Telegram id and verified wallet only', async () => {
    await rejects(previewTransfer({ uid: alice, asset: 'USDT', amount: '1', recipient: 'victim@example.com' }, dir, SECRET, pool), /No Sepex account/);
    const p = await previewTransfer({ uid: alice, asset: 'USDT', amount: '1', recipient: '777000111', recipientType: 'telegram' }, dir, SECRET, pool);
    assert.equal(p.recipient.name, 'Telegram Tom');
    const wallet = new Address(0, crypto.randomBytes(32));
    const friendly = wallet.toString({ bounceable: false, urlSafe: true });
    await rejects(previewTransfer({ uid: alice, asset: 'USDT', amount: '1', recipient: friendly }, dir, SECRET, pool), /No Sepex account/);
    await pool.query(`INSERT INTO wallet_links (uid, chain, address) VALUES ($1, 'TON', $2)`, [tg, wallet.toRawString()]);
    const w = await previewTransfer({ uid: alice, asset: 'USDT', amount: '1', recipient: friendly }, dir, SECRET, pool);
    assert.equal(w.recipient.via, 'wallet');
    assert.equal(w.recipient.accountNo, await ensureAccountNo(pool, tg));
    void unverified;
  });

  test('refuses self, below minimum, over balance, over daily cap and over daily count', async () => {
    const aliceNo = await ensureAccountNo(pool, alice);
    const bobNo = await ensureAccountNo(pool, bob);
    await rejects(previewTransfer({ uid: alice, asset: 'USDT', amount: '5', recipient: aliceNo }, dir, SECRET, pool), /own account/);
    await rejects(previewTransfer({ uid: alice, asset: 'USDT', amount: '0.5', recipient: bobNo }, dir, SECRET, pool), /below the minimum/);
    await rejects(previewTransfer({ uid: bob, asset: 'USDT', amount: '50', recipient: aliceNo }, dir, SECRET, pool), /Insufficient balance/);
    // alice has used 12.5 of 100 today
    await rejects(previewTransfer({ uid: alice, asset: 'USDT', amount: '88', recipient: bobNo }, dir, SECRET, pool), /Daily transfer limit/);
    await send(alice, bobNo, '1');
    await send(alice, bobNo, '1');
    await send(alice, bobNo, '1'); // 5th transfer today
    await rejects(previewTransfer({ uid: alice, asset: 'USDT', amount: '1', recipient: bobNo }, dir, SECRET, pool), /number of transfers/);
  });

  test('limits are checked again at confirm time, and money cannot be overspent', async () => {
    const carol = addUser({ uid: 'carol', displayName: 'Carol' });
    const bobNo = await ensureAccountNo(pool, bob);
    await fund(carol, 'USDT', 3n * USDT);
    const p1 = await previewTransfer({ uid: carol, asset: 'USDT', amount: '2', recipient: bobNo }, dir, SECRET, pool);
    const p2 = await previewTransfer({ uid: carol, asset: 'USDT', amount: '2', recipient: bobNo }, dir, SECRET, pool);
    await confirm(carol, p1.confirmToken);
    await rejects(confirm(carol, p2.confirmToken), /Insufficient balance/);
    const p3 = await previewTransfer({ uid: carol, asset: 'USDT', amount: '1', recipient: bobNo }, dir, SECRET, pool);
    await updateSettings({ assets: [{ asset: 'USDT', enabled: false }] }, 'admin', pool);
    await rejects(confirm(carol, p3.confirmToken), /not enabled/);
    await updateSettings({ assets: [{ asset: 'USDT', enabled: true }] }, 'admin', pool);
    assert.equal(await getBalance(userAccount(carol, 'USDT'), pool), 1n * USDT);
  });

  test('admin can save large limits (9-decimal tokens) and assets listed after the migration', async () => {
    await pool.query(`DELETE FROM internal_transfer_assets WHERE asset = 'PAISA'`); // like a token listed later
    const s = await updateSettings({ assets: [{ asset: 'PAISA', enabled: true, minAmount: '100', dailyCap: '5000000' }] }, 'admin', pool);
    const paisa = s.assets.find((a) => a.asset === 'PAISA')!;
    assert.equal(paisa.enabled, true);
    assert.equal(paisa.min_amount, (100n * 10n ** 9n).toString());
    assert.equal(paisa.daily_cap, (5_000_000n * 10n ** 9n).toString());
    const again = await updateSettings({ assets: [{ asset: 'PAISA', dailyCap: '1000' }] }, 'admin', pool);
    assert.equal(again.assets.find((a) => a.asset === 'PAISA')!.daily_cap, (1000n * 10n ** 9n).toString());
  });

  test('a disabled recipient cannot receive; history rows are append-only', async () => {
    const dave = addUser({ uid: 'dave', displayName: 'Dave', disabled: true });
    await rejects(
      previewTransfer({ uid: bob, asset: 'USDT', amount: '1', recipient: await ensureAccountNo(pool, dave) }, dir, SECRET, pool),
      /cannot receive/,
    );
    await assert.rejects(pool.query(`UPDATE internal_transfers SET amount = 1`), /append-only/);
    await assert.rejects(pool.query(`DELETE FROM internal_transfers`), /append-only/);
  });

  test('new recipients are limited per day, earlier ones are not, and no money means no lookup', async () => {
    await updateSettings({ maxPerDay: 100, assets: [{ asset: 'USDT', enabled: true, dailyCap: '1000' }] }, 'admin', pool);
    const eve = addUser({ uid: 'eve', displayName: 'Eve' });
    const bobNo = await ensureAccountNo(pool, bob);
    const look = (recipient: string) => previewTransfer({ uid: eve, asset: 'USDT', amount: '1', recipient }, dir, SECRET, pool);
    await rejects(look('nobody@example.com'), /Insufficient balance/);
    await fund(eve, 'USDT', 10n * USDT);
    await send(eve, bobNo, '1'); // the first lookup
    await rejects(look('123'), /Invalid wallet/); // a typing mistake is free
    await Promise.all(Array.from({ length: MAX_NEW_LOOKUPS - 1 }, () => rejects(look('nobody@example.com'), /No Sepex account/)));
    await rejects(look('nobody@example.com'), /too many new recipients/);
    await rejects(look('777000111'), /too many new recipients/);
    assert.equal((await look(bobNo)).recipient.name, 'Bobby');
    await pool.query(`UPDATE transfer_lookups SET hour = hour - interval '1 day' WHERE uid = $1`, [eve]);
    assert.equal((await look('777000111')).recipient.name, 'Telegram Tom');
  });
});
