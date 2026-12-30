/**
 * Swap points tests. Needs an EMPTY throwaway PostgreSQL database (the schema is dropped):
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npx tsx --test server/points/swaps.test.ts
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { Address, beginCell } from '@ton/core';
import pg from 'pg';
import { runMigrations } from '../ledger/migrate.ts';
import { getSwapFeeConfig } from '../swap/config.ts';
import { myPoints, setPointsUsd, startSeason } from './points.ts';
import { checkSwaps, sentSwap, setCrossFee, setSwapSources, startSwap, swapRates, waitingSwaps, type Accrual, type EvmTx, type TonTx } from './swaps.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 10 });
const FEE = getSwapFeeConfig().evmFeeWallet.toLowerCase();
const USDT = '0x55d398326f99059ff775485246999027b3197955';
const E18 = 10n ** 18n;
const evmWallet = () => `0x${crypto.randomBytes(20).toString('hex')}`;
const hash = () => `0x${crypto.randomBytes(32).toString('hex')}`;
const tonWallet = () => new Address(0, crypto.randomBytes(32));
const uidOf = () => `u-${crypto.randomUUID()}`;

let txs: Map<string, EvmTx>;
let received: bigint;
let tonTxs: Map<string, TonTx>;
let fees: Accrual[];
let bnb: number | null;

/** A 1000 USDT swap on BNB Chain that paid 5 USDT. */
const swapTx = (from: string, more: Partial<EvmTx> = {}): EvmTx => ({
  success: true, from, value: 0n, block: 100n, at: new Date(),
  transfers: [
    { token: USDT, from, to: '0xpool', amount: 1000n * E18 },
    { token: USDT, from: '0xpool', to: FEE, amount: 5n * E18 },
  ],
  ...more,
});
async function evm(uid: string, wallet: string, tx: EvmTx | null, h = hash()) {
  const id = await startSwap(uid, { network: '56', wallet }, pool);
  if (tx) txs.set(h, tx);
  await sentSwap(uid, { id, tx: h }, pool);
  await checkSwaps(uid, pool, 0);
  return { id: id!, h };
}
const row = async (id: number) => (await pool.query('SELECT status, reason FROM points_swaps WHERE id = $1', [id])).rows[0] as { status: string; reason: string | null };
const points = async (uid: string) => Number((await myPoints(uid, 1, pool)).swap);

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
  setCrossFee(async () => ({ feeBps: 20, feeWallet: FEE }));
});
beforeEach(() => {
  [txs, received, tonTxs, fees, bnb] = [new Map(), 0n, new Map(), [], 600];
  setPointsUsd(async (a) => (a.code === 'USDT' ? 1 : a.code === 'BNB' ? bnb : a.code === 'TON' ? 2 : null));
  setSwapSources({
    evmTx: async (_c, h) => txs.get(h) ?? null,
    evmReceived: async () => received,
    gasless: async () => null,
    evmToken: async () => null,
    tonTx: async (h) => tonTxs.get(h) ?? null,
    tonFees: async () => fees,
    tonToken: async () => null,
  });
});
after(() => pool.end());

test('nothing is noted before a season', async () => {
  assert.equal(await startSwap(uidOf(), { network: '56', wallet: evmWallet() }, pool), null);
  await startSeason(90, 'admin', pool);
});

test('a real fee gives 100 points for each dollar, once', async () => {
  const [uid, w] = [uidOf(), evmWallet()];
  const { id, h } = await evm(uid, w, swapTx(w));
  assert.equal((await row(id)).status, 'counted');
  assert.equal(await points(uid), 500);
  assert.equal((await myPoints(uid, 1, pool)).total, '500.00');
  // the same transaction again, by the same user and by another one
  await assert.rejects(evm(uid, w, null, h), /already counted/);
  await assert.rejects(evm(uidOf(), w, null, h), /already counted/);
  assert.equal(await points(uid), 500);
});

test('two checks at once count it once', async () => {
  const [uid, w, h] = [uidOf(), evmWallet(), hash()];
  const id = await startSwap(uid, { network: '56', wallet: w }, pool);
  txs.set(h, swapTx(w));
  await sentSwap(uid, { id, tx: h }, pool);
  await Promise.all([1, 2, 3].map(() => checkSwaps(uid, pool, 0)));
  assert.equal(await points(uid), 500);
});

test('fake, failed, old and foreign swaps give nothing', async () => {
  const w = evmWallet();
  const cases: Array<[EvmTx, RegExp]> = [
    [swapTx(w, { transfers: [{ token: USDT, from: w, to: '0xpool', amount: 1000n * E18 }] }), /No fee/],
    [swapTx(w, { success: false }), /failed/],
    [swapTx(w, { at: new Date(Date.now() - 10 * 60_000) }), /not from this swap/],
    [swapTx(evmWallet()), /not from this wallet/],
    [swapTx(w, { transfers: [{ token: USDT, from: w, to: FEE, amount: 5n * E18 }] }), /payment/],
    [swapTx(w, { transfers: swapTx(w).transfers.map((t) => ({ ...t, token: '0xinvented' })) }), /reliable price/],
  ];
  for (const [tx, why] of cases) {
    const uid = uidOf();
    const { id } = await evm(uid, w, tx);
    const r = await row(id);
    assert.equal(r.status, 'rejected', String(why));
    assert.match(r.reason!, why);
    assert.equal(await points(uid), 0);
  }
});

