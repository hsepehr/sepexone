/**
 * BNB Smart Chain (BEP20) tests: EVM wallet verification, deposits by tx hash, withdrawals with their
 * own limits, and the BSC signer. Needs an EMPTY throwaway PostgreSQL database (the schema is dropped).
 * The chain is a fake; nothing here talks to BSC.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { decodeFunctionData, erc20Abi, keccak256, parseTransaction, verifyMessage, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ERC20_TRANSFER_TOPIC, normalizeEvmAddress, type BscClient, type BscReceipt, type BscTx } from '../chain/bscClient.ts';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import {
  bscSignerTick,
  claimBscDeposit,
  claimUnmatchedBscDeposits,
  evmVerifyMessage,
  setBscDepositAddress,
  setBscPaused,
  toLedger,
  toOnchain,
} from './bsc.ts';
import { mnemonicNew } from '@ton/crypto';
import { loadHotWallet, signerTick } from './signer.ts';
import { TonClient } from '../chain/tonClient.ts';
import { adminDecide, promoteDelayed, requestWithdrawal as requestAs, WithdrawalError } from './withdrawals.ts';
import { withPin } from '../security/testPin.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 20 });
const requestWithdrawal = async (i: Parameters<typeof requestAs>[0], p: pg.Pool) => requestAs({ ...i, proof: await withPin(i.uid, p) }, p);
const USDT6 = 1_000_000n; // ledger: USDT has 6 decimals
const E18 = 10n ** 18n;
const USDT_BSC = '0x55d398326f99059ff775485246999027b3197955';
const DEPOSIT = '0x' + 'd'.repeat(40);
const randomEvm = () => ('0x' + crypto.randomBytes(20).toString('hex')) as string;
const randomHash = () => '0x' + crypto.randomBytes(32).toString('hex');
const pad = (a: string) => '0x' + a.slice(2).padStart(64, '0');

async function healthy() {
  const r = await reconcile(pool);
  assert.deepEqual(r.unbalancedAssets, []);
  assert.deepEqual(r.driftedAccounts, []);
}

async function fund(uid: string, asset: string, amount: bigint) {
  await postTransaction(
    {
      idempotencyKey: `fund:${crypto.randomUUID()}`,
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

/* ---------------- fake BSC ---------------- */
const chain = {
  head: 1000n,
  receipts: new Map<string, BscReceipt>(),
  txs: new Map<string, BscTx>(),
  bnb: 0n,
  tokens: new Map<string, bigint>(),
  nonce: 0,
  gasPrice: 1_000_000_000n, // 1 gwei
  sent: [] as string[],
};
const client: BscClient = {
  getBalance: async () => chain.bnb,
  getTokenBalance: async (token) => chain.tokens.get(token) || 0n,
  getTransactionCount: async () => chain.nonce,
  getGasPrice: async () => chain.gasPrice,
  estimateGas: async (tx) => (tx.data ? 50_000n : 21_000n),
  sendRawTransaction: async (raw) => {
    chain.sent.push(raw);
    return keccak256(raw as Hex);
  },
  getTransactionReceipt: async (h) => chain.receipts.get(h) || null,
  getTransaction: async (h) => chain.txs.get(h) || null,
  getBlockNumber: async () => chain.head,
  tokenMeta: async () => ({ decimals: 18, symbol: 'USDT' }),
  verifyMessage: (address, message, signature) => verifyMessage({ address: address as Hex, message, signature: signature as Hex }),
};

