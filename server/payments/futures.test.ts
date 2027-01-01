/**
 * Free transfers between Sepex and Futures. Needs an EMPTY throwaway PostgreSQL database (the schema is dropped).
 * The futures exchange is a fake that checks every signature like the real one; nothing here talks to it.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import { verifyAsync } from '@noble/ed25519';
import pg from 'pg';
import { verifyTypedData, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { base58, futuresAccountId, OrderlyAccount, toUnits, walletOfAccount, type TransferRow } from '../chain/orderlyClient.ts';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { withPin } from '../security/testPin.ts';
import { addMissingFuturesListings, claimUnmatchedFuturesDeposits, futuresPass, futuresScanDue, futuresSignerTick, futuresStatus, scanFuturesDeposits, setFuturesPaused, wantFuturesScan } from './futures.ts';
import { adminDecide, requestWithdrawal as requestAs } from './withdrawals.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 20 });
const USDT = 1_000_000n;
const key = generatePrivateKey();
const sepex = privateKeyToAccount(key);
const wallet = () => '0x' + crypto.randomBytes(20).toString('hex');

/* ---------------- fake exchange ---------------- */
const ex = {
  accounts: new Map<string, string>(), // id -> wallet
  keys: new Map<string, string>(), // orderly key -> account id
  raw: new Map<string, Uint8Array>(),
  usdt: 0,
  usdc: -0.5,
  history: [] as TransferRow[],
  nonces: new Set<string>(),
  nextNonce: 1,
  nextId: 100,
  posts: [] as string[],
  /** 'lost': does the transfer but the answer never arrives; 'down': neither; number: refuses with this code */
  mode: 'ok' as 'ok' | 'lost' | 'down' | number,
  settle: 'COMPLETED' as TransferRow['status'],
};
const ok = (data: unknown) => new Response(JSON.stringify({ success: true, data }));
const refuse = (code: number, message: string) => new Response(JSON.stringify({ success: false, code, message }), { status: 400 });
const LEDGER = '0x6F7a338F2aA472838dEFD3283eB360d4Dff5D203';
const OFFCHAIN = '0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC';
const typed = (primaryType: string, fields: Array<[string, string]>, message: Record<string, unknown>, contract: string, signature: string) =>
  verifyTypedData({
    address: sepex.address, primaryType, signature: signature as Hex,
    domain: { name: 'Orderly', version: '1', chainId: 56, verifyingContract: contract as Hex },
    types: { [primaryType]: fields.map(([name, type]) => ({ name, type })) },
    message: Object.fromEntries(fields.map(([name, type]) => [name, type.startsWith('uint') ? BigInt(message[name] as string) : message[name]])),
  });

