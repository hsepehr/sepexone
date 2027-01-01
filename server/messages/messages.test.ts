/**
 * Support chat in the Telegram bot, and admin messages to users.
 * Needs an EMPTY throwaway PostgreSQL database:
 *   TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/sepex_test npm run test:messages
 */
import assert from 'node:assert/strict';
import os from 'node:os';
import { after, before, beforeEach, describe, test } from 'node:test';
import pg from 'pg';
import { handleUpdate, type TgUpdate } from '../kyc/bot.ts';
import { runMigrations } from '../ledger/migrate.ts';
import type { Tg } from '../telegram/api.ts';
import { addAlertMessage, cleanMessage, createMessage, listMessages, markRead, moveMessages, myMessages, sendBatch, withdrawMessage } from './messages.ts';
import { setSupportChat, supportChat } from './support.ts';

const url = process.env.TEST_DATABASE_URL || '';
if (!url || /prod/i.test(url)) {
  console.error('TEST_DATABASE_URL must point to an empty throwaway database.');
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: url, max: 10 });
delete process.env.ADMIN_TELEGRAM_CHAT_ID;
process.env.APP_URL = 'https://sepex.test';
process.env.TELEGRAM_MINI_APP = 'https://t.me/Sepex_bot/Sepex';
// verification is open only with somewhere to store files
process.env.KYC_FILE_KEY = 'ab'.repeat(32);
process.env.KYC_LOCAL_DIR = os.tmpdir();

let calls: Array<{ method: string; p: Record<string, any>; id: number }> = [];
let ids = 1000;
/** Chats that answer with an error. */
const broken = new Map<string, string>();
const tg: Tg = {
  async call<T>(method: string, p: Record<string, any> = {}) {
    const error = broken.get(String(p.chat_id));
    if (error) throw new Error(`Telegram ${method}: ${error}`);
    calls.push({ method, p, id: ++ids });
    return { message_id: ids } as T;
  },
  file: async () => Buffer.alloc(0),
};
const to = (chat: number | string) => calls.filter((c) => String(c.p.chat_id) === String(chat));

before(async () => {
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(pool, () => {});
});
beforeEach(() => {
  calls = [];
  broken.clear();
});
after(() => pool.end());

