/**
 * Points tests. Needs an EMPTY throwaway PostgreSQL database (the schema is dropped):
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:points
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import type { Proof } from '../security/guard.ts';
import { withPin } from '../security/testPin.ts';
import { listTransfers, type UserDirectory } from '../transfers/transfers.ts';
import { adminCustom, claimStates, claimTask, decideClaim, listCustomTasks, saveCustomTask, setCustomTask, startTask, tokenRewards } from './customTasks.ts';
import { placeOrder, type PlaceOrderInput } from '../spot/engine.ts';
import {
  adjustPoints, adminOverview, changeSeasonDays, currentSeason, leaderboard, myPoints, PointsError, rates, saveSettings, saveTask, saveTelegramMember,
  setPointsUsd, startSeason, syncPoints, userTasks,
} from './points.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 20 });
const PAISA = 1_000_000_000n;
const USDT = 1_000_000n;
const ADMIN = 'admin-1';
let tonUsd: number | null = 2;

async function fund(uid: string, asset: string, amount: bigint) {
  await postTransaction({
    idempotencyKey: `test:fund:${crypto.randomUUID()}`, type: 'deposit', createdBy: 'test',
    legs: [{ account: SYSTEM.deposits(asset), amount: -amount }, { account: userAccount(uid, asset), amount }],
  }, pool);
}
const order = (uid: string, o: Omit<PlaceOrderInput, 'owner' | 'market'>, type: 'user' | 'system' = 'user') => placeOrder({ market: 'PAISA/USDT', ...o, owner: { type, id: uid } }, pool);
/** `buyer` takes `paisa` PAISA from `seller` at 0.001 USDT. */
async function trade(seller: string, buyer: string, paisa: bigint) {
  await fund(seller, 'PAISA', paisa * PAISA);
  await fund(buyer, 'USDT', paisa * 1000n);
  await order(seller, { side: 'sell', type: 'limit', price: 1000n, baseQty: paisa * PAISA });
  return order(buyer, { side: 'buy', type: 'limit', price: 1000n, baseQty: paisa * PAISA });
}
const verify = (uid: string) => pool.query("INSERT INTO user_kyc (uid, status, full_name, country, updated_by) VALUES ($1, 'verified', 'Name', 'AF', 'test')", [uid]);
const total = async (uid: string) => Number((await myPoints(uid, (await currentSeason(pool))!.id, pool)).total);
/** collects what is finished, and returns the task after that */
const task = async (uid: string, code: string) => (await userTasks(uid, pool, code)).find((t) => t.code === code)!;
const look = async (uid: string, code: string) => (await userTasks(uid, pool)).find((t) => t.code === code)!;
const rejects = (p: Promise<unknown>, status: number, re: RegExp) => assert.rejects(p, (e: unknown) => e instanceof PointsError && e.status === status && re.test(e.message));
/** Moves the season's start back, as if it had been running for a while. */
const ageSeason = (days: number) => pool.query('UPDATE points_seasons SET starts_at = starts_at - make_interval(days => $1)', [days]);
const spotDay = (uid: string, at: string, usd = 20) =>
  pool.query("INSERT INTO points_events (season_id, uid, kind, points, volume_usd, source_key, occurred_at, created_by) VALUES ((SELECT max(id) FROM points_seasons), $1, 'spot', 1, $2, $3, $4, 'test')", [uid, usd, crypto.randomUUID(), at]);

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
  await pool.query("UPDATE markets SET status = 'active' WHERE symbol = 'PAISA/USDT'");
  setPointsUsd(async (a) => (a.code === 'USDT' ? 1 : a.code === 'PAISA' ? 0.001 : tonUsd));
});
after(() => pool.end());

