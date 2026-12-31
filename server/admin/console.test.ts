/**
 * Admin console tests. Needs an EMPTY throwaway PostgreSQL database (the schema is dropped):
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:console
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Address } from '@ton/core';
import pg from 'pg';
import { postTransaction, reconcile, SYSTEM, userAccount, type Leg } from '../ledger/ledger.ts';
import { accountActivity } from '../ledger/activity.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { tonWalletBalances, type AssetRow } from '../payments/deposits.ts';
import { placeOrder } from '../spot/engine.ts';
import { updateMarket } from '../spot/admin.ts';
import { ensureAccountNo } from '../transfers/transfers.ts';
import { accountBalances, activity, holders, openWork, statement, treasury } from './stats.ts';
import { wallets, type WalletClients } from './wallets.ts';
import { findTransactions, forUser, hashForms, listTransactions, searchText, transactionDetail, userTransaction } from './transactions.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 10 });
const USDT = 1_000_000n;
const HEX = 'ab'.repeat(31) + 'ff';
const B64 = Buffer.from(HEX, 'hex').toString('base64');
const BSC = `0x${'cd'.repeat(32)}`;
let n = 0;

const post = (type: 'deposit' | 'internal_transfer' | 'withdrawal_request', legs: Leg[], key = `test:${type}:${++n}`) =>
  postTransaction({ idempotencyKey: key, type, createdBy: 'test', legs }, pool).then((t) => t.txId);

async function deposit(uid: string, amount: bigint, chain: 'TON' | 'BSC', hash: string) {
  const tx = await post('deposit', [{ account: SYSTEM.deposits('USDT'), amount: -amount }, { account: userAccount(uid, 'USDT'), amount }]);
  await pool.query(
    `INSERT INTO chain_deposits (chain, tx_hash, asset, amount, from_address, uid, status, ledger_tx_id) VALUES ($1, $2, 'USDT', $3, '0:aa', $4, 'credited', $5)`,
    [chain, hash, amount.toString(), uid, tx],
  );
}
async function transfer(id: string, from: string, to: string, amount: bigint, fee = 0n) {
  const legs: Leg[] = [{ account: userAccount(from, 'USDT'), amount: -amount - fee }, { account: userAccount(to, 'USDT'), amount }];
  if (fee) legs.push({ account: SYSTEM.fees('USDT'), amount: fee });
  const tx = await post('internal_transfer', legs);
  await pool.query(
    `INSERT INTO internal_transfers (public_id, from_uid, to_uid, asset, amount, recipient_via, from_label, to_label, from_account_no, to_account_no, note, ledger_tx_id)
     VALUES ($1, $2, $3, 'USDT', $4, 'account', $5, $6, $7, $8, 'hi', $9)`,
    [id, from, to, amount.toString(), `${from[0]}***`, `${to[0]}***`, await ensureAccountNo(pool, from), await ensureAccountNo(pool, to), tx],
  );
}

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
  await deposit('alice', 1000n * USDT, 'TON', B64);
  await deposit('bob', 50n * USDT, 'BSC', `${BSC}:7`);
  for (let i = 0; i < 60; i++) await transfer(`TAAAAAAAAAAAA${String(i).padStart(3, '0')}`, 'alice', 'bob', USDT, i === 0 ? USDT / 2n : 0n);
  await transfer('TBBBBBBBBBBBBBB', 'bob', 'carol', 5n * USDT);
  await post('withdrawal_request', [{ account: userAccount('alice', 'USDT'), amount: -10n * USDT }, { account: userAccount('alice', 'USDT', 'locked', 'withdrawal'), amount: 10n * USDT }], 'wd_lock:WAAAAAAAAAAAA');
  await pool.query(
    `INSERT INTO withdrawals (public_id, uid, asset, amount, fee, net_amount, to_address, to_verified, status, tx_hash, error)
     VALUES ('WAAAAAAAAAAAA', 'alice', 'USDT', 10000000, 300000, 9700000, '0:bb', true, 'review', $1, 'internal reason')`,
    [B64],
  );
});
after(() => pool.end());

describe('lists', () => {
  test('pages follow each other without gaps or repeats', async () => {
    for (const kind of ['transfer', 'all'] as const) {
      const seen: string[] = [];
      let before: string | undefined;
      do {
        const r = await listTransactions({ kind, before }, pool);
        assert.ok(r.rows.length <= 25);
        seen.push(...r.rows.map((x) => x.row));
        before = r.next ?? undefined;
      } while (before);
      assert.equal(new Set(seen).size, seen.length);
      assert.equal(seen.length, kind === 'transfer' ? 61 : 64);
      assert.deepEqual(seen, [...seen].sort((a, b) => Number(b) - Number(a)));
    }
  });
  test('filters by user, token and status', async () => {
    assert.equal((await listTransactions({ kind: 'transfer', uid: 'carol' }, pool)).rows.length, 1);
    assert.equal((await listTransactions({ kind: 'all', uid: 'carol' }, pool)).rows.length, 1);
    assert.equal((await listTransactions({ kind: 'transfer', asset: 'PAISA' }, pool)).rows.length, 0);
    assert.equal((await listTransactions({ kind: 'withdrawal', status: 'review' }, pool)).rows.length, 1);
    assert.equal((await listTransactions({ kind: 'withdrawal', status: 'completed' }, pool)).rows.length, 0);
  });
  test('every kind of list runs, with every filter', async () => {
    for (const kind of ['deposit', 'withdrawal', 'project', 'return', 'trade', 'p2p'] as const) {
      await listTransactions({ kind, uid: 'alice', asset: 'USDT', status: 'completed', project: 'x', before: '99' }, pool);
    }
  });
  test('a fee does not hide the amount that was sent', async () => {
    const r = await listTransactions({ kind: 'all', uid: 'alice', limit: 100 }, pool);
    const first = r.rows.find((x) => x.row === '3')!;
    assert.equal(first.amount, USDT.toString());
    assert.equal(first.to?.uid, 'bob');
  });
});

describe('search', () => {
  test('explorer links and hash spellings', async () => {
    assert.equal(searchText(`https://tonviewer.com/transaction/${HEX}`), HEX);
    assert.equal(searchText(`https://tonscan.org/tx/${encodeURIComponent(B64)}`), B64);
    assert.equal(searchText(`https://bscscan.com/tx/${BSC}#eventlog`), BSC);
    assert.ok(hashForms(HEX).includes(B64));
    assert.deepEqual(hashForms('TBBBBBBBBBBBBBB'), []);
  });
  for (const [name, q] of [['hex', HEX], ['HEX', HEX.toUpperCase()], ['base64', B64], ['base64url', Buffer.from(HEX, 'hex').toString('base64url')], ['tonviewer', `https://tonviewer.com/transaction/${HEX}`], ['tonscan', `https://tonscan.org/tx/${encodeURIComponent(B64)}`]]) {
    test(`a TON hash as ${name} finds the deposit and the withdrawal`, async () => {
      assert.deepEqual((await findTransactions(q, {}, pool)).map((t) => t.kind).sort(), ['deposit', 'withdrawal']);
    });
  }
  test('a bscscan link, also with a tab in it', async () => {
    for (const q of [`https://bscscan.com/tx/${BSC}`, `https://bscscan.com/tx/${BSC}#eventlog`, BSC.toUpperCase().replace('0X', '0x')]) {
      assert.deepEqual((await findTransactions(q, {}, pool)).map((t) => t.hash), [BSC], q);
    }
  });
  test('numbers of transfers, withdrawals and ledger lines', async () => {
    assert.equal((await findTransactions(' tbbbbbbbbbbbbbb ', {}, pool))[0].amount, (5n * USDT).toString());
    assert.equal((await findTransactions('WAAAAAAAAAAAA', {}, pool))[0].status, 'review');
    assert.equal((await findTransactions('#1', {}, pool))[0].kind, 'all');
    assert.deepEqual(await findTransactions('nothing here', {}, pool), []);
    assert.deepEqual(await findTransactions('', {}, pool), []);
  });
  test('a user finds only their own transactions, without the other side’s private data', async () => {
    assert.equal((await findTransactions('TBBBBBBBBBBBBBB', { onlyUid: 'alice' }, pool)).length, 0);
    assert.equal((await findTransactions(B64, { onlyUid: 'bob' }, pool)).length, 0);
    assert.equal((await findTransactions('#1', { onlyUid: 'alice' }, pool)).length, 0);
    const mine = (await findTransactions('TBBBBBBBBBBBBBB', { onlyUid: 'carol' }, pool)).map((t) => forUser(t, 'carol'));
    assert.equal(mine[0].direction, 'in');
    assert.equal(mine[0].counterparty?.label, 'b***');
    assert.ok(!JSON.stringify(mine).includes('"bob"'));
    const wd = (await findTransactions('WAAAAAAAAAAAA', { onlyUid: 'alice' }, pool)).map((t) => forUser(t, 'alice'));
    assert.equal(wd.length, 1);
    assert.ok(!JSON.stringify(wd).includes('internal reason'));
  });
  test('a user sees the details of their own side only', async () => {
    assert.equal(await userTransaction('alice', { id: 'TBBBBBBBBBBBBBB' }, pool), null);
    assert.equal(await userTransaction('carol', { id: 'TBBBBBBBBBBBBBB', kind: 'withdrawal' }, pool), null);
    const got = (await userTransaction('carol', { id: 'TBBBBBBBBBBBBBB' }, pool))!;
    assert.deepEqual(got.changes.map((c) => [c.amount, c.balanceAfter, c.locked]), [[(5n * USDT).toString(), (5n * USDT).toString(), false]]);
    assert.ok(!/"bob"|"owner"|"uid"/.test(JSON.stringify(got)));
    const dir = { getUser: async (uid: string) => ({ uid, displayName: `Full ${uid}` }), getUserByEmail: async () => null };
    assert.equal((await userTransaction('carol', { id: 'TBBBBBBBBBBBBBB' }, pool, dir))!.tx.counterparty?.label, 'Full bob');
    const wd = (await userTransaction('alice', { id: 'WAAAAAAAAAAAA' }, pool))!;
    assert.deepEqual(wd.changes.map((c) => c.amount), ['-10000000']);
    assert.equal(wd.tx.address, '0:bb');
    assert.ok(!JSON.stringify(wd).includes('internal reason'));
  });
  test('details show the balance moves', async () => {
    const w = (await findTransactions('WAAAAAAAAAAAA', {}, pool))[0];
    const d = await transactionDetail('withdrawal', w.row, pool);
    assert.equal(d.ledger.length, 1);
    assert.deepEqual(d.ledger[0].legs.map((l) => l.amount), ['-10000000', '10000000']);
  });
});

describe('treasury', () => {
  test('users + exchange = everything deposited, and the books balance', async () => {
    const t = await treasury(pool, async () => 1);
    const a = t.assets.find((x) => x.asset === 'USDT')!;
    assert.equal(a.total, (1050n * USDT).toString());
    assert.equal(a.exchange, (USDT / 2n).toString());
    assert.equal(BigInt(a.users) + BigInt(a.exchange), BigInt(a.total));
    assert.deepEqual(a.locked, [{ reason: 'withdrawal', amount: (10n * USDT).toString() }]);
    assert.equal(a.holders, 3);
    assert.equal(a.balanced, true);
    assert.deepEqual(t.system.map((s) => s.owner), ['fees']);
    assert.equal((await reconcile(pool)).ok, true);
  });
  test('holders are sorted by size and count locked money', async () => {
    const { rows, more } = await holders('USDT', 0, pool);
    assert.deepEqual(rows.map((r) => r.uid), ['alice', 'bob', 'carol']);
    assert.equal(rows[0].locked, (10n * USDT).toString());
    assert.match(rows[0].accountNo ?? '', /^\d{8}$/);
    assert.equal(more, false);
    assert.deepEqual((await holders('USDT', 1, pool, 2)).rows.map((r) => r.uid), ['carol']);
  });
  test('a statement pages through every change and ends at the balance', async () => {
    const all: Array<{ id: string; amount: string }> = [];
    let before: string | undefined;
    do {
      const s = await statement({ type: 'user', id: 'alice', before }, pool);
      all.push(...s.rows);
      before = s.next ?? undefined;
    } while (before);
    assert.equal(all.length, 63); // deposit, 60 transfers, and the withdrawal on both of its accounts
    const { balances } = await accountBalances({ type: 'user', id: 'alice' }, pool);
    assert.equal(all.reduce((s, x) => s + BigInt(x.amount), 0n), balances.reduce((s, b) => s + BigInt(b.balance), 0n));
  });
  test('overview counts', async () => {
    assert.equal((await openWork(pool)).withdrawals_review, 1);
    const a = await activity('day', pool);
    assert.deepEqual(a.transfers, [{ asset: 'USDT', decimals: 6, count: 61, amount: (65n * USDT).toString() }]);
    assert.equal(a.deposits[0].count, 2);
    assert.equal(a.fees[0].amount, (USDT / 2n).toString());
    assert.equal(a.users.total, 3);
    await activity('month', pool);
  });
});

describe('wallets', () => {
  const env = { ...process.env };
  const HOT = `0:${'11'.repeat(32)}`;
  const COLD = `0:${'22'.repeat(32)}`;
  const BSC_HOT = `0x${'1a'.repeat(20)}`;
  const BSC_COLD = `0x${'2b'.repeat(20)}`;
  const TOKEN = `0x${'3c'.repeat(20)}`;
  let usdtMaster = '';
  const clients: WalletClients = {
    ton: {
      getTonBalance: async (a) => (a.toRawString() === HOT ? 10n : 5_000_000_000n),
      getJettonBalances: async (a) => new Map(a.toRawString() === COLD ? [[usdtMaster, 900n * USDT], ['0:ff', 1n]] : []),
    },
    bsc: { getBalance: async (a) => (a === BSC_HOT ? 10n ** 15n : 0n), getTokenBalance: async (_t, a) => (a === BSC_COLD ? 100n * 10n ** 18n : 10n ** 18n) },
  };
  before(async () => {
    const usdt = await pool.query<{ contract_address: string }>(`SELECT contract_address FROM assets WHERE code = 'USDT'`);
    usdtMaster = Address.parse(usdt.rows[0].contract_address).toRawString();
    await pool.query(`INSERT INTO assets (code, name, chain, decimals) VALUES ('BNB', 'BNB', 'BSC', 9) ON CONFLICT DO NOTHING`);
    await pool.query(`DELETE FROM asset_networks`);
    await pool.query(`INSERT INTO asset_networks (asset, network, contract_address, onchain_decimals, updated_by) VALUES ('BNB', 'BSC', NULL, 18, 'test'), ('USDT', 'BSC', $1, 18, 'test')`, [TOKEN]);
    await pool.query(`INSERT INTO hot_wallet_settings (id, paused, bsc_deposit_address, updated_by) VALUES (true, true, $1, 'test') ON CONFLICT (id) DO UPDATE SET bsc_deposit_address = EXCLUDED.bsc_deposit_address`, [BSC_COLD]);
    Object.assign(process.env, { HOT_WALLET_ADDRESS: HOT, DEPOSIT_TON_ADDRESS: COLD, BSC_HOT_WALLET_ADDRESS: BSC_HOT });
  });
  after(() => {
    for (const k of ['HOT_WALLET_ADDRESS', 'DEPOSIT_TON_ADDRESS', 'BSC_HOT_WALLET_ADDRESS']) {
      if (env[k] === undefined) delete process.env[k];
      else process.env[k] = env[k];
    }
  });
  const held = (r: Awaited<ReturnType<typeof wallets>>, asset: string) => r.wallets.map((w) => w.assets.find((a) => a.asset === asset)?.balance);

  test('each wallet has its own balances, in ledger units', async () => {
    const r = await wallets(pool, clients, async () => 1);
    assert.deepEqual(r.wallets.map((w) => `${w.chain} ${w.role}`), ['TON hot', 'TON deposit', 'BSC hot', 'BSC deposit']);
    assert.deepEqual(held(r, 'USDT'), ['0', (900n * USDT).toString(), USDT.toString(), (100n * USDT).toString()]);
    assert.deepEqual(held(r, 'BNB'), [undefined, undefined, '1000000', '0']);
    assert.equal(r.wallets[0].assets.filter((a) => a.gas).length, 1);
    assert.equal(r.wallets[0].assets.find((a) => a.gas)!.low, true);
    assert.equal(r.wallets[2].assets.find((a) => a.gas)!.low, false);
  });
  test('a wallet that cannot be read is not shown as empty, and the others still are', async () => {
    const down = { ...clients, ton: { ...clients.ton, getJettonBalances: async () => Promise.reject(new Error('Toncenter 500')) } };
    const r = await wallets(pool, down, async () => null);
    assert.equal(r.wallets[0].error, 'Toncenter 500');
    assert.ok(r.wallets[0].lists.includes('USDT'));
    assert.deepEqual(held(r, 'USDT'), [undefined, undefined, USDT.toString(), (100n * USDT).toString()]);
  });
  test('one address in two roles is counted once', async () => {
    process.env.DEPOSIT_TON_ADDRESS = HOT;
    assert.deepEqual((await wallets(pool, clients, async () => 1)).wallets.map((w) => `${w.chain} ${w.role}`), ['TON hot', 'BSC hot', 'BSC deposit']);
    process.env.DEPOSIT_TON_ADDRESS = COLD;
  });
});

describe('the activity list of a user', () => {
  const PAISA = 1_000_000_000n;
  const mine = (uid: string) => accountActivity(uid, 50, pool);

  test('a deposit is there with its network and hash, and only for its owner', async () => {
    const [d, ...rest] = await mine('alice');
    assert.deepEqual([d.what, d.direction, d.asset, d.amount, d.status, d.chain, d.hash], ['deposit', 'in', 'USDT', (1000n * USDT).toString(), 'credited', 'TON', B64]);
    assert.match(d.id, /^D\d+$/);
    // her 60 transfers and her withdrawal come from their own endpoints and are not repeated here
    assert.equal(rest.length, 0);
    assert.equal((await mine('bob'))[0].hash, BSC);
    assert.deepEqual(await mine('carol'), []);
  });

  test('a Spot order is one line for both sides, with what each really received', async () => {
    const fund = (uid: string, asset: string, amount: bigint) =>
      postTransaction({ idempotencyKey: `test:fund:${uid}:${asset}`, type: 'deposit', createdBy: 'test', legs: [{ account: SYSTEM.deposits(asset), amount: -amount }, { account: userAccount(uid, asset), amount }] }, pool);
    await updateMarket('PAISA/USDT', { status: 'active' }, 'test', pool);
    await fund('seller', 'PAISA', 20_000n * PAISA);
    await fund('buyer', 'USDT', 100n * USDT);
    const order = (uid: string, side: 'buy' | 'sell', qty: bigint) =>
      placeOrder({ owner: { type: 'user', id: uid }, market: 'PAISA/USDT', side, type: 'limit', price: 1000n, baseQty: qty }, pool);
    await order('seller', 'sell', 5_000n * PAISA);
    await order('seller', 'sell', 5_000n * PAISA);
    await order('buyer', 'buy', 10_000n * PAISA); // two fills
    const buys = await mine('buyer');
    assert.deepEqual(buys.map((r) => [r.what, r.direction, r.asset, r.quote?.asset, r.quote?.amount]), [['buy', 'in', 'PAISA', 'USDT', (10n * USDT).toString()]]);
    const got = await pool.query<{ balance: string }>(`SELECT balance::text FROM accounts WHERE owner_id = 'buyer' AND asset = 'PAISA' AND kind = 'available'`);
    assert.equal(buys[0].amount, got.rows[0].balance);
    const sells = await mine('seller');
    assert.deepEqual(sells.map((r) => [r.what, r.direction, r.amount]), [['sell', 'out', (5_000n * PAISA).toString()], ['sell', 'out', (5_000n * PAISA).toString()]]);
    const usdt = await pool.query<{ balance: string }>(`SELECT balance::text FROM accounts WHERE owner_id = 'seller' AND asset = 'USDT' AND kind = 'available'`);
    assert.equal(sells.reduce((n, r) => n + BigInt(r.quote!.amount), 0n).toString(), usdt.rows[0].balance);
  });

  test('stakes, rewards and fees are there; locks and transfers are not', async () => {
    const move = (type: 'stake' | 'unstake' | 'staking_reward' | 'fee' | 'order_lock', legs: Leg[]) => postTransaction({ idempotencyKey: `test:dave:${type}`, type, createdBy: 'test', legs }, pool);
    await transfer('TCCCCCCCCCCCCCC', 'alice', 'dave', 20n * USDT);
    const free = userAccount('dave', 'USDT');
    await move('stake', [{ account: free, amount: -5n * USDT }, { account: userAccount('dave', 'USDT', 'staked'), amount: 5n * USDT }]);
    await move('unstake', [{ account: userAccount('dave', 'USDT', 'staked'), amount: -5n * USDT }, { account: free, amount: 5n * USDT }]);
    await move('fee', [{ account: free, amount: -USDT }, { account: SYSTEM.fees('USDT'), amount: USDT }]);
    await move('order_lock', [{ account: free, amount: -USDT }, { account: userAccount('dave', 'USDT', 'locked', 'spot'), amount: USDT }]);
    assert.deepEqual((await mine('dave')).map((r) => [r.what, r.direction, r.amount]), [['fee', 'out', '1000000'], ['unstake', 'in', '5000000'], ['stake', 'out', '5000000']]);
  });
});

test('wallet balances: the coin and each token open for deposit, by contract and not by name', async () => {
  const master = Address.parseRaw(`0:${'11'.repeat(32)}`);
  const other = Address.parseRaw(`0:${'22'.repeat(32)}`);
  const asset = (code: string, contract: string | null, on = true) => ({ code, decimals: 9, contract_address: contract, deposits_enabled: on }) as AssetRow;
  const client = { getTonBalance: async () => 3n, getJettonBalances: async () => new Map([[master.toRawString(), 7n]]) };
  assert.deepEqual(
    await tonWalletBalances(client, [asset('GRAM', null), asset('ANTS', master.toString()), asset('PAISA', other.toString()), asset('OFF', other.toString(), false)], master),
    { GRAM: '3', ANTS: '7', PAISA: '0' },
  );
  const down = { ...client, getJettonBalances: async () => { throw new Error('down'); } };
  await assert.rejects(tonWalletBalances(down, [asset('ANTS', master.toString())], master));
});