describe('support chat', () => {
  const ADMIN = 900001;
  let n = 0;
  const deps = { tg, pool, uidFor: async (id: string) => `tg_${id}` };
  const send = (from: number, m: Record<string, unknown>, lang = 'en') =>
    handleUpdate({ update_id: ++n, message: { message_id: n, chat: { id: from, type: 'private' }, from: { id: from, language_code: lang, first_name: 'Sara', username: 'sara' }, ...m } } as TgUpdate, deps);
  const tap = (from: number, data: string) =>
    handleUpdate({ update_id: ++n, callback_query: { id: 'c', from: { id: from }, data, message: { message_id: 1, chat: { id: from, type: 'private' } } } }, deps);

  test('nobody is told their message arrived while no support chat is set', async () => {
    await send(11111, { text: 'hello' });
    assert.match(to(11111)[0].p.text, /not open/);
    process.env.ADMIN_TELEGRAM_CHAT_ID = '-100123'; // a group cannot answer
    assert.equal(await supportChat(pool), null);
    delete process.env.ADMIN_TELEGRAM_CHAT_ID;
    await setSupportChat(String(ADMIN), 'boss', pool);
  });

  test('a plain message goes to support, not to the menu, and the reply comes back', async () => {
    await pool.query("INSERT INTO user_account_numbers (uid, account_no) VALUES ('tg_22222', '12345678')");
    await send(22222, { text: 'سلام' }, 'fa');
    const arrived = to(ADMIN)[0];
    assert.match(arrived.p.text, /Sara @sara[\s\S]*22222[\s\S]*12345678[\s\S]*سلام/);
    assert.equal(to(22222).length, 1);
    assert.match(to(22222)[0].p.text, /Support has your message/);
    assert.equal(to(22222)[0].p.reply_markup, undefined);
    const asked = n;
    await send(22222, { text: 'second' });
    assert.equal(to(22222).length, 1, 'one confirmation for messages in a row');
    await send(ADMIN, { text: 'سلام، بفرمایید', reply_to_message: { message_id: arrived.id } });
    const answer = to(22222).at(-1)!;
    assert.match(answer.p.text, /Sepex Support[\s\S]*بفرمایید/);
    assert.equal(answer.p.reply_parameters.message_id, asked);
    assert.match(to(ADMIN).at(-1)!.p.text, /✅/);
  });

  test('photos and voice are copied both ways', async () => {
    await send(33333, { photo: [{ file_id: 'x' }] });
    const [header, copy] = to(ADMIN);
    assert.equal(copy.method, 'copyMessage');
    assert.equal(copy.p.reply_parameters.message_id, header.id);
    await send(ADMIN, { photo: [{ file_id: 'y' }], reply_to_message: { message_id: copy.id } }); // replying to the photo works too
    assert.equal(to(33333).at(-1)!.method, 'copyMessage');
    await send(33333, { text: 'x'.repeat(4000) });
    assert.equal(to(ADMIN).at(-1)!.method, 'copyMessage');
  });

  test('only the support chat can answer', async () => {
    await send(22222, { text: 'one more' });
    const id = to(ADMIN)[0].id;
    calls = [];
    await send(44444, { text: 'fake answer', reply_to_message: { message_id: id } });
    assert.equal(to(22222).length, 0);
  });

  test('the support account writing without a reply gets a hint, and failures are reported', async () => {
    await send(ADMIN, { text: 'سلام' });
    assert.equal(calls.length, 1);
    assert.match(to(ADMIN)[0].p.text, /Reply/);
    calls = [];
    await send(55555, { text: 'help' });
    const id = to(ADMIN)[0].id;
    broken.set('55555', 'Forbidden: bot was blocked by the user');
    await send(ADMIN, { text: 'hi', reply_to_message: { message_id: id } });
    assert.match(to(ADMIN).at(-1)!.p.text, /❌/);
    broken.clear();
    broken.set(String(ADMIN), 'timeout');
    await send(66666, { text: 'help' });
    assert.match(to(66666)[0].p.text, /not delivered/);
  });

  test('/start shows the menu; verification answers never go to support', async () => {
    await send(77777, { text: '/start' });
    const menu = JSON.stringify(to(77777)[0].p.reply_markup);
    assert.match(menu, /dApp.*t\.me\/Sepex_bot\/Sepex.*Sepex.*sepex\.test.*Verify my identity.*Contact support/);
    await tap(77777, 'support');
    assert.match(to(77777).at(-1)!.p.text, /Write your message/);
    await tap(77777, 'start');
    await tap(77777, 'type:passport');
    await send(77777, { text: 'Brazil' });
    assert.equal(to(ADMIN).length, 0);
    await send(77777, { text: '/support which document\nis best?' });
    assert.match(to(ADMIN)[0].p.text, /which document\nis best\?/);
    assert.ok(!to(ADMIN)[0].p.text.includes('/support'));
    assert.equal((await pool.query("SELECT step FROM kyc_bot_sessions WHERE tg_id = '77777'")).rows[0].step, 'nationality');
  });

  test('a flood stops at the limit', async () => {
    for (let i = 0; i < 22; i++) await send(88888, { text: `m${i}` });
    assert.equal(to(ADMIN).length, 20);
    assert.match(to(88888).at(-1)!.p.text, /too many|many messages/);
  });
});

