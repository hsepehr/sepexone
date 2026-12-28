/**
 * Phase 2 tests: ton_proof, deposit detection/crediting, withdrawals and the signer.
 * Needs an EMPTY throwaway PostgreSQL database (the schema is dropped):
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:payments
 * The chain is simulated; nothing here talks to TON.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { Address, beginCell, Cell, internal, loadMessage, storeStateInit } from '@ton/core';
import { mnemonicNew, mnemonicToPrivateKey, sign } from '@ton/crypto';
import { WalletContractV4, WalletContractV5R1 } from '@ton/ton';
import pg from 'pg';
import { TonClient, type V3Transaction } from '../chain/tonClient.ts';
import { createProofPayload, verifyTonProof, type TonProofInput } from '../chain/tonProof.ts';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import {
  isNativeTon,
  nativeAssetCode,
  claimUnmatchedDeposits,
  detectJettonDeposit,
  detectTonDeposit,
  loadAssets,
  recordDeposit,
  scanDeposits,
} from './deposits.ts';
import { checkLowBalances, readHeartbeat, setPaused, writeHeartbeat } from './hotWallet.ts';
import { loadHotWallet, signerTick, type HotWallet } from './signer.ts';
import { buildInternalTransfer, buildJettonTransfer, buildTextComment, parseInternalTransfer, parseTextComment } from './tonPayloads.ts';
import { isSignerUrl } from './signerWake.ts';
import {
  adminDecide,
  cancelWithdrawal,
  completeWithdrawal,
  parseAmount,
  moveWalletLinks,
  promoteDelayed,
  requestWithdrawal as requestAs,
  WithdrawalError,
} from './withdrawals.ts';
import { withPin } from '../security/testPin.ts';
import { alertReviews, isTrusted, loadRules, saveRules, setWithdrawalUsd } from './withdrawalRules.ts';
import { alertUser } from '../auth/securityAlerts.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 20 });
const requestWithdrawal = async (i: Parameters<typeof requestAs>[0], p: pg.Pool) => requestAs({ ...i, proof: await withPin(i.uid, p) }, p);
const TON = 1_000_000_000n;
const USDT_MASTER = Address.parse('EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs');
const SECRET = 'x'.repeat(40);
const randomAddress = () => new Address(0, crypto.randomBytes(32));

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

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
  await pool.query(`UPDATE assets SET deposits_enabled = true, withdrawals_enabled = true WHERE code IN ('GRAM', 'USDT')`);
  // Migration 005 ships small hot-wallet limits; check them, then use generous ones for the older tests.
  const t = (await pool.query(`SELECT auto_approve_max::text, hot_daily_cap::text FROM assets WHERE code = 'GRAM'`)).rows[0];
  assert.deepEqual(t, { auto_approve_max: String(5n * TON), hot_daily_cap: String(30n * TON) });
  assert.equal((await pool.query(`SELECT paused FROM hot_wallet_settings`)).rows[0].paused, true, 'hot wallet starts paused');
  await pool.query(`UPDATE assets SET auto_approve_max = $1, hot_daily_cap = $2 WHERE code = 'GRAM'`, [String(100n * TON), String(100_000n * TON)]);
  await pool.query(`UPDATE hot_wallet_settings SET paused = false`);
  // the account rules of migrations 022 and 026 have their own tests
  await pool.query(`UPDATE hot_wallet_settings SET first_needs_admin = false, kyc_above_usd = NULL, second_factor_above_usd = NULL`);
});
after(async () => {
  await pool.end();
});

/* ------------------------------------------------------------------ */
describe('message payloads', () => {
  test('text comment round-trip and non-comment bodies', () => {
    const b64 = buildTextComment('SXABCDEFGHIJ').toBoc().toString('base64');
    assert.equal(parseTextComment(b64), 'SXABCDEFGHIJ');
    assert.equal(parseTextComment(beginCell().storeUint(0x7362d09c, 32).endCell().toBoc().toString('base64')), null);
    assert.equal(parseTextComment(null), null);
  });

  test('internal_transfer parsing with comment in a ref', () => {
    const from = randomAddress();
    const body = buildInternalTransfer({ queryId: 7n, amount: 123_456n, from, comment: 'SXMEMOMEMO22' });
    const it = parseInternalTransfer(body.toBoc().toString('base64'));
    assert.ok(it);
    assert.equal(it.amount, 123_456n);
    assert.ok(it.from?.equals(from));
    assert.equal(it.comment, 'SXMEMOMEMO22');
  });

  test('a jetton transfer (op 0xf8a7ea5) is not mistaken for a receipt', () => {
    const body = buildJettonTransfer({ queryId: 1n, amount: 5n, destination: randomAddress(), responseAddress: randomAddress() });
    assert.equal(parseInternalTransfer(body.toBoc().toString('base64')), null);
  });

  test('amount parsing is exact and strict', () => {
    assert.equal(parseAmount('12.5', 6), 12_500_000n);
    assert.equal(parseAmount('1', 9), TON);
    assert.throws(() => parseAmount('1.1234567', 6), WithdrawalError);
    assert.throws(() => parseAmount('-1', 6), WithdrawalError);
    assert.throws(() => parseAmount('1e3', 6), WithdrawalError);
  });
});