test('a swap sent by a relayer counts for the wallet whose tokens left', async () => {
  const [uid, w] = [uidOf(), evmWallet()];
  await evm(uid, w, { ...swapTx(w), from: evmWallet() });
  assert.equal(await points(uid), 500);
});

test('selling the coin of the chain: what the fee wallet got in that block, and never twice', async () => {
  const w = evmWallet();
  const native = (block: bigint) => swapTx(w, { value: E18, transfers: [], block });
  received = (E18 * 50n) / 10_000n; // 0.5% of 1 BNB
  const a = uidOf();
  await evm(a, w, native(200n));
  assert.equal(await points(a), 300);
  // another transaction in the same block cannot use the same fee
  const b = uidOf();
  assert.equal((await row((await evm(b, w, native(200n))).id)).status, 'rejected');
  // more money to the fee wallet from elsewhere does not give more than the fee of this swap
  received = 100n * E18;
  const c = uidOf();
  await evm(c, w, native(201n));
  assert.equal(await points(c), 300);
});

test('waits for the chain and for a price, then counts', async () => {
  const [uid, w] = [uidOf(), evmWallet()];
  const { id, h } = await evm(uid, w, null);
  assert.equal((await row(id)).status, 'pending');
  assert.equal(await waitingSwaps(uid, pool), 1);
  received = (E18 * 50n) / 10_000n;
  bnb = null;
  txs.set(h, swapTx(w, { value: E18, transfers: [], block: 300n }));
  await checkSwaps(uid, pool, 0);
  assert.match((await row(id)).reason!, /price/);
  bnb = 600;
  assert.equal(await checkSwaps(uid, pool, 0), 0);
  assert.equal(await points(uid), 300);
  // one that never arrives is given up
  const lost = await evm(uid, w, null);
  await pool.query("UPDATE points_swaps SET sent_at = now() - interval '3 hours' WHERE id = $1", [lost.id]);
  await checkSwaps(uid, pool, 0);
  assert.equal((await row(lost.id)).status, 'rejected');
});

const boc = (n: number) => beginCell().storeUint(n, 32).endCell();
// what STON.fi calls TON in its fee list
const GRAM = 'EQBnGWMCf3-FZZq1W4IWcWiGAc3PHuZ0_H-7sad2oY00o83S';
const accrual = (walletTx: string, pool_tx_hash: string): Accrual => ({
  pool_tx_hash, wallet_tx_hash: Buffer.from(walletTx).toString('hex'), success: true,
  fee_asset_address: GRAM, referral_fee_amount: '250000000', asset0_address: GRAM, asset0_delta: '-100000000000', asset1_delta: '5',
});
async function ton(uid: string, w: Address, n: number, txHash: string, from = w) {
  const id = await startSwap(uid, { network: 'ton', wallet: w.toString() }, pool);
  tonTxs.set(boc(n).hash().toString('hex'), { account: from.toRawString(), hash: txHash, at: new Date(), success: true });
  await sentSwap(uid, { id, tx: boc(n).toBoc().toString('base64') }, pool);
  await checkSwaps(uid, pool, 0);
  return row(id!);
}
test('TON: the fee that STON.fi booked for this very transaction', async () => {
  const [uid, w] = [uidOf(), tonWallet()];
  fees = [accrual('aa01', 'p1'), accrual('aa02', 'p2')];
  assert.equal((await ton(uid, w, 1, 'aa01')).status, 'counted');
  assert.equal(await points(uid), 50); // 0.25 TON at $2
  assert.equal((await ton(uid, w, 2, 'aa02', tonWallet())).status, 'rejected');
  // no fee yet: STON.fi can be a little behind
  assert.equal((await ton(uid, w, 3, 'aa03')).status, 'pending');
  assert.equal(await points(uid), 50);
});

test('a wallet verified by someone else, and too many wallets, are not noted', async () => {
  const [uid, w] = [uidOf(), tonWallet()];
  await pool.query("INSERT INTO wallet_links (uid, chain, address) VALUES ('owner', 'TON', $1)", [w.toRawString()]);
  assert.equal(await startSwap(uid, { network: 'ton', wallet: w.toString() }, pool), null);
  for (let i = 0; i < 5; i++) assert.ok(await startSwap(uid, { network: '56', wallet: evmWallet() }, pool));
  assert.equal(await startSwap(uid, { network: '56', wallet: evmWallet() }, pool), null);
  await assert.rejects(startSwap(uid, { network: '999', wallet: evmWallet() }, pool), /not supported/);
  await assert.rejects(startSwap(uid, { network: '56', wallet: 'nope' }, pool), /not valid/);
});

test('rates follow the fees', async () => {
  const f = getSwapFeeConfig();
  assert.deepEqual(await swapRates(pool), { ton: f.tonFeeBps, evm: f.evmFeeBps, cross: 20 });
});