function nativeDeposit(from: string, value: bigint, to = DEPOSIT, block = 900n) {
  const h = randomHash();
  chain.txs.set(h, { from, to, value, blockNumber: block });
  chain.receipts.set(h, { status: 'success', blockNumber: block, from, to, logs: [] });
  return h;
}
function tokenDeposit(from: string, amount: bigint, token = USDT_BSC, to = DEPOSIT, block = 900n) {
  const h = randomHash();
  chain.txs.set(h, { from, to: token, value: 0n, blockNumber: block });
  chain.receipts.set(h, {
    status: 'success',
    blockNumber: block,
    from,
    to: token,
    logs: [{ address: token, topics: [ERC20_TRANSFER_TOPIC, pad(from), pad(to)], data: '0x' + amount.toString(16).padStart(64, '0'), logIndex: 3 }],
  });
  return h;
}

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
  const s = (await pool.query(`SELECT bsc_paused, bsc_deposit_address FROM hot_wallet_settings`)).rows[0];
  assert.deepEqual(s, { bsc_paused: true, bsc_deposit_address: null }, 'BSC starts paused and without a deposit address');
  // the account rules of migrations 022 and 026 have their own tests
  await pool.query(`UPDATE hot_wallet_settings SET first_needs_admin = false, kyc_above_usd = NULL, second_factor_above_usd = NULL`);
  await setBscDepositAddress(pool, DEPOSIT.toUpperCase().replace('0X', '0x'), 'admin');
  // USDT: the same ledger asset as on TON, 18 decimals on BSC. BNB: a new BSC-only asset.
  await pool.query(`UPDATE assets SET daily_withdrawal_cap = $1 WHERE code = 'USDT'`, [String(1000n * USDT6)]);
  await pool.query(`INSERT INTO assets (code, name, chain, decimals, contract_address, daily_withdrawal_cap, updated_by)
                    VALUES ('BNB', 'BNB', 'BSC', 18, NULL, $1, 'test')`, [String(10n * E18)]);
  await pool.query(
    `INSERT INTO asset_networks (asset, network, contract_address, onchain_decimals, deposits_enabled, withdrawals_enabled,
                                 min_deposit, min_withdrawal, withdrawal_fee, auto_approve_max, hot_daily_cap)
     VALUES ('USDT', 'BSC', $1, 18, true, true, $2, $3, $4, $5, $6),
            ('BNB', 'BSC', NULL, 18, true, true, 0, 0, $7, $8, $9)`,
    [USDT_BSC, String(1n * USDT6), String(5n * USDT6), String(USDT6 / 10n), String(20n * USDT6), String(50n * USDT6),
     String(E18 / 2000n), String(E18), String(2n * E18)],
  );
});
after(async () => {
  await pool.end();
});

describe('BSC helpers', () => {
  test('addresses: lowercase stored, bad checksum and junk rejected', () => {
    assert.equal(normalizeEvmAddress('0x55D398326F99059FF775485246999027B3197955'), USDT_BSC);
    assert.equal(normalizeEvmAddress('0x55d398326f99059fF775485246999027B3197955'), USDT_BSC); // valid EIP-55
    assert.equal(normalizeEvmAddress('0x55d398326f99059FF775485246999027B3197955'), null); // broken checksum
    assert.equal(normalizeEvmAddress('0x123'), null);
    assert.equal(normalizeEvmAddress('UQAbc'), null);
  });
  test('ledger <-> on-chain decimals', () => {
    const usdt = { decimals: 6, onchain_decimals: 18 };
    assert.equal(toOnchain(1_500_000n, usdt), 1_500_000_000_000_000_000n);
    assert.equal(toLedger(1_500_000_999_999_999_999n, usdt), 1_500_000n, 'dust below ledger precision is dropped');
    const few = { decimals: 9, onchain_decimals: 6 };
    assert.equal(toOnchain(2_000_000_000n, few), 2_000_000n);
    assert.throws(() => toOnchain(1n, few), WithdrawalError);
  });
});