/* ------------------------------------------------------------------ */
describe('ton_proof wallet verification', () => {
  async function makeProof(opts: { version: 'v4' | 'v5'; uid: string; domain?: string; payloadUid?: string; ts?: number }) {
    const kp = await mnemonicToPrivateKey(await mnemonicNew());
    const wallet =
      opts.version === 'v4'
        ? WalletContractV4.create({ workchain: 0, publicKey: kp.publicKey })
        : WalletContractV5R1.create({ workchain: 0, publicKey: kp.publicKey });
    const domain = opts.domain || 'sepex.one';
    const payload = createProofPayload(SECRET, opts.payloadUid || opts.uid);
    const timestamp = opts.ts || Math.floor(Date.now() / 1000);
    const wc = Buffer.alloc(4);
    wc.writeInt32BE(0);
    const dl = Buffer.alloc(4);
    dl.writeUInt32LE(Buffer.byteLength(domain));
    const tsb = Buffer.alloc(8);
    tsb.writeBigUInt64LE(BigInt(timestamp));
    const msg = Buffer.concat([Buffer.from('ton-proof-item-v2/'), wc, wallet.address.hash, dl, Buffer.from(domain), tsb, Buffer.from(payload)]);
    const full = Buffer.concat([Buffer.from([0xff, 0xff]), Buffer.from('ton-connect'), crypto.createHash('sha256').update(msg).digest()]);
    const signature = sign(crypto.createHash('sha256').update(full).digest(), kp.secretKey);
    const stateInit = beginCell().store(storeStateInit(wallet.init)).endCell().toBoc().toString('base64');
    const input: TonProofInput = {
      address: wallet.address.toRawString(),
      network: '-239',
      proof: { timestamp, domain: { lengthBytes: Buffer.byteLength(domain), value: domain }, payload, signature: signature.toString('base64'), state_init: stateInit },
    };
    return { input, wallet, kp };
  }
  const opts = (uid: string) => ({ secret: SECRET, uid, allowedDomains: ['sepex.one'] });

  test('valid proofs from V4 and V5R1 wallets are accepted', async () => {
    for (const version of ['v4', 'v5'] as const) {
      const { input, wallet } = await makeProof({ version, uid: 'u1' });
      const r = await verifyTonProof(input, opts('u1'));
      assert.ok(r.ok, JSON.stringify(r));
      assert.ok(r.ok && r.address.equals(wallet.address));
    }
  });

  test('payload issued to another account is rejected (no replay across users)', async () => {
    const { input } = await makeProof({ version: 'v4', uid: 'u1', payloadUid: 'attacker' });
    assert.equal((await verifyTonProof(input, opts('u1'))).ok, false);
  });

  test('foreign domain, old timestamp, tampered signature and wrong address are rejected', async () => {
    const a = await makeProof({ version: 'v4', uid: 'u1', domain: 'evil.example' });
    assert.equal((await verifyTonProof(a.input, { ...opts('u1'), allowedDomains: ['sepex.one'] })).ok, false);

    const b = await makeProof({ version: 'v4', uid: 'u1', ts: Math.floor(Date.now() / 1000) - 3600 });
    assert.equal((await verifyTonProof(b.input, opts('u1'))).ok, false);

    const c = await makeProof({ version: 'v5', uid: 'u1' });
    const sig = Buffer.from(c.input.proof.signature, 'base64');
    sig[0] ^= 1;
    assert.equal((await verifyTonProof({ ...c.input, proof: { ...c.input.proof, signature: sig.toString('base64') } }, opts('u1'))).ok, false);

    const d = await makeProof({ version: 'v4', uid: 'u1' });
    assert.equal((await verifyTonProof({ ...d.input, address: randomAddress().toRawString() }, opts('u1'))).ok, false);
  });

  test('expired payload is rejected', async () => {
    const { input } = await makeProof({ version: 'v4', uid: 'u1' });
    const later = Math.floor(Date.now() / 1000) + 3600;
    const r = await verifyTonProof({ ...input, proof: { ...input.proof, timestamp: later } }, { ...opts('u1'), nowSeconds: later });
    assert.equal(r.ok, false);
  });
});

/* ------------------------------------------------------------------ */
function tonTx(opts: { hash?: string; lt: bigint; source?: string | null; value: bigint; body?: Cell | null; ok?: boolean; bounced?: boolean }): V3Transaction {
  return {
    hash: opts.hash || crypto.randomBytes(32).toString('base64'),
    lt: opts.lt.toString(),
    now: Math.floor(Date.now() / 1000),
    account: '0:00',
    in_msg: {
      source: opts.source === undefined ? randomAddress().toRawString() : opts.source,
      value: opts.value.toString(),
      bounced: opts.bounced || false,
      message_content: { body: opts.body ? opts.body.toBoc().toString('base64') : null },
    },
    description: { aborted: opts.ok === false, compute_ph: { success: opts.ok !== false }, action: { success: true } },
  };
}

describe('deposits (plain transfers, no memo)', () => {
  async function link(uid: string, addr: Address) {
    await pool.query(`INSERT INTO wallet_links (uid, chain, address, verified_at) VALUES ($1, 'TON', $2, now() - interval '2 days')`, [uid, addr.toRawString()]);
  }

  test('detection: plain transfers count; bounced, failed, external and op-coded messages do not', () => {
    assert.equal(detectTonDeposit(tonTx({ lt: 1n, value: TON, bounced: true })), null);
    assert.equal(detectTonDeposit(tonTx({ lt: 1n, value: TON, ok: false })), null);
    assert.equal(detectTonDeposit(tonTx({ lt: 1n, value: TON, source: null })), null);
    assert.equal(detectTonDeposit(tonTx({ lt: 1n, value: TON, body: beginCell().storeUint(0x7362d09c, 32).endCell() })), null);
    const sender = randomAddress();
    const d = detectTonDeposit(tonTx({ lt: 5n, value: 2n * TON, source: sender.toString() }));
    assert.equal(d?.amount, 2n * TON);
    assert.equal(d?.from, sender.toRawString(), 'sender is normalised to raw form');
    // A comment, if a user adds one anyway, is simply ignored.
    assert.ok(detectTonDeposit(tonTx({ lt: 6n, value: TON, body: buildTextComment('hello') })));
  });

  test('a deposit from a verified wallet is credited exactly once', async () => {
    const wallet = randomAddress();
    await link('alice', wallet);
    const assets = await loadAssets(pool);
    const d = detectTonDeposit(tonTx({ lt: 10n, value: 3n * TON, source: wallet.toRawString() }))!;
    assert.equal(await recordDeposit(pool, d, assets), 'credited');
    assert.equal(await recordDeposit(pool, d, assets), 'already_recorded');
    assert.equal(await getBalance(userAccount('alice', 'GRAM'), pool), 3n * TON);
    const dust = detectTonDeposit(tonTx({ lt: 12n, value: 1000n, source: wallet.toRawString() }))!;
    assert.equal(await recordDeposit(pool, dust, assets), 'below_minimum');
    const paisa = { ...d, txHash: 'p1', asset: 'PAISA', amount: 1000n * TON };
    assert.equal(await recordDeposit(pool, paisa, assets), 'disabled_asset');
    assert.equal(await getBalance(userAccount('alice', 'GRAM'), pool), 3n * TON);
    await healthy();
  });

  test('a deposit from an unknown wallet waits, then is credited when its owner verifies it', async () => {
    const wallet = randomAddress();
    const assets = await loadAssets(pool);
    const d = detectTonDeposit(tonTx({ lt: 20n, value: 4n * TON, source: wallet.toRawString() }))!;
    assert.equal(await recordDeposit(pool, d, assets), 'unmatched');
    assert.equal(await getBalance(userAccount('late', 'GRAM'), pool), 0n);
    await link('late', wallet);
    assert.equal(await claimUnmatchedDeposits(pool, 'late', wallet.toRawString()), 1);
    assert.equal(await claimUnmatchedDeposits(pool, 'late', wallet.toRawString()), 0, 'never twice');
    assert.equal(await getBalance(userAccount('late', 'GRAM'), pool), 4n * TON);
    // Another user verifying a different wallet can't claim it.
    assert.equal(await claimUnmatchedDeposits(pool, 'mallory', randomAddress().toRawString()), 0);
    await healthy();
  });

  test('scanner reads TON and jetton wallets, credits by sender, and keeps its cursor', async () => {
    const wallet = randomAddress();
    await link('bob', wallet);
    const depositAddr = randomAddress();
    const ourUsdtWallet = randomAddress();
    const tonTxs = [tonTx({ lt: 100n, value: 5n * TON, source: wallet.toRawString() })];
    const usdtBody = buildInternalTransfer({ queryId: 1n, amount: 25_000_000n, from: wallet });
    const jettonTxs = [tonTx({ lt: 200n, value: 1n, body: usdtBody })];
    const fake = new TonClient({
      fetchJson: async (u) => {
        if (u.includes('runGetMethod')) {
          return { exit_code: 0, stack: [{ type: 'slice', value: beginCell().storeAddress(ourUsdtWallet).endCell().toBoc().toString('base64') }] };
        }
        const startLt = BigInt(new URL(u).searchParams.get('start_lt') || '0');
        const acct = new URL(u).searchParams.get('account');
        const list = acct === depositAddr.toRawString() ? tonTxs : acct === ourUsdtWallet.toRawString() ? jettonTxs : [];
        return { transactions: list.filter((t) => BigInt(t.lt) >= startLt) };
      },
    });
    void USDT_MASTER;
    const r1 = await scanDeposits(pool, fake, depositAddr);
    assert.equal(r1.outcomes.credited, 2);
    const r2 = await scanDeposits(pool, fake, depositAddr);
    assert.equal(r2.scanned, 0, 'cursor must skip already processed transactions');
    assert.equal(await getBalance(userAccount('bob', 'GRAM'), pool), 5n * TON);
    assert.equal(await getBalance(userAccount('bob', 'USDT'), pool), 25_000_000n);
    await healthy();
  });

  test('jetton detection requires a genuine internal_transfer body', () => {
    const fakeBody = buildJettonTransfer({ queryId: 1n, amount: 10n ** 12n, destination: randomAddress(), responseAddress: randomAddress() });
    assert.equal(detectJettonDeposit(tonTx({ lt: 1n, value: 1n, body: fakeBody }), 'USDT'), null);
  });

});

