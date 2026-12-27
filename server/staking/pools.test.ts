/**
 * Staking pool tests. Needs an EMPTY throwaway PostgreSQL database (the schema is dropped):
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:stakingpools
 * Firestore (the old PAISA positions) is replaced by a small in-memory one.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import type { Firestore } from 'firebase-admin/firestore';
import pg from 'pg';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import type { SecureRouteDeps } from '../secureRoutes.ts';
import { treasury } from '../admin/stats.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
process.env.DATABASE_URL = url; // epoch.ts uses the app's own pool
const { getPool } = await import('../ledger/db.ts');
const { accrueRewards, addPlan, adminPools, deletePlan, editPlan, listPools, moveRewardsPool, myStakes, payRewards, releaseEnded, savePool, setPlanActive, stake, unstake } = await import('./pools.ts');
const { runDailyStaking } = await import('./epoch.ts');

const pool = new pg.Pool({ connectionString: url, max: 10 });
const DAY = 86_400_000;
const rid = () => crypto.randomUUID();
const free = (uid: string, asset: string) => getBalance(userAccount(uid, asset), pool);
const staked = (uid: string, asset: string) => getBalance(userAccount(uid, asset, 'staked'), pool);
const rejects = (p: Promise<unknown>, status: number, re: RegExp) =>
  assert.rejects(p, (e: Error & { status?: number }) => e.status === status && re.test(e.message));

async function give(uid: string, asset: string, amount: bigint) {
  await postTransaction({
    idempotencyKey: `test:dep:${rid()}`, type: 'deposit', createdBy: 'test',
    legs: [{ account: SYSTEM.deposits(asset), amount: -amount }, { account: userAccount(uid, asset), amount }],
  }, pool);
}
const planOf = async (asset: string, label: string) => (await listPools(pool)).find((p) => p.asset === asset)!.plans.find((p) => p.label === label)!.id;
const age = (id: string, ms: number) => pool.query('UPDATE stakes SET created_at = created_at - make_interval(secs => $2), unlock_at = unlock_at - make_interval(secs => $2) WHERE public_id = $1', [id, ms / 1000]);

/** Just what epoch.ts and rewards.ts use of Firestore. */
class FakeFirestore {
  data = new Map<string, Record<string, unknown>>();
  failNextTransaction = false;
  doc(path: string) {
    const snap = () => ({ id: path.split('/')[1], ref, exists: this.data.has(path), data: () => this.data.get(path) });
    const ref = {
      id: path.split('/')[1], path, get: async () => snap(),
      update: async (v: Record<string, unknown>) => void this.data.set(path, { ...this.data.get(path), ...v }),
    };
    return ref;
  }
  collection(name: string) {
    const q = (tests: Array<(d: Record<string, unknown>) => boolean>) => ({
      where: (f: string, op: string, v: unknown) => q([...tests, (d) => (op === '==' ? d[f] === v : Number(d[f]) > Number(v))]),
      get: async () => ({ docs: await Promise.all([...this.data].filter(([k, d]) => k.startsWith(`${name}/`) && tests.every((t) => t(d))).map(([k]) => this.doc(k).get())) }),
    });
    return q([]);
  }
  async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
    if (this.failNextTransaction) {
      this.failNextTransaction = false;
      throw new Error('firestore down');
    }
    const writes: Array<() => void> = [];
    const out = await fn({
      get: (r: { get(): Promise<unknown> }) => r.get(),
      update: (r: { path: string }, v: Record<string, unknown>) => writes.push(() => this.data.set(r.path, { ...this.data.get(r.path), ...v })),
      create: (r: { path: string }, v: Record<string, unknown>) => {
        assert.ok(!this.data.has(r.path), `${r.path} exists`);
        writes.push(() => this.data.set(r.path, v));
      },
    });
    writes.forEach((w) => w());
    return out;
  }
}

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
  await pool.query(`INSERT INTO assets (code, name, chain, decimals, contract_address) VALUES
    ('ANTS', 'Ants', 'TON', 6, 'ants-master'), ('CAKE', 'Cake', 'BSC', 18, '0xcake')`);
});
after(async () => {
  const r = await reconcile(pool);
  assert.deepEqual([r.unbalancedAssets, r.driftedAccounts], [[], []]);
  const drift = await pool.query(`SELECT a.asset FROM accounts a WHERE a.kind = 'staked' AND a.balance <>
    (SELECT coalesce(sum(s.amount), 0) FROM stakes s WHERE s.uid = a.owner_id AND s.asset = a.asset AND s.status = 'active')`);
  assert.equal(drift.rowCount, 0, 'staked balances equal the running stakes');
  await pool.end();
  await getPool().end();
});