const fakeFetch = async (input: string, init: RequestInit = {}): Promise<Response> => {
  const u = new URL(input);
  const path = u.pathname;
  const q = u.searchParams;
  const body = init.body ? JSON.parse(String(init.body)) : null;
  if (path === '/v1/get_account') {
    const id = futuresAccountId(q.get('address')!);
    return ex.accounts.has(id) ? ok({ account_id: id }) : refuse(-1607, 'Account not found.');
  }
  if (path === '/v1/public/account') {
    const a = ex.accounts.get(q.get('account_id')!);
    return a ? ok({ address: a, broker_id: 'paisa' }) : refuse(-1607, 'Account not found.');
  }
  if (path === '/v1/registration_nonce') return ok({ registration_nonce: '194528949540' });
  if (path === '/v1/register_account') {
    assert.ok(await typed('Registration', [['brokerId', 'string'], ['chainId', 'uint256'], ['timestamp', 'uint64'], ['registrationNonce', 'uint256']], body.message, OFFCHAIN, body.signature));
    ex.accounts.set(futuresAccountId(body.userAddress), body.userAddress.toLowerCase());
    return ok({ account_id: futuresAccountId(body.userAddress) });
  }
  if (path === '/v1/get_orderly_key') return ex.keys.has(q.get('orderly_key')!) ? ok({ key_status: 'ACTIVE', expiration: Date.now() + 1e9 }) : refuse(-1617, 'orderlyKey is not exist');
  if (path === '/v1/orderly_key') {
    assert.ok(await typed('AddOrderlyKey', [['brokerId', 'string'], ['chainId', 'uint256'], ['orderlyKey', 'string'], ['scope', 'string'], ['timestamp', 'uint64'], ['expiration', 'uint64']], body.message, OFFCHAIN, body.signature));
    ex.keys.set(body.message.orderlyKey, futuresAccountId(body.userAddress));
    return ok({});
  }
  // everything else needs the signed headers
  const h = init.headers as Record<string, string>;
  const pub = unbase58(h['orderly-key'].replace('ed25519:', ''));
  assert.equal(ex.keys.get(h['orderly-key']), h['orderly-account-id']);
  assert.ok(await verifyAsync(Buffer.from(h['orderly-signature'], 'base64url'), Buffer.from(`${h['orderly-timestamp']}${init.method}${path}${u.search}${init.body ?? ''}`), pub));
  if (path === '/v1/client/holding') return ok({ holding: [{ token: 'USDT', holding: ex.usdt, frozen: 0 }, { token: 'USDC', holding: ex.usdc, frozen: 0 }] });
  if (path === '/v1/client/asset/receiver_address') return ok({ receiver_address: '0x' + 'e'.repeat(40), minimum_deposit: 5 });
  if (path === '/v1/transfer_nonce') return ok({ transfer_nonce: String(ex.nextNonce++) });
  if (path === '/v1/internal_transfer_history') {
    // the real exchange's own check and words
    for (const k of ['start_t', 'end_t']) if (!(Number(q.get(k)) >= 1e12)) return refuse(-1005, `${k} must be greater than or equal to 1000000000000`);
    const me = h['orderly-account-id'];
    const rows = ex.history.filter((r) => (q.get('side') === 'IN' ? r.to_account_id : r.from_account_id) === me && r.created_time >= Number(q.get('start_t')));
    const page = Number(q.get('page'));
    return ok({ meta: { total: rows.length }, rows: rows.slice((page - 1) * 2, page * 2) }); // small pages, so that paging is tested
  }
  assert.equal(path, '/v2/internal_transfer');
  ex.posts.push(String(init.body));
  if (ex.mode === 'down') throw new Error('socket hang up');
  const m = body.message;
  assert.equal(body.verifyingContract, LEDGER);
  assert.ok(await typed('InternalTransfer', [['receiver', 'bytes32'], ['token', 'string'], ['amount', 'uint256'], ['transferNonce', 'uint64']], m, LEDGER, body.signature));
  if (typeof ex.mode === 'number') return refuse(ex.mode, 'refused');
  if (ex.nonces.has(m.transferNonce)) return refuse(9, 'nonce already used');
  ex.nonces.add(m.transferNonce);
  const amount = Number(m.amount) / 1e6;
  ex.usdt -= amount;
  const id = ex.nextId++;
  ex.history.push({ internal_transfer_request_id: id, id: id + 5000, token: m.token, amount, from_account_id: h['orderly-account-id'], to_account_id: m.receiver, status: ex.settle, created_time: Date.now() });
  if (ex.mode === 'lost') throw new Error('timeout');
  return ok({ internal_transfer_request_id: id });
};
function unbase58(s: string): Uint8Array {
  let n = 0n;
  for (const ch of s) n = n * 58n + BigInt('123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'.indexOf(ch));
  return Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
}
const resolve = (id: string) => walletOfAccount(id, fakeFetch);
const incoming = (from: string, amount: number, over: Partial<TransferRow> = {}) => {
  const id = ex.nextId++;
  ex.accounts.set(futuresAccountId(from), from);
  ex.history.push({ internal_transfer_request_id: id, id: id + 5000, token: 'USDT', amount, from_account_id: futuresAccountId(from), to_account_id: account.accountId, status: 'COMPLETED', created_time: Date.now(), ...over });
};

const account = new OrderlyAccount(sepex, OrderlyAccount.apiSeedOf(key), fakeFetch);
const alerts: string[] = [];
let clock = 0;
const deps = { pool, account, log: () => {}, now: () => Math.floor(Date.now() / 1000) + clock, notify: async (t: string) => void alerts.push(t) };
const available = (uid: string) => getBalance(userAccount(uid, 'USDT'), pool);
const locked = (uid: string) => getBalance(userAccount(uid, 'USDT', 'locked', 'withdrawal'), pool);
const statusOf = async (id: string) => (await pool.query('SELECT status FROM withdrawals WHERE public_id = $1', [id])).rows[0].status as string;