/* ------------------------------------------------------------------ */
describe('withdrawals', () => {
  test('to a verified wallet within the auto limit: approved and funds locked', async () => {
    await fund('carol', 'GRAM', 50n * TON);
    const dest = randomAddress();
    await pool.query(`INSERT INTO wallet_links (uid, chain, address, verified_at) VALUES ('carol', 'TON', $1, now() - interval '2 days')`, [dest.toRawString()]);
    const w = await requestWithdrawal({ uid: 'carol', asset: 'GRAM', amount: '10', toAddress: dest.toString() }, pool);
    assert.equal(w.status, 'approved');
    assert.equal(BigInt(w.net_amount), 10n * TON - 50_000_000n);
    assert.equal(await getBalance(userAccount('carol', 'GRAM'), pool), 40n * TON);
    assert.equal(await getBalance(userAccount('carol', 'GRAM', 'locked', 'withdrawal'), pool), 10n * TON);
    await healthy();
  });

  test('to an unverified address: 24h delay, cancellable with full refund', async () => {
    await fund('dan', 'GRAM', 20n * TON);
    const w = await requestWithdrawal({ uid: 'dan', asset: 'GRAM', amount: '5', toAddress: randomAddress().toString() }, pool);
    assert.equal(w.status, 'pending_delay');
    assert.ok(new Date(w.available_at).getTime() > Date.now() + 23 * 3600_000);
    await cancelWithdrawal('dan', w.public_id, pool);
    assert.equal(await getBalance(userAccount('dan', 'GRAM'), pool), 20n * TON);
    await assert.rejects(cancelWithdrawal('dan', w.public_id, pool), WithdrawalError);
    await assert.rejects(cancelWithdrawal('someone_else', w.public_id, pool), WithdrawalError);
    await healthy();
  });

  test('to a newly linked wallet: waits until 24h after linking, then pays automatically', async () => {
    await fund('newbie', 'GRAM', 50n * TON);
    const dest = randomAddress();
    await pool.query(`INSERT INTO wallet_links (uid, chain, address, verified_at) VALUES ('newbie', 'TON', $1, now() - interval '23 hours')`, [dest.toRawString()]);
    const w = await requestWithdrawal({ uid: 'newbie', asset: 'GRAM', amount: '5', toAddress: dest.toString() }, pool);
    assert.equal(w.status, 'pending_delay');
    assert.equal(w.to_verified, true);
    assert.equal(w.auto_approved_at, null);
    const left = new Date(w.available_at).getTime() - Date.now();
    assert.ok(left > 55 * 60_000 && left <= 60 * 60_000, 'one hour is left, not a new 24 hours');
    assert.equal(await promoteDelayed(pool), 0, 'not before its time');
    await pool.query(`UPDATE withdrawals SET available_at = now() - interval '1 minute' WHERE id = $1`, [w.id]);
    assert.equal(await promoteDelayed(pool), 1);
    // once the wallet is 24 hours old, payouts are instant
    await pool.query(`UPDATE wallet_links SET verified_at = now() - interval '24 hours 1 second' WHERE uid = 'newbie'`);
    assert.equal((await requestWithdrawal({ uid: 'newbie', asset: 'GRAM', amount: '5', toAddress: dest.toString() }, pool)).status, 'approved');
    await healthy();
  });

  test('an old wallet moved in from another account counts as newly linked', async () => {
    await fund('victim', 'GRAM', 50n * TON);
    const dest = randomAddress();
    await pool.query(`INSERT INTO wallet_links (uid, chain, address, verified_at) VALUES ('tg_999', 'TON', $1, now() - interval '30 days')`, [dest.toRawString()]);
    assert.deepEqual(await moveWalletLinks('tg_999', 'victim', pool), [{ chain: 'TON', address: dest.toRawString() }]);
    const w = await requestWithdrawal({ uid: 'victim', asset: 'GRAM', amount: '5', toAddress: dest.toString() }, pool);
    assert.equal(w.status, 'pending_delay');
    await cancelWithdrawal('victim', w.public_id, pool);
    await healthy();
  });

  test('delay expiry promotes to approved, or to review above the auto limit', async () => {
    await fund('erin', 'GRAM', 500n * TON);
    const small = await requestWithdrawal({ uid: 'erin', asset: 'GRAM', amount: '5', toAddress: randomAddress().toString() }, pool);
    const big = await requestWithdrawal({ uid: 'erin', asset: 'GRAM', amount: '200', toAddress: randomAddress().toString() }, pool);
    await pool.query(`UPDATE withdrawals SET available_at = now() - interval '1 minute' WHERE public_id IN ($1, $2)`, [small.public_id, big.public_id]);
    assert.equal(await promoteDelayed(pool), 2);
    const st = await pool.query(`SELECT public_id, status FROM withdrawals WHERE public_id IN ($1, $2)`, [small.public_id, big.public_id]);
    const map = Object.fromEntries(st.rows.map((r) => [r.public_id, r.status]));
    assert.equal(map[small.public_id], 'approved');
    assert.equal(map[big.public_id], 'review');
    await adminDecide(big.public_id, 'reject', 'admin1', 'test', pool);
    assert.equal(await getBalance(userAccount('erin', 'GRAM'), pool), 500n * TON - 5n * TON);
    await healthy();
  });

  test('limits: insufficient balance, minimum, daily cap, blocked and exchange addresses', async () => {
    await fund('frank', 'GRAM', 2000n * TON);
    const to = randomAddress().toString();
    await assert.rejects(requestWithdrawal({ uid: 'frank', asset: 'GRAM', amount: '0.1', toAddress: to }, pool), /minimum/);
    await assert.rejects(requestWithdrawal({ uid: 'frank', asset: 'GRAM', amount: '5000', toAddress: to }, pool), /Daily|Insufficient/);
    await requestWithdrawal({ uid: 'frank', asset: 'GRAM', amount: '900', toAddress: to }, pool);
    await assert.rejects(requestWithdrawal({ uid: 'frank', asset: 'GRAM', amount: '200', toAddress: to }, pool), /Daily/);
    const bad = randomAddress();
    await pool.query(`INSERT INTO blocked_addresses (address, reason) VALUES ($1, 'test')`, [bad.toRawString()]);
    await assert.rejects(requestWithdrawal({ uid: 'frank', asset: 'GRAM', amount: '1', toAddress: bad.toString() }, pool), /not allowed/);
    await assert.rejects(requestWithdrawal({ uid: 'frank', asset: 'PAISA', amount: '1000', toAddress: to }, pool), /not enabled/);
    await fund('gina', 'GRAM', 1n * TON);
    await assert.rejects(requestWithdrawal({ uid: 'gina', asset: 'GRAM', amount: '2', toAddress: to }, pool), /Insufficient/);
    await healthy();
  });

  test('20 parallel requests cannot spend more than the balance', async () => {
    await fund('hank', 'GRAM', 10n * TON);
    const to = randomAddress().toString();
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => requestWithdrawal({ uid: 'hank', asset: 'GRAM', amount: '1', toAddress: to }, pool)),
    );
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 10);
    assert.equal(await getBalance(userAccount('hank', 'GRAM'), pool), 0n);
    await healthy();
  });

  test('database refuses to change amount/destination or jump states', async () => {
    const r = await pool.query(`SELECT public_id FROM withdrawals WHERE uid = 'hank' LIMIT 1`);
    await assert.rejects(pool.query(`UPDATE withdrawals SET net_amount = 1 WHERE public_id = $1`, [r.rows[0].public_id]), /immutable/);
    await assert.rejects(pool.query(`UPDATE withdrawals SET to_address = '0:00' WHERE public_id = $1`, [r.rows[0].public_id]), /immutable/);
    await assert.rejects(pool.query(`UPDATE withdrawals SET status = 'completed' WHERE public_id = $1`, [r.rows[0].public_id]), /not allowed/);
    await assert.rejects(pool.query(`DELETE FROM withdrawals WHERE public_id = $1`, [r.rows[0].public_id]), /not allowed/);
  });
});

