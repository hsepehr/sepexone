/**
 * Charity tests. Needs an EMPTY throwaway PostgreSQL database (the schema is dropped):
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:charity
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { treasury } from '../admin/stats.ts';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { setBlocked } from '../security/controls.ts';
import { withPin } from '../security/testPin.ts';
import { deleteAsset } from '../spot/admin.ts';
import { ensureAccountNo, type UserDirectory } from '../transfers/transfers.ts';
import {
  addPhoto, addReport, adminCharity, adminDonations, charityHistory, CharityError, donate, editDonation, editPayout, editReport, loadFunds, loadMoves, MAX_PHOTOS, moveCharity, payOut, photoFile, removeCharityAsset, removeFund, removeMove, removePhoto, removeReport, returnMoney,
  saveCharityAsset, saveFund, setCharityEnabled, setFundStatus,
} from './charity.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 20 });
const USDT = 1_000_000n;
const ADMIN = 'admin-1';
const dir: UserDirectory = {
  getUser: async (uid) => ({ uid, displayName: `Person ${uid}`, disabled: uid.startsWith('disabled') }),
  getUserByEmail: async () => null,
};
const fund = (uid: string, amount: bigint) =>
  postTransaction({
    idempotencyKey: `test:fund:${crypto.randomUUID()}`, type: 'deposit', createdBy: 'test',
    legs: [{ account: SYSTEM.deposits('USDT'), amount: -amount }, { account: userAccount(uid, 'USDT'), amount }],
  }, pool);
const id = () => crypto.randomUUID();
let food = '';
let school = '';
const give = async (uid: string, amount: string, o: Record<string, unknown> = {}) => donate(uid, { requestId: id(), fund: food, asset: 'USDT', amount, ...o }, dir, pool, await withPin(uid, pool));
const pay = async (amount: string, o: Record<string, unknown> = {}) =>
  payOut(ADMIN, { requestId: id(), fund: food, asset: 'USDT', amount, purpose: { en: 'Rice', fa: 'خرید برنج' }, place: 'Afghanistan', ...o }, dir, pool, await withPin(ADMIN, pool));
const free = (uid: string) => getBalance(userAccount(uid, 'USDT'), pool);
const inFund = (f: string) => getBalance(SYSTEM.charity('USDT', f), pool);
const rejects = (p: Promise<unknown>, status: number, reason?: string) =>
  assert.rejects(p, (e: unknown) => ((e as CharityError).status === status && (reason === undefined || (e as CharityError).info?.reason === reason)) || (console.error(e), false));
const JPEG = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString('base64')}`;
const fundOf = async (f: string) => (await loadFunds(true, pool)).find((x) => x.id === f)!;

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
  await pool.query('UPDATE hot_wallet_settings SET second_factor_above_usd = NULL WHERE id');
  for (const u of ['ali', 'sara', 'tg_1']) await fund(u, 100n * USDT);
  [food, school] = (await loadFunds(true, pool)).map((f) => f.id);
});
after(() => pool.end());

describe('charity', () => {
  test('starts off with two drafts nobody sees', async () => {
    assert.equal((await loadFunds(false, pool)).length, 0);
    assert.deepEqual((await loadFunds(true, pool)).map((f) => [f.kind, f.status]), [['food', 'draft'], ['education', 'draft']]);
    const f = await fundOf(food);
    assert.ok(f.unitUsd === null && f.unit.fa && f.unit.en, 'the admin only has to add the price');
    await rejects(give('ali', '5'), 403, 'off');
    await setCharityEnabled(true, ADMIN, pool);
    await rejects(give('ali', '5'), 409, 'closed');
    await setFundStatus(food, 'open', ADMIN, pool);
    await setFundStatus(school, 'open', ADMIN, pool);
  });

  test('a donation goes from the balance to its fund, once', async () => {
    const requestId = id();
    const proof = await withPin('ali', pool);
    const both = await Promise.all([1, 2].map(() => donate('ali', { requestId, fund: food, asset: 'USDT', amount: '20', showName: true }, dir, pool, proof)));
    assert.equal(both[0].id, both[1].id);
    assert.equal(await free('ali'), 80n * USDT);
    assert.equal(await inFund(food), 20n * USDT);
    assert.equal(await inFund(school), 0n);
    await give('sara', '10');
    const { moves } = await loadMoves({}, pool);
    assert.deepEqual(moves.map((m) => [m.what, m.name, m.amount, m.usd]), [['donation', null, '10000000', 10], ['donation', 'Person ali', '20000000', 20]]);
    assert.ok(!JSON.stringify(moves).includes('sara'), 'an anonymous giver cannot be recognised');
  });

  test('needs the PIN, enough balance, the least amount, a listed token and an account that may send', async () => {
    await assert.rejects(donate('ali', { requestId: id(), fund: food, asset: 'USDT', amount: '1' }, dir, pool), (e: unknown) => (e as CharityError).info.need === 'pin');
    await rejects(give('ali', '5000'), 400, 'balance');
    await rejects(give('ali', '0.5'), 400, 'min');
    await rejects(give('ali', '-5'), 400, 'amount');
    await rejects(give('ali', '5', { fund: '999' }), 404);
    await rejects(give('disabled-1', '5'), 403);
    await removeCharityAsset('USDT', pool);
    await rejects(give('ali', '5'), 400, 'asset');
    await saveCharityAsset({ asset: 'usdt', minAmount: '1' }, ADMIN, pool);
    await setBlocked('sara', true, 'test', ADMIN, pool);
    await rejects(give('sara', '5'), 403);
    assert.equal(await free('ali'), 80n * USDT);
  });

  test('a payout can never take more than the fund holds, also not from another fund', async () => {
    await give('ali', '30', { fund: school });
    await rejects(pay('31'), 400, 'fund_balance');
    const two = await Promise.allSettled([pay('20'), pay('20')]);
    assert.equal(two.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(await inFund(food), 10n * USDT);
    assert.equal(await inFund(school), 30n * USDT);
    assert.equal(await free(ADMIN), 20n * USDT);
    await rejects(pay('1', { place: '' }), 400);
    await rejects(pay('1', { purpose: { fa: 'برنج' } }), 400, 'english');
    await assert.rejects(payOut(ADMIN, { requestId: id(), fund: food, asset: 'USDT', amount: '1', purpose: { en: 'x' }, place: 'x' }, dir, pool), (e: unknown) => (e as CharityError).info.need === 'pin');
  });

  test('a payout can go to another account; only that account can give the rest back', async () => {
    const helper = await ensureAccountNo(pool, 'helper');
    const p = await pay('10', { toAccount: helper, fund: school });
    assert.equal(await free('helper'), 10n * USDT);
    await rejects(returnMoney(ADMIN, { requestId: id(), payout: p, amount: '1' }, pool, await withPin(ADMIN, pool)), 403);
    const proof = await withPin('helper', pool);
    const requestId = id();
    await returnMoney('helper', { requestId, payout: p, amount: '4' }, pool, proof);
    await returnMoney('helper', { requestId, payout: p, amount: '4' }, pool, proof);
    await rejects(returnMoney('helper', { requestId: id(), payout: p, amount: '7' }, pool, proof), 400);
    const f = await fundOf(school);
    assert.deepEqual(f.assets, [{ asset: 'USDT', decimals: 6, raised: '30000000', paid: '6000000', left: '24000000' }]);
    assert.deepEqual([f.raisedUsd, f.paidUsd, f.matches], [30, 6, true]);
    const { moves } = await loadMoves({ fund: school, what: 'out' }, pool);
    assert.deepEqual(moves.map((m) => [m.what, m.amount, m.returned]), [['return', '4000000', '0'], ['payout', '10000000', '4000000']]);
    assert.ok(!JSON.stringify(moves).includes(helper) && !JSON.stringify(moves).includes('helper'));
  });

  test('reports count what was done; one that is deleted is gone with its pictures', async () => {
    const payout = (await loadMoves({ fund: food, what: 'out' }, pool)).moves[0].id;
    await rejects(addReport({ payout, text: { fa: 'بدون انگلیسی' } }, ADMIN, pool), 400);
    const a = await addReport({ payout, text: { en: 'For 4 families', ps: 'د ۴ کورنیو لپاره', xx: 'no such language' }, families: '4', people: '25' }, ADMIN, pool);
    const photo = await addPhoto(a, JPEG, ADMIN, pool);
    assert.equal((await photoFile(photo, pool))?.mime, 'image/jpeg');
    await rejects(addPhoto(a, `data:image/png;base64,${Buffer.from('<svg/>').toString('base64')}`, ADMIN, pool), 400);
    for (let i = 1; i < MAX_PHOTOS; i++) await addPhoto(a, JPEG, ADMIN, pool);
    await rejects(addPhoto(a, JPEG, ADMIN, pool), 400);
    assert.deepEqual([(await fundOf(food)).families, (await fundOf(food)).people], [4, 25]);
    const second = (await loadMoves({ fund: food, what: 'out' }, pool)).moves[0].reports[0].photos[1];
    await removePhoto(second, ADMIN, pool);
    assert.equal(await photoFile(second, pool), null);
    await editReport({ id: a, text: { en: 'For 5 families' }, families: '5' }, ADMIN, pool);
    const shown = (await loadMoves({ fund: food, what: 'out' }, pool)).moves[0].reports[0];
    assert.deepEqual([shown.text, shown.families, shown.people], [{ en: 'For 5 families' }, 5, null]);
    await removeReport(a, ADMIN, pool);
    assert.equal(await photoFile(photo, pool), null);
    assert.deepEqual((await loadMoves({ fund: food }, pool)).moves.find((m) => m.id === payout)!.reports, []);
    assert.equal((await fundOf(food)).families, 0);
    await rejects(addPhoto(a, JPEG, ADMIN, pool), 404);
  });

  test('amounts are fixed and rows stay in the database, and a fund with donations keeps its purpose', async () => {
    for (const sql of ['UPDATE charity_donations SET amount = 1', 'DELETE FROM charity_donations', 'UPDATE charity_payouts SET amount = 1', 'DELETE FROM charity_payouts', 'DELETE FROM charity_returns', 'DELETE FROM charity_log', 'UPDATE charity_log SET amount = 1']) {
      await assert.rejects(pool.query(sql), /not allowed/);
    }
    const f = { id: food, title: { en: 'A', ru: 'Б' } };
    await rejects(saveFund({ ...f, kind: 'general' }, ADMIN, pool), 409);
    await rejects(saveFund({ ...f, kind: 'food', zakat: true }, ADMIN, pool), 409);
    await saveFund({ ...f, kind: 'food', unitUsd: '45', unit: { en: 'food for a month' }, goalUsd: '1,000' }, ADMIN, pool);
    assert.deepEqual([(await fundOf(food)).goalUsd, (await fundOf(food)).unitUsd, (await fundOf(food)).title], [1000, 45, { en: 'A', ru: 'Б' }]);
    await rejects(saveFund({ ...f, title: { fa: 'الف' }, kind: 'food' }, ADMIN, pool), 400, 'english');
    await rejects(saveFund({ ...f, kind: 'food', unitUsd: '45' }, ADMIN, pool), 400, 'english');
    await rejects(setFundStatus(food, 'draft', ADMIN, pool), 409);
    await setFundStatus(food, 'closed', ADMIN, pool);
    await rejects(give('ali', '5'), 409, 'closed');
    assert.ok((await loadFunds(false, pool)).some((x) => x.id === food), 'a closed fund stays visible');
    await setFundStatus(food, 'open', ADMIN, pool);
  });

  test('switched off, the record stays readable and payouts go on', async () => {
    await setCharityEnabled(false, ADMIN, pool);
    assert.equal((await loadFunds(false, pool)).length, 2);
    await pay('1');
    await setCharityEnabled(true, ADMIN, pool);
  });

  test('the list has every step once, in pages', async () => {
    for (let i = 0; i < 25; i++) await give('tg_1', '1');
    const seen: string[] = [];
    for (let before: string | null = '0'; before !== null; ) {
      const p: Awaited<ReturnType<typeof loadMoves>> = await loadMoves({ before }, pool);
      seen.push(...p.moves.map((m) => m.tx));
      before = p.next;
    }
    const n = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM ledger_transactions WHERE type LIKE 'charity%'");
    assert.equal(new Set(seen).size, seen.length);
    assert.equal(seen.length, n.rows[0].n);
    assert.equal((await loadMoves({ mine: 'sara' }, pool)).moves.length, 1);
  });

  test('an account that is folded into another takes its donations along', async () => {
    await moveCharity('tg_1', 'google-1', pool);
    assert.equal((await charityHistory('google-1', 200, pool)).length, 25);
    assert.equal((await charityHistory(ADMIN, 200, pool)).filter((x) => x.what === 'payout').length, 2);
  });

  test('test records can be deleted completely, and every amount goes back where it came from', async () => {
    const proof = await withPin(ADMIN, pool);
    await setBlocked('sara', false, 'test', ADMIN, pool);
    const f = await saveFund({ kind: 'general', title: { en: 'Trial' } }, ADMIN, pool);
    await setFundStatus(f, 'open', ADMIN, pool);
    const [sara, mine] = [await free('sara'), await free(ADMIN)];
    const d = (await give('sara', '5', { fund: f, showName: true })).id;
    const p = await pay('5', { fund: f, toAccount: await ensureAccountNo(pool, 'helper') });
    const helper = await free('helper');
    await returnMoney('helper', { requestId: id(), payout: p, amount: '2' }, pool, await withPin('helper', pool));
    const report = await addReport({ payout: p, text: { en: 'Done' } }, ADMIN, pool);
    const photo = await addPhoto(report, JPEG, ADMIN, pool);

    await assert.rejects(removeMove(ADMIN, 'payout', p, pool), (e: unknown) => (e as CharityError).info.need === 'pin');
    await rejects(removeFund(f, ADMIN, pool), 409, 'fund_used');
    await rejects(removeMove(ADMIN, 'donation', d, pool, proof), 409, 'paid_out');
    assert.equal((await loadMoves({ fund: f }, pool)).moves.length, 3, 'a refused delete changes nothing');

    const back = (await loadMoves({ fund: f, what: 'out' }, pool)).moves.find((m) => m.what === 'return')!.id;
    await removeMove(ADMIN, 'return', back, pool, proof);
    assert.equal(await free('helper'), helper);
    await returnMoney('helper', { requestId: id(), payout: p, amount: '1' }, pool, await withPin('helper', pool));

    // the open 4 of 5 come from the admin who deletes, not from the helper
    const two = await Promise.allSettled([1, 2].map(() => removeMove(ADMIN, 'payout', p, pool, proof)));
    assert.equal(two.filter((x) => x.status === 'fulfilled').length, 1);
    assert.deepEqual([await free('helper'), await free(ADMIN)], [helper - USDT, mine - 4n * USDT]);
    assert.equal(await photoFile(photo, pool), null);
    await rejects(returnMoney('helper', { requestId: id(), payout: p, amount: '1' }, pool, await withPin('helper', pool)), 404);
    await rejects(addReport({ payout: p, text: { en: 'x' } }, ADMIN, pool), 404);
    assert.ok((await fundOf(f)).matches);

    await removeMove(ADMIN, 'donation', d, pool, proof);
    assert.equal(await free('sara'), sara);
    assert.deepEqual([(await loadMoves({ fund: f }, pool)).moves, (await loadMoves({ mine: 'sara' }, pool)).moves.filter((m) => m.id === d), (await fundOf(f)).assets], [[], [], []]);
    assert.deepEqual((await charityHistory('sara', 200, pool)).filter((x) => x.id === d).map((x) => x.what), ['refund', 'given'], 'the giver still sees where the money went');
    assert.deepEqual((await charityHistory(ADMIN, 200, pool)).filter((x) => x.id === p).map((x) => [x.what, x.amount]), [['return', '4000000']]);
    await removeFund(f, ADMIN, pool);
    assert.equal(await fundOf(f), undefined);
    await rejects(give('sara', '5', { fund: f }), 404);
    const { log } = await adminCharity(ADMIN, pool);
    assert.deepEqual(log.slice(0, 4).map((x) => [x.action, x.what, x.amount]), [['delete', 'fund', null], ['delete', 'donation', '5000000'], ['delete', 'payout', '4000000'], ['delete', 'return', '2000000']]);
  });

  test('an admin can fix the words of a payout and hide a name, but not name an anonymous giver', async () => {
    const p = (await loadMoves({ fund: food, what: 'out' }, pool)).moves[0].id;
    await rejects(editPayout({ id: p, purpose: { fa: 'x' }, place: 'Kabul' }, ADMIN, pool), 400, 'english');
    await editPayout({ id: p, purpose: { en: 'Flour', tr: 'Un' }, place: 'Kabul' }, ADMIN, pool);
    const m = (await loadMoves({ fund: food, what: 'out' }, pool)).moves[0];
    assert.deepEqual([m.purpose, m.place], [{ en: 'Flour', tr: 'Un' }, 'Kabul']);
    const named = (await adminDonations({ q: await ensureAccountNo(pool, 'ali') }, pool)).donations.find((d) => d.name)!;
    await editDonation(named.id, '', ADMIN, pool);
    assert.equal((await adminDonations({ q: named.id }, pool)).donations[0].name, null);
    await rejects(editDonation(named.id, 'Somebody', ADMIN, pool), 409);
    const first = await adminDonations({}, pool);
    const second = await adminDonations({ before: first.next }, pool);
    assert.ok(first.donations.length === 20 && second.donations.length > 0 && second.donations.every((d) => !first.donations.some((x) => x.id === d.id)));
  });

  test('the books balance, the treasury shows the fund, and its token cannot be deleted', async () => {
    assert.ok((await reconcile(pool)).ok);
    assert.ok((await loadFunds(true, pool)).every((f) => f.matches));
    const t = await treasury(pool, async () => 1);
    assert.equal(t.system.find((s) => s.owner === 'charity')?.available, ((await inFund(food)) + (await inFund(school))).toString());
    const a = await adminCharity(ADMIN, pool);
    assert.equal(a.payouts.length, 3);
    assert.match(a.myAccount, /^\d{8}$/);
    await assert.rejects(deleteAsset('USDT', ADMIN, pool));
  });
});