/** A user with 50 USDT and a wallet linked two days ago. */
async function user(uid: string, linkedAgo = '2 days') {
  const address = wallet();
  await pool.query(`INSERT INTO wallet_links (uid, chain, address, verified_at) VALUES ($1, 'BSC', $2, now() - $3::interval)`, [uid, address, linkedAgo]);
  await postTransaction({ idempotencyKey: `fund:${uid}:${address}`, type: 'deposit', createdBy: 'test', legs: [{ account: SYSTEM.deposits('USDT'), amount: -50n * USDT }, { account: userAccount(uid, 'USDT'), amount: 50n * USDT }] }, pool);
  return address;
}
const toFutures = async (uid: string, address: string, amount = '10') => requestAs({ uid, asset: 'USDT', amount, toAddress: address, network: 'FUTURES', proof: await withPin(uid, pool) }, pool);

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await runMigrations(pool);
  await pool.query(`UPDATE hot_wallet_settings SET first_needs_admin = false, kyc_above_usd = NULL, second_factor_above_usd = NULL`);
  await pool.query(`UPDATE asset_networks SET deposits_enabled = true, withdrawals_enabled = true WHERE network = 'FUTURES'`);
});
beforeEach(() => {
  ex.mode = 'ok';
  ex.settle = 'COMPLETED';
  ex.usdt = 1000;
  ex.posts = [];
  clock = 0;
});
after(async () => {
  const r = await reconcile(pool);
  assert.ok(r.ok, JSON.stringify(r));
  await pool.end();
});

describe('helpers', () => {
  test('the account number is the one the exchange gives', () => {
    // a real account: wallet and number as the exchange's public API shows them
    assert.equal(futuresAccountId('0x08301ad4ca0dd368ba101b530a31f6a7619bffe9', 'paisa'), '0x9c1ea25246afa2f88905ade565c709919dbc74b6a5dda8726f543f1c1a1319dc');
  });
  test('amounts and base58', () => {
    assert.equal(toUnits(0.1), 100_000n);
    assert.equal(toUnits(555), 555_000_000n);
    assert.equal(toUnits('1.2345679'), 1_234_567n);
    assert.equal(toUnits(0.000001), 1n);
    assert.throws(() => toUnits('-1'));
    assert.equal(base58(Buffer.from('0000287fb4cd', 'hex')), '11233QC4');
  });
});