describe('EVM wallet verification', () => {
  test('a personal_sign signature over the code proves the wallet; another wallet or text does not', async () => {
    const acct = privateKeyToAccount(generatePrivateKey());
    const addr = acct.address.toLowerCase();
    const msg = evmVerifyMessage(addr, 'ab'.repeat(40));
    const sig = await acct.signMessage({ message: msg });
    assert.equal(await client.verifyMessage(addr, msg, sig), true);
    assert.equal(await client.verifyMessage(randomEvm(), msg, sig), false);
    assert.equal(await client.verifyMessage(addr, evmVerifyMessage(addr, 'cd'.repeat(40)), sig), false);
  });
});

describe('BSC deposits (claimed by tx hash)', () => {
  test('USDT BEP20 from a verified wallet: waits for confirmations, then credited once to the sender owner', async () => {
    const wallet = randomEvm();
    await pool.query(`INSERT INTO wallet_links (uid, chain, address, verified_at) VALUES ('ann', 'BSC', $1, now() - interval '2 days')`, [wallet]);
    const h = tokenDeposit(wallet, 12n * E18 + 345n, USDT_BSC, DEPOSIT, 995n);
    assert.equal((await claimBscDeposit(pool, client, 'ann', h)).status, 'pending');
    chain.head = 1100n;
    const r = await claimBscDeposit(pool, client, 'someone-else', h.toUpperCase().replace('0X', '0x'));
    assert.deepEqual(r.deposits, [{ asset: 'USDT', amount: String(12n * USDT6), status: 'credited', owner: 'other' }]);
    assert.equal(await getBalance(userAccount('ann', 'USDT'), pool), 12n * USDT6, 'credited to the SENDER owner, not the caller');
    await claimBscDeposit(pool, client, 'ann', h);
    assert.equal(await getBalance(userAccount('ann', 'USDT'), pool), 12n * USDT6, 'never twice');
    await healthy();
  });

  test('native BNB; unverified sender waits and is credited when its owner verifies', async () => {
    const wallet = randomEvm();
    const h = nativeDeposit(wallet, E18 / 10n);
    const r = await claimBscDeposit(pool, client, 'bob', h);
    assert.equal(r.deposits[0].status, 'unmatched');
    assert.equal(await getBalance(userAccount('bob', 'BNB'), pool), 0n);
    await pool.query(`INSERT INTO wallet_links (uid, chain, address, verified_at) VALUES ('bob', 'BSC', $1, now() - interval '2 days')`, [wallet]);
    assert.equal(await claimUnmatchedBscDeposits(pool, 'bob', wallet), 1);
    assert.equal(await getBalance(userAccount('bob', 'BNB'), pool), E18 / 10n);
    assert.equal(await claimUnmatchedBscDeposits(pool, 'bob', wallet), 0);
    await healthy();
  });

  test('not to our address, unlisted token, failed tx and below-minimum are not credited', async () => {
    const wallet = randomEvm();
    await pool.query(`INSERT INTO wallet_links (uid, chain, address, verified_at) VALUES ('cat', 'BSC', $1, now() - interval '2 days')`, [wallet]);
    await assert.rejects(claimBscDeposit(pool, client, 'cat', nativeDeposit(wallet, E18, randomEvm())), /not a deposit/);
    await assert.rejects(claimBscDeposit(pool, client, 'cat', tokenDeposit(wallet, E18, randomEvm())), /not a deposit/);
    const failed = nativeDeposit(wallet, E18);
    chain.receipts.get(failed)!.status = 'reverted';
    await assert.rejects(claimBscDeposit(pool, client, 'cat', failed), /failed/);
    const small = await claimBscDeposit(pool, client, 'cat', tokenDeposit(wallet, E18 / 2n));
    assert.equal(small.deposits[0].status, 'below_minimum');
    await assert.rejects(claimBscDeposit(pool, client, 'cat', 'nope'), /Invalid transaction hash/);
    assert.equal(await getBalance(userAccount('cat', 'USDT'), pool), 0n);
  });
});