/* ------------------------------------------------------------------ */
const chain = {
  seqno: 7,
  sent: [] as string[],
  txByHash: new Map<string, V3Transaction>(),
  tonBalance: 1000n * TON,
  jettonBalance: 0n,
  state: 'active',
};

async function linked(uid: string) {
  const dest = randomAddress();
  await pool.query(`INSERT INTO wallet_links (uid, chain, address, verified_at) VALUES ($1, 'TON', $2, now() - interval '2 days')`, [uid, dest.toRawString()]);
  return dest.toString();
}

describe('hot wallet limits', () => {
  before(async () => {
    // auto-approve up to 5 TON each, at most 8 TON net per 24h for ALL users together
    await pool.query(`UPDATE assets SET auto_approve_max = $1, hot_daily_cap = $2 WHERE code = 'GRAM'`, [String(5n * TON), String(8n * TON)]);
    // Earlier suites' payouts must not count toward today's shared cap.
    await pool.query(`UPDATE withdrawals SET auto_approved_at = now() - interval '25 hours' WHERE auto_approved_at IS NOT NULL`);
  });
  after(async () => {
    const left = await pool.query(`SELECT public_id FROM withdrawals WHERE status IN ('approved', 'review', 'pending_delay')`);
    for (const r of left.rows) await adminDecide(r.public_id, 'reject', 'test', 'cleanup', pool);
    await pool.query(`UPDATE assets SET auto_approve_max = $1, hot_daily_cap = $2 WHERE code = 'GRAM'`, [String(100n * TON), String(100_000n * TON)]);
  });

  test('above the per-withdrawal limit: waits for an admin', async () => {
    await fund('hw1', 'GRAM', 50n * TON);
    const w = await requestWithdrawal({ uid: 'hw1', asset: 'GRAM', amount: '6', toAddress: await linked('hw1') }, pool);
    assert.equal(w.status, 'review');
    assert.equal(w.auto_approved_at, null);
  });

  test('daily cap is shared by all users; admin-approved payouts do not use it', async () => {
    await fund('hw2', 'GRAM', 50n * TON);
    await fund('hw3', 'GRAM', 50n * TON);
    await fund('hw4', 'GRAM', 50n * TON);
    const a = await requestWithdrawal({ uid: 'hw2', asset: 'GRAM', amount: '5', toAddress: await linked('hw2') }, pool); // net 4.95
    assert.equal(a.status, 'approved');
    assert.ok(a.auto_approved_at);
    const b = await requestWithdrawal({ uid: 'hw3', asset: 'GRAM', amount: '4', toAddress: await linked('hw3') }, pool); // +3.95 > 8
    assert.equal(b.status, 'review');
    const c = await requestWithdrawal({ uid: 'hw4', asset: 'GRAM', amount: '3', toAddress: await linked('hw4') }, pool); // +2.95 = 7.9
    assert.equal(c.status, 'approved');
    await adminDecide(b.public_id, 'approve', 'admin1', 'ok', pool);
    // A cancelled/rejected auto payout frees its share again.
    await adminDecide(c.public_id, 'reject', 'admin1', 'test', pool);
    const d = await requestWithdrawal({ uid: 'hw4', asset: 'GRAM', amount: '3', toAddress: await linked('hw4') }, pool);
    assert.equal(d.status, 'approved');
    await healthy();
  });

  test('parallel requests from many users cannot overshoot the daily cap', async () => {
    await pool.query(`UPDATE withdrawals SET auto_approved_at = now() - interval '25 hours' WHERE auto_approved_at IS NOT NULL`);
    const users = Array.from({ length: 10 }, (_, i) => `hwp${i}`);
    const dests: string[] = [];
    for (const u of users) {
      await fund(u, 'GRAM', 10n * TON);
      dests.push(await linked(u));
    }
    const out = await Promise.all(users.map((u, i) => requestWithdrawal({ uid: u, asset: 'GRAM', amount: '2', toAddress: dests[i] }, pool)));
    // net 1.95 each: 4 fit in 8 TON (7.8), the rest need an admin
    assert.equal(out.filter((w) => w.status === 'approved').length, 4);
    assert.equal(out.filter((w) => w.status === 'review').length, 6);
  });

  test('after the security delay, promotion also respects the shared cap', async () => {
    await pool.query(`UPDATE withdrawals SET auto_approved_at = now() - interval '25 hours' WHERE auto_approved_at IS NOT NULL`);
    await fund('hw5', 'GRAM', 50n * TON);
    const ws = [];
    for (let i = 0; i < 3; i++) ws.push(await requestWithdrawal({ uid: 'hw5', asset: 'GRAM', amount: '4', toAddress: randomAddress().toString() }, pool));
    assert.ok(ws.every((w) => w.status === 'pending_delay'));
    await pool.query(`UPDATE withdrawals SET available_at = now() - interval '1 minute' WHERE uid = 'hw5'`);
    assert.equal(await promoteDelayed(pool), 3);
    const st = await pool.query(`SELECT status FROM withdrawals WHERE uid = 'hw5' ORDER BY id`);
    assert.deepEqual(st.rows.map((r) => r.status), ['approved', 'approved', 'review']); // 3.95 + 3.95 = 7.9, third would be 11.85
  });
});