describe('points from Spot fees', () => {
  test('nothing counts before a season starts', async () => {
    await trade('early-s', 'early-b', 100_000n);
    assert.equal(await syncPoints(pool), 0);
    // what is already finished waits for the season, and cannot be collected yet
    assert.deepEqual([(await task('early-b', 'first_spot')).state, (await task('early-b', 'kyc')).state], ['soon', 'open']);
    await verify('early-b');
    assert.equal((await task('early-b', 'kyc')).state, 'soon');
    await rejects(startSeason(0, ADMIN, pool), 400, /1 to 365/);
    await startSeason(90, ADMIN, pool);
    await rejects(startSeason(90, ADMIN, pool), 409, /already running/);
    assert.equal(await syncPoints(pool), 0);
    // now the first trade of before counts for the task, but its fee gives no points
    assert.deepEqual([(await look('early-b', 'first_spot')).state, (await look('early-b', 'kyc')).state], ['claim', 'claim']);
    assert.equal(await total('early-b'), 0);
    assert.equal((await task('early-b', 'first_spot')).state, 'done');
    assert.equal((await look('early-b', 'kyc')).state, 'claim');
    assert.equal(await total('early-b'), 30);
  });

  test('100 points for each dollar of fee: 20 per $100 for the taker, 10 for the maker', async () => {
    await trade('sara', 'ali', 100_000n); // 100 USDT
    assert.equal(await syncPoints(pool), 2);
    assert.deepEqual([await total('ali'), await total('sara')], [20, 10]);
    assert.deepEqual(await rates(pool), { taker: 20, maker: 10, p2pMax: 0 });
  });

  test('running again, or twice at once, adds nothing', async () => {
    await trade('sara', 'ali', 50_000n);
    const other = new pg.Pool({ connectionString: url });
    await Promise.all([syncPoints(pool), syncPoints(other), syncPoints(pool)]);
    await syncPoints(pool);
    await other.end();
    assert.deepEqual([await total('ali'), await total('sara')], [30, 15]);
  });

  test('the market maker and the pool earn nothing', async () => {
    await postTransaction({
      idempotencyKey: 'test:market-maker', type: 'deposit', createdBy: 'test',
      legs: [{ account: SYSTEM.deposits('PAISA'), amount: -100_000n * PAISA }, { account: { ownerType: 'system', ownerId: 'market_maker', asset: 'PAISA', kind: 'available' }, amount: 100_000n * PAISA }],
    }, pool);
    await order('market_maker', { side: 'sell', type: 'limit', price: 1000n, baseQty: 100_000n * PAISA }, 'system');
    await fund('reza', 'USDT', 100n * USDT);
    await order('reza', { side: 'buy', type: 'limit', price: 1000n, baseQty: 100_000n * PAISA });
    assert.equal(await syncPoints(pool), 1);
    assert.equal(await total('reza'), 20);
    assert.equal(await total('market_maker'), 0);
  });

  test('a trade whose price is missing gets its points once the price is back', async () => {
    const real = tonUsd;
    setPointsUsd(async () => null);
    await trade('sara', 'late', 100_000n);
    assert.equal(await syncPoints(pool), 0);
    assert.equal(await total('late'), 0);
    setPointsUsd(async (a) => (a.code === 'USDT' ? 1 : a.code === 'PAISA' ? 0.001 : real));
    assert.equal(await syncPoints(pool), 2);
    assert.equal(await total('late'), 20);
  });
});

describe('points from P2P fees', () => {
  test('only the advertiser of a finished order with a fee earns', async () => {
    const ins = (id: string, status: string, fee: bigint) =>
      pool.query(
        `INSERT INTO p2p_orders (public_id, ad_id, ad_side, maker_uid, taker_uid, buyer_uid, seller_uid, asset, fiat, country, price_e8, amount, fee, escrow, fiat_amount, pay_methods, status, pay_deadline, finished_at)
         VALUES ($1, 1, 'sell', 'adv', 'cust', 'cust', 'adv', 'USDT', 'AFN', 'AF', 1, $2, $3, $2, 1, '[]', $4, now(), now())`,
        [id, (200n * USDT).toString(), fee.toString(), status],
      );
    await pool.query('ALTER TABLE p2p_orders DROP CONSTRAINT p2p_orders_ad_id_fkey');
    await ins('000000000001', 'completed', USDT);
    await ins('000000000002', 'completed', 0n);
    await ins('000000000003', 'cancelled', USDT);
    assert.equal(await syncPoints(pool), 1);
    assert.deepEqual([await total('adv'), await total('cust')], [100, 0]);
  });
});

