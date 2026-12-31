/**
 * Leema Gift tests. Needs an EMPTY throwaway PostgreSQL database (the schema is dropped):
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:gifts
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { findTransactions, forUser, listTransactions, userTransaction } from '../admin/transactions.ts';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { SecurityError, setBlocked } from '../security/controls.ts';
import { withPin } from '../security/testPin.ts';
import { type UserDirectory } from '../transfers/transfers.ts';
import {
  adminGifts, claimGift, cleanCode, createGift, drawShare, expireGifts, GiftError, giftHistory, giftReceivers, giftTerms, givenToday, moveGiftClaims, myGifts, removeGiftAsset, saveGiftAsset,
  saveGiftSettings, stopGift,
  type GiftInput,
} from './gifts.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 20 });
const USDT = 1_000_000n;
const SENDER = 'sender-1';
const dir: UserDirectory = {
  getUser: async (uid) => (uid.startsWith('ghost') ? null : { uid, displayName: uid === SENDER ? 'Kabuli Paisa' : `Person ${uid}`, disabled: uid.startsWith('disabled') }),
  getUserByEmail: async () => null,
};
const device = () => crypto.randomUUID();
const fund = (uid: string, amount: bigint) =>
  postTransaction({
    idempotencyKey: `test:fund:${crypto.randomUUID()}`, type: 'deposit', createdBy: 'test',
    legs: [{ account: SYSTEM.deposits('USDT'), amount: -amount }, { account: userAccount(uid, 'USDT'), amount }],
  }, pool);
const input = (o: GiftInput = {}): GiftInput => ({ requestId: crypto.randomUUID(), title: 'New Year', asset: 'USDT', kind: 'fixed', people: 10, total: '1', ...o });
const make = async (o: GiftInput = {}, uid = SENDER) => createGift(uid, input(o), dir, pool, await withPin(uid, pool));
const claim = (uid: string, code: string, dev = device()) => claimGift(uid, { code, device: dev }, dir, pool);
const free = (uid: string) => getBalance(userAccount(uid, 'USDT'), pool);
const held = async () => BigInt((await pool.query<{ s: string }>("SELECT coalesce(sum(balance), 0)::text AS s FROM accounts WHERE sub LIKE 'gift:%'")).rows[0].s);
const rejects = (p: Promise<unknown>, status: number, reason?: string) =>
  assert.rejects(p, (e: unknown) => (e as GiftError).status === status && (reason === undefined || (e as GiftError).info?.reason === reason) || (console.error(e), false));
const endNow = (id: string) => pool.query("UPDATE gifts SET expires_at = now() - interval '1 second' WHERE public_id = $1", [id]);

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
  await pool.query('UPDATE hot_wallet_settings SET second_factor_above_usd = NULL WHERE id');
  await fund(SENDER, 500n * USDT);
});
after(() => pool.end());

describe('shares', () => {
  test('random shares stay in their range and add up to the whole amount', () => {
    for (const [total, people, lo, hi] of [[5n * USDT, 100, 10_000n, 100_000n], [7n, 7, 1n, 3n], [1000n, 3, 1n, 998n], [30n, 3, 10n, 10n], [299n, 3, 1n, 100n], [101n, 100, 1n, 50n]] as const) {
      for (let round = 0; round < 200; round++) {
        let left = total;
        for (let n = people; n > 0; n--) {
          const s = drawShare(left, n, lo, hi);
          assert.ok(s >= lo && s <= hi, `${s} not in ${lo}..${hi}`);
          left -= s;
        }
        assert.equal(left, 0n);
      }
    }
  });
  test('the first and the last get the same on average', () => {
    const sums = Array(10).fill(0);
    const rounds = 20_000;
    for (let i = 0; i < rounds; i++) {
      let left = 10n * USDT;
      for (let k = 0; k < 10; k++) {
        const s = drawShare(left, 10 - k, 100_000n, 3n * USDT);
        sums[k] += Number(s);
        left -= s;
      }
    }
    for (const s of sums) assert.ok(Math.abs(s / rounds / 1e6 - 1) < 0.05, `average ${s / rounds / 1e6}`);
  });
  test('terms: what the sender typed', () => {
    const t = (o: GiftInput) => giftTerms(input(o), 6, 1000);
    // 1 USDT for 100 people is one cent each
    assert.deepEqual([t({ people: 100 }).min, t({ people: 100 }).total], [10_000n, USDT]);
    // no rest that nobody can get
    assert.deepEqual([t({ total: '10', people: 3 }).min, t({ total: '10', people: 3 }).total], [3_333_333n, 9_999_999n]);
    const r = t({ kind: 'random', total: '5', people: 100, min: '0.01', max: '0.1' });
    assert.deepEqual([r.min, r.max], [10_000n, 100_000n]);
    assert.deepEqual([t({}).hours, t({ hours: 1 }).hours, t({ hours: 72 }).hours], [24, 1, 72]);
    for (const hours of [0, 2, 1000, -1, 'x', null]) assert.throws(() => t({ hours }), GiftError);
    const auto = t({ kind: 'random', total: '1', people: 100 });
    assert.deepEqual([auto.min, auto.max], [1_000n, 30_000n]);
    assert.equal(t({ kind: 'random', total: '1', people: 1 }).total, USDT);
    const bad = (o: GiftInput, reason: string) => assert.throws(() => t(o), (e: unknown) => e instanceof GiftError && e.info.reason === reason);
    bad({ kind: 'random', total: '0.5', people: 100, min: '0.01', max: '0.1' }, 'range_low');
    bad({ kind: 'random', total: '50', people: 100, min: '0.01', max: '0.1' }, 'range_high');
    bad({ kind: 'random', min: '0.2', max: '0.1' }, 'range');
    bad({ total: '0.000001', people: 2 }, 'too_small');
    bad({ people: 1001 }, 'people');
    bad({ people: 1.5 }, 'people');
    bad({ title: '  ' }, 'title');
    bad({ title: 'win at sepex-help.com' }, 'title_link');
    bad({ title: 'write to @sepex_support' }, 'title_link');
    bad({ total: '-1' }, 'amount');
  });
  test('a code is read from what people paste', () => {
    for (const s of ['k7mp-4qxr', ' K7MP 4QXR ', 'https://site.test/?gift=K7MP4QXR', 'https://t.me/bot?startapp=gift_K7MP4QXR']) assert.equal(cleanCode(s), 'K7MP4QXR');
  });
});

describe('a gift', () => {
  test('starts closed and without tokens; an admin opens it and adds tokens Sepex has', async () => {
    await rejects(make(), 403, 'off');
    await saveGiftSettings({ enabled: true }, 'admin', pool);
    // internal transfers are still off here: they have nothing to do with gifts
    await rejects(make(), 400, 'asset');
    assert.ok((await adminGifts(pool)).choices.some((a) => a.code === 'USDT'));
    await rejects(saveGiftAsset({ asset: 'NOPE' }, 'admin', pool), 400);
    await rejects(saveGiftAsset({ asset: 'USDT', minAmount: '5', dailyCap: '1' }, 'admin', pool), 400);
    await rejects(saveGiftAsset({ asset: 'USDT', minAmount: '-5' }, 'admin', pool), 400);
    await saveGiftAsset({ asset: 'usdt', minAmount: '0.01', dailyCap: '1000' }, 'admin', pool);
    const { assets, choices } = await adminGifts(pool);
    assert.deepEqual(assets.map((a) => [a.code, a.minAmount, a.dailyCap]), [['USDT', '10000', '1000000000']]);
    assert.ok(!choices.some((a) => a.code === 'USDT'));
  });

  test('a token that is taken out or delisted makes no new gift; the open one goes on', async () => {
    const g = await make({ people: 2 });
    await removeGiftAsset('USDT', pool);
    await rejects(make(), 400, 'asset');
    assert.equal((await claim('late', g.code)).amount, '500000');
    await saveGiftAsset({ asset: 'USDT', minAmount: '0.01', dailyCap: '' }, 'admin', pool);
    assert.equal((await adminGifts(pool)).assets[0].dailyCap, null);
    await pool.query("UPDATE assets SET is_active = false WHERE code = 'USDT'");
    await rejects(make(), 400, 'asset');
    await rejects(saveGiftAsset({ asset: 'USDT' }, 'admin', pool), 400);
    await pool.query("UPDATE assets SET is_active = true WHERE code = 'USDT'");
    await saveGiftAsset({ asset: 'USDT', minAmount: '0.01', dailyCap: '1000' }, 'admin', pool);
    await stopGift(g.id, 'admin', pool);
  });

  test('asks for the PIN, locks the money at once, and a second click makes no second gift', async () => {
    const i = input();
    const start = await free(SENDER);
    await assert.rejects(createGift(SENDER, i, dir, pool), (e: unknown) => e instanceof SecurityError && e.status === 428);
    assert.equal(await free(SENDER), start);
    const proof = await withPin(SENDER, pool);
    const all = await Promise.all([1, 2, 3].map(() => createGift(SENDER, i, dir, pool, proof)));
    assert.equal(new Set(all.map((g) => g.code)).size, 1);
    assert.equal(await free(SENDER), start - USDT);
    assert.equal(await held(), USDT);
    await stopGift(all[0].id, 'admin', pool);
    assert.equal(await free(SENDER), start);
  });

  test('more than the balance, the daily cap or below the minimum is refused', async () => {
    await fund('poor', USDT);
    await rejects(make({ total: '2' }, 'poor'), 400, 'balance');
    await rejects(make({ total: '1001' }), 400);
    await rejects(make({ total: '0.001', people: 1 }), 400);
    await rejects(make({ asset: 'PAISA' }), 400);
  });

  test('every receiver gets an equal share once, and the last one ends it', async () => {
    const g = await make({ total: '3', people: 3, title: '  Happy\n New Year ' });
    assert.equal(g.title, 'Happy New Year');
    const first = await claim('a', g.code.toLowerCase());
    assert.deepEqual([first.amount, first.already, first.from], ['1000000', false, 'Kabuli Paisa']);
    assert.equal((await claim('a', g.code)).already, true);
    await rejects(claim(SENDER, g.code), 409, 'own');
    await claim('b', g.code);
    await claim('c', g.code);
    await rejects(claim('d', g.code), 410, 'finished');
    assert.deepEqual([await free('a'), await free('b'), await free('c'), await free('d')], [USDT, USDT, USDT, 0n]);
    const mine = (await myGifts(SENDER, pool)).find((x) => x.id === g.id)!;
    assert.deepEqual([mine.status, mine.claimed, mine.claimedSum, mine.refunded], ['finished', 3, '3000000', '0']);
    assert.deepEqual((await giftReceivers(SENDER, g.id, pool)).map((r) => r.name), ['Pe***c', 'Pe***b', 'Pe***a']);
    assert.equal((await giftReceivers('a', g.id, pool)).length, 0);
  });

  test('60 people at the same moment for 25 random shares', async () => {
    const g = await make({ kind: 'random', total: '2.5', people: 25, min: '0.01', max: '0.5' });
    const out = await Promise.allSettled(Array.from({ length: 60 }, (_, i) => claim(`rush-${i}`, g.code)));
    const got = out.flatMap((r) => (r.status === 'fulfilled' ? [BigInt(r.value.amount)] : []));
    assert.equal(got.length, 25);
    assert.equal(got.reduce((s, x) => s + x, 0n), 2_500_000n);
    assert.ok(new Set(got).size > 5);
    for (const r of out) if (r.status === 'rejected') assert.equal((r.reason as GiftError).info.reason, 'finished');
    // one person clicking many times
    const h = await make({ people: 5 });
    await Promise.all(Array.from({ length: 8 }, () => claim('clicker', h.code)));
    assert.equal(await free('clicker'), 200_000n);
    await stopGift(h.id, 'admin', pool);
  });

  test('after 24 hours the rest goes back, once, and nobody can claim', async () => {
    const start = await free(SENDER);
    const g = await make({ total: '4', people: 4 });
    assert.ok(Math.abs(g.expiresAt.getTime() - g.createdAt.getTime() - 24 * 3_600_000) < 1000);
    await claim('e', g.code);
    assert.equal(await expireGifts(pool), 0);
    await endNow(g.id);
    const done = await Promise.all([expireGifts(pool), expireGifts(pool, SENDER), expireGifts(pool)]);
    assert.equal(done.reduce((s, n) => s + n, 0), 1);
    await rejects(claim('f', g.code), 410, 'ended');
    assert.equal(await free(SENDER), start - USDT);
    const mine = (await myGifts(SENDER, pool)).find((x) => x.id === g.id)!;
    assert.deepEqual([mine.status, mine.refunded], ['expired', '3000000']);
    assert.equal((await claim('e', g.code)).already, true); // they still see what they got
    const bell = await pool.query("SELECT alert_vars FROM admin_messages WHERE uid = $1 AND alert = 'gift_ended'", [SENDER]);
    assert.deepEqual(bell.rows.map((r) => r.alert_vars), [['New Year', '1', '4', '3 USDT']]);
  });

  test('the sender chooses the time; the first late visitor sends the rest back at once', async () => {
    const start = await free(SENDER);
    for (const hours of [1, 3, 72]) {
      const g = await make({ hours, people: 2 });
      assert.ok(Math.abs(g.expiresAt.getTime() - g.createdAt.getTime() - hours * 3_600_000) < 1000);
      await endNow(g.id);
      const late = await Promise.allSettled(['l1', 'l2', 'l3'].map((u) => claim(u, g.code)));
      assert.ok(late.every((r) => r.status === 'rejected' && (r.reason as GiftError).info.reason === 'ended'));
      assert.equal(await free(SENDER), start);
      assert.equal(await expireGifts(pool), 0);
    }
  });

  test('only verified people, when the sender wants that', async () => {
    const g = await make({ kycOnly: true });
    await rejects(claim('nokyc', g.code), 403, 'kyc');
    await pool.query("INSERT INTO user_kyc (uid, status, full_name, country, updated_by) VALUES ('nokyc', 'verified', 'Name', 'AF', 'test')");
    assert.equal((await claim('nokyc', g.code)).amount, '100000');
    await stopGift(g.id, 'admin', pool);
  });

  test('one device opens a gift with one account; blocked and disabled accounts get nothing', async () => {
    const g = await make();
    const phone = device();
    await claim('p1', g.code, phone);
    await rejects(claim('p2', g.code, phone), 409, 'device');
    await rejects(claimGift('p2', { code: g.code }, dir, pool), 400);
    await rejects(claim('disabled-1', g.code), 403);
    await rejects(claim('ghost-1', g.code), 403);
    await setBlocked('p3', true, 'test reason', 'admin', pool);
    await rejects(claim('p3', g.code), 403);
    await setBlocked(SENDER, true, 'test reason', 'admin', pool);
    await rejects(claim('p4', g.code), 409, 'paused');
    await rejects(make(), 403);
    await setBlocked(SENDER, false, 'test reason', 'admin', pool);
    await claim('p4', g.code);
    // the Telegram account is folded into another one
    await moveGiftClaims('p1', 'p1-new', pool);
    assert.equal((await claim('p1-new', g.code)).already, true);
    await stopGift(g.id, 'admin', pool);
    await rejects(stopGift(g.id, 'admin', pool), 409);
  });

  test('ten wrong codes in a row close it for five hours', async () => {
    const g = await make();
    for (let i = 0; i < 9; i++) await rejects(claim('guess', 'ZZZZZZZZ'), 404, 'not_found');
    await claim('guess', g.code); // a right one starts the count again
    for (let i = 0; i < 9; i++) await rejects(claim('guess', 'ZZZZZZZZ'), 404, 'not_found');
    await rejects(claim('guess', 'ZZZZZZZZ'), 429, 'locked');
    await rejects(claim('guess', g.code), 429, 'locked');
    await pool.query("UPDATE gift_guesses SET locked_until = now() - interval '1 second' WHERE uid = 'guess'");
    assert.equal((await claim('guess', g.code)).already, true);
    await stopGift(g.id, 'admin', pool);
  });

  test('at most 10 open gifts', async () => {
    await fund('many', 20n * USDT);
    const all = [];
    for (let i = 0; i < 10; i++) all.push(await make({}, 'many'));
    await rejects(make({}, 'many'), 409, 'too_many');
    for (const g of all) await stopGift(g.id, 'admin', pool);
    assert.equal(await free('many'), 20n * USDT);
  });

  test('the daily limit counts what was really given, and gifts count for the limit of large sends', async () => {
    await fund('capped', 900n * USDT);
    await saveGiftAsset({ asset: 'USDT', dailyCap: '10' }, 'admin', pool);
    const g = await make({ total: '6', people: 2 }, 'capped');
    await rejects(make({ total: '5' }, 'capped'), 400);
    assert.deepEqual(await givenToday('capped', pool), { USDT: '6000000' });
    await claim('g1', g.code);
    await stopGift(g.id, 'admin', pool); // 3 came back
    assert.deepEqual(await givenToday('capped', pool), { USDT: '3000000' });
    await saveGiftAsset({ asset: 'USDT', dailyCap: '1000' }, 'admin', pool);
    await pool.query('UPDATE hot_wallet_settings SET second_factor_above_usd = 5 WHERE id');
    await make({ total: '1' }, 'capped'); // 3 + 1
    await assert.rejects(make({ total: '2' }, 'capped'), (e: unknown) => e instanceof SecurityError && e.info?.need === 'telegram');
    await pool.query('UPDATE hot_wallet_settings SET second_factor_above_usd = NULL WHERE id');
  });
});

describe('history', () => {
  test('both sides see it, and the receiver stays unknown to the sender', async () => {
    const h = await giftHistory('e', 50, pool);
    assert.deepEqual(h.map((x) => [x.what, x.amount, x.from, x.title]), [['received', '1000000', 'Kabuli Paisa', 'New Year']]);
    const s = await giftHistory(SENDER, 200, pool);
    assert.ok(s.some((x) => x.what === 'sent' && x.amount === '4000000') && s.some((x) => x.what === 'returned' && x.amount === '3000000'));
    const mine = (await userTransaction('e', { id: h[0].id }, pool))!;
    assert.deepEqual([mine.tx.kind, mine.tx.direction, mine.tx.counterparty, mine.changes.map((c) => c.amount)], ['gift', 'in', { label: 'Kabuli Paisa', accountNo: null }, ['1000000']]);
    assert.equal(await userTransaction('a', { id: h[0].id }, pool), null);
    const seen = JSON.stringify((await findTransactions(h[0].id, { onlyUid: SENDER }, pool)).map((t) => forUser(t, SENDER)));
    assert.ok(seen.includes('Pe***e') && !seen.includes('Person'));
    assert.ok((await listTransactions({ kind: 'gift' }, pool)).rows.length > 20);
    assert.ok((await listTransactions({ kind: 'all', uid: 'e' }, pool)).rows.some((t) => t.status === 'gift_claim'));
  });
  test('the admin sees totals, and the ledger is right to the last unit', async () => {
    const a = await adminGifts(pool);
    const usdt = a.totals.find((t) => t.asset === 'USDT')!;
    assert.equal(BigInt(usdt.locked), await held());
    const paid = await pool.query<{ s: string }>('SELECT sum(amount)::text AS s FROM gift_claims');
    assert.equal(usdt.given, paid.rows[0].s);
    assert.equal((await reconcile(pool)).ok, true);
  });
});