/* ------------------------------------------------------------------ */
describe('signer', () => {
  let hot: HotWallet;
  const client = new TonClient({
    fetchJson: async (u, init) => {
      if (u.includes('getAddressBalance')) return { ok: true, result: chain.tonBalance.toString() };
      if (u.includes('getAddressInformation')) return { ok: true, result: { state: chain.state } };
      if (u.includes('sendBoc')) {
        chain.sent.push(JSON.parse(String(init?.body)).boc);
        return { ok: true };
      }
      if (u.includes('runGetMethod')) {
        const body = JSON.parse(String(init?.body));
        if (body.method === 'seqno') return { exit_code: 0, stack: [{ type: 'num', value: `0x${chain.seqno.toString(16)}` }] };
        if (body.method === 'get_wallet_data') return { exit_code: 0, stack: [{ type: 'num', value: `0x${chain.jettonBalance.toString(16)}` }] };
        return { exit_code: 0, stack: [{ type: 'slice', value: beginCell().storeAddress(randomAddress()).endCell().toBoc().toString('base64') }] };
      }
      if (u.includes('transactionsByMessage')) {
        const h = new URL(u).searchParams.get('msg_hash') || '';
        const tx = chain.txByHash.get(h);
        return { transactions: tx ? [tx] : [] };
      }
      return {};
    },
  });

  before(async () => {
    hot = await loadHotWallet((await mnemonicNew()).join(' '));
    // Clear earlier approved rows so the signer only sees this suite's withdrawals.
    const left = await pool.query(`SELECT public_id FROM withdrawals WHERE status IN ('approved', 'review', 'pending_delay')`);
    for (const r of left.rows) await adminDecide(r.public_id, 'reject', 'test', 'cleanup', pool);
  });

  test('signs one payout, persists it before broadcast, and settles the ledger on confirmation', async () => {
    await fund('ivy', 'GRAM', 30n * TON);
    const dest = randomAddress();
    await pool.query(`INSERT INTO wallet_links (uid, chain, address, verified_at) VALUES ('ivy', 'TON', $1, now() - interval '2 days')`, [dest.toRawString()]);
    const w1 = await requestWithdrawal({ uid: 'ivy', asset: 'GRAM', amount: '10', toAddress: dest.toString() }, pool);
    const w2 = await requestWithdrawal({ uid: 'ivy', asset: 'GRAM', amount: '5', toAddress: dest.toString() }, pool);

    assert.equal(await signerTick({ pool, client, hot, log: () => {} }), 'signed');
    const row = (await pool.query(`SELECT * FROM withdrawals WHERE public_id = $1`, [w1.public_id])).rows[0];
    assert.equal(row.status, 'signing');
    assert.equal(Number(row.seqno), 7);
    assert.equal(chain.sent.at(-1), row.signed_boc);

    // The signed message really pays the destination the net amount.
    const ext = loadMessage(Cell.fromBase64(row.signed_boc).beginParse());
    assert.ok(ext.info.dest && (ext.info.dest as Address).equals(hot.address));
    // No comment anywhere in the signed payout: the only text would be our old "withdrawal" note.
    assert.ok(!Buffer.from(row.signed_boc, 'base64').toString('latin1').includes('withdrawal'), 'payout must be comment-free');

    // While in flight, the second payout must wait.
    assert.equal(await signerTick({ pool, client, hot, log: () => {} }), 'waiting');
    assert.equal((await pool.query(`SELECT status FROM withdrawals WHERE public_id = $1`, [w2.public_id])).rows[0].status, 'approved');

    chain.seqno = 8;
    chain.txByHash.set(row.ext_msg_hash, {
      hash: 'onchain-tx-1',
      lt: '1',
      now: 0,
      account: hot.address.toRawString(),
      out_msgs: [{ destination: dest.toRawString(), value: (10n * TON - 50_000_000n).toString() }],
      description: { aborted: false, compute_ph: { success: true }, action: { success: true } },
    });
    assert.equal(await signerTick({ pool, client, hot, log: () => {} }), 'completed');
    assert.equal(await getBalance(userAccount('ivy', 'GRAM', 'locked', 'withdrawal'), pool), 5n * TON);
    assert.equal(await getBalance(SYSTEM.fees('GRAM'), pool) >= 50_000_000n, true);
    await healthy();

    assert.equal(await signerTick({ pool, client, hot, log: () => {} }), 'signed'); // w2 now
  });

  test('seqno consumed but our message missing: fails safely, funds stay locked, admin refunds', async () => {
    const row = (await pool.query(`SELECT * FROM withdrawals WHERE status = 'signing'`)).rows[0];
    chain.seqno = 9; // something else used the seqno
    const later = () => Number(row.valid_until) + 700;
    assert.equal(await signerTick({ pool, client, hot, now: later, log: () => {} }), 'failed');
    const failed = (await pool.query(`SELECT * FROM withdrawals WHERE id = $1`, [row.id])).rows[0];
    assert.equal(failed.status, 'failed');
    assert.equal(await getBalance(userAccount('ivy', 'GRAM', 'locked', 'withdrawal'), pool), 5n * TON, 'never auto-refunded');
    await adminDecide(failed.public_id, 'reject', 'admin1', 'refund after manual check', pool);
    assert.equal(await getBalance(userAccount('ivy', 'GRAM', 'locked', 'withdrawal'), pool), 0n);
    await healthy();
  });

  test('expired message with unchanged seqno is re-signed with the same seqno', async () => {
    await fund('jack', 'GRAM', 10n * TON);
    const dest = randomAddress();
    await pool.query(`INSERT INTO wallet_links (uid, chain, address, verified_at) VALUES ('jack', 'TON', $1, now() - interval '2 days')`, [dest.toRawString()]);
    await requestWithdrawal({ uid: 'jack', asset: 'GRAM', amount: '2', toAddress: dest.toString() }, pool);
    chain.seqno = 10;
    assert.equal(await signerTick({ pool, client, hot, log: () => {} }), 'signed');
    const before = (await pool.query(`SELECT * FROM withdrawals WHERE status = 'signing'`)).rows[0];
    const later = () => Number(before.valid_until) + 60;
    assert.equal(await signerTick({ pool, client, hot, now: later, log: () => {} }), 'resigned');
    const afterRow = (await pool.query(`SELECT * FROM withdrawals WHERE id = $1`, [before.id])).rows[0];
    assert.equal(afterRow.seqno, before.seqno);
    assert.notEqual(afterRow.ext_msg_hash, before.ext_msg_hash);
    void internal;
  });

  test('only one withdrawal can ever be in signing state (database index)', async () => {
    await fund('kim', 'GRAM', 10n * TON);
    const dest = randomAddress();
    await pool.query(`INSERT INTO wallet_links (uid, chain, address, verified_at) VALUES ('kim', 'TON', $1, now() - interval '2 days')`, [dest.toRawString()]);
    const w = await requestWithdrawal({ uid: 'kim', asset: 'GRAM', amount: '2', toAddress: dest.toString() }, pool);
    await assert.rejects(pool.query(`UPDATE withdrawals SET status = 'signing' WHERE public_id = $1`, [w.public_id]), /duplicate key/);
  });
});