describe('tasks', () => {
  test('finished tasks wait for the identity check, then count once', async () => {
    assert.equal((await task('ali', 'first_spot')).state, 'ready');
    assert.equal((await task('cust', 'first_p2p')).state, 'ready');
    assert.equal((await task('ali', 'first_p2p')).state, 'open');
    const beforeKyc = await total('ali');
    await verify('ali');
    assert.equal((await look('ali', 'first_spot')).state, 'claim');
    assert.equal(await total('ali'), beforeKyc); // nothing until the user collects
    await Promise.all(['first_spot', 'first_spot', 'kyc', 'kyc'].map((c) => userTasks('ali', pool, c)));
    assert.equal((await task('ali', 'first_spot')).state, 'done');
    assert.equal(await total('ali'), beforeKyc + 100 + 30); // identity + first trade
  });

  test('small trades and small deposits do not finish a task', async () => {
    await verify('small');
    await trade('sara', 'small', 9_000n);
    await syncPoints(pool);
    assert.equal((await task('small', 'first_spot')).state, 'open');
    const dep = (hash: string, amount: bigint) =>
      pool.query("INSERT INTO chain_deposits (chain, tx_hash, asset, amount, uid, status) VALUES ('TON', $1, 'USDT', $2, 'small', 'credited')", [hash, amount.toString()]);
    await dep('h1', 9n * USDT);
    assert.equal((await task('small', 'first_deposit')).state, 'open');
    await dep('h2', 10n * USDT);
    assert.equal((await task('small', 'first_deposit')).state, 'done');
    // a deposit from before the season counts too, and its points are dated in the season
    await verify('old-user');
    await pool.query("INSERT INTO chain_deposits (chain, tx_hash, asset, amount, uid, status, created_at) VALUES ('TON', 'h3', 'USDT', $1, 'old-user', 'credited', now() - interval '200 days')", [(50n * USDT).toString()]);
    assert.equal((await look('old-user', 'first_deposit')).state, 'claim');
    assert.equal((await task('old-user', 'first_deposit')).state, 'done');
    assert.equal(await total('old-user'), 50);
    // no single deposit, but all tokens on the exchange together are worth $10
    await verify('holder');
    await fund('holder', 'USDT', 6n * USDT);
    assert.equal((await look('holder', 'first_deposit')).state, 'open');
    await fund('holder', 'PAISA', 4_000n * PAISA);
    assert.equal((await look('holder', 'first_deposit')).state, 'claim');
  });

  test('a task that is off is hidden and gives nothing', async () => {
    await saveTask({ code: 'kyc', points: 100, enabled: false }, ADMIN, pool);
    await verify('nokyc-task');
    assert.equal((await userTasks('nokyc-task', pool)).some((t) => t.code === 'kyc'), false);
    assert.equal(await total('nokyc-task'), 0);
    await saveTask({ code: 'kyc', points: 100, enabled: true }, ADMIN, pool);
    await rejects(saveTask({ code: 'nope', points: 1, enabled: true }, ADMIN, pool), 404, /does not exist/);
  });

  test('the Telegram task needs a channel, and one Telegram account counts once', async () => {
    assert.equal((await userTasks('ali', pool)).some((t) => t.code === 'telegram'), false);
    await rejects(saveSettings({ pointsPerUsd: 100, telegramChannel: 'a b' }, ADMIN, pool), 400, /@name/);
    await saveSettings({ pointsPerUsd: 100, telegramChannel: 'https://t.me/sepex_news' }, ADMIN, pool);
    await saveTelegramMember('ali', '777', pool);
    await saveTelegramMember('ali', '777', pool);
    await rejects(saveTelegramMember('small', '777', pool), 409, /another account/);
    assert.equal((await task('ali', 'telegram')).state, 'done');
  });

  test('three different days of one week, once for each week', async () => {
    await ageSeason(40);
    await verify('week');
    const monday = new Date(Date.now() - 21 * 86_400_000);
    monday.setUTCHours(12, 0, 0, 0);
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
    const day = (n: number) => new Date(monday.getTime() + n * 86_400_000).toISOString();
    await spotDay('week', day(0));
    await spotDay('week', day(1), 5); // under $10
    await spotDay('week', day(2));
    assert.equal((await task('week', 'weekly_trader')).times, 0);
    await spotDay('week', day(7)); // next Monday belongs to another week
    assert.equal((await task('week', 'weekly_trader')).times, 0);
    await spotDay('week', day(6)); // Sunday still counts
    assert.equal((await task('week', 'weekly_trader')).times, 1);
    await spotDay('week', day(8));
    await spotDay('week', day(9));
    assert.equal((await task('week', 'weekly_trader')).times, 2);
    assert.equal((await task('week', 'weekly_trader')).times, 2);
  });

  test('each full 30 days of a stake worth at least $10, counted from the start of the season', async () => {
    await verify('staker');
    await pool.query("INSERT INTO staking_pools (asset, active, updated_by) VALUES ('PAISA', true, 't') ON CONFLICT DO NOTHING");
    const plan = (await pool.query<{ id: string }>("INSERT INTO staking_plans (asset, label, lock_days, multiplier_bps, updated_by) VALUES ('PAISA', 'x', 0, 10000, 't') RETURNING id")).rows[0].id;
    const tx = (await pool.query<{ id: string }>('SELECT max(id)::text AS id FROM ledger_transactions')).rows[0].id;
    const stake = (id: string, paisa: bigint, days: number) =>
      pool.query("INSERT INTO stakes (public_id, uid, asset, plan_id, plan_label, amount, multiplier_bps, lock_days, unlock_at, stake_tx_id, created_at) VALUES ($1, 'staker', 'PAISA', $2, 'x', $3, 10000, 0, now(), $4, now() - make_interval(days => $5))", [id, plan, (paisa * PAISA).toString(), tx, days]);
    await stake('dust', 100n, 35);
    assert.equal((await task('staker', 'staking_30d')).times, 0);
    await stake('real', 20_000n, 300); // the season is 40 days old
    const t = await task('staker', 'staking_30d');
    assert.deepEqual([t.times, t.progress], [1, { done: 10, of: 30 }]);
  });
});

