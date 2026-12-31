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
const age = (id: string, ms: number) =>
  pool.query(
    `UPDATE stakes SET created_at = created_at - make_interval(secs => $2), unlock_at = unlock_at - make_interval(secs => $2),
            accrued_to = accrued_to - make_interval(secs => $2) WHERE public_id = $1`,
    [id, ms / 1000],
  );
/** Lets days pass for a user's newest stake. */
const shift = async (uid: string, days: number) => age((await myStakes(uid, pool)).stakes[0].id, days * DAY);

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
  const reserve = await pool.query(`SELECT a.asset, a.balance, x.want FROM assets n JOIN accounts a ON a.asset = n.code AND a.owner_id = 'staking_reserved'
    CROSS JOIN LATERAL (SELECT coalesce((SELECT sum(reward_left) FROM stakes WHERE asset = n.code), 0) + coalesce((SELECT sum(r.amount) FROM stake_rewards r
      JOIN stakes s ON s.id = r.stake_id WHERE r.asset = n.code AND r.ledger_tx_id IS NULL), 0) AS want) x WHERE a.balance <> x.want`);
  assert.deepEqual(reserve.rows, [], 'what is set aside equals what running stakes still get');
  await pool.end();
  await getPool().end();
});

/** Stakes in a plan with the terms it has now, like a page that was just loaded. */
async function put(uid: string, planId: string, amount: string, requestId: string = rid()) {
  const plan = (await listPools(pool)).flatMap((p) => p.plans).find((p) => p.id === planId);
  return stake({ uid, planId, amount, requestId, lockDays: plan?.lockDays, rate: plan?.rate }, pool);
}
const poolOf = async (asset: string) => (await adminPools('admin', pool)).pools.find((p) => p.asset === asset)!;
const ANTS = 1_000_000n;
const CAKE = 10n ** 18n;

describe('pools of different tokens', () => {
  test('a TON token and a BSC token each get their own pool and plans', async () => {
    await savePool({ asset: 'ANTS', active: true }, 'admin', pool);
    await savePool({ asset: 'CAKE', active: true }, 'admin', pool);
    await addPlan({ asset: 'ANTS', label: 'Flexible', lockDays: 0, rate: 0, minStake: '10' }, 'admin', pool);
    await addPlan({ asset: 'ANTS', label: '90 days', lockDays: 90, rate: 0, minStake: '0' }, 'admin', pool);
    await addPlan({ asset: 'CAKE', label: 'Half year', lockDays: 180, rate: 20, minStake: '0' }, 'admin', pool);
    const pools = await listPools(pool);
    assert.deepEqual(pools.map((p) => [p.asset, p.networks, p.plans.length]), [['ANTS', ['TON'], 2], ['CAKE', ['BSC'], 1]]);
    await rejects(savePool({ asset: 'NOPE' }, 'admin', pool), 400, /not listed/);
    await rejects(addPlan({ asset: 'ANTS', label: 'x', lockDays: 1, rate: 1001 }, 'admin', pool), 400, /between 0 and 1000/);
    await rejects(addPlan({ asset: 'ANTS', label: 'x', lockDays: 1, rate: '' }, 'admin', pool), 400, /between 0 and 1000/);
    await rejects(addPlan({ asset: 'ANTS', label: 'x', lockDays: 0, rate: 5 }, 'admin', pool), 400, /needs a lock/);
  });

  test('staking moves the balance once, and refuses what it should', async () => {
    await give('ali', 'ANTS', 1000n * ANTS);
    await give('sara', 'ANTS', 1000n * ANTS);
    const flex = await planOf('ANTS', 'Flexible');
    const requestId = rid();
    const both = await Promise.all([1, 2, 3].map(() => put('ali', flex, '100', requestId)));
    assert.equal(new Set(both.map((b) => b.id)).size, 1);
    assert.deepEqual([await free('ali', 'ANTS'), await staked('ali', 'ANTS')], [900n * ANTS, 100n * ANTS]);
    await rejects(put('ali', flex, '5'), 400, /minimum/);
    await rejects(put('ali', flex, '901'), 400, /Insufficient/);
    await rejects(put('ali', '999', '20'), 404, /does not exist/);
    await setPlanActive(flex, false, 'admin', pool);
    await rejects(put('ali', flex, '20'), 409, /not open/);
    await setPlanActive(flex, true, 'admin', pool);
    await savePool({ asset: 'ANTS', active: false }, 'admin', pool);
    await rejects(put('ali', flex, '20'), 409, /not open/);
    await savePool({ asset: 'ANTS', active: true }, 'admin', pool);
  });

  test('the treasury page counts staked tokens as locked', async () => {
    const a = (await treasury(pool, async () => null)).assets.find((x) => x.asset === 'ANTS')!;
    assert.deepEqual([a.available, a.locked, a.users], ['1900000000', [{ reason: 'staked', amount: '100000000' }], '2000000000']);
  });

  test('a plan at 0% pays nothing', async () => {
    await give('zero', 'ANTS', 100n * ANTS);
    const s = await put('zero', await planOf('ANTS', '90 days'), '100');
    await age(s.id, 10 * DAY);
    await give('admin', 'ANTS', 150n * ANTS);
    await rejects(moveRewardsPool({ asset: 'ANTS', amount: '151', direction: 'fund' }, 'admin', pool), 400, /too low/);
    await moveRewardsPool({ asset: 'ANTS', amount: '150', direction: 'fund' }, 'admin', pool);
    await accrueRewards('2026-01-02', { actor: 't' }, pool);
    assert.equal((await myStakes('zero', pool)).stakes[0].earned, '0');
    // the ten days at 0% do not count after a raise: 80 days at 36.5% are left
    await editPlan(await planOf('ANTS', '90 days'), { label: '90 days', lockDays: 90, rate: 36.5, minStake: '0' }, 'admin', pool);
    const reserved = BigInt((await poolOf('ANTS')).reserved);
    assert.ok(reserved <= 8n * ANTS && reserved > 8n * ANTS - 100n, String(reserved));
  });
});

