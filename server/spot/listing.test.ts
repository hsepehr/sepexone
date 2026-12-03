/**
 * GRAM as the native coin, legacy TON merge, and admin "Delete token".
 * Needs an EMPTY throwaway PostgreSQL database:
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:listing
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { Address } from '@ton/core';
import pg from 'pg';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { loadAssets, nativeAssetCode } from '../payments/deposits.ts';
import { createAsset, createMarket, deleteAsset, listAssetsAdmin, updateMarket } from './admin.ts';
import { listMarkets, placeOrder, spotHealth, SpotError } from './engine.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 10 });
const ONE = 1_000_000_000n;
const ZERO_ADDR = 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c';
const jetton = () => new Address(0, crypto.randomBytes(32)).toString();

async function move(uid: string, asset: string, amount: bigint) {
  // amount > 0: deposit to the user, < 0: withdraw from the user
  await postTransaction(
    {
      idempotencyKey: `t:${crypto.randomUUID()}`,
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

async function healthy() {
  const r = await reconcile(pool);
  assert.deepEqual(r.unbalancedAssets, []);
  assert.deepEqual(r.driftedAccounts, []);
  assert.deepEqual((await spotHealth(pool)).lockDrift, []);
}

const rejects = async (p: Promise<unknown>, status: number, re?: RegExp) => {
  await assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof SpotError, `expected SpotError, got ${err}`);
    assert.equal(err.status, status);
    if (re) assert.match(err.message, re);
    return true;
  });
};

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
});
after(async () => {
  await pool.end();
});

describe('GRAM is the native coin', () => {
  test('migration lists GRAM natively, retires TON and opens GRAM/USDT', async () => {
    const a = await pool.query(`SELECT code, contract_address, is_active, delisted_at FROM assets WHERE code IN ('GRAM', 'TON') ORDER BY code`);
    assert.equal(a.rows[0].code, 'GRAM');
    assert.equal(a.rows[0].contract_address, null);
    assert.equal(a.rows[0].delisted_at, null);
    assert.equal(a.rows[1].is_active, false);
    assert.ok(a.rows[1].delisted_at, 'TON is delisted');
    const m = await pool.query(`SELECT status FROM markets WHERE symbol = 'GRAM/USDT'`);
    assert.equal(m.rowCount, 1);
    assert.ok(!(await listAssetsAdmin(pool)).some((x) => x.code === 'TON'));
    assert.ok(!(await listMarkets(pool, true)).some((x) => x.symbol === 'TON/USDT'));
    await pool.query(`UPDATE assets SET deposits_enabled = true WHERE code = 'GRAM'`);
    assert.equal(nativeAssetCode(await loadAssets(pool)), 'GRAM');
  });

  test('GRAM itself cannot be deleted', async () => {
    await rejects(deleteAsset('GRAM', 'admin1', pool), 400, /native/);
  });
});

describe('legacy native listing is merged into GRAM', () => {
  test('balances move to GRAM, locked ones wait, the ledger stays balanced', async () => {
    await createAsset({ code: 'OLDTON', name: 'Old Toncoin', decimals: 9, contractAddress: ZERO_ADDR }, 'admin1', pool);
    await createMarket({ base: 'OLDTON', quote: 'USDT', priceTick: '0.01', qtyStep: '0.001', minOrder: '0.1' }, 'admin1', pool);
    await updateMarket('OLDTON/USDT', { status: 'active' }, 'admin1', pool);
    await move('ann', 'OLDTON', 10n * ONE);
    await move('ben', 'OLDTON', 3n * ONE);
    await move('ann', 'GRAM', 1n * ONE);
    // ann rests a sell order: 2 OLDTON locked
    await placeOrder(
      { market: 'OLDTON/USDT', owner: { type: 'user', id: 'ann' }, side: 'sell', type: 'limit', price: 5_000_000n, baseQty: 2n * ONE },
      pool,
    );

    // the market is live: refused
    await rejects(deleteAsset('OLDTON', 'admin1', pool), 409, /Halt these markets first/);

    // the merge itself never touches locked funds
    await pool.query(`SELECT merge_asset_balances('OLDTON', 'GRAM', 'test')`);
    assert.equal(await getBalance(userAccount('ann', 'GRAM'), pool), 9n * ONE); // 1 + 8 available
    assert.equal(await getBalance(userAccount('ann', 'OLDTON', 'locked', 'spot'), pool), 2n * ONE);
    assert.equal(await getBalance(userAccount('ben', 'GRAM'), pool), 3n * ONE);
    await healthy();

    // halting cancels the order; delete then merges the rest and delists
    await updateMarket('OLDTON/USDT', { status: 'halted' }, 'admin1', pool);
    const r = await deleteAsset('oldton', 'admin1', pool);
    assert.equal(r.mode, 'delisted');
    assert.ok(r.merged >= 1);
    assert.equal(await getBalance(userAccount('ann', 'GRAM'), pool), 11n * ONE);
    assert.equal(await getBalance(userAccount('ann', 'OLDTON'), pool), 0n);
    assert.ok(!(await listAssetsAdmin(pool)).some((x) => x.code === 'OLDTON'));
    assert.ok(!(await listMarkets(pool, true)).some((x) => x.symbol === 'OLDTON/USDT'));
    await healthy();
  });
});

describe('admin delete token', () => {
  test('a token that was never used is really deleted, and can be listed again', async () => {
    const addr = jetton();
    await createAsset({ code: 'NEWT', name: 'New', decimals: 9, contractAddress: addr }, 'admin1', pool);
    const r = await deleteAsset('NEWT', 'admin1', pool);
    assert.equal(r.mode, 'deleted');
    assert.equal((await pool.query(`SELECT 1 FROM assets WHERE code = 'NEWT'`)).rowCount, 0);
    const h = await pool.query(`SELECT changed_by FROM assets_history WHERE code = 'NEWT' AND new_row ? 'deleted'`);
    assert.equal(h.rows[0].changed_by, 'admin1');
    await createAsset({ code: 'NEWT', name: 'New', decimals: 9, contractAddress: addr }, 'admin1', pool);
  });

  test('plain SQL still cannot delete an asset', async () => {
    await assert.rejects(pool.query(`DELETE FROM assets WHERE code = 'NEWT'`), /not allowed/);
  });

  test('refused while users hold it; delisted (history kept) once they do not; re-adding restores it', async () => {
    const addr = jetton();
    await createAsset({ code: 'JET', name: 'Jet', decimals: 6, contractAddress: addr }, 'admin1', pool);
    await move('cat', 'JET', 5_000_000n);
    await rejects(deleteAsset('JET', 'admin1', pool), 409, /1 user\(s\) still hold JET/);
    await move('cat', 'JET', -5_000_000n);
    const r = await deleteAsset('JET', 'admin1', pool);
    assert.equal(r.mode, 'delisted');
    assert.equal(r.merged, 0);
    await rejects(deleteAsset('JET', 'admin1', pool), 404);
    await rejects(createAsset({ code: 'JET', name: 'Jet', decimals: 6, contractAddress: jetton() }, 'admin1', pool), 409, /another contract/);
    const back = await createAsset({ code: 'JET', name: 'Jet 2', decimals: 6, contractAddress: addr }, 'admin1', pool);
    assert.equal((back as { restored?: boolean }).restored, true);
    assert.ok((await listAssetsAdmin(pool)).some((x) => x.code === 'JET'));
    await healthy();
  });

  test('refused while a withdrawal is unfinished', async () => {
    await createAsset({ code: 'WDT', name: 'Wd', decimals: 9, contractAddress: jetton() }, 'admin1', pool);
    await move('dee', 'WDT', 0n + ONE);
    await move('dee', 'WDT', -ONE);
    await pool.query(
      `INSERT INTO withdrawals (public_id, uid, asset, amount, fee, net_amount, to_address, to_verified, status)
       VALUES ($1, 'dee', 'WDT', 10, 0, 10, '0:00', false, 'review')`,
      [crypto.randomUUID()],
    );
    await rejects(deleteAsset('WDT', 'admin1', pool), 409, /withdrawal/);
  });
});