describe('admin messages', () => {
  const base = { title: 'Hi', body: 'Text', inApp: true, telegram: true };
  let r = 0;
  const make = (uid: string | null, tgIds: string[] = [], o = {}) => createMessage({ ...base, uid, requestId: `request-${++r}`, ...o }, tgIds, 'boss', pool);
  const one = async (id: string) => (await listMessages({ only: id }, pool)).messages[0];

  test('input is checked', () => {
    const ok = { ...base, requestId: 'request-x' };
    assert.equal(cleanMessage(ok).title, 'Hi');
    for (const bad of [{ title: ' ' }, { body: '' }, { title: 'x'.repeat(101) }, { inApp: false, telegram: false }, { requestId: '' }]) assert.throws(() => cleanMessage({ ...ok, ...bad }));
  });

  test('one user sees only their own and everyone\'s; reading is remembered', async () => {
    const mine = await make('a');
    const all = await make(null);
    const other = await make('b');
    await make('a', ['1'], { inApp: false });
    assert.deepEqual((await myMessages('a', pool)).map((m) => [m.id, m.read]), [[all, false], [mine, false]]);
    await markRead('a', other, pool); // not theirs
    assert.equal((await myMessages('a', pool))[0].read, false);
    await markRead('a', all, pool);
    await markRead('a', mine, pool); // never goes back
    assert.ok((await myMessages('a', pool)).every((m) => m.read));
    assert.equal((await one(all)).seen, 1);
    await withdrawMessage(all, 'boss', pool);
    assert.deepEqual((await myMessages('a', pool)).map((m) => m.id), [mine]);
    await moveMessages('a', 'google-a', pool);
    assert.deepEqual((await myMessages('google-a', pool)).map((m) => m.id), [mine]);
  });

  test('Telegram: once per person, also when two pages send and the click is repeated', async () => {
    const people = Array.from({ length: 30 }, (_, i) => String(500000 + i));
    broken.set('500001', 'Forbidden: bot was blocked by the user');
    broken.set('500002', 'TimeoutError');
    const id = await make(null, [...people, people[0], 'not-an-id']);
    assert.equal(await createMessage({ ...base, uid: null, requestId: `request-${r}` }, people, 'boss', pool), id);
    await Promise.all([sendBatch(id, tg, pool), sendBatch(id, tg, pool)]);
    assert.deepEqual((await one(id)).targets, { total: 30, waiting: 0, sent: 28, unreachable: 1, failed: 1 });
    assert.equal(calls.length, 28);
    assert.equal(new Set(calls.map((c) => c.p.chat_id)).size, 28);
    await sendBatch(id, tg, pool);
    assert.equal(calls.length, 28);
  });

  test('Telegram asks for a pause: the rest waits, and can be stopped', async () => {
    broken.set('600002', 'Too Many Requests: retry after 7');
    const id = await make('c', ['600001', '600002'], { inApp: false });
    assert.deepEqual(await sendBatch(id, tg, pool), { waitSeconds: 7 });
    assert.equal((await one(id)).targets.waiting, 1);
    await withdrawMessage(id, 'boss', pool);
    broken.clear();
    await sendBatch(id, tg, pool);
    assert.equal(to('600002').length, 0);
    assert.equal((await one(id)).targets.waiting, 0);
    await assert.rejects(make('d', [], { inApp: false }), /No Telegram account/);
  });

  test('a security alert shows behind the bell of that user only, and not in the admin list', async () => {
    const before = (await listMessages({}, pool)).messages[0].id;
    await addAlertMessage('sec', { id: 'wallet_new', vars: ['TON', 'UQab…cdef'], text: 'Text' }, pool);
    const [m] = await myMessages('sec', pool);
    assert.deepEqual([m.alert, m.vars, m.read], ['wallet_new', ['TON', 'UQab…cdef'], false]);
    assert.equal((await myMessages('other', pool)).some((x) => x.id === m.id), false);
    assert.equal((await listMessages({}, pool)).messages[0].id, before);
    await assert.rejects(withdrawMessage(m.id, 'boss', pool), /already removed/);
    await markRead('sec', m.id, pool);
    assert.equal((await myMessages('sec', pool))[0].read, true);
  });

  test('the list has pages', async () => {
    for (let i = 0; i < 12; i++) await make('p');
    const first = await listMessages({}, pool);
    assert.equal(first.messages.length, 10);
    assert.equal(first.more, true);
    const second = await listMessages({ before: first.messages[9].id }, pool);
    assert.ok(BigInt(second.messages[0].id) < BigInt(first.messages[9].id));
  });
});
