/**
 * Points tests. Needs an EMPTY throwaway PostgreSQL database (the schema is dropped):
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:points
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { postTransaction, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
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
const task = async (uid: string, code: string) => (await userTasks(uid, pool)).find((t) => t.code === code)!;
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
    assert.equal((await userTasks('early-b', pool)).every((t) => t.state === 'open'), true);
    await rejects(startSeason(0, ADMIN, pool), 400, /1 to 365/);
    await startSeason(90, ADMIN, pool);
    await rejects(startSeason(90, ADMIN, pool), 409, /already running/);
    assert.equal(await syncPoints(pool), 0);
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
    assert.equal((await task('ali', 'first_spot')).state, 'done');
    await Promise.all([userTasks('ali', pool), userTasks('ali', pool)]);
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