describe('yearly rates', () => {
  const run = async (date: string) => {
    await accrueRewards(date, { actor: 't' }, pool);
    return payRewards(pool);
  };
  const near = (got: bigint, want: number, what?: string) => assert.ok(Math.abs(Number(got) / 1e18 - want) < 0.05, `${what ?? ''} ${Number(got) / 1e18} is not ${want}`);
  const earned = async (uid: string) => BigInt((await myStakes(uid, pool)).stakes[0].earned);
  const edit = async (rate: number) => editPlan(await planOf('CAKE', 'Half year'), { label: 'Half year', lockDays: 180, rate, minStake: '0' }, 'admin', pool);

  test('a stake needs its whole reward in the pool, which is then set aside', async () => {
    const plan = await planOf('CAKE', 'Half year');
    await give('omar', 'CAKE', 1_000_000n * CAKE);
    await rejects(put('omar', plan, '1000000'), 409, /do not cover/);
    assert.equal(await staked('omar', 'CAKE'), 0n);
    await rejects(put('omar', plan, '1000001'), 400, /Insufficient/);

    await give('admin', 'CAKE', 200_000n * CAKE);
    await moveRewardsPool({ asset: 'CAKE', amount: '100000', direction: 'fund' }, 'admin', pool);
    await put('omar', plan, '1000000'); // 1,000,000 x 20% x 180/365
    const p = await poolOf('CAKE');
    near(BigInt(p.reserved), 98630.137, 'set aside');
    near(BigInt(p.rewardsPool), 1369.863, 'free');
    await rejects(moveRewardsPool({ asset: 'CAKE', amount: '1370', direction: 'withdraw' }, 'admin', pool), 400, /does not hold/);
  });

  test('another staker takes nothing from the first, and a missed day is made up', async () => {
    const plan = await planOf('CAKE', 'Half year');
    await give('lina', 'CAKE', 1000n * CAKE);
    await put('lina', plan, '1000');
    for (const u of ['omar', 'lina']) await shift(u, 1);
    await accrueRewards('2026-02-01', { actor: 't' }, pool);
    const mine = async () => (({ summary, rewards }) => ({ paid: summary[0].paid, rows: rewards.map((x) => [x.date, x.paid]) }))(await myStakes('omar', pool));
    assert.deepEqual(await mine(), { paid: '0', rows: [['2026-02-01', false]] });
    const both = await Promise.all([payRewards(pool), payRewards(pool)]);
    assert.equal(both[0].users + both[1].users, 2, 'two runs at once pay each user once');
    assert.deepEqual(await run('2026-02-01'), { users: 0, paid: {}, errors: [] });
    assert.deepEqual(await mine(), { paid: String(await earned('omar')), rows: [['2026-02-01', true]] });
    near(await free('omar', 'CAKE'), 547.945);
    near(await free('lina', 'CAKE'), 0.548);
    for (const u of ['omar', 'lina']) await shift(u, 3);
    await run('2026-02-04');
    near(await free('omar', 'CAKE'), 4 * 547.945);
  });

  test('a new rate counts for running stakes from the next run, and a raise must be covered', async () => {
    await rejects(edit(21), 409, /needs [\d.,]+ more CAKE in the rewards pool/);
    assert.equal((await poolOf('CAKE')).plans[0].rate, 20, 'a refused raise changes nothing');
    const before = BigInt((await poolOf('CAKE')).rewardsPool);
    await edit(10);
    assert.ok(BigInt((await poolOf('CAKE')).rewardsPool) - before > 48_000n * CAKE, 'a lower rate frees rewards');
    near(await earned('omar'), 4 * 547.945, 'already paid');
    assert.equal((await myStakes('omar', pool)).stakes[0].rate, 10);
    await shift('omar', 1);
    await run('2026-02-05');
    near(await earned('omar'), 4 * 547.945 + 273.973);
    await edit(20);
    await shift('omar', 1);
    await run('2026-02-06');
    near(await earned('omar'), 5 * 547.945 + 273.973);
  });

  test('a stake that ended is paid in full, also after it was taken out, and later rates do not touch it', async () => {
    await shift('omar', 175); // one day past its end
    await unstake('omar', (await myStakes('omar', pool)).stakes[0].id, pool);
    await unstake('omar', (await myStakes('omar', pool)).stakes[0].id, pool); // twice is harmless
    await edit(5);
    await run('2026-08-01');
    const total = await earned('omar');
    near(total, 98630.137 - 273.973);
    assert.equal(await free('omar', 'CAKE'), 1_000_000n * CAKE + total);
    await run('2026-08-02');
    assert.equal(await earned('omar'), total);
  });

  test('a locked stake cannot be taken out early and comes back by itself', async () => {
    const s = (await myStakes('lina', pool)).stakes[0];
    await rejects(unstake('lina', s.id, pool), 409, /locked/);
    await rejects(unstake('ali', s.id, pool), 404, /not found/);
    assert.equal((await releaseEnded(pool)).released, 0);
    await shift('lina', 181);
    assert.deepEqual(await releaseEnded(pool), { released: 1, errors: [] });
    assert.deepEqual([await free('lina', 'CAKE') >= 999n * CAKE, await staked('lina', 'CAKE')], [true, 0n]);
  });

  test('other plan changes and deleting leave running stakes alone', async () => {
    const plans = async () => (await poolOf('CAKE')).plans;
    await addPlan({ asset: 'CAKE', label: 'Wrong', lockDays: 365, rate: 1.5, minStake: '1' }, 'admin', pool);
    const id = await planOf('CAKE', 'Wrong');
    const s = await stake({ uid: 'lina', planId: id, amount: '2', requestId: rid(), lockDays: 365, rate: 1.5 }, pool);
    await editPlan(id, { label: 'Right', lockDays: 180, rate: 2, minStake: '0.5' }, 'admin', pool);
    assert.deepEqual((await plans()).find((p) => p.id === id), { id, label: 'Right', lockDays: 180, rate: 2, minStake: '500000000000000000', active: true, running: 1 });
    const mine = async () => (await myStakes('lina', pool)).stakes.find((x) => x.id === s.id)!;
    assert.deepEqual([(await mine()).planLabel, (await mine()).lockDays, (await mine()).rate], ['Wrong', 365, 2]);
    await rejects(editPlan(id, { label: 'Right', lockDays: '', rate: 2 }, 'admin', pool), 400, /Lock days/);

    // a page opened before the change still shows the old terms
    await rejects(stake({ uid: 'lina', planId: id, amount: '1', requestId: rid(), lockDays: 180, rate: 1.5 }, pool), 409, /just changed/);
    await rejects(stake({ uid: 'lina', planId: id, amount: '1', requestId: rid(), lockDays: 180, rate: undefined }, pool), 409, /just changed/);

    await deletePlan(id, 'admin', pool);
    assert.equal((await plans()).some((p) => p.id === id), false);
    assert.equal((await mine()).status, 'active');
    await rejects(put('lina', id, '1'), 404, /does not exist/);
    await rejects(deletePlan(id, 'admin', pool), 404, /does not exist/);
    await rejects(editPlan(id, { label: 'x', lockDays: 1, rate: 1 }, 'admin', pool), 404, /does not exist/);
    await rejects(setPlanActive(id, true, 'admin', pool), 404, /does not exist/);
    await age(s.id, 366 * DAY);
    assert.equal((await releaseEnded(pool)).released, 1);

    await addPlan({ asset: 'CAKE', label: 'Unused', lockDays: 1, rate: 1 }, 'admin', pool);
    await deletePlan(await planOf('CAKE', 'Unused'), 'admin', pool);
    assert.equal((await pool.query(`SELECT 1 FROM staking_plans WHERE label = 'Unused'`)).rowCount, 0);
  });

  test('stakes, a rate change and a daily run at the same time keep the books right', async () => {
    const plan = await planOf('CAKE', 'Half year');
    await give('busy', 'CAKE', 100n * CAKE);
    await Promise.allSettled([...Array.from({ length: 8 }, () => put('busy', plan, '3')), edit(7), run('2026-08-03'), edit(9), run('2026-08-04')]);
    await edit(8);
    const s = (await myStakes('busy', pool)).stakes;
    assert.ok(s.length > 0 && s.every((x) => x.rate === 8));
  });
});