describe('Sepex -> Futures', () => {
  test('nothing happens and no account is opened until the admin turns it on', async () => {
    assert.equal(await futuresPass(deps), null);
    assert.equal(ex.accounts.size, 0);
    assert.equal(await futuresScanDue(pool), false);
    await setFuturesPaused(pool, false, 'admin');
    assert.equal((await futuresPass(deps))?.result, 'idle');
    const s = await futuresStatus(pool);
    assert.equal(s?.accountId, account.accountId);
    assert.equal(s?.balances.USDT, '1000000000');
    assert.equal(s?.refill.USDT.minimum, '5');
    assert.equal(s?.error, null);
  });

  test('a step that fails does not hide the others', async () => {
    const broken = new OrderlyAccount(sepex, OrderlyAccount.apiSeedOf(key), async (u, i) => (u.includes('side=IN') ? refuse(-1005, 'history is off') : fakeFetch(u, i)));
    ex.usdt = 777;
    const r = await futuresPass({ ...deps, account: broken });
    assert.equal(r?.result, 'idle');
    const s = await futuresStatus(pool);
    assert.match(s?.error ?? '', /history is off/);
    assert.equal(s?.balances.USDT, '777000000');
  });

  test('a transfer goes to the account of the linked wallet, free, and is settled once', async () => {
    const address = await user('ann');
    const w = await toFutures('ann', address);
    assert.equal(w.status, 'approved');
    assert.equal(w.fee, '0');
    assert.equal(await futuresSignerTick(deps), 'signed');
    const sent = JSON.parse(ex.posts[0]).message;
    assert.equal(sent.receiver, futuresAccountId(address));
    assert.equal(sent.amount, '10000000');
    assert.equal(await futuresSignerTick(deps), 'completed');
    assert.equal(await futuresSignerTick(deps), 'idle');
    assert.equal(ex.posts.length, 1);
    assert.equal(await available('ann'), 40n * USDT);
    assert.equal(await locked('ann'), 0n);
  });

  test("only to the user's own linked wallet, and a new wallet waits 24 hours", async () => {
    await user('bob');
    const annWallet = (await pool.query(`SELECT address FROM wallet_links WHERE uid = 'ann'`)).rows[0].address;
    await assert.rejects(toFutures('bob', annWallet), /Link the wallet/);
    await assert.rejects(toFutures('bob', wallet()), /Link the wallet/);
    assert.equal((await toFutures('bob', await user('bob', '1 hour'))).status, 'pending_delay');
  });

  test('a first transfer and one above the limit wait for the admin', async () => {
    await pool.query('UPDATE hot_wallet_settings SET first_needs_admin = true');
    const w = await toFutures('cid', await user('cid'));
    await pool.query('UPDATE hot_wallet_settings SET first_needs_admin = false');
    assert.equal(w.status, 'review');
    assert.equal(await futuresSignerTick(deps), 'idle');
    await adminDecide(w.public_id, 'approve', 'admin', '', pool);
    assert.equal(await futuresSignerTick(deps), 'signed');
    assert.equal(await futuresSignerTick(deps), 'completed');
  });

  test('the answer is lost but the transfer happened: found in the history, not sent again', async () => {
    const address = await user('dan');
    // an older transfer of the same amount to the same account must not be taken for it
    await toFutures('dan', address);
    await futuresSignerTick(deps);
    await futuresSignerTick(deps);
    ex.posts = [];
    ex.mode = 'lost';
    const w = await toFutures('dan', address);
    assert.equal(await futuresSignerTick(deps), 'waiting');
    assert.equal(await statusOf(w.public_id), 'signing');
    ex.mode = 'ok';
    assert.equal(await futuresSignerTick(deps), 'completed');
    assert.equal(ex.posts.length, 1);
    assert.equal(await available('dan'), 30n * USDT);
  });

  test('the request never arrived: the same signed transfer is sent again after a minute', async () => {
    const w = await toFutures('eve', await user('eve'));
    ex.mode = 'down';
    assert.equal(await futuresSignerTick(deps), 'waiting');
    ex.mode = 'ok';
    assert.equal(await futuresSignerTick(deps), 'waiting');
    assert.equal(ex.posts.length, 1);
    clock = 90;
    assert.equal(await futuresSignerTick(deps), 'signed');
    assert.equal(ex.posts[0], ex.posts[1]);
    assert.equal(await futuresSignerTick(deps), 'completed');
    assert.equal(await statusOf(w.public_id), 'completed');
  });

  test('refused or failed: the money stays locked for an admin, who can give it back', async () => {
    const address = await user('fay');
    ex.mode = 35;
    const a = await toFutures('fay', address);
    assert.equal(await futuresSignerTick(deps), 'failed');
    assert.equal(await statusOf(a.public_id), 'failed');
    assert.equal(await locked('fay'), 10n * USDT);
    await adminDecide(a.public_id, 'reject', 'admin', '', pool);
    assert.equal(await available('fay'), 50n * USDT);
    ex.mode = 'ok';
    ex.settle = 'FAILED';
    const b = await toFutures('fay', address);
    assert.equal(await futuresSignerTick(deps), 'signed');
    assert.equal(await futuresSignerTick(deps), 'failed');
    await adminDecide(b.public_id, 'reject', 'admin', '', pool);
  });

  test('too little in the account: waits and tells the admin; the emergency stop holds everything', async () => {
    const w = await toFutures('gus', await user('gus'));
    ex.usdt = 9.99;
    alerts.length = 0;
    assert.equal(await futuresSignerTick(deps), 'insufficient_funds');
    assert.match(alerts[0], /not enough USDT/);
    ex.usdt = 1000;
    await setFuturesPaused(pool, true, 'admin');
    assert.equal(await futuresSignerTick(deps), 'paused');
    assert.equal(await statusOf(w.public_id), 'approved');
    await setFuturesPaused(pool, false, 'admin');
    await futuresSignerTick(deps);
    assert.equal(await futuresSignerTick(deps), 'completed');
  });
});