describe('pools of different tokens', () => {
  test('a TON token and a BSC token each get their own pool, plans and rewards', async () => {
    await savePool({ asset: 'ANTS', dailyReward: '100', active: true }, 'admin', pool);
    await savePool({ asset: 'CAKE', dailyReward: '3', active: true }, 'admin', pool);
    await addPlan({ asset: 'ANTS', label: 'Flexible', lockDays: 0, multiplier: 1, minStake: '10' }, 'admin', pool);
    await addPlan({ asset: 'ANTS', label: '90 days', lockDays: 90, multiplier: 1.5, minStake: '0' }, 'admin', pool);
    await addPlan({ asset: 'CAKE', label: '30 days', lockDays: 30, multiplier: 1, minStake: '0' }, 'admin', pool);
    const pools = await listPools(pool);
    assert.deepEqual(pools.map((p) => [p.asset, p.networks, p.plans.length]), [['ANTS', ['TON'], 2], ['CAKE', ['BSC'], 1]]);
    await rejects(savePool({ asset: 'NOPE', dailyReward: '1' }, 'admin', pool), 400, /not listed/);
    await rejects(addPlan({ asset: 'ANTS', label: 'x', lockDays: 1, multiplier: 11 }, 'admin', pool), 400, /between 0.1 and 10/);
  });

  test('staking moves the balance once, and refuses what it should', async () => {
    await give('ali', 'ANTS', 1_000_000_000n); // 1000
    await give('sara', 'ANTS', 1_000_000_000n);
    const flex = await planOf('ANTS', 'Flexible');
    const requestId = rid();
    const both = await Promise.all([1, 2, 3].map(() => stake({ uid: 'ali', planId: flex, amount: '100', requestId }, pool)));
    assert.equal(new Set(both.map((b) => b.id)).size, 1);
    assert.deepEqual([await free('ali', 'ANTS'), await staked('ali', 'ANTS')], [900_000_000n, 100_000_000n]);
    await rejects(stake({ uid: 'ali', planId: flex, amount: '5', requestId: rid() }, pool), 400, /minimum/);
    await rejects(stake({ uid: 'ali', planId: flex, amount: '901', requestId: rid() }, pool), 400, /Insufficient/);
    await rejects(stake({ uid: 'ali', planId: '999', amount: '20', requestId: rid() }, pool), 404, /does not exist/);
    await setPlanActive(flex, false, 'admin', pool);
    await rejects(stake({ uid: 'ali', planId: flex, amount: '20', requestId: rid() }, pool), 409, /not open/);
    await setPlanActive(flex, true, 'admin', pool);
    await savePool({ asset: 'ANTS', active: false }, 'admin', pool);
    await rejects(stake({ uid: 'ali', planId: flex, amount: '20', requestId: rid() }, pool), 409, /not open/);
    await savePool({ asset: 'ANTS', active: true }, 'admin', pool);
    assert.equal((await listPools(pool))[0].dailyReward, '100000000', 'switching the pool keeps its daily reward');
  });

  test('the treasury page counts staked tokens as locked', async () => {
    const a = (await treasury(pool, async () => null)).assets.find((x) => x.asset === 'ANTS')!;
    assert.deepEqual([a.available, a.locked, a.users], ['1900000000', [{ reason: 'staked', amount: '100000000' }], '2000000000']);
  });

  test('daily rewards follow power, once per day, and wait while the rewards pool is short', async () => {
    const s = await stake({ uid: 'sara', planId: await planOf('ANTS', '90 days'), amount: '200', requestId: rid() }, pool);
    await age(s.id, 2 * DAY);
    await age((await myStakes('ali', pool)).stakes[0].id, 2 * DAY);
    // ali 100 x1, sara 200 x1.5: 25 and 75 of 100
    await accrueRewards('2026-01-01', { actor: 't' }, pool);
    await accrueRewards('2026-01-01', { actor: 't' }, pool);
    let r = await payRewards(pool);
    assert.deepEqual([r.users, r.short], [0, ['ANTS']]);
    assert.equal(await free('ali', 'ANTS'), 900_000_000n);
    const totals = { asset: 'ANTS', decimals: 6, staked: '200000000', earned: '75000000' };
    assert.deepEqual((await myStakes('sara', pool)).summary, [{ ...totals, paid: '0' }]);
    assert.equal((await adminPools('admin', pool)).pools[0].owed, '100000000');

    await give('admin', 'ANTS', 150_000_000n);
    await rejects(moveRewardsPool({ asset: 'ANTS', amount: '151', direction: 'fund' }, 'admin', pool), 400, /too low/);
    await moveRewardsPool({ asset: 'ANTS', amount: '150', direction: 'fund' }, 'admin', pool);
    const runs = await Promise.all([payRewards(pool), payRewards(pool)]);
    assert.equal(runs[0].users + runs[1].users, 2, 'two runs at once pay each user once');
    assert.deepEqual([await free('ali', 'ANTS'), await free('sara', 'ANTS')], [925_000_000n, 875_000_000n]);
    r = await payRewards(pool);
    assert.equal(r.users, 0);
    assert.equal((await myStakes('sara', pool)).stakes[0].earned, '75000000');
    assert.deepEqual((await myStakes('sara', pool)).summary, [{ ...totals, paid: '75000000' }]);
    assert.deepEqual((await myStakes('sara', pool)).rewards, [{ asset: 'ANTS', date: '2026-01-01', amount: '75000000', staked: '200000000', paid: true }]);
  });

  test('a stake younger than a day earns only its part of the day', async () => {
    await give('late', 'ANTS', 10_000_000_000n);
    const s = await stake({ uid: 'late', planId: await planOf('ANTS', 'Flexible'), amount: '9600', requestId: rid() }, pool);
    await age(s.id, 3600_000); // one hour: counts as 400 of 9600, next to 400 from ali and sara
    await accrueRewards('2026-01-02', { actor: 't' }, pool);
    const got = BigInt((await myStakes('late', pool)).rewards[0].amount);
    assert.ok(got > 49_900_000n && got < 50_100_000n, String(got));
    await unstake('late', s.id, pool);
    await unstake('late', s.id, pool); // twice is harmless
    assert.equal(await free('late', 'ANTS'), 10_000_000_000n);
  });

  test('a locked stake cannot be taken out early and comes back by itself', async () => {
    await give('omar', 'CAKE', 5n * 10n ** 18n);
    const s = await stake({ uid: 'omar', planId: await planOf('CAKE', '30 days'), amount: '5', requestId: rid() }, pool);
    await rejects(unstake('omar', s.id, pool), 409, /locked/);
    await rejects(unstake('ali', s.id, pool), 404, /not found/);
    assert.equal((await releaseEnded(pool)).released, 0);
    await age(s.id, 31 * DAY);
    assert.deepEqual(await releaseEnded(pool), { released: 1, errors: [] });
    assert.deepEqual([await free('omar', 'CAKE'), await staked('omar', 'CAKE')], [5n * 10n ** 18n, 0n]);
  });

  test('editing or deleting a plan leaves running stakes alone', async () => {
    const plans = async () => (await adminPools('admin', pool)).pools.find((p) => p.asset === 'CAKE')!.plans;
    await addPlan({ asset: 'CAKE', label: 'Wrong', lockDays: 365, multiplier: 1.1, minStake: '1' }, 'admin', pool);
    const id = await planOf('CAKE', 'Wrong');
    const s = await stake({ uid: 'omar', planId: id, amount: '2', requestId: rid(), lockDays: 365, multiplier: 1.1 }, pool);
    await editPlan(id, { label: 'Right', lockDays: 180, multiplier: 2, minStake: '0.5' }, 'admin', pool);
    assert.deepEqual((await plans()).find((p) => p.id === id), { id, label: 'Right', lockDays: 180, multiplier: 2, minStake: '500000000000000000', active: true, running: 1 });
    const mine = async () => (await myStakes('omar', pool)).stakes.find((x) => x.id === s.id)!;
    assert.deepEqual([(await mine()).planLabel, (await mine()).lockDays, (await mine()).multiplier], ['Wrong', 365, 1.1]);
    await rejects(editPlan(id, { label: 'Right', lockDays: '', multiplier: 2 }, 'admin', pool), 400, /Lock days/);

    // a page opened before the change still shows the old terms
    await rejects(stake({ uid: 'omar', planId: id, amount: '1', requestId: rid(), lockDays: 365, multiplier: 1.1 }, pool), 409, /just changed/);

    await deletePlan(id, 'admin', pool);
    assert.equal((await plans()).some((p) => p.id === id), false);
    assert.equal((await mine()).status, 'active');
    await rejects(stake({ uid: 'omar', planId: id, amount: '1', requestId: rid() }, pool), 404, /does not exist/);
    await rejects(deletePlan(id, 'admin', pool), 404, /does not exist/);
    await rejects(editPlan(id, { label: 'x', lockDays: 1, multiplier: 1 }, 'admin', pool), 404, /does not exist/);
    await rejects(setPlanActive(id, true, 'admin', pool), 404, /does not exist/);
    await age(s.id, 366 * DAY);
    assert.equal((await releaseEnded(pool)).released, 1);

    await addPlan({ asset: 'CAKE', label: 'Unused', lockDays: 1, multiplier: 1 }, 'admin', pool);
    await deletePlan(await planOf('CAKE', 'Unused'), 'admin', pool);
    assert.equal((await pool.query(`SELECT 1 FROM staking_plans WHERE label = 'Unused'`)).rowCount, 0);
  });
});