describe('BSC withdrawals', () => {
  test('verified BSC wallet within BSC limits: approved; unverified: 24h delay; bad address refused', async () => {
    await fund('dan', 'USDT', 100n * USDT6);
    const wallet = randomEvm();
    await pool.query(`INSERT INTO wallet_links (uid, chain, address, verified_at) VALUES ('dan', 'BSC', $1, now() - interval '2 days')`, [wallet]);
    const w = await requestWithdrawal({ uid: 'dan', asset: 'USDT', amount: '10', toAddress: wallet, network: 'BSC' }, pool);
    assert.equal(w.status, 'approved');
    assert.equal(w.network, 'BSC');
    assert.equal(BigInt(w.fee), USDT6 / 10n, 'BSC fee, not the TON fee');
    const later = await requestWithdrawal({ uid: 'dan', asset: 'USDT', amount: '6', toAddress: randomEvm(), network: 'BSC' }, pool);
    assert.equal(later.status, 'pending_delay');
    const big = await requestWithdrawal({ uid: 'dan', asset: 'USDT', amount: '25', toAddress: wallet, network: 'BSC' }, pool);
    assert.equal(big.status, 'review', 'above the BSC auto limit');
    await assert.rejects(requestWithdrawal({ uid: 'dan', asset: 'USDT', amount: '6', toAddress: 'UQ-not-evm', network: 'BSC' }, pool), /Invalid BSC/);
    await assert.rejects(requestWithdrawal({ uid: 'dan', asset: 'USDT', amount: '6', toAddress: DEPOSIT, network: 'BSC' }, pool), /exchange address/);
    await assert.rejects(requestWithdrawal({ uid: 'dan', asset: 'USDT', amount: '1', toAddress: wallet, network: 'BSC' }, pool), /minimum/);
    await assert.rejects(requestWithdrawal({ uid: 'dan', asset: 'PAISA', amount: '1', toAddress: wallet, network: 'BSC' }, pool), /not enabled/);
    for (const x of [later, big]) await adminDecide(x.public_id, 'reject', 'test', 'cleanup', pool);
    await healthy();
  });

  test('the hot-wallet daily cap is per network; the per-user daily cap is shared', async () => {
    await pool.query(`UPDATE asset_networks SET hot_daily_cap = $1 WHERE asset = 'USDT'`, [String(15n * USDT6)]);
    await fund('eve', 'USDT', 2000n * USDT6);
    const wallet = randomEvm();
    await pool.query(`INSERT INTO wallet_links (uid, chain, address, verified_at) VALUES ('eve', 'BSC', $1, now() - interval '2 days')`, [wallet]);
    // dan's 9.9 net today already counts on BSC; 15 cap leaves 5.1.
    const a = await requestWithdrawal({ uid: 'eve', asset: 'USDT', amount: '5', toAddress: wallet, network: 'BSC' }, pool);
    assert.equal(a.status, 'approved');
    const b = await requestWithdrawal({ uid: 'eve', asset: 'USDT', amount: '5', toAddress: wallet, network: 'BSC' }, pool);
    assert.equal(b.status, 'review');
    // TON usage is not touched by BSC payouts (TON USDT keeps its own cap).
    const tonUsed = await pool.query(`SELECT count(*)::int AS n FROM withdrawals WHERE network = 'TON'`);
    assert.equal(tonUsed.rows[0].n, 0);
    await assert.rejects(
      requestWithdrawal({ uid: 'eve', asset: 'USDT', amount: '995', toAddress: wallet, network: 'BSC' }, pool),
      /Daily withdrawal limit/,
    );
    for (const x of [a, b]) await adminDecide(x.public_id, 'reject', 'test', 'cleanup', pool);
    await pool.query(`UPDATE asset_networks SET hot_daily_cap = $1 WHERE asset = 'USDT'`, [String(500n * USDT6)]);
  });

  test('after the delay, promotion uses the BSC limits', async () => {
    await fund('fay', 'USDT', 100n * USDT6);
    const w = await requestWithdrawal({ uid: 'fay', asset: 'USDT', amount: '8', toAddress: randomEvm(), network: 'BSC' }, pool);
    await pool.query(`UPDATE withdrawals SET available_at = now() - interval '1 minute' WHERE id = $1`, [w.id]);
    await promoteDelayed(pool);
    assert.equal((await pool.query(`SELECT status FROM withdrawals WHERE id = $1`, [w.id])).rows[0].status, 'approved');
    await adminDecide(w.public_id, 'reject', 'test', 'cleanup', pool);
  });

  test('network cannot change after the request', async () => {
    const r = (await pool.query(`SELECT id FROM withdrawals WHERE network = 'BSC' LIMIT 1`)).rows[0];
    await assert.rejects(pool.query(`UPDATE withdrawals SET network = 'TON' WHERE id = $1`, [r.id]), /immutable/);
  });
});