describe('old PAISA positions and the PAISA pool', () => {
  const P = 1_000_000_000n;
  const fs = new FakeFirestore();
  const deps = { getAdminFirestoreDb: () => fs as unknown as Firestore, fetchJsonWithTimeout: async () => ({}) } as SecureRouteDeps;
  const old = () => fs.data.get('staking_positions/pos1')!;

  test('the pool takes over the old plans, and old positions follow the rate of the plan with their lock', async () => {
    fs.data.set('staking_config/main', { dailyEmissionPaisa: 100 });
    fs.data.set('staking_plans/a', { label: '30 Days', lockDays: 30, multiplier: 1, minStake: 10, isActive: true });
    fs.data.set('staking_positions/pos1', { uid: 'old', status: 'active', lockDays: 30, amountPaisa: 200, effectivePower: 300, multiplier: 1.5, accruedRewardPaisa: 7, claimedRewardPaisa: 7 });
    await give('admin', 'PAISA', 1000n * P);

    await runDailyStaking(deps, '2026-01-01', 't'); // no rate yet
    assert.equal(old().accruedRewardPaisa, 7);
    const p = (await listPools(pool)).find((x) => x.asset === 'PAISA')!;
    assert.deepEqual([p.active, p.lastEpoch, p.plans.map((x) => [x.label, x.lockDays, x.rate, x.minStake, x.active])], [true, '2026-01-01', [['30 Days', 30, 0, String(10n * P), false]]]);

    await moveRewardsPool({ asset: 'PAISA', amount: '1000', direction: 'fund' }, 'admin', pool);
    const rate = (r: number) => editPlan(p.plans[0].id, { label: '30 Days', lockDays: 30, rate: r, minStake: '10' }, 'admin', pool);
    await rate(36.5); // 0.1% a day
    await runDailyStaking(deps, '2026-01-01', 't'); // the same day again, now with a rate
    await runDailyStaking(deps, '2026-01-01', 't');
    assert.deepEqual([old().accruedRewardPaisa, await free('old', 'PAISA')], [7.2, P / 5n]);
    await rate(73);
    await setPlanActive(p.plans[0].id, true, 'admin', pool);
    await give('new', 'PAISA', 100n * P);
    await age((await put('new', p.plans[0].id, '100')).id, DAY);
    await runDailyStaking(deps, '2026-01-02', 't');
    assert.deepEqual([old().accruedRewardPaisa, await free('old', 'PAISA'), old().amountPaisa], [7.6, (6n * P) / 10n, 200]);
    const got = (await free('new', 'PAISA')) - P / 5n;
    assert.ok(got >= 0n && got < 100_000n, String(got));
  });

  test('a run that stops half way is finished by the next one', async () => {
    fs.failNextTransaction = true;
    await assert.rejects(runDailyStaking(deps, '2026-01-03', 't'), /firestore down/);
    assert.equal(old().accruedRewardPaisa, 7.6);
    await runDailyStaking(deps, '2026-01-03', 't');
    await runDailyStaking(deps, '2026-01-03', 't');
    assert.deepEqual([old().accruedRewardPaisa, await free('old', 'PAISA')], [8, P]);
  });

  test('future days are refused', async () => {
    await rejects(runDailyStaking(deps, '2999-01-01', 't'), 400, /not started/);
    await rejects(runDailyStaking(deps, 'nonsense', 't'), 400, /Invalid date/);
  });
});
