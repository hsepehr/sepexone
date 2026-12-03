/**
 * Staking reward settlement tests. Needs an EMPTY throwaway PostgreSQL database (the schema is dropped):
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:staking
 * Firestore is replaced by an in-memory store with the same two-phase semantics.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { paisaToUnits, round6, settleStakingRewards, type RewardCredit, type RewardStore } from './rewards.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 10 });
const P = 1_000_000_000n; // 1 PAISA (9 decimals)

interface Pos {
  uid: string;
  accrued: number;
  claimed: number;
  legacyPending: number;
}
class MemStore implements RewardStore {
  positions = new Map<string, Pos>();
  credits = new Map<string, RewardCredit & { status: string }>();
  failMarkDoneOnce = false;
  async positionsWithUnpaid() {
    return [...this.positions].filter(([, p]) => round6(p.accrued - p.claimed) > 0).map(([id]) => id);
  }
  async reserve(positionId: string, creditId: string) {
    const p = this.positions.get(positionId)!;
    const owed = round6(p.accrued - p.claimed - p.legacyPending);
    if (owed < 0.000001) return null;
    p.claimed = round6(p.claimed + owed);
    const c = { id: creditId, uid: p.uid, positionId, amountPaisa: owed };
    this.credits.set(creditId, { ...c, status: 'pending' });
    return c;
  }
  async pendingCredits() {
    return [...this.credits.values()].filter((c) => c.status === 'pending');
  }
  async markDone(id: string) {
    if (this.failMarkDoneOnce) {
      this.failMarkDoneOnce = false;
      throw new Error('firestore down');
    }
    this.credits.get(id)!.status = 'credited';
  }
  async revert(id: string) {
    const c = this.credits.get(id)!;
    if (c.status !== 'pending') return;
    const p = this.positions.get(c.positionId)!;
    p.claimed = round6(p.claimed - c.amountPaisa);
    c.status = 'failed';
  }
}

async function fundPool(amount: bigint) {
  // Admin deposits PAISA, then moves it into the rewards pool.
  const admin = 'admin-1';
  await postTransaction(
    {
      idempotencyKey: `test:dep:${crypto.randomUUID()}`,
      type: 'deposit',
      createdBy: 'test',
      legs: [
        { account: SYSTEM.deposits('PAISA'), amount: -amount },
        { account: userAccount(admin, 'PAISA'), amount },
      ],
    },
    pool,
  );
  await postTransaction(
    {
      idempotencyKey: `test:fundpool:${crypto.randomUUID()}`,
      type: 'admin_adjustment',
      createdBy: 'test',
      legs: [
        { account: userAccount(admin, 'PAISA'), amount: -amount },
        { account: SYSTEM.stakingRewardsPool('PAISA'), amount },
      ],
    },
    pool,
  );
}

const bal = (uid: string) => getBalance(userAccount(uid, 'PAISA'), pool);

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

describe('staking rewards -> exchange balance', () => {
  test('converts Firestore PAISA amounts to ledger units', () => {
    assert.equal(paisaToUnits(1000, 9), 1000n * P);
    assert.equal(paisaToUnits(0.123456, 9), 123_456_000n);
    assert.equal(paisaToUnits(1.5, 6), 1_500_000n);
  });

  test('credits what is owed, including old unclaimed rewards, and is idempotent', async () => {
    await fundPool(10_000n * P);
    const s = new MemStore();
    s.positions.set('pos-a', { uid: 'u-a', accrued: 3000, claimed: 0, legacyPending: 0 });
    s.positions.set('pos-b', { uid: 'u-b', accrued: 500.25, claimed: 200, legacyPending: 0 });
    const r = await settleStakingRewards(s, pool, 'PAISA');
    assert.equal(r.credited, 2);
    assert.equal(r.creditedPaisa, 3300.25);
    assert.equal(await bal('u-a'), 3000n * P);
    assert.equal(await bal('u-b'), 300_250_000_000n);
    assert.equal(s.positions.get('pos-a')!.claimed, 3000);

    const again = await settleStakingRewards(s, pool, 'PAISA');
    assert.equal(again.credited, 0);
    assert.equal(await bal('u-a'), 3000n * P);

    // Next daily epoch adds 1,000 more.
    s.positions.get('pos-a')!.accrued += 1000;
    await settleStakingRewards(s, pool, 'PAISA');
    assert.equal(await bal('u-a'), 4000n * P);
  });

  test('leaves legacy pending reward withdrawals to the admin', async () => {
    const s = new MemStore();
    s.positions.set('pos-c', { uid: 'u-c', accrued: 2000, claimed: 0, legacyPending: 1500 });
    await settleStakingRewards(s, pool, 'PAISA');
    assert.equal(await bal('u-c'), 500n * P);
  });

  test('postpones credits when the pool is empty and pays them once it is funded', async () => {
    const left = await getBalance(SYSTEM.stakingRewardsPool('PAISA'), pool);
    const s = new MemStore();
    s.positions.set('pos-d', { uid: 'u-d', accrued: Number(left) / 1e9 + 100, claimed: 0, legacyPending: 0 });
    const r = await settleStakingRewards(s, pool, 'PAISA');
    assert.equal(r.failed, 1);
    assert.equal(await bal('u-d'), 0n);
    assert.equal(s.positions.get('pos-d')!.claimed, 0, 'reservation is undone');

    await fundPool(1_000n * P);
    const r2 = await settleStakingRewards(s, pool, 'PAISA');
    assert.equal(r2.credited, 1);
    assert.equal(await bal('u-d'), left + 100n * P);
  });

  test('a crash after the ledger post never pays twice', async () => {
    await fundPool(1_000n * P);
    const s = new MemStore();
    s.positions.set('pos-e', { uid: 'u-e', accrued: 250, claimed: 0, legacyPending: 0 });
    s.failMarkDoneOnce = true;
    const r = await settleStakingRewards(s, pool, 'PAISA');
    assert.equal(r.errors.length, 1);
    assert.equal(await bal('u-e'), 250n * P);
    const pending = await s.pendingCredits();
    assert.equal(pending.length, 1);

    await settleStakingRewards(s, pool, 'PAISA');
    assert.equal(await bal('u-e'), 250n * P, 'retry reuses the idempotency key');
    assert.equal((await s.pendingCredits()).length, 0);
  });
});