describe('BSC signer', () => {
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);
  const hot = account.address.toLowerCase();
  const deps = () => ({ pool, client, account, log: () => {}, now: () => nowSec });
  let nowSec = 1_800_000_000;

  before(async () => {
    const left = await pool.query(`SELECT public_id FROM withdrawals WHERE status IN ('approved', 'review', 'pending_delay')`);
    for (const r of left.rows) await adminDecide(r.public_id, 'reject', 'test', 'cleanup', pool);
    chain.bnb = E18;
    chain.tokens.set(USDT_BSC, 1000n * E18);
    chain.nonce = 4;
  });

  test('paused by default; then pays USDT with a signed BEP20 transfer, stored before broadcast, settled on receipt', async () => {
    await fund('gus', 'USDT', 100n * USDT6);
    const dest = randomEvm();
    await pool.query(`INSERT INTO wallet_links (uid, chain, address, verified_at) VALUES ('gus', 'BSC', $1, now() - interval '2 days')`, [dest]);
    const w = await requestWithdrawal({ uid: 'gus', asset: 'USDT', amount: '10', toAddress: dest, network: 'BSC' }, pool);
    const w2 = await requestWithdrawal({ uid: 'gus', asset: 'USDT', amount: '6', toAddress: dest, network: 'BSC' }, pool);
    assert.equal(await bscSignerTick(deps()), 'paused');
    await setBscPaused(pool, false, 'admin');

    assert.equal(await bscSignerTick(deps()), 'signed');
    const row = (await pool.query(`SELECT * FROM withdrawals WHERE id = $1`, [w.id])).rows[0];
    assert.equal(row.status, 'signing');
    assert.equal(Number(row.seqno), 4);
    assert.equal(chain.sent.at(-1), row.signed_boc);
    assert.equal(keccak256(row.signed_boc), row.ext_msg_hash);
    const tx = parseTransaction(row.signed_boc as Hex);
    assert.equal(tx.chainId, 56);
    assert.equal(tx.to?.toLowerCase(), USDT_BSC);
    assert.equal(tx.value ?? 0n, 0n);
    assert.equal(tx.gasPrice, 1_200_000_000n, 'gas price +20%');
    const call = decodeFunctionData({ abi: erc20Abi, data: tx.data! });
    assert.equal(call.functionName, 'transfer');
    assert.equal(String(call.args[0]).toLowerCase(), dest);
    assert.equal(call.args[1], (10n * USDT6 - USDT6 / 10n) * 10n ** 12n, 'net amount in 18 decimals');

    // In flight: the second waits and the same tx is re-broadcast; the TON signer does not see BSC rows.
    assert.equal(await bscSignerTick(deps()), 'waiting');
    assert.equal(chain.sent.at(-1), row.signed_boc);
    assert.equal((await pool.query(`SELECT status FROM withdrawals WHERE id = $1`, [w2.id])).rows[0].status, 'approved');
    const tonHot = await loadHotWallet((await mnemonicNew()).join(' '));
    const tonClient = new TonClient({ fetchJson: async () => ({ ok: true, result: '0' }) });
    assert.equal(await signerTick({ pool, client: tonClient, hot: tonHot, log: () => {} }), 'paused');

    chain.receipts.set(row.ext_msg_hash, { status: 'success', blockNumber: 1200n, from: hot, to: USDT_BSC, logs: [] });
    chain.nonce = 5;
    assert.equal(await bscSignerTick(deps()), 'completed');
    assert.equal(await getBalance(userAccount('gus', 'USDT', 'locked', 'withdrawal'), pool), 6n * USDT6);
    const done = (await pool.query(`SELECT status, tx_hash FROM withdrawals WHERE id = $1`, [w.id])).rows[0];
    assert.deepEqual(done, { status: 'completed', tx_hash: row.ext_msg_hash });
    await healthy();

    assert.equal(await bscSignerTick(deps()), 'signed'); // w2 now, nonce 5
    const r2 = (await pool.query(`SELECT * FROM withdrawals WHERE id = $1`, [w2.id])).rows[0];
    assert.equal(Number(r2.seqno), 5);
    chain.receipts.set(r2.ext_msg_hash, { status: 'reverted', blockNumber: 1201n, from: hot, to: USDT_BSC, logs: [] });
    chain.nonce = 6;
    assert.equal(await bscSignerTick(deps()), 'failed');
    assert.equal(await getBalance(userAccount('gus', 'USDT', 'locked', 'withdrawal'), pool), 6n * USDT6, 'failed: funds stay locked');
  });

  test('nonce used but our tx missing: waits for the RPC, then fails safely without re-sending', async () => {
    await fund('hal', 'BNB', E18);
    const dest = randomEvm();
    await pool.query(`INSERT INTO wallet_links (uid, chain, address, verified_at) VALUES ('hal', 'BSC', $1, now() - interval '2 days')`, [dest]);
    const w = await requestWithdrawal({ uid: 'hal', asset: 'BNB', amount: '0.1', toAddress: dest, network: 'BSC' }, pool);
    assert.equal(await bscSignerTick(deps()), 'signed');
    const row = (await pool.query(`SELECT * FROM withdrawals WHERE id = $1`, [w.id])).rows[0];
    const tx = parseTransaction(row.signed_boc as Hex);
    assert.equal(tx.to?.toLowerCase(), dest);
    assert.equal(tx.value, E18 / 10n - E18 / 2000n);
    assert.equal(tx.gas, 21_000n);
    chain.nonce = 7;
    const sent = chain.sent.length;
    assert.equal(await bscSignerTick(deps()), 'waiting_index');
    nowSec += 601;
    assert.equal(await bscSignerTick(deps()), 'failed');
    assert.equal(chain.sent.length, sent, 'never re-sent once the nonce is used');
  });

  test('not enough BNB for gas: waits (not failed) and alerts once; paid after a refill', async () => {
    await fund('ivy', 'USDT', 100n * USDT6);
    const dest = randomEvm();
    await pool.query(`INSERT INTO wallet_links (uid, chain, address, verified_at) VALUES ('ivy', 'BSC', $1, now() - interval '2 days')`, [dest]);
    const w = await requestWithdrawal({ uid: 'ivy', asset: 'USDT', amount: '10', toAddress: dest, network: 'BSC' }, pool);
    chain.bnb = 1000n;
    const alerts: string[] = [];
    const notify = async (t: string) => void alerts.push(t);
    assert.equal(await bscSignerTick({ ...deps(), notify }), 'insufficient_funds');
    assert.equal(await bscSignerTick({ ...deps(), notify }), 'insufficient_funds');
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /BNB/);
    assert.equal((await pool.query(`SELECT status FROM withdrawals WHERE id = $1`, [w.id])).rows[0].status, 'approved');
    chain.bnb = E18;
    assert.equal(await bscSignerTick(deps()), 'signed');
  });
});