describe('ranking and admin', () => {
  test('the ranking shows the P2P nickname, never the account; a blocked account is left out', async () => {
    const s = (await currentSeason(pool))!.id;
    await pool.query("INSERT INTO p2p_profiles (uid, nickname, country, fiat, updated_by) VALUES ('ali', 'Ali_K', 'AF', 'AFN', 'test')");
    const top = await leaderboard(s, pool);
    const ali = top.find((t) => t.uid === 'ali')!;
    assert.equal(ali.nickname, 'Ali_K');
    assert.equal(top.find((t) => t.uid === 'week')!.nickname, null);
    assert.deepEqual(top.map((t) => Number(t.points)), top.map((t) => Number(t.points)).sort((a, b) => b - a));
    assert.equal((await myPoints('ali', s, pool)).rank, ali.rank);
    await pool.query("INSERT INTO user_security (uid, blocked, block_reason, updated_by) VALUES ('ali', true, 'test', 't')");
    assert.equal((await leaderboard(s, pool)).some((t) => t.uid === 'ali'), false);
  });

  test('a correction needs a reason, is applied once, and history cannot be changed', async () => {
    const now = await total('sara');
    const requestId = crypto.randomUUID();
    await rejects(adjustPoints({ uid: 'sara', points: -5, note: ' ', requestId }, ADMIN, pool), 400, /reason/);
    await adjustPoints({ uid: 'sara', points: -5, note: 'fake trades', requestId }, ADMIN, pool);
    await adjustPoints({ uid: 'sara', points: -5, note: 'fake trades', requestId }, ADMIN, pool);
    assert.equal(await total('sara'), now - 5);
    await assert.rejects(pool.query("UPDATE points_events SET points = 1 WHERE uid = 'sara'"));
    await assert.rejects(pool.query('DELETE FROM points_events'));
    const o = await adminOverview(pool);
    assert.equal((o.counts as Record<string, number>).weekly_trader, 2);
    assert.ok(Number(o.totals!.fee_usd) > 0);
  });

  test('after the end nothing new counts, and a second season starts from zero', async () => {
    await rejects(changeSeasonDays(10, ADMIN, pool), 400, /already run longer/);
    await changeSeasonDays(100, ADMIN, pool);
    await syncPoints(pool); // the start was moved back above, so older trades are inside now
    await pool.query('UPDATE points_seasons SET ends_at = now()');
    const done = await total('late');
    await trade('sara', 'late', 100_000n);
    assert.equal(await syncPoints(pool), 0);
    await verify('late');
    assert.equal((await task('late', 'kyc')).state, 'open'); // the identity check came after the end
    assert.equal((await task('late', 'first_spot')).state, 'done'); // the trade was in time
    assert.equal(await total('late'), done + 30);
    await rejects(changeSeasonDays(100, ADMIN, pool), 409, /No season/);
    await startSeason(30, ADMIN, pool);
    assert.equal(await total('late'), 0);
    assert.equal((await task('ali', 'first_spot')).state, 'done'); // first times count once, not every season
    assert.equal(await total('ali'), 0);
  });
});

