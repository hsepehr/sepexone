/**
 * Ledger invariant tests. Run against a real, EMPTY PostgreSQL database:
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:ledger
 * The test drops and recreates the public schema, so never point it at production.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { runMigrations } from './migrate.ts';
import {
  getBalance,
  getUserBalances,
  LedgerError,
  postTransaction,
  reconcile,
  SYSTEM,
  userAccount,
} from './ledger.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url) {
  console.error('TEST_DATABASE_URL is required (an empty throwaway database).');
  process.exit(1);
}
if (/prod/i.test(url)) {
  console.error('Refusing to run destructive tests against a URL containing "prod".');
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: url, max: 20 });
const key = (label: string) => `test:${label}:${crypto.randomUUID()}`;
const TON = 1_000_000_000n; // 1 TON in nano
const USDT = 1_000_000n;

async function deposit(uid: string, asset: string, amount: bigint) {
  return postTransaction(
    {
      idempotencyKey: key('dep'),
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

async function assertLedgerHealthy() {
  const report = await reconcile(pool);
  assert.deepEqual(report.unbalancedAssets, [], 'every asset must sum to zero');
  assert.deepEqual(report.driftedAccounts, [], 'every balance must equal the sum of its entries');
}

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  const applied = await runMigrations(pool, () => {});
  assert.ok(applied.includes('001_ledger.sql'));
});

after(async () => {
  await pool.end();
});

describe('migrations', () => {
  test('running migrations twice is a no-op', async () => {
    assert.deepEqual(await runMigrations(pool, () => {}), []);
  });

  test('seeds PAISA/USDT virtual pool at x=10,000,000 PAISA, y=10,000 USDT (price 0.001)', async () => {
    const r = await pool.query(
      `SELECT virtual_base_reserve::text AS x, virtual_quote_reserve::text AS y FROM market_maker_config WHERE market = 'PAISA/USDT'`,
    );
    assert.equal(r.rows[0].x, (10_000_000n * TON).toString());
    assert.equal(r.rows[0].y, (10_000n * USDT).toString());
    // price in micro-USDT per 1 whole PAISA = y * 1e9 / x = 1,000 (= 0.001 USDT)
    assert.equal((BigInt(r.rows[0].y) * TON) / BigInt(r.rows[0].x), 1000n);
  });
});

describe('double-entry rules', () => {
  test('deposit credits the user and keeps the ledger at zero', async () => {
    await deposit('alice', 'TON', 5n * TON);
    assert.equal(await getBalance(userAccount('alice', 'TON'), pool), 5n * TON);
    assert.equal(await getBalance(SYSTEM.deposits('TON'), pool), -5n * TON);
    await assertLedgerHealthy();
  });

  test('unbalanced legs are rejected before touching the database', async () => {
    await assert.rejects(
      postTransaction(
        {
          idempotencyKey: key('unbal'),
          type: 'test',
          createdBy: 'test',
          legs: [
            { account: SYSTEM.deposits('TON'), amount: -1n },
            { account: userAccount('mallory', 'TON'), amount: 2n },
          ],
        },
        pool,
      ),
      (e: unknown) => e instanceof LedgerError && e.code === 'unbalanced',
    );
    assert.equal(await getBalance(userAccount('mallory', 'TON'), pool), 0n);
  });

  test('database itself rejects an unbalanced transaction written with raw SQL', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const acc = await client.query(
        `INSERT INTO accounts (owner_type, owner_id, asset, kind) VALUES ('user','mallory','TON','available')
         ON CONFLICT (owner_type, owner_id, asset, kind, sub) DO UPDATE SET owner_id = EXCLUDED.owner_id RETURNING id`,
      );
      const sys = await client.query(
        `SELECT id FROM accounts WHERE owner_type='system' AND owner_id='deposits' AND asset='TON'`,
      );
      const tx = await client.query(
        `INSERT INTO ledger_transactions (idempotency_key, type, created_by) VALUES ($1,'test','attacker') RETURNING id`,
        [key('raw')],
      );
      await client.query(`INSERT INTO ledger_entries (tx_id, account_id, asset, amount) VALUES ($1,$2,'TON',1000)`, [
        tx.rows[0].id,
        acc.rows[0].id,
      ]);
      await client.query(`INSERT INTO ledger_entries (tx_id, account_id, asset, amount) VALUES ($1,$2,'TON',-1)`, [
        tx.rows[0].id,
        sys.rows[0].id,
      ]);
      await assert.rejects(client.query('COMMIT'), /unbalanced/);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
    assert.equal(await getBalance(userAccount('mallory', 'TON'), pool), 0n);
    await assertLedgerHealthy();
  });

  test('a single-entry transaction is rejected by the database', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const sys = await client.query(`SELECT id FROM accounts WHERE owner_type='system' AND owner_id='deposits' AND asset='TON'`);
      const tx = await client.query(
        `INSERT INTO ledger_transactions (idempotency_key, type, created_by) VALUES ($1,'test','attacker') RETURNING id`,
        [key('single')],
      );
      await client.query(`INSERT INTO ledger_entries (tx_id, account_id, asset, amount) VALUES ($1,$2,'TON',-5)`, [
        tx.rows[0].id,
        sys.rows[0].id,
      ]);
      await assert.rejects(client.query('COMMIT'));
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
    await assertLedgerHealthy();
  });

  test('a user can never go negative', async () => {
    await deposit('bob', 'USDT', 10n * USDT);
    await assert.rejects(
      postTransaction(
        {
          idempotencyKey: key('overdraft'),
          type: 'test',
          createdBy: 'test',
          legs: [
            { account: userAccount('bob', 'USDT'), amount: -11n * USDT },
            { account: userAccount('carol', 'USDT'), amount: 11n * USDT },
          ],
        },
        pool,
      ),
      (e: unknown) => e instanceof LedgerError && e.code === 'insufficient_funds',
    );
    assert.equal(await getBalance(userAccount('bob', 'USDT'), pool), 10n * USDT);
    assert.equal(await getBalance(userAccount('carol', 'USDT'), pool), 0n);
    await assertLedgerHealthy();
  });

  test('only "outside world" system accounts may go negative', async () => {
    await assert.rejects(
      postTransaction(
        {
          idempotencyKey: key('mm-neg'),
          type: 'test',
          createdBy: 'test',
          legs: [
            { account: SYSTEM.marketMaker('USDT'), amount: -1n },
            { account: userAccount('bob', 'USDT'), amount: 1n },
          ],
        },
        pool,
      ),
      (e: unknown) => e instanceof LedgerError && e.code === 'insufficient_funds',
    );
  });

  test('entry asset must match account asset', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const acc = await client.query(
        `SELECT id FROM accounts WHERE owner_type='user' AND owner_id='alice' AND asset='TON' AND kind='available'`,
      );
      const tx = await client.query(
        `INSERT INTO ledger_transactions (idempotency_key, type, created_by) VALUES ($1,'test','attacker') RETURNING id`,
        [key('asset')],
      );
      await assert.rejects(
        client.query(`INSERT INTO ledger_entries (tx_id, account_id, asset, amount) VALUES ($1,$2,'USDT',1)`, [
          tx.rows[0].id,
          acc.rows[0].id,
        ]),
        /does not match/,
      );
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  });
});

describe('tamper resistance', () => {
  test('balances cannot be edited directly', async () => {
    await assert.rejects(
      pool.query(`UPDATE accounts SET balance = balance + 1000000 WHERE owner_id = 'alice'`),
      /only change through ledger entries/,
    );
    await assert.rejects(
      pool.query(`INSERT INTO accounts (owner_type, owner_id, asset, kind, balance) VALUES ('user','eve','TON','available', 999)`),
      /balance 0/,
    );
  });

  test('the session flag cannot be abused from outside a ledger entry', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('sepex.ledger_apply', 'on', true)`);
      // Even with the flag, the CHECK and reconciliation views catch money appearing from nowhere.
      await client.query(`UPDATE accounts SET balance = balance + 1 WHERE owner_id = 'alice' AND asset = 'TON'`);
      const r = await client.query('SELECT count(*)::int AS n FROM ledger_balance_drift');
      assert.equal(r.rows[0].n, 1, 'reconciliation must detect the tampering');
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    await assertLedgerHealthy();
  });

  test('ledger history is append-only', async () => {
    await assert.rejects(pool.query('UPDATE ledger_entries SET amount = 1'), /append-only/);
    await assert.rejects(pool.query('DELETE FROM ledger_entries'), /append-only/);
    await assert.rejects(pool.query('DELETE FROM ledger_transactions'), /append-only/);
    await assert.rejects(pool.query('TRUNCATE ledger_entries'), /append-only|cannot truncate/);
    await assert.rejects(pool.query('DELETE FROM accounts'), /not allowed/);
  });

  test('account identity cannot be changed (no moving a balance to another user)', async () => {
    await assert.rejects(
      pool.query(`UPDATE accounts SET owner_id = 'eve' WHERE owner_id = 'alice' AND asset = 'TON'`),
      /immutable/,
    );
  });
});

describe('idempotency and concurrency', () => {
  test('same idempotency key posts only once', async () => {
    const k = key('idem');
    const input = {
      idempotencyKey: k,
      type: 'deposit' as const,
      createdBy: 'test',
      legs: [
        { account: SYSTEM.deposits('TON'), amount: -TON },
        { account: userAccount('dave', 'TON'), amount: TON },
      ],
    };
    const results = await Promise.all(Array.from({ length: 10 }, () => postTransaction(input, pool)));
    assert.equal(results.filter((r) => r.created).length, 1);
    assert.equal(new Set(results.map((r) => r.txId)).size, 1);
    assert.equal(await getBalance(userAccount('dave', 'TON'), pool), TON);
  });

  test('50 parallel spends of a 30-unit balance: exactly 30 succeed, never negative', async () => {
    await deposit('erin', 'USDT', 30n);
    const attempts = await Promise.allSettled(
      Array.from({ length: 50 }, (_, i) =>
        postTransaction(
          {
            idempotencyKey: key(`race${i}`),
            type: 'test',
            createdBy: 'test',
            legs: [
              { account: userAccount('erin', 'USDT'), amount: -1n },
              { account: userAccount(`sink${i % 5}`, 'USDT'), amount: 1n },
            ],
          },
          pool,
        ),
      ),
    );
    const ok = attempts.filter((a) => a.status === 'fulfilled').length;
    assert.equal(ok, 30);
    assert.equal(await getBalance(userAccount('erin', 'USDT'), pool), 0n);
    for (const a of attempts) {
      if (a.status === 'rejected') {
        assert.ok(a.reason instanceof LedgerError && a.reason.code === 'insufficient_funds', String(a.reason));
      }
    }
    await assertLedgerHealthy();
  });

  test('order lock / trade / unlock flow keeps every asset at zero', async () => {
    await deposit('buyer', 'USDT', 1_000n * USDT);
    await deposit('seller', 'PAISA', 1_000_000n * TON);
    // buyer locks 100 USDT for a limit order
    await postTransaction(
      {
        idempotencyKey: key('lock'),
        type: 'order_lock',
        createdBy: 'test',
        legs: [
          { account: userAccount('buyer', 'USDT'), amount: -100n * USDT },
          { account: userAccount('buyer', 'USDT', 'locked'), amount: 100n * USDT },
        ],
      },
      pool,
    );
    await postTransaction(
      {
        idempotencyKey: key('lock2'),
        type: 'order_lock',
        createdBy: 'test',
        legs: [
          { account: userAccount('seller', 'PAISA'), amount: -100_000n * TON },
          { account: userAccount('seller', 'PAISA', 'locked'), amount: 100_000n * TON },
        ],
      },
      pool,
    );
    // fill: 100,000 PAISA @ 0.001 = 100 USDT, taker fee 0.2% = 0.2 USDT from seller proceeds
    await postTransaction(
      {
        idempotencyKey: key('trade'),
        type: 'trade',
        createdBy: 'matching-engine',
        reference: { market: 'PAISA/USDT', price: '0.001' },
        legs: [
          { account: userAccount('buyer', 'USDT', 'locked'), amount: -100n * USDT },
          { account: userAccount('seller', 'USDT'), amount: 99_800_000n },
          { account: SYSTEM.fees('USDT'), amount: 200_000n },
          { account: userAccount('seller', 'PAISA', 'locked'), amount: -100_000n * TON },
          { account: userAccount('buyer', 'PAISA'), amount: 100_000n * TON },
        ],
      },
      pool,
    );
    const buyer = await getUserBalances('buyer', pool);
    assert.equal(buyer.find((b) => b.asset === 'PAISA' && b.kind === 'available')?.balance, 100_000n * TON);
    assert.equal(buyer.find((b) => b.asset === 'USDT' && b.kind === 'locked')?.balance, 0n);
    assert.equal(await getBalance(userAccount('seller', 'USDT'), pool), 99_800_000n);
    await assertLedgerHealthy();
  });

  test('1,000 random transfers between 20 users: ledger stays balanced and nobody goes negative', async () => {
    const users = Array.from({ length: 20 }, (_, i) => `rnd${i}`);
    for (const u of users) await deposit(u, 'TON', 100n * TON);
    const rand = (n: number) => crypto.randomInt(0, n);
    const jobs = Array.from({ length: 1000 }, (_, i) => {
      const from = users[rand(users.length)];
      let to = users[rand(users.length)];
      if (to === from) to = users[(users.indexOf(from) + 1) % users.length];
      const amount = BigInt(rand(30) + 1) * TON;
      return () =>
        postTransaction(
          {
            idempotencyKey: key(`rnd${i}`),
            type: 'test',
            createdBy: 'test',
            legs: [
              { account: userAccount(from, 'TON'), amount: -amount },
              { account: userAccount(to, 'TON'), amount },
            ],
          },
          pool,
        ).catch((e) => {
          if (!(e instanceof LedgerError && e.code === 'insufficient_funds')) throw e;
        });
    });
    for (let i = 0; i < jobs.length; i += 25) {
      await Promise.all(jobs.slice(i, i + 25).map((j) => j()));
    }
    const r = await pool.query(
      `SELECT sum(balance)::text AS total, min(balance)::text AS min FROM accounts
        WHERE owner_type='user' AND owner_id LIKE 'rnd%' AND asset='TON'`,
    );
    assert.equal(BigInt(r.rows[0].total), 2000n * TON, 'users together still hold exactly what was deposited');
    assert.ok(BigInt(r.rows[0].min) >= 0n);
    await assertLedgerHealthy();
  });
});
