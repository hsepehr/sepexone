/**
 * P2P tests. Needs an EMPTY throwaway PostgreSQL database (the schema is dropped):
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:p2p
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { getBalance, postTransaction, reconcile, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import { setBlocked } from '../security/controls.ts';
import { withPin } from '../security/testPin.ts';
import * as p2p from './p2p.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 20 });
const release = async (uid: string, order: string) => p2p.releaseOrder(uid, order, { confirm: true }, pool, await withPin(uid, pool));
const USDT = 1_000_000n;
const ADMIN = 'admin-1';

async function fund(uid: string, amount: bigint) {
  await postTransaction(
    {
      idempotencyKey: `test:fund:${crypto.randomUUID()}`,
      type: 'deposit',
      createdBy: 'test',
      legs: [
        { account: SYSTEM.deposits('USDT'), amount: -amount },
        { account: userAccount(uid, 'USDT'), amount },
      ],
    },
    pool,
  );
}
const bal = (uid: string, kind: 'available' | 'locked' = 'available', sub = '') => getBalance(userAccount(uid, 'USDT', kind, sub), pool);
async function verify(uid: string, name: string, country: string) {
  await pool.query(`INSERT INTO user_kyc (uid, status, full_name, country, updated_by) VALUES ($1, 'verified', $2, $3, 'test')`, [uid, name, country]);
}
const rejects = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e: unknown) => e instanceof p2p.P2PError && re.test(e.message));

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
  // the seller's second step has its own tests (server/security/security.test.ts)
  await pool.query('UPDATE hot_wallet_settings SET second_factor_above_usd = NULL');
});
after(async () => {
  const r = await reconcile(pool);
  assert.deepEqual(r.unbalancedAssets, []);
  assert.deepEqual(r.driftedAccounts, []);
  await pool.end();
});

describe('helpers', () => {
  test('price math rounds in the seller’s favour', () => {
    // 71.20 AFN per USDT, AFN has 0 decimals in CLDR, USDT 6
    const price = 7_120_000_000n;
    assert.equal(p2p.fiatFor(500n * USDT, price, 6, 0), 35_600n);
    assert.equal(p2p.fiatFor(1n, price, 6, 0), 1n); // tiny amounts still cost at least 1
    assert.equal(p2p.amountFor(35_600n, price, 6, 0), 500n * USDT);
    assert.equal(p2p.feeFor(1000n, 25), 3n); // 0.25 % rounded up
    assert.equal(p2p.feeFor(1000n, 0), 0n);
  });
  test('country matching from KYC text', () => {
    assert.equal(p2p.matchCountry('Afghanistan'), 'AF');
    assert.equal(p2p.matchCountry('افغانستان'), 'AF');
    assert.equal(p2p.matchCountry('pk'), 'PK');
    assert.equal(p2p.matchCountry('Narnia'), null);
    assert.equal(p2p.fiatDecimals('USD'), 2);
  });
});

describe('p2p flow', () => {
  const seller = 'seller-1';
  const buyer = 'buyer-1';
  const other = 'other-1';
  let hesabpay = '';
  let sellerAcct = '';
  let adId = '';

  test('everything is closed until the admin opens it', async () => {
    await verify(seller, 'Ahmad Rahimi', 'Afghanistan');
    await verify(buyer, 'Mohammad Nouri', 'Afghanistan');
    await verify(other, 'Ali Khan', 'Pakistan');
    await fund(seller, 1000n * USDT);
    await fund(buyer, 100n * USDT);
    await p2p.setupProfile(seller, { nickname: 'Kabul_Exchange' }, pool);
    await p2p.setupProfile(buyer, { nickname: 'nouri_m' }, pool);
    await p2p.setupProfile(other, { nickname: 'ali.k' }, pool);
    await rejects(p2p.proposeMethod(seller, { country: 'AF', name: 'HesabPay' }, pool), /switched off/);
    await p2p.updateGlobal({ enabled: true }, ADMIN, pool);
    await rejects(p2p.proposeMethod(seller, { country: 'AF', name: 'HesabPay' }, pool), /not open in your country/);
    await p2p.setCountry('AF', { enabled: true }, ADMIN, pool);
    await p2p.setAsset('USDT', { enabled: true, minAmount: '1' }, ADMIN, pool);
    const me = await p2p.getMe(other, 'PK', pool);
    assert.equal(me.profile?.country, 'PK');
    assert.equal(me.countryOpen, false);
    assert.equal(me.suggested.fiat, 'PKR');
  });

  test('KYC is required and the country comes from KYC', async () => {
    await rejects(p2p.setupProfile('nokyc', { nickname: 'nokyc', country: 'AF' }, pool), /Verify your identity/);
    const me = await p2p.getMe(seller, 'DE', pool);
    assert.equal(me.profile?.country, 'AF');
    assert.equal(me.profile?.fiat, 'AFN');
  });

  test('country requests', async () => {
    await p2p.requestCountry(other, 'PK', 'Please add Pakistan', pool);
    await rejects(p2p.requestCountry(other, 'PK', null, pool), /already waiting/);
    await rejects(p2p.requestCountry(other, 'AF', null, pool), /already open/);
    const reqs = await p2p.adminCountryRequests(pool);
    assert.equal(reqs[0].country, 'PK');
    await p2p.adminReviewCountryRequest(ADMIN, reqs[0].id, false, 'not yet', pool);
    assert.equal((await p2p.getMe(other, null, pool)).countryOpen, false);
  });

  test('payment methods need admin approval', async () => {
    const m = await p2p.proposeMethod(seller, { country: 'AF', name: 'HesabPay', kind: 'mobile_wallet', accountLabel: 'Phone' }, pool);
    hesabpay = m.id;
    assert.equal(m.status, 'pending');
    assert.equal((await p2p.listMethods('AF', pool)).length, 0);
    const mine = await p2p.addMyMethod(seller, { methodId: hesabpay, accountNumber: '0799123456' }, pool);
    sellerAcct = mine.id;
    // pending methods cannot be used in ads
    await rejects(
      p2p.createAd(seller, { side: 'sell', asset: 'USDT', fiat: 'AFN', price: '71.2', amount: '100', minFiat: '1000', maxFiat: '30000', methodIds: [sellerAcct] }, pool),
      /advertiser/,
    );
    await p2p.adminSaveMethod(ADMIN, { id: hesabpay, status: 'approved', color: '#22c55e' }, pool);
    assert.equal((await p2p.listMethods('AF', pool))[0].name, 'HesabPay');
    const saved = await p2p.myMethods(seller, pool);
    assert.equal(saved[0].accountName, 'Ahmad Rahimi'); // always the verified name
  });

  test('advertisers need approval; a sell ad cannot exceed the balance and is locked', async () => {
    const ad = { side: 'sell', asset: 'USDT', fiat: 'AFN', price: '71.2', amount: '600', minFiat: '1000', maxFiat: '50000', methodIds: [sellerAcct] };
    await rejects(p2p.createAd(seller, ad, pool), /Apply to become an advertiser/);
    await p2p.requestAdvertiser(seller, pool);
    await p2p.adminSetProfile(ADMIN, seller, { advertiser: 'approved', merchant: true }, pool);
    await rejects(p2p.createAd(seller, { ...ad, amount: '1000.5' }, pool), /Not enough balance/);
    await rejects(p2p.createAd(seller, { ...ad, fiat: 'EUR' }, pool), /Ads can be in AFN or USD/);
    const row = await p2p.createAd(seller, ad, pool);
    adId = row.id;
    assert.equal(await bal(seller), 400n * USDT);
    assert.equal(await bal(seller, 'locked', `p2p_ad:${adId}`), 600n * USDT);
    const market = await p2p.listMarket({ side: 'buy', asset: 'USDT', fiat: 'AFN' }, buyer, pool);
    assert.equal(market.total, 1);
    assert.equal(market.ads[0].advertiser.nickname, 'Kabul_Exchange');
    assert.equal(market.ads[0].methods[0].name, 'HesabPay');
    assert.equal((await p2p.listMarket({ side: 'buy', asset: 'USDT', fiat: 'AFN', fiatAmount: '60000' }, buyer, pool)).total, 0);
  });

  test('buy, pay, release: crypto moves seller -> buyer only', async () => {
    await rejects(p2p.createOrder(seller, { adId, fiatAmount: '35600' }, pool), /own ad/);
    await rejects(p2p.createOrder(buyer, { adId, fiatAmount: '500' }, pool), /between/);
    const o = await p2p.createOrder(buyer, { adId, fiatAmount: '35600' }, pool);
    assert.equal(o.amount, String(500n * USDT));
    assert.equal(o.fiat_amount, '35600');
    assert.equal(await bal(seller, 'locked', `p2p_order:${o.id}`), 500n * USDT);
    assert.equal(await bal(seller, 'locked', `p2p_ad:${adId}`), 100n * USDT);
    const view = await p2p.getOrder(buyer, o.public_id, pool);
    assert.equal(view.role, 'buyer');
    assert.equal((view.payMethods[0] as { accountNumber?: string }).accountNumber, '0799123456');
    const sellerView = await p2p.getOrder(seller, o.public_id, pool);
    assert.equal(sellerView.buyerVerifiedName, 'Mohammad Nouri');
    await rejects(p2p.getOrder(other, o.public_id, pool), /not found/);

    await rejects(p2p.markPaid(seller, o.public_id, {}, pool), /Only the buyer/);
    await p2p.markPaid(buyer, o.public_id, { method: 'HesabPay' }, pool);
    await rejects(p2p.appealOrder(buyer, o.public_id, 'no release', pool), /minutes after payment/);
    await p2p.sendMessage(buyer, o.public_id, { body: 'Sent, please release', image: `data:image/png;base64,${Buffer.from('png').toString('base64')}` }, false, pool);
    const msgs = await p2p.listMessages(seller, o.public_id, '0', pool);
    assert.ok(msgs.some((m) => m.image && m.sender === 'buyer'));
    await rejects(p2p.releaseOrder(buyer, o.public_id, { confirm: true }, pool), /Only the seller/);
    await rejects(p2p.releaseOrder(seller, o.public_id, {}, pool), /Confirm/);
    // an account an admin closed can neither release nor sell; the buyer does not learn why
    await setBlocked(seller, true, 'Looks stolen', 'admin', pool);
    await rejects(release(seller, o.public_id), /Reason: Looks stolen.*open an appeal/);
    await rejects(p2p.createOrder(buyer, { adId, amount: '15' }, pool), /^(?!.*stolen).*seller cannot sell right now/);
    await setBlocked(seller, false, 'Owner proved it', 'admin', pool);
    await release(seller, o.public_id);
    await rejects(release(seller, o.public_id), /already finished/);
    assert.equal(await bal(buyer), 600n * USDT);
    assert.equal(await bal(seller, 'locked', `p2p_order:${o.id}`), 0n);
    await p2p.leaveFeedback(buyer, o.public_id, { positive: true, comment: 'fast' }, pool);
    await rejects(p2p.leaveFeedback(buyer, o.public_id, { positive: true }, pool), /already rated/);
    const stats = (await p2p.statsFor([seller], pool)).get(seller)!;
    assert.equal(stats.trades30d, 1);
    assert.equal(stats.positive, 100);
  });

  test('alerts: the seller hears about a new order, payment and messages; Telegram only when offline', async () => {
    await pool.query('UPDATE p2p_notifications SET read_at = now(), tg_state = $1', ['skipped']);
    const o = await p2p.createOrder(buyer, { adId, amount: '15' }, pool);
    let s = await p2p.myAlerts(seller, pool);
    assert.equal(s.unread, 1);
    assert.equal(s.items[0].kind, 'order_new');
    assert.equal(s.items[0].data.from, 'nouri_m');
    assert.equal(s.items[0].data.role, 'seller');
    assert.equal((await p2p.myAlerts(buyer, pool)).unread, 0);
    await p2p.markPaid(buyer, o.public_id, { method: 'HesabPay' }, pool);
    await p2p.sendMessage(buyer, o.public_id, { body: 'paid, check please' }, false, pool);
    s = await p2p.myAlerts(seller, pool);
    assert.equal(s.unread, 3);
    assert.equal(s.byOrder[o.public_id], 3);
    // seller offline -> order_new, paid and one chat message go to Telegram
    await pool.query(`UPDATE p2p_profiles SET last_seen_at = now() - interval '10 minutes' WHERE uid = $1`, [seller]);
    const sent: string[] = [];
    p2p.setTelegramLookup(async (uid) => (uid === seller ? '777' : null));
    await p2p.flushTelegram(pool, async (_chat, text) => (sent.push(text), true), true);
    assert.equal(sent.length, 3);
    assert.match(sent[0], /nouri_m is buying 15 USDT/);
    assert.match(sent[1], /marked order #\d+ as paid/);
    assert.match(sent[2], /paid, check please/);
    // a second message within 5 minutes does not ping Telegram again
    await p2p.sendMessage(buyer, o.public_id, { body: 'hello?' }, false, pool);
    await p2p.flushTelegram(pool, async (_chat, text) => (sent.push(text), true), true);
    assert.equal(sent.length, 3);
    // opening the order reads its alerts
    await p2p.getOrder(seller, o.public_id, pool);
    assert.equal((await p2p.myAlerts(seller, pool)).unread, 0);
    await release(seller, o.public_id);
    const b = await p2p.myAlerts(buyer, pool);
    assert.equal(b.items[0].kind, 'released');
    await p2p.updateAd(seller, adId, { amount: '100' }, pool); // top the ad up again for the next tests
  });

  test('floating price follows the market rate', async () => {
    await p2p.saveRates({ AFN: 70.5, USD: 1, XXX: 5 }, 'test', pool);
    const ad = await p2p.createAd(
      seller,
      { side: 'sell', asset: 'USDT', fiat: 'AFN', amount: '20', priceKind: 'floating', floatPct: 101, minFiat: '1000', maxFiat: '1400', methodIds: [sellerAcct] },
      pool,
    );
    assert.equal(ad.price_kind, 'floating');
    assert.equal(ad.price_e8, String(7_120_000_000n)); // 70.5 * 1.01 = 71.205 -> 71.20
    await p2p.saveRates({ AFN: 72 }, 'test', pool);
    const mine = (await p2p.myAds(seller, pool)).find((x) => x.id === ad.id)!;
    assert.equal(mine.price, '72.72');
    assert.equal(mine.floatPct, 101);
    await p2p.updateGlobal({ floating_prices: false }, ADMIN, pool);
    await rejects(p2p.updateAd(seller, ad.id, { floatPct: 102, priceKind: 'floating' }, pool), /switched off/);
    await p2p.updateGlobal({ floating_prices: true }, ADMIN, pool);
    await p2p.closeAd(seller, ad.id, pool);
  });

  test('cancel and timeout return the escrow to the ad', async () => {
    const o = await p2p.createOrder(buyer, { adId, amount: '20' }, pool);
    await rejects(p2p.cancelOrder(seller, o.public_id, pool), /Only the buyer/);
    await p2p.cancelOrder(buyer, o.public_id, pool);
    assert.equal(await bal(seller, 'locked', `p2p_ad:${adId}`), 100n * USDT);
    const o2 = await p2p.createOrder(buyer, { adId, amount: '20' }, pool);
    await pool.query(`UPDATE p2p_orders SET pay_deadline = now() - interval '1 second' WHERE id = $1`, [o2.id]);
    assert.equal(await p2p.expireDue(pool, true), 1);
    const v = await p2p.getOrder(buyer, o2.public_id, pool);
    assert.equal(v.status, 'cancelled');
    assert.equal(v.cancelReason, 'timeout');
    assert.equal(await bal(seller, 'locked', `p2p_ad:${adId}`), 100n * USDT);
    // a third cancel in 24h pauses buying
    const o3 = await p2p.createOrder(buyer, { adId, amount: '20' }, pool);
    await p2p.cancelOrder(buyer, o3.public_id, pool);
    await rejects(p2p.createOrder(buyer, { adId, amount: '20' }, pool), /Buying is paused/);
    await pool.query(`UPDATE p2p_orders SET finished_at = now() - interval '2 days' WHERE buyer_uid = $1 AND status = 'cancelled'`, [buyer]);
  });

  test('appeal and admin refund', async () => {
    const o = await p2p.createOrder(buyer, { adId, amount: '15' }, pool);
    await p2p.markPaid(buyer, o.public_id, {}, pool);
    await pool.query(`UPDATE p2p_orders SET paid_at = now() - interval '20 minutes' WHERE id = $1`, [o.id]);
    await p2p.appealOrder(seller, o.public_id, 'No money arrived', pool);
    await rejects(p2p.appealOrder(buyer, o.public_id, 'x', pool), /already open/);
    await rejects(p2p.cancelOrder(buyer, o.public_id, pool), /cannot be cancelled/);
    const list = await p2p.adminOrders({ status: 'appeal' }, pool);
    assert.equal(list[0].id, o.public_id);
    await p2p.sendMessage(ADMIN, o.public_id, { body: 'Please send statements' }, true, pool);
    await rejects(p2p.adminResolve(ADMIN, o.public_id, 'refund', '', pool), /Note is required/);
    await p2p.adminResolve(ADMIN, o.public_id, 'refund', 'Bank statement shows no payment', pool);
    const v = await p2p.getOrder(null, o.public_id, pool);
    assert.equal(v.resolution, 'refunded');
    assert.equal(await bal(seller, 'locked', `p2p_ad:${adId}`), 100n * USDT);
  });

  test('two orders cannot take more than the ad holds', async () => {
    await fund('buyer-2', 0n + 1n);
    await verify('buyer-2', 'Second Buyer', 'AF');
    await p2p.setupProfile('buyer-2', { nickname: 'second' }, pool);
    const results = await Promise.allSettled([
      p2p.createOrder(buyer, { adId, amount: '70' }, pool),
      p2p.createOrder('buyer-2', { adId, amount: '70' }, pool),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const ok = results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<p2p.OrderRow>;
    await p2p.cancelOrder(ok.value.buyer_uid, ok.value.public_id, pool);
  });

  test('buy ad with a maker fee: the taker’s crypto is escrowed, fee goes to the exchange', async () => {
    await p2p.setCountry('AF', { feeBps: 100 }, ADMIN, pool); // 1 %
    await p2p.adminSetProfile(ADMIN, buyer, { advertiser: 'approved' }, pool);
    const buyAd = await p2p.createAd(
      buyer,
      { side: 'buy', asset: 'USDT', fiat: 'AFN', price: '70', amount: '100', minFiat: '700', maxFiat: '7000', methodIds: [hesabpay] },
      pool,
    );
    assert.equal(buyAd.fee_bps, 100);
    const before = await bal(seller);
    const o = await p2p.createOrder(seller, { adId: buyAd.id, amount: '50' }, pool);
    assert.equal(o.buyer_uid, buyer);
    assert.equal(await bal(seller), before - 50n * USDT);
    const buyerBefore = await bal(buyer);
    await p2p.markPaid(buyer, o.public_id, {}, pool);
    await release(seller, o.public_id);
    assert.equal(await bal(buyer), buyerBefore + 49_500_000n);
    assert.equal(await getBalance(SYSTEM.fees('USDT'), pool), 500_000n);
    await p2p.setCountry('AF', { feeBps: 0 }, ADMIN, pool);
  });

  test('editing and closing an ad lock/unlock the difference', async () => {
    await p2p.updateAd(seller, adId, { amount: '150', price: '72' }, pool);
    assert.equal(await bal(seller, 'locked', `p2p_ad:${adId}`), 150n * USDT);
    await p2p.updateAd(seller, adId, { amount: '30' }, pool);
    assert.equal(await bal(seller, 'locked', `p2p_ad:${adId}`), 30n * USDT);
    const o = await p2p.createOrder(buyer, { adId, amount: '15' }, pool);
    await p2p.closeAd(seller, adId, pool);
    assert.equal(await bal(seller, 'locked', `p2p_ad:${adId}`), 0n);
    // the open order keeps its escrow; cancelling it now returns it to the seller's balance
    const avail = await bal(seller);
    await p2p.cancelOrder(buyer, o.public_id, pool);
    assert.equal(await bal(seller), avail + 15n * USDT);
  });

  test('a banned user cannot trade and their ads go offline', async () => {
    await p2p.adminSetProfile(ADMIN, buyer, { status: 'banned', banReason: 'fraud report' }, pool);
    await rejects(p2p.createOrder(buyer, { adId: '1' }, pool), /restricted/);
    const ads = await p2p.adminAds(null, pool);
    assert.ok(ads.filter((a) => a.nickname === 'nouri_m').every((a) => a.status === 'offline'));
    const ov = await p2p.adminOverview(pool);
    assert.equal(ov.counts.appeals, 0);
  });
});
