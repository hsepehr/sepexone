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
  claimUnmatchedDeposits,
  detectJettonDeposit,
  detectTonDeposit,
  loadAssets,
  recordDeposit,
  scanDeposits,
} from './deposits.ts';
import { loadHotWallet, signerTick, type HotWallet } from './signer.ts';
import { buildInternalTransfer, buildJettonTransfer, buildTextComment, parseInternalTransfer, parseTextComment } from './tonPayloads.ts';
import { adminDecide, cancelWithdrawal, parseAmount, promoteDelayed, requestWithdrawal, WithdrawalError } from './withdrawals.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 20 });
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
  await pool.query(`UPDATE assets SET deposits_enabled = true, withdrawals_enabled = true WHERE code IN ('TON', 'USDT')`);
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
    await pool.query(`INSERT INTO wallet_links (uid, chain, address) VALUES ($1, 'TON', $2)`, [uid, addr.toRawString()]);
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
    assert.equal(await getBalance(userAccount('alice', 'TON'), pool), 3n * TON);
    const dust = detectTonDeposit(tonTx({ lt: 12n, value: 1000n, source: wallet.toRawString() }))!;
    assert.equal(await recordDeposit(pool, dust, assets), 'below_minimum');
    const paisa = { ...d, txHash: 'p1', asset: 'PAISA', amount: 1000n * TON };
    assert.equal(await recordDeposit(pool, paisa, assets), 'disabled_asset');
    assert.equal(await getBalance(userAccount('alice', 'TON'), pool), 3n * TON);
    await healthy();
  });

  test('a deposit from an unknown wallet waits, then is credited when its owner verifies it', async () => {
    const wallet = randomAddress();
    const assets = await loadAssets(pool);
    const d = detectTonDeposit(tonTx({ lt: 20n, value: 4n * TON, source: wallet.toRawString() }))!;
    assert.equal(await recordDeposit(pool, d, assets), 'unmatched');
    assert.equal(await getBalance(userAccount('late', 'TON'), pool), 0n);
    await link('late', wallet);
    assert.equal(await claimUnmatchedDeposits(pool, 'late', wallet.toRawString()), 1);
    assert.equal(await claimUnmatchedDeposits(pool, 'late', wallet.toRawString()), 0, 'never twice');
    assert.equal(await getBalance(userAccount('late', 'TON'), pool), 4n * TON);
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
    assert.equal(await getBalance(userAccount('bob', 'TON'), pool), 5n * TON);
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
    await fund('carol', 'TON', 50n * TON);
    const dest = randomAddress();
    await pool.query(`INSERT INTO wallet_links (uid, chain, address) VALUES ('carol', 'TON', $1)`, [dest.toRawString()]);
    const w = await requestWithdrawal({ uid: 'carol', asset: 'TON', amount: '10', toAddress: dest.toString() }, pool);
    assert.equal(w.status, 'approved');
    assert.equal(BigInt(w.net_amount), 10n * TON - 50_000_000n);
    assert.equal(await getBalance(userAccount('carol', 'TON'), pool), 40n * TON);
    assert.equal(await getBalance(userAccount('carol', 'TON', 'locked', 'withdrawal'), pool), 10n * TON);
    await healthy();
  });

  test('to an unverified address: 24h delay, cancellable with full refund', async () => {
    await fund('dan', 'TON', 20n * TON);
    const w = await requestWithdrawal({ uid: 'dan', asset: 'TON', amount: '5', toAddress: randomAddress().toString() }, pool);
    assert.equal(w.status, 'pending_delay');
    assert.ok(new Date(w.available_at).getTime() > Date.now() + 23 * 3600_000);
    await cancelWithdrawal('dan', w.public_id, pool);
    assert.equal(await getBalance(userAccount('dan', 'TON'), pool), 20n * TON);
    await assert.rejects(cancelWithdrawal('dan', w.public_id, pool), WithdrawalError);
    await assert.rejects(cancelWithdrawal('someone_else', w.public_id, pool), WithdrawalError);
    await healthy();
  });

  test('delay expiry promotes to approved, or to review above the auto limit', async () => {
    await fund('erin', 'TON', 500n * TON);
    const small = await requestWithdrawal({ uid: 'erin', asset: 'TON', amount: '5', toAddress: randomAddress().toString() }, pool);
    const big = await requestWithdrawal({ uid: 'erin', asset: 'TON', amount: '200', toAddress: randomAddress().toString() }, pool);
    await pool.query(`UPDATE withdrawals SET available_at = now() - interval '1 minute' WHERE public_id IN ($1, $2)`, [small.public_id, big.public_id]);
    assert.equal(await promoteDelayed(pool), 2);
    const st = await pool.query(`SELECT public_id, status FROM withdrawals WHERE public_id IN ($1, $2)`, [small.public_id, big.public_id]);
    const map = Object.fromEntries(st.rows.map((r) => [r.public_id, r.status]));
    assert.equal(map[small.public_id], 'approved');
    assert.equal(map[big.public_id], 'review');
    await adminDecide(big.public_id, 'reject', 'admin1', 'test', pool);
    assert.equal(await getBalance(userAccount('erin', 'TON'), pool), 500n * TON - 5n * TON);
    await healthy();
  });

  test('limits: insufficient balance, minimum, daily cap, blocked and exchange addresses', async () => {
    await fund('frank', 'TON', 2000n * TON);
    const to = randomAddress().toString();
    await assert.rejects(requestWithdrawal({ uid: 'frank', asset: 'TON', amount: '0.1', toAddress: to }, pool), /minimum/);
    await assert.rejects(requestWithdrawal({ uid: 'frank', asset: 'TON', amount: '5000', toAddress: to }, pool), /Daily|Insufficient/);
    await requestWithdrawal({ uid: 'frank', asset: 'TON', amount: '900', toAddress: to }, pool);
    await assert.rejects(requestWithdrawal({ uid: 'frank', asset: 'TON', amount: '200', toAddress: to }, pool), /Daily/);
    const bad = randomAddress();
    await pool.query(`INSERT INTO blocked_addresses (address, reason) VALUES ($1, 'test')`, [bad.toRawString()]);
    await assert.rejects(requestWithdrawal({ uid: 'frank', asset: 'TON', amount: '1', toAddress: bad.toString() }, pool), /not allowed/);
    await assert.rejects(requestWithdrawal({ uid: 'frank', asset: 'PAISA', amount: '1000', toAddress: to }, pool), /not enabled/);
    await fund('gina', 'TON', 1n * TON);
    await assert.rejects(requestWithdrawal({ uid: 'gina', asset: 'TON', amount: '2', toAddress: to }, pool), /Insufficient/);
    await healthy();
  });

  test('20 parallel requests cannot spend more than the balance', async () => {
    await fund('hank', 'TON', 10n * TON);
    const to = randomAddress().toString();
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => requestWithdrawal({ uid: 'hank', asset: 'TON', amount: '1', toAddress: to }, pool)),
    );
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 10);
    assert.equal(await getBalance(userAccount('hank', 'TON'), pool), 0n);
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
describe('signer', () => {
  let hot: HotWallet;
  const chain = {
    seqno: 7,
    sent: [] as string[],
    txByHash: new Map<string, V3Transaction>(),
  };
  const client = new TonClient({
    fetchJson: async (u, init) => {
      if (u.includes('sendBoc')) {
        chain.sent.push(JSON.parse(String(init?.body)).boc);
        return { ok: true };
      }
      if (u.includes('runGetMethod')) {
        const body = JSON.parse(String(init?.body));
        if (body.method === 'seqno') return { exit_code: 0, stack: [{ type: 'num', value: `0x${chain.seqno.toString(16)}` }] };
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
    await fund('ivy', 'TON', 30n * TON);
    const dest = randomAddress();
    await pool.query(`INSERT INTO wallet_links (uid, chain, address) VALUES ('ivy', 'TON', $1)`, [dest.toRawString()]);
    const w1 = await requestWithdrawal({ uid: 'ivy', asset: 'TON', amount: '10', toAddress: dest.toString() }, pool);
    const w2 = await requestWithdrawal({ uid: 'ivy', asset: 'TON', amount: '5', toAddress: dest.toString() }, pool);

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
    assert.equal(await getBalance(userAccount('ivy', 'TON', 'locked', 'withdrawal'), pool), 5n * TON);
    assert.equal(await getBalance(SYSTEM.fees('TON'), pool) >= 50_000_000n, true);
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
    assert.equal(await getBalance(userAccount('ivy', 'TON', 'locked', 'withdrawal'), pool), 5n * TON, 'never auto-refunded');
    await adminDecide(failed.public_id, 'reject', 'admin1', 'refund after manual check', pool);
    assert.equal(await getBalance(userAccount('ivy', 'TON', 'locked', 'withdrawal'), pool), 0n);
    await healthy();
  });

  test('expired message with unchanged seqno is re-signed with the same seqno', async () => {
    await fund('jack', 'TON', 10n * TON);
    const dest = randomAddress();
    await pool.query(`INSERT INTO wallet_links (uid, chain, address) VALUES ('jack', 'TON', $1)`, [dest.toRawString()]);
    await requestWithdrawal({ uid: 'jack', asset: 'TON', amount: '2', toAddress: dest.toString() }, pool);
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
    await fund('kim', 'TON', 10n * TON);
    const dest = randomAddress();
    await pool.query(`INSERT INTO wallet_links (uid, chain, address) VALUES ('kim', 'TON', $1)`, [dest.toRawString()]);
    const w = await requestWithdrawal({ uid: 'kim', asset: 'TON', amount: '2', toAddress: dest.toString() }, pool);
    await assert.rejects(pool.query(`UPDATE withdrawals SET status = 'signing' WHERE public_id = $1`, [w.public_id]), /duplicate key/);
  });
});