/* ------------------------------------------------------------------ */
describe('hot wallet: emergency stop, balance and alerts', () => {
  let hot: HotWallet;
  const alerts: string[] = [];
  const notify = async (t: string) => {
    alerts.push(t);
  };
  const client = new TonClient({
    fetchJson: async (u, init) => {
      if (u.includes('getAddressBalance')) return { ok: true, result: chain.tonBalance.toString() };
      if (u.includes('getAddressInformation')) return { ok: true, result: { state: chain.state } };
      if (u.includes('sendBoc')) {
        chain.sent.push(JSON.parse(String(init?.body)).boc);
        return { ok: true };
      }
      if (u.includes('runGetMethod')) {
        const body = JSON.parse(String(init?.body));
        if (body.method === 'seqno') return { exit_code: 0, stack: [{ type: 'num', value: `0x${chain.seqno.toString(16)}` }] };
        if (body.method === 'get_wallet_data') return { exit_code: 0, stack: [{ type: 'num', value: `0x${chain.jettonBalance.toString(16)}` }] };
        return { exit_code: 0, stack: [{ type: 'slice', value: beginCell().storeAddress(randomAddress()).endCell().toBoc().toString('base64') }] };
      }
      return { transactions: [] };
    },
  });
  const tick = (now?: () => number) => signerTick({ pool, client, hot, notify, now, log: () => {} });

  before(async () => {
    hot = await loadHotWallet((await mnemonicNew()).join(' '));
    // Settle what earlier suites left: the in-flight payout and anything queued.
    const inflight = await pool.query(`SELECT id FROM withdrawals WHERE status = 'signing'`);
    for (const r of inflight.rows) await completeWithdrawal(r.id, 'tx-cleanup', pool);
    const left = await pool.query(`SELECT public_id FROM withdrawals WHERE status IN ('approved', 'review', 'pending_delay')`);
    for (const r of left.rows) await adminDecide(r.public_id, 'reject', 'test', 'cleanup', pool);
  });

  test('emergency stop: nothing new is signed while paused', async () => {
    await fund('pz', 'GRAM', 10n * TON);
    await requestWithdrawal({ uid: 'pz', asset: 'GRAM', amount: '2', toAddress: await linked('pz') }, pool);
    await setPaused(pool, true, 'admin1');
    const sent = chain.sent.length;
    assert.equal(await tick(), 'paused');
    assert.equal(chain.sent.length, sent);
    await setPaused(pool, false, 'admin1');
    assert.equal(await tick(), 'signed');
    const row = (await pool.query(`SELECT id FROM withdrawals WHERE status = 'signing'`)).rows[0];
    await completeWithdrawal(row.id, 'tx-pz', pool);
  });

  test('not enough in the hot wallet: payout waits (not failed), admin is alerted once, then paid after refill', async () => {
    await fund('sh', 'GRAM', 10n * TON);
    const w = await requestWithdrawal({ uid: 'sh', asset: 'GRAM', amount: '3', toAddress: await linked('sh') }, pool); // net 2.95
    chain.tonBalance = 2n * TON;
    const t0 = 1_900_000_000;
    assert.equal(await tick(() => t0), 'insufficient_funds');
    assert.equal(await tick(() => t0 + 60), 'insufficient_funds');
    assert.equal(alerts.length, 1, 'alert is rate-limited');
    assert.match(alerts[0], /refill/);
    assert.equal((await pool.query(`SELECT status FROM withdrawals WHERE id = $1`, [w.id])).rows[0].status, 'approved');
    assert.equal(await getBalance(userAccount('sh', 'GRAM', 'locked', 'withdrawal'), pool), 3n * TON);
    chain.tonBalance = 2_950_000_000n + 50_000_000n; // exactly net + fee reserve
    assert.equal(await tick(() => t0 + 120), 'signed');
    const row = (await pool.query(`SELECT id FROM withdrawals WHERE status = 'signing'`)).rows[0];
    await completeWithdrawal(row.id, 'tx-sh', pool);
    await healthy();
  });

  test('a jetton payout needs both the jetton and TON for fees; a short asset does not block others', async () => {
    await fund('jt', 'USDT', 100_000_000n);
    await fund('jt', 'GRAM', 10n * TON);
    const to = await linked('jt');
    const usdt = await requestWithdrawal({ uid: 'jt', asset: 'USDT', amount: '10', toAddress: to }, pool);
    const ton = await requestWithdrawal({ uid: 'jt', asset: 'GRAM', amount: '1', toAddress: to }, pool);
    chain.jettonBalance = 50_000_000n;
    chain.tonBalance = 50_000_000n; // 0.05 TON: too little for jetton fees and for the TON payout
    assert.equal(await tick(() => 1_900_100_000), 'insufficient_funds');
    chain.tonBalance = 2n * TON;
    chain.jettonBalance = 1_000_000n; // 1 USDT < 9.7 needed: USDT waits, TON goes first
    assert.equal(await tick(), 'signed');
    assert.equal((await pool.query(`SELECT status FROM withdrawals WHERE id = $1`, [ton.id])).rows[0].status, 'signing');
    assert.equal((await pool.query(`SELECT status FROM withdrawals WHERE id = $1`, [usdt.id])).rows[0].status, 'approved');
    await completeWithdrawal(ton.id, 'tx-jt', pool);
    chain.jettonBalance = 50_000_000n;
    assert.equal(await tick(), 'signed');
    await completeWithdrawal(usdt.id, 'tx-jt2', pool);
    await healthy();
  });

  test('low-balance alert goes to the admin, at most once per 6 hours', async () => {
    alerts.length = 0;
    await pool.query(`UPDATE assets SET hot_low_balance = $1 WHERE code = 'GRAM'`, [String(5n * TON)]);
    chain.tonBalance = 1n * TON;
    const t = 1_900_200_000;
    assert.deepEqual(await checkLowBalances(pool, client, hot.address, notify, t), ['GRAM']);
    await checkLowBalances(pool, client, hot.address, notify, t + 3600);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0], /GRAM balance is low/);
    await checkLowBalances(pool, client, hot.address, notify, t + 7 * 3600);
    assert.equal(alerts.length, 2);
    chain.tonBalance = 10n * TON;
    assert.deepEqual(await checkLowBalances(pool, client, hot.address, notify, t + 20 * 3600), []);
  });
});