describe('old PAISA positions and the PAISA pool', () => {
  const P = 1_000_000_000n;
  const fs = new FakeFirestore();
  const deps = { getAdminFirestoreDb: () => fs as unknown as Firestore, fetchJsonWithTimeout: async () => ({}) } as SecureRouteDeps;
  const old = () => fs.data.get('staking_positions/pos1')!;

  test('the pool takes over the old settings, and one daily reward is shared', async () => {
    fs.data.set('staking_config/main', { dailyEmissionPaisa: 100 });
    fs.data.set('staking_plans/a', { label: '30 Days', lockDays: 30, multiplier: 1, minStake: 10, isActive: true });
    fs.data.set('staking_positions/pos1', { uid: 'old', status: 'active', amountPaisa: 200, effectivePower: 300, multiplier: 1.5, accruedRewardPaisa: 7, claimedRewardPaisa: 7 });
    await give('admin', 'PAISA', 1000n * P);
    await postTransaction({
      idempotencyKey: `test:fund:${rid()}`, type: 'admin_adjustment', createdBy: 't',
      legs: [{ account: userAccount('admin', 'PAISA'), amount: -1000n * P }, { account: SYSTEM.stakingRewardsPool('PAISA'), amount: 1000n * P }],
    }, pool);

    // no new stakes yet: the old position gets the whole day, as before
    await runDailyStaking(deps, '2026-01-01', 't');
    assert.equal(old().accruedRewardPaisa, 107);
    assert.equal(await free('old', 'PAISA'), 100n * P);
    const p = (await listPools(pool)).find((x) => x.asset === 'PAISA')!;
    assert.deepEqual([p.active, p.dailyReward, p.plans.map((x) => [x.label, x.lockDays, x.minStake])], [true, String(100n * P), [['30 Days', 30, String(10n * P)]]]);

    await give('new', 'PAISA', 100n * P);
    await age((await stake({ uid: 'new', planId: p.plans[0].id, amount: '100', requestId: rid() }, pool)).id, 2 * DAY);
    await runDailyStaking(deps, '2026-01-02', 't');
    assert.equal(old().accruedRewardPaisa, 182, '300 of 400 power');
    assert.deepEqual([await free('old', 'PAISA'), await free('new', 'PAISA')], [175n * P, 25n * P]);
    assert.equal(old().amountPaisa, 200);
  });

  test('a run that stops half way is finished by the next one, with the same split', async () => {
    fs.failNextTransaction = true;
    await assert.rejects(runDailyStaking(deps, '2026-01-03', 't'), /firestore down/);
    assert.equal(old().accruedRewardPaisa, 182);
    await runDailyStaking(deps, '2026-01-03', 't');
    await runDailyStaking(deps, '2026-01-03', 't');
    assert.equal(old().accruedRewardPaisa, 257);
    assert.deepEqual([await free('old', 'PAISA'), await free('new', 'PAISA')], [250n * P, 50n * P]);
  });

  test('a day the old system already paid is not paid again, and future days are refused', async () => {
    fs.data.set('staking_epochs/ep_2026_01_04', { epochDate: '2026-01-04' });
    await runDailyStaking(deps, '2026-01-04', 't');
    assert.deepEqual([old().accruedRewardPaisa, await free('new', 'PAISA')], [257, 50n * P]);
    await rejects(runDailyStaking(deps, '2999-01-01', 't'), 400, /not started/);
    await rejects(runDailyStaking(deps, 'nonsense', 't'), 400, /Invalid date/);
  });
});