describe('tasks an admin writes', () => {
  const dir: UserDirectory = { getUser: async (uid) => ({ uid, displayName: uid }), getUserByEmail: async () => null };
  const paisa = async (uid: string) => Number((await getBalance(userAccount(uid, 'PAISA'), pool)) / PAISA);
  const base = { title: 'Follow us', text: 'On X', url: 'x.com/sepex', repeatHours: null, verify: 'click', reward: 'points', points: 10 };
  const token = { ...base, reward: 'token', asset: 'PAISA', amount: '500' };
  let pin: Proof;
  const state = async (uid: string, id: number) => (await claimStates(uid, await listCustomTasks(pool), pool)).find((s) => s.id === id)!;
  /** opens the link, long enough ago */
  const visit = async (uid: string, id: number) => {
    await startTask(uid, id, pool);
    await pool.query("UPDATE points_task_claims SET started_at = now() - interval '1 minute' WHERE uid = $1 AND status = 'started'", [uid]);
  };
  const claim = (uid: string, id: number, proof?: string) => claimTask(uid, { id, proof }, dir, pool);
  const hoursLater = (uid: string, h: number) => pool.query("UPDATE points_task_claims SET claimed_at = claimed_at - make_interval(hours => $2) WHERE uid = $1 AND status = 'paid'", [uid, h]);

  before(async () => {
    await pool.query("INSERT INTO hot_wallet_settings (id, second_factor_above_usd, updated_by) VALUES (true, NULL, 'test') ON CONFLICT (id) DO UPDATE SET second_factor_above_usd = NULL");
    pin = await withPin('boss', pool);
    await fund('boss', 'PAISA', 2000n * PAISA);
    for (const u of ['c1', 'c2', 'c3', 'c4', 'c5']) await verify(u);
  });

  test('bad input is refused', async () => {
    const bad = (x: object, re: RegExp) => rejects(saveCustomTask({ ...base, ...x }, 'boss', pin, pool), 400, re);
    await bad({ title: ' ' }, /title/);
    for (const url of ['javascript:alert(1)', 'http://x.com', '//evil.com', '/\\evil.com', 'https://user@x.com']) await bad({ url }, /https/);
    await bad({ repeatHours: 0 }, /hours/);
    await bad({ points: 0 }, /Points/);
    await bad({ maxPeople: 0 }, /people/);
    await bad({ verify: 'none' }, /checked/);
    await bad({ ...token, asset: 'NOPE' }, /Choose a token/);
    await assert.rejects(saveCustomTask({ ...token, amount: '0' }, 'boss', pin, pool), /greater than 0/);
  });

  test('points: open the link, then collect, once', async () => {
    const id = await saveCustomTask(base, 'boss', {}, pool);
    assert.equal((await listCustomTasks(pool)).find((t) => t.id === id)!.url, 'https://x.com/sepex');
    await rejects(claim('nobody', id), 403, /Verify your identity/);
    await rejects(claim('c1', id), 409, /Open the link/);
    await startTask('c1', id, pool);
    await rejects(claim('c1', id), 409, /Open the link/); // too fast
    await visit('c1', id);
    const before = await total('c1');
    assert.equal(await claim('c1', id), 'paid');
    assert.equal(await total('c1'), before + 10);
    assert.equal((await state('c1', id)).state, 'done');
    await rejects(claim('c1', id), 409, /already have/);
    assert.equal((await myPoints('c1', (await currentSeason(pool))!.id, pool)).recent[0].title, 'Follow us');
    assert.equal((await userTasks('c1', pool)).length > 0, true);
  });

  test('a token reward needs the PIN of the admin and is a transfer from their balance', async () => {
    await assert.rejects(saveCustomTask(token, 'boss', {}, pool), (e: { info?: { need?: string } }) => e.info?.need === 'pin');
    const id = await saveCustomTask({ ...token, maxPeople: 2 }, 'boss', pin, pool);
    await rejects(claim('boss', id), 403, /identity/);
    await visit('c1', id);
    assert.equal(await claim('c1', id), 'paid');
    assert.deepEqual([await paisa('boss'), await paisa('c1')], [1500, 500]);
    const [t] = await listTransfers('c1', 5, pool);
    assert.deepEqual([t.direction, t.counterparty.label, t.note], ['in', 'Sepex Rewards', 'Follow us']);
    assert.deepEqual(await tokenRewards('c1', pool), [{ asset: 'PAISA', amount: '500' }]);
    // words can change without the PIN, a bigger reward or more people cannot
    await saveCustomTask({ ...token, id, title: 'New name', maxPeople: 2 }, 'other-admin', {}, pool);
    await assert.rejects(saveCustomTask({ ...token, id, maxPeople: 3 }, 'boss', {}, pool), (e: { info?: { need?: string } }) => e.info?.need === 'pin');
    await assert.rejects(saveCustomTask({ ...token, id, amount: '900', maxPeople: 2 }, 'boss', {}, pool), (e: { info?: { need?: string } }) => e.info?.need === 'pin');
    // the second place is the last one, even when several people ask at once
    for (const u of ['c2', 'c3', 'c4']) await visit(u, id);
    const r = await Promise.allSettled(['c2', 'c3', 'c4'].map((u) => claim(u, id)));
    assert.equal(r.filter((x) => x.status === 'fulfilled').length, 1);
    assert.equal(await paisa('boss'), 1000);
    assert.equal((await listCustomTasks(pool)).find((t2) => t2.id === id)!.left, 0);
    await setCustomTask({ id, deleted: true }, 'boss', pool);
  });

  test('repeats by hours; the same person asking twice at once is paid once', async () => {
    const id = await saveCustomTask({ ...token, url: '', amount: '100', repeatHours: 72, maxPeople: 1 }, 'boss', pin, pool);
    const had = await paisa('c5');
    const r = await Promise.allSettled([claim('c5', id), claim('c5', id), claim('c5', id)]);
    assert.equal(r.filter((x) => x.status === 'fulfilled').length, 1);
    assert.equal(await paisa('c5'), had + 100);
    await hoursLater('c5', 71);
    await rejects(claim('c5', id), 409, /too early/);
    assert.equal((await state('c5', id)).state, 'wait');
    await hoursLater('c5', 1);
    assert.equal(await claim('c5', id), 'paid'); // the only place is already theirs
    assert.equal(await paisa('c5'), had + 200);
    await rejects(claim('c4', id), 409, /finished/);
    await setCustomTask({ id, enabled: false }, 'boss', pool);
    await rejects(claim('c4', id), 409, /closed/);
  });

  test('without a limit it goes on until the balance is empty, and nobody loses their turn', async () => {
    const id = await saveCustomTask({ ...token, url: '', amount: '700' }, 'boss', pin, pool);
    assert.equal(await claim('c1', id), 'paid'); // 800 -> 100
    assert.equal((await listCustomTasks(pool)).find((t) => t.id === id)!.empty, true);
    await rejects(claim('c2', id), 409, /finished for now/);
    assert.equal((await state('c2', id)).state, 'open');
    await fund('boss', 'PAISA', 700n * PAISA);
    assert.equal(await claim('c2', id), 'paid');
    await setCustomTask({ id, enabled: false }, 'boss', pool);
  });

  test('checked by an admin: paid only when accepted, with the reward of that day', async () => {
    const id = await saveCustomTask({ ...token, url: '', verify: 'manual', amount: '50' }, 'boss', pin, pool);
    await rejects(claim('c3', id), 400, /username or a link/);
    const had = await paisa('c3');
    assert.equal(await claim('c3', id, '@c3'), 'pending');
    assert.equal(await claim('c3', id, '@c3'), 'pending');
    assert.equal(await claim('c4', id, '@C3'), 'pending');
    assert.equal(await paisa('c3'), had);
    await saveCustomTask({ ...token, id, url: '', verify: 'manual', amount: '1' }, 'boss', pin, pool);
    const { waiting } = await adminCustom('boss', pool);
    assert.deepEqual(waiting.map((w) => [w.uid, w.same]), [['c3', 1], ['c4', 1]]);
    const both = await Promise.allSettled([1, 2].map(() => decideClaim({ id: waiting[0].id, approve: true }, 'boss', dir, pool)));
    assert.equal(both.filter((x) => x.status === 'fulfilled').length, 1);
    assert.equal(await paisa('c3'), had + 50);
    await decideClaim({ id: waiting[1].id, approve: false, note: 'Not found' }, 'boss', dir, pool);
    assert.deepEqual(await state('c4', id), { id, joined: false, state: 'open', refused: 'Not found' });
    assert.equal(await claim('c4', id, '@c4'), 'pending');
  });

  test('a blocked payer pays nothing, and the books still add up', async () => {
    const id = await saveCustomTask({ ...token, url: '', amount: '1' }, 'boss', pin, pool);
    await pool.query("INSERT INTO user_security (uid, blocked, block_reason, updated_by) VALUES ('boss', true, 'test', 'test') ON CONFLICT (uid) DO UPDATE SET blocked = true, block_reason = 'test'");
    await rejects(claim('c1', id), 409, /cannot be paid right now/);
    assert.equal((await reconcile(pool)).ok, true);
  });
});
