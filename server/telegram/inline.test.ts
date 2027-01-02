/**
 * Inline mode of the bot: price cards, a person's own P2P ads, and the links under them.
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:inline
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { shareAd, startPath } from '../../src/lib/telegram.ts';
import { cleanCode, createGift, saveGiftAsset, saveGiftSettings } from '../gifts/gifts.ts';
import { postTransaction, SYSTEM, userAccount } from '../ledger/ledger.ts';
import { runMigrations } from '../ledger/migrate.ts';
import * as p2p from '../p2p/p2p.ts';
import { withPin } from '../security/testPin.ts';
import { setOracleFetch, setUsdPriceFn } from '../spot/oracle.ts';
import { botStatus, type Tg } from './api.ts';
import { answerInline, usdPrice } from './inline.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 5 });
process.env.APP_URL = 'https://app.sepex.test';
process.env.LANDING_URL = 'https://sepex.test';
process.env.TELEGRAM_MINI_APP = 'https://t.me/Sepex_bot/Sepex';
process.env.TELEGRAM_BOT_TOKEN = '1:test';

interface Card {
  id: string;
  title: string;
  input_message_content: { message_text: string; entities?: Array<{ type: string; offset: number; length: number }> };
  reply_markup: { inline_keyboard: Array<Array<{ text: string; url: string }>> };
}
interface Answer {
  results: Card[];
  is_personal?: boolean;
  button?: { text: string; start_parameter: string };
}
let answer: Answer;
const tg = { call: async (method: string, p: unknown) => (assert.equal(method, 'answerInlineQuery'), (answer = p as Answer), true) } as unknown as Tg;
const ask = async (from: number, query: string) => {
  await answerInline({ id: 'q', from: { id: from }, query }, { tg, pool, uidFor: async (id) => `tg_${id}` });
  return answer;
};
const dApp = (c: Card) => c.reply_markup.inline_keyboard[0][0].url;

let adId = '';
before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
  setOracleFetch(async () => {
    throw new Error('offline');
  });
  setUsdPriceFn(async () => ({ usd: 0.0002345, source: 'test' }));
  await pool.query(`UPDATE markets SET status = 'active' WHERE symbol = 'PAISA/USDT'`);
  await pool.query(`INSERT INTO assets (code, name, chain, decimals, contract_address) VALUES ('NOMARKET', 'No market', 'BSC', 9, '0xaaaa000000000000000000000000000000000001')`);
  for (const uid of ['tg_1', 'tg_2']) await pool.query(`INSERT INTO user_kyc (uid, status, full_name, country, updated_by) VALUES ($1, 'verified', 'Ahmad Rahimi', 'AF', 'test')`, [uid]);
  await postTransaction({ idempotencyKey: 'test:fund:1', type: 'deposit', createdBy: 'test', legs: [{ account: SYSTEM.deposits('USDT'), amount: -900_000_000n }, { account: userAccount('tg_1', 'USDT'), amount: 900_000_000n }] }, pool);
  await p2p.updateGlobal({ enabled: true }, 'boss', pool);
  await p2p.setCountry('AF', { enabled: true }, 'boss', pool);
  await p2p.setAsset('USDT', { enabled: true, minAmount: '1' }, 'boss', pool);
  await p2p.setupProfile('tg_1', { nickname: 'Kabul_Exchange' }, pool);
  await p2p.setupProfile('tg_2', { nickname: 'other' }, pool);
  await p2p.adminSetProfile('boss', 'tg_1', { advertiser: 'approved', merchant: true }, pool);
  const m = await p2p.adminSaveMethod('boss', { country: 'AF', name: 'HesabPay', kind: 'mobile_wallet', accountLabel: 'Phone', status: 'approved' }, pool);
  const mine = await p2p.addMyMethod('tg_1', { methodId: m.id, accountNumber: '0799123456' }, pool);
  const ad = { side: 'sell', asset: 'USDT', fiat: 'AFN', price: '71.2', amount: '600', minFiat: '1000', maxFiat: '50000', methodIds: [mine.id], terms: 'call 0700000000', autoReply: 'my secret' };
  adId = (await p2p.createAd('tg_1', ad, pool, async () => null)).id;
});
after(async () => {
  setUsdPriceFn(null);
  setOracleFetch(null);
  await pool.end();
});

test('a token gives its price, with a link that opens its market', async () => {
  for (const q of ['paisa', '$PAISA', 'PAISA/USDT', 'pai']) assert.equal((await ask(5, q)).results[0]?.id, 'price:PAISA', q);
  const [c] = (await ask(5, 'PAISA')).results;
  assert.match(c.input_message_content.message_text, /PAISA.*\n💰 \$0\.0002345/);
  assert.equal(dApp(c), 'https://t.me/Sepex_bot/Sepex?startapp=spot_PAISA_USDT');
  assert.equal(startPath('spot_PAISA_USDT'), '/?section=spot&market=PAISA/USDT');
  assert.equal(startPath('spot_PAISA_USDT&x=1'), null);
  assert.ok((await ask(5, '')).results.length >= 1);
  // only what Spot lists
  assert.deepEqual((await ask(5, 'NOMARKET')).results, []);
  assert.deepEqual([usdPrice(64123.456), usdPrice(1), usdPrice(0.000000123456)], ['$64,123.46', '$1.00', '$0.0000001235']);
});

test('an ad is offered to its owner only, and shows nothing private', async () => {
  const mine = await ask(1, 'p2p');
  assert.equal(mine.is_personal, true);
  assert.deepEqual(mine.results.map((r) => r.id), [`ad:${adId}`]);
  const text = mine.results[0].input_message_content.message_text;
  for (const part of ['Selling USDT', 'Price: 71.2 AFN', 'Available: 600 USDT', 'Limit: 1,000 – 42,720 AFN', 'Payment: HesabPay', 'Kabul_Exchange ✅']) assert.ok(text.includes(part), `${part} in ${text}`);
  assert.doesNotMatch(JSON.stringify(mine), /0799123456|Rahimi|0700000000|my secret|tg_1/);
  assert.equal(dApp(mine.results[0]), `https://t.me/Sepex_bot/Sepex?startapp=ad_${adId}`);
  assert.equal(startPath(`ad_${adId}`), `/p2p#/ad/${adId}`);
  assert.equal((await ask(1, `ad ${adId}`)).results.length, 1);
  assert.equal((await ask(1, 'ad 999')).results.length, 0);
  for (const q of ['p2p', `ad ${adId}`]) {
    const other = await ask(2, q);
    assert.deepEqual([other.results.length, other.is_personal, other.button?.start_parameter], [0, true, 'p2p']);
  }
});

test('a gift is offered to its sender only, with its code and the link that opens it', async () => {
  const dir = { getUser: async (uid: string) => ({ uid, displayName: 'Ahmad' }), getUserByEmail: async () => null };
  const make = async (title: string) =>
    createGift('tg_1', { requestId: `request-${title}`, title, asset: 'USDT', kind: 'fixed', people: 10, total: '5', hours: 24 }, dir, pool, await withPin('tg_1', pool));
  await saveGiftSettings({ enabled: true, maxPeople: 100 }, 'boss', pool);
  await saveGiftAsset({ asset: 'USDT' }, 'boss', pool);
  const over = await make('Over');
  await pool.query("UPDATE gifts SET expires_at = now() - interval '1 second' WHERE public_id = $1", [over.id]);
  const g = await make('Eid');

  const other = await ask(2, 'gift');
  assert.deepEqual([other.results.length, other.is_personal, other.button?.start_parameter], [0, true, 'gift']);
  const mine = await ask(1, 'Gift');
  assert.equal(mine.is_personal, true);
  assert.deepEqual(mine.results.map((r) => r.id), [`gift:${g.id}`], 'the one that is over is not offered');
  const { message_text: text, entities } = mine.results[0].input_message_content;
  assert.match(text, /^🎁 Eid\n5 USDT for 10 people in Leema Gift on Sepex\nEqual shares\nOpen until \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
  const [e] = entities!;
  assert.equal(cleanCode(text.slice(e.offset, e.offset + e.length)), g.code);
  assert.equal(dApp(mine.results[0]), `https://t.me/Sepex_bot/Sepex?startapp=gift_${g.code}`);
  // not by guessing, nor in the answers everyone shares
  for (const q of ['', g.code, `gift ${g.id}`, g.title]) assert.ok(!JSON.stringify(await ask(2, q)).includes(g.code), q);
});

test('the link of an ad works only while the ad is open to everyone', async () => {
  const seen = () => p2p.publicAd(adId, null, pool);
  const ad = (await seen())!;
  assert.deepEqual([ad.price, ad.mine, ad.advertiser.nickname], ['71.2', false, 'Kabul_Exchange']);
  assert.equal((await p2p.publicAd(adId, 'tg_1', pool))!.mine, true);
  for (const bad of ['999', 'x', '1 OR 1=1']) assert.equal(await p2p.publicAd(bad, null, pool), null);
  const closed = async (off: () => Promise<unknown>, on: () => Promise<unknown>) => {
    await off();
    assert.equal(await seen(), null);
    assert.deepEqual(await p2p.shareableAds('tg_1', pool), []);
    await on();
    assert.ok(await seen());
  };
  const status = (s: string) => () => pool.query('UPDATE p2p_ads SET status = $1', [s]);
  await closed(status('offline'), status('online'));
  const banned = (s: string) => () => pool.query(`UPDATE p2p_profiles SET status = $1 WHERE uid = 'tg_1'`, [s]);
  await closed(banned('banned'), banned('active'));
  await closed(() => p2p.updateGlobal({ enabled: false }, 'boss', pool), () => p2p.updateGlobal({ enabled: true }, 'boss', pool));
  await closed(() => p2p.setCountry('AF', { enabled: false }, 'boss', pool), () => p2p.setCountry('AF', { enabled: true }, 'boss', pool));
});

test('a bot connected before inline mode is asked for the new updates once', async () => {
  const set: unknown[] = [];
  let allowed = ['message', 'callback_query'];
  const hook = 'https://app.sepex.test/api/telegram/webhook';
  const bot = {
    call: async (method: string, p: { url: string; allowed_updates: string[] }) => {
      if (method === 'setWebhook') set.push(p.url), (allowed = p.allowed_updates);
      return method === 'getWebhookInfo' ? { url: hook, allowed_updates: allowed } : {};
    },
  } as unknown as Tg;
  await botStatus(true, bot);
  await botStatus(true, bot);
  assert.deepEqual([set, allowed.includes('inline_query')], [[hook], true]);
});

test('Share writes the bot into a chat, or sends the link where inline mode is off', () => {
  const did: string[] = [];
  const run = (webApp: unknown) => {
    (globalThis as { window?: unknown }).window = { Telegram: webApp ? { WebApp: webApp } : undefined, open: (u: string) => did.push(`tab ${u}`) };
    shareAd('12', 'https://t.me/Sepex_bot/Sepex?startapp=ad_12', 'Selling USDT');
  };
  const link = 'https://t.me/share/url?url=https%3A%2F%2Ft.me%2FSepex_bot%2FSepex%3Fstartapp%3Dad_12&text=Selling%20USDT';
  const openTelegramLink = (u: string) => did.push(`telegram ${u}`);
  try {
    run({ initData: 'x', openTelegramLink, switchInlineQuery: (q: string) => did.push(`inline ${q}`) });
    run({ initData: 'x', openTelegramLink, switchInlineQuery: () => { throw new Error('WebAppInlineModeDisabled'); } });
    run(null);
  } finally {
    delete (globalThis as { window?: unknown }).window;
  }
  assert.deepEqual(did, ['inline ad 12', `telegram ${link}`, `tab ${link}`]);
});