/* ------------------------------------------------------------------ */
describe('native coin listed as GRAM', () => {
  let hot: HotWallet;
  const client = new TonClient({
    fetchJson: async (u, init) => {
      if (u.includes('getAddressBalance')) return { ok: true, result: chain.tonBalance.toString() };
      if (u.includes('getAddressInformation')) return { ok: true, result: { state: chain.state } };
      if (u.includes('sendBoc')) {
        chain.sent.push(JSON.parse(String(init?.body)).boc);
        return { ok: true };
      }
      if (u.includes('runGetMethod')) {
        const body = JSON.parse(String(init?.body));
        if (body.method === 'seqno') return { exit_code: 0, stack: [{ type: 'num', value: `0x${chain.seqno.toString(16)}` }] };
        // A jetton call for the native coin would be a bug: make it fail loudly.
        throw new Error(`unexpected get method ${body.method}`);
      }
      return { transactions: [] };
    },
  });

  before(async () => {
    hot = await loadHotWallet((await mnemonicNew()).join(' '));
    const inflight = await pool.query(`SELECT id FROM withdrawals WHERE status = 'signing'`);
    for (const r of inflight.rows) await completeWithdrawal(r.id, 'tx-cleanup2', pool);
    // a token listed by an admin with the zero-address "contract" is the native coin too
    await pool.query(
      `INSERT INTO assets (code, name, chain, decimals, contract_address, deposits_enabled, withdrawals_enabled,
                           min_withdrawal, withdrawal_fee, daily_withdrawal_cap, auto_approve_max, hot_daily_cap)
       VALUES ('GRAMZ', 'Gram (zero address)', 'TON', 9, 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c', true, true,
               100000000, 10000000, 100000000000, 10000000000, 10000000000)`,
    );
    await setPaused(pool, false, 'admin1');
  });

  test('TON, GRAM, no contract and the zero address are native; jettons are not', () => {
    assert.ok(isNativeTon({ code: 'TON', contract_address: null }));
    assert.ok(isNativeTon({ code: 'GRAM', contract_address: null }));
    assert.ok(isNativeTon({ code: 'XYZ', contract_address: 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c' }));
    assert.ok(isNativeTon({ code: 'XYZ', contract_address: '' }));
    assert.ok(!isNativeTon({ code: 'USDT', contract_address: USDT_MASTER.toString() }));
    const row = (c: string, dep: boolean) => ({ code: c, contract_address: null, deposits_enabled: dep, withdrawals_enabled: false });
    assert.equal(nativeAssetCode([row('TON', false), row('GRAM', true)]), 'GRAM');
    assert.equal(nativeAssetCode([row('TON', true), row('GRAM', true)]), 'GRAM'); // GRAM wins when both are on
    assert.equal(nativeAssetCode([row('TON', true), row('GRAM', false)]), 'TON');
    assert.equal(nativeAssetCode([]), 'GRAM');
  });

  test('native deposits are credited to the listing with deposits on', () => {
    const d = detectTonDeposit(
      {
        hash: 'h',
        lt: '5',
        now: 0,
        account: randomAddress().toRawString(),
        in_msg: { source: randomAddress().toRawString(), value: '1000000000' },
        description: { aborted: false, compute_ph: { success: true }, action: { success: true } },
      },
      'GRAM',
    );
    assert.equal(d?.asset, 'GRAM');
  });

  test('zero-address native listing payout: reads the native balance and deploys an inactive hot wallet', async () => {
    await fund('gr', 'GRAMZ', 5n * TON);
    const dest = await linked('gr');
    const w = await requestWithdrawal({ uid: 'gr', asset: 'GRAMZ', amount: '0.5', toAddress: dest }, pool);
    assert.equal(w.status, 'approved');
    chain.state = 'uninitialized';
    chain.seqno = 99; // must be ignored: an inactive wallet starts at 0
    chain.tonBalance = 999_999_999n;
    assert.equal(await signerTick({ pool, client, hot, log: () => {} }), 'signed');
    const row = (await pool.query(`SELECT * FROM withdrawals WHERE id = $1`, [w.id])).rows[0];
    assert.equal(Number(row.seqno), 0);
    const ext = loadMessage(Cell.fromBase64(row.signed_boc).beginParse());
    assert.ok(ext.init, 'first payout carries the wallet state init');
    assert.ok(ext.init?.code?.equals(hot.wallet.init.code));
    await completeWithdrawal(w.id, 'tx-gr', pool);
    await healthy();
    chain.state = 'active';
  });
});

describe('signer heartbeat', () => {
  test('is written and read back, errors are trimmed', async () => {
    assert.equal(await readHeartbeat(pool), null);
    await writeHeartbeat(pool, { at: '2026-12-02T00:00:00.000Z', address: 'UQx', result: 'error', error: 'e'.repeat(1000) });
    const hb = await readHeartbeat(pool);
    assert.equal(hb?.result, 'error');
    assert.equal(hb?.error?.length, 300);
    await writeHeartbeat(pool, { at: '2026-12-02T00:00:10.000Z', address: 'UQx', result: 'idle', error: null });
    assert.equal((await readHeartbeat(pool))?.result, 'idle');
  });
});

describe('waking the signer', () => {
  test('an ID token only goes to a Cloud Run https URL', () => {
    assert.equal(isSignerUrl('https://sepex-signer-603972953698.us-central1.run.app'), true);
    assert.equal(isSignerUrl('https://sepex-signer-mr53hovm5a-uc.a.run.app'), true);
    assert.equal(isSignerUrl('http://sepex-signer-mr53hovm5a-uc.a.run.app'), false);
    assert.equal(isSignerUrl('https://evil.example.com'), false);
    assert.equal(isSignerUrl('https://run.app.evil.com'), false);
    assert.equal(isSignerUrl('https://x.run.app/path'), false);
  });
});

describe('security alerts', () => {
  const deps = (links: Record<string, string>) =>
    ({
      getAdminFirestoreDb: () => ({
        collection: () => ({
          where: (_f: string, _op: string, uid: string) => ({
            get: async () => ({ docs: Object.entries(links).filter(([, u]) => u === uid).map(([id]) => ({ id })) }),
          }),
        }),
      }),
    }) as unknown as Parameters<typeof alertUser>[2];

  test('go to every Telegram of the account, and a failure never breaks the request', async () => {
    const sent: string[] = [];
    const send = async (chat: string) => {
      sent.push(chat);
      if (chat === '11') throw new Error('blocked the bot');
      return true;
    };
    await alertUser('google1', { id: 'pin_on', text: 'x' }, deps({ '11': 'google1', '22': 'google1', '33': 'other' }), send);
    assert.deepEqual(sent.sort(), ['11', '22']);
    sent.length = 0;
    await alertUser('tg_44', { id: 'pin_on', text: 'x' }, deps({}), send);
    assert.deepEqual(sent, ['44']);
    await alertUser('google1', { id: 'pin_on', text: 'x' }, { getAdminFirestoreDb: () => { throw new Error('down'); } } as never, send).catch(() => assert.fail('must not throw'));
  });
});

describe('who may withdraw', () => {
  before(async () => {
    assert.deepEqual(await saveRules(pool, { firstNeedsAdmin: true, kycAboveUsd: 100 }, 'admin1'), { firstNeedsAdmin: true, kycAboveUsd: 100 });
    await pool.query(`UPDATE assets SET auto_approve_max = $1, hot_daily_cap = $2, daily_withdrawal_cap = $2 WHERE code = 'GRAM'`, [String(1000n * TON), String(100_000n * TON)]);
    setWithdrawalUsd(async () => 1);
  });
  after(() => setWithdrawalUsd(null));
  const ask = (uid: string, amount: string, toAddress: string) => requestWithdrawal({ uid, asset: 'GRAM', amount, toAddress }, pool);
  const status = async (id: string) => (await pool.query(`SELECT status FROM withdrawals WHERE id = $1`, [id])).rows[0].status;

  test('nothing of a new account is paid until an admin approved one and it was paid', async () => {
    await fund('fresh', 'GRAM', 90n * TON);
    const to = await linked('fresh');
    const a = await ask('fresh', '5', to);
    const b = await ask('fresh', '5', to);
    assert.deepEqual([a.status, b.status], ['review', 'review']);
    assert.equal(a.auto_approved_at, null, 'does not use up the hot wallet daily limit');
    const ev = await pool.query(`SELECT to_status FROM withdrawal_events WHERE withdrawal_id = $1`, [a.id]);
    assert.deepEqual(ev.rows, [{ to_status: 'review' }]);
    await adminDecide(a.public_id, 'approve', 'admin1', 'ok', pool);
    assert.equal((await ask('fresh', '5', to)).status, 'review', 'approved but not paid yet');
    await pool.query(`UPDATE withdrawals SET status = 'signing' WHERE id = $1`, [a.id]);
    await completeWithdrawal(a.id, 'tx-first', pool);
    assert.equal(await isTrusted(pool, 'fresh'), true);
    assert.equal((await ask('fresh', '5', to)).status, 'approved');
    await healthy();
  });

  test('an older signer that approves by itself is stopped by the database', async () => {
    await fund('sneaky', 'GRAM', 50n * TON);
    const w = await ask('sneaky', '5', randomAddress().toString());
    assert.equal(w.status, 'pending_delay');
    await pool.query(`UPDATE withdrawals SET status = 'approved', auto_approved_at = now() WHERE id = $1`, [w.id]);
    assert.equal(await status(w.id), 'review');
    const w2 = await ask('sneaky', '5', randomAddress().toString());
    await pool.query(`UPDATE withdrawals SET available_at = now() - interval '1 minute' WHERE id = $1`, [w2.id]);
    await promoteDelayed(pool);
    assert.equal(await status(w2.id), 'review');
    await adminDecide(w2.public_id, 'approve', 'admin1', 'ok', pool);
    assert.equal(await status(w2.id), 'approved', 'an admin can approve');
    await adminDecide(w2.public_id, 'reject', 'admin1', 'cleanup', pool);
  });

  test('above the 30-day total the user must be verified, also in small parts and in parallel', async () => {
    await fund('big', 'GRAM', 1000n * TON);
    const to = await linked('big');
    await assert.rejects(ask('big', '101', to), (e: WithdrawalError) => e.status === 403 && /above \$100 in 30 days need identity verification/.test(e.message));
    const out = await Promise.allSettled(Array.from({ length: 6 }, () => ask('big', '30', to)));
    assert.equal(out.filter((r) => r.status === 'fulfilled').length, 3, '3 x 30 fit in 100');
    await pool.query(`INSERT INTO user_kyc (uid, status, updated_by) VALUES ('big', 'submitted', 'test')`);
    await assert.rejects(ask('big', '30', to), /identity verification/);
    await pool.query(`UPDATE user_kyc SET status = 'verified' WHERE uid = 'big'`);
    assert.equal((await ask('big', '300', to)).status, 'review');
    await healthy();
  });

  test('an unknown price means a person looks', async () => {
    await saveRules(pool, { firstNeedsAdmin: false, kycAboveUsd: 100 }, 'admin1');
    await fund('noprice', 'GRAM', 50n * TON);
    const to = await linked('noprice');
    setWithdrawalUsd(async () => null);
    assert.equal((await ask('noprice', '5', to)).status, 'review');
    setWithdrawalUsd(async () => 1);
    await fund('priced', 'GRAM', 50n * TON);
    assert.equal((await ask('priced', '5', await linked('priced'))).status, 'approved');
    assert.equal((await loadRules(pool)).kycAboveUsd, 100);
  });

  test('the admin chat hears about each waiting withdrawal once', async () => {
    const said: string[] = [];
    const n = await alertReviews(pool, async (t) => void said.push(t));
    assert.ok(n > 0);
    assert.equal(said.length, 1);
    assert.match(said[0], /first withdrawal of this account/);
    assert.equal(await alertReviews(pool, async (t) => void said.push(t)), 0);
    assert.equal(said.length, 1);
  });
});