describe('Futures -> Sepex', () => {
  test('credited once to the owner of the sending wallet, over several pages', async () => {
    const address = await user('hal');
    for (const n of [1, 2.5, 0.25]) incoming(address, n);
    incoming(address, 7, { status: 'PENDING' });
    assert.deepEqual(await scanFuturesDeposits(pool, account, undefined, resolve), { credited: 3 });
    assert.deepEqual(await scanFuturesDeposits(pool, account, undefined, resolve), {});
    assert.equal(await available('hal'), 53_750_000n);
    ex.history.at(-1)!.status = 'COMPLETED'; // it took longer, and is found by the next look
    assert.deepEqual(await scanFuturesDeposits(pool, account, undefined, resolve), { credited: 1 });
  });

  test('two looks at the same time credit once', async () => {
    incoming(await user('ian'), 5);
    await Promise.all([1, 2, 3].map(() => scanFuturesDeposits(pool, account, undefined, resolve)));
    assert.equal(await available('ian'), 55n * USDT);
  });

  test('an unknown wallet waits for its owner; other tokens and dust are not credited and the admin hears of it', async () => {
    const address = wallet();
    alerts.length = 0;
    incoming(address, 4);
    incoming(await user('kim'), 0.001);
    incoming(wallet(), 3, { token: 'SOL' });
    assert.deepEqual(await scanFuturesDeposits(pool, account, deps.notify, resolve), { unmatched: 1, below_minimum: 1 });
    assert.equal(alerts.length, 3);
    await pool.query(`INSERT INTO wallet_links (uid, chain, address) VALUES ('joe', 'BSC', $1)`, [address]);
    assert.equal(await claimUnmatchedFuturesDeposits(pool, 'joe', address), 1);
    assert.equal(await claimUnmatchedFuturesDeposits(pool, 'joe', address), 0);
    assert.equal(await available('joe'), 4n * USDT);
  });

  test('USDC with 18 decimals on Sepex: 0.1 comes in and the same 0.1 goes back, without a refill', async () => {
    await pool.query(`INSERT INTO assets (code, name, chain, decimals, contract_address) VALUES ('USDC', 'USDC', 'BSC', 18, '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d')`);
    await addMissingFuturesListings(pool);
    await pool.query(`UPDATE asset_networks SET deposits_enabled = true, withdrawals_enabled = true WHERE network = 'FUTURES' AND asset = 'USDC'`);
    const address = await user('lea');
    const usdc = () => getBalance(userAccount('lea', 'USDC'), pool);
    incoming(address, 0.1, { token: 'USDC' });
    assert.deepEqual(await scanFuturesDeposits(pool, account, undefined, resolve), { credited: 1 });
    assert.equal(await usdc(), 10n ** 17n);
    ex.usdc = 0.1;
    const send = async (amount: string) => requestAs({ uid: 'lea', asset: 'USDC', amount, toAddress: address, network: 'FUTURES', proof: await withPin('lea', pool) }, pool);
    await assert.rejects(send('0.0500001'), /more decimals/);
    const w = await send('0.1');
    assert.equal(w.status, 'approved');
    assert.equal(await futuresSignerTick(deps), 'signed');
    assert.deepEqual([JSON.parse(ex.posts[0]).message.token, JSON.parse(ex.posts[0]).message.amount], ['USDC', '100000']);
    assert.equal(await futuresSignerTick(deps), 'completed');
    assert.equal(await usdc(), 0n);
  });

  test('the cron wakes the signer after a user said that money is coming', async () => {
    const t = Date.now();
    assert.equal(await futuresScanDue(pool, t + 1000), false);
    await wantFuturesScan(pool, t);
    assert.equal(await futuresScanDue(pool, t + 1000), true);
    await pool.query(`UPDATE chain_cursors SET value = $1 WHERE name = 'futures:scanned'`, [String(t + 200_000)]);
    assert.equal(await futuresScanDue(pool, t + 300_000), false);
    assert.equal(await futuresScanDue(pool, t + 2 * 86_400_000), true);
  });
});
