/** Security alerts by email. Needs no database: npm run test:mail */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { beforeEach, describe, test } from 'node:test';
import type { SecureRouteDeps } from '../secureRoutes.ts';
import { alertHtml, emailAlert, sendMail } from './mail.ts';
import { siteHosts, withUserLinks } from '../site.ts';
import { startPath } from '../../src/lib/telegram.ts';
import { botStatus, connectBot, type Tg } from '../telegram/api.ts';
import { alertUser, newWalletText } from './securityAlerts.ts';

const noDeps = {} as SecureRouteDeps;
const address = async () => 'user@example.org';

beforeEach(() => {
  process.env.SMTP_USER = 'alerts@example.org';
  process.env.SMTP_PASS = 'secret';
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_PORT;
});

describe('email alerts', () => {
  test('go to the address of the account', async () => {
    const out: string[][] = [];
    assert.equal(await emailAlert('a', 'hello', noDeps, address, async (to, text) => void out.push([to, text])), true);
    assert.deepEqual(out, [['user@example.org', 'hello']]);
  });

  test('nothing is sent without a mailbox or without a confirmed address', async () => {
    const send = async () => assert.fail('must not send');
    assert.equal(await emailAlert('b', 'x', noDeps, async () => null, send), false);
    delete process.env.SMTP_PASS;
    assert.equal(await emailAlert('b', 'x', noDeps, async () => assert.fail('must not look up'), send), false);
  });

  test('one account cannot use up the mailbox', async () => {
    let n = 0;
    const send = async () => void n++;
    for (let i = 0; i < 15; i++) await emailAlert('noisy', 'x', noDeps, address, send);
    assert.equal(n, 10);
    assert.equal(await emailAlert('other', 'x', noDeps, address, send), true);
  });

  test('Telegram failing does not stop the email, and the other way round', async () => {
    const down = { getAdminFirestoreDb: () => { throw new Error('down'); } } as never;
    const x = { id: 'pin_on', text: 'x' };
    const bells: string[] = [];
    const emails: string[] = [];
    await alertUser('g1', x, down, async () => true, async (uid) => void emails.push(uid), async (uid) => void bells.push(uid));
    assert.deepEqual([emails, bells], [['g1'], ['g1']]);
    const chats: string[] = [];
    const none = { getAdminFirestoreDb: () => ({ collection: () => ({ where: () => ({ get: async () => ({ docs: [] }) }) }) }) } as never;
    await alertUser('tg_44', x, none, async (id) => Boolean(chats.push(id)), async () => { throw new Error('mailbox down'); }, async () => { throw new Error('database down'); });
    assert.deepEqual(chats, ['44']);
  });

  test('the page keeps text as text and links to the site', () => {
    const html = alertHtml('Hello <b>\nline two\n\nBye', 'https://sepex.test');
    assert.match(html, /<p [^>]*>Hello &lt;b&gt;<br>line two<\/p><p [^>]*>Bye<\/p>/);
    assert.match(html, /<a href="https:\/\/sepex\.test">/);
    assert.match(newWalletText('TON', 'UQabc'), /^🔐 A new TON wallet/);
  });

  test('a Telegram message to a user ends with the Mini App and the website', () => {
    const before = { APP_URL: process.env.APP_URL, LANDING_URL: process.env.LANDING_URL, TELEGRAM_MINI_APP: process.env.TELEGRAM_MINI_APP };
    try {
      process.env.APP_URL = 'https://app.sepex.test';
      process.env.LANDING_URL = 'https://sepex.test/';
      process.env.TELEGRAM_MINI_APP = 'https://t.me/Sepex_bot/Sepex';
      const m = withUserLinks('👋 سلام <b>', 'p2p_000123456789');
      assert.equal(m.text, '👋 سلام <b>\n\ndApp | Sepex');
      assert.deepEqual(m.entities.map((e) => [m.text.slice(e.offset, e.offset + e.length), e.url]), [
        ['dApp', 'https://t.me/Sepex_bot/Sepex?startapp=p2p_000123456789'],
        ['Sepex', 'https://sepex.test'],
      ]);
      // the site understands what the server puts in the link, and nothing else
      assert.equal(startPath('p2p_000123456789'), '/p2p#/order/000123456789');
      for (const s of [null, 'gift_K7MP4QXR', 'p2p_', 'p2p_12/../admin']) assert.equal(startPath(s), null);
      delete process.env.TELEGRAM_MINI_APP;
      assert.equal(withUserLinks('x').text, 'x\n\nSepex');
      delete process.env.LANDING_URL;
      assert.equal(withUserLinks('x').entities[0].url, 'https://app.sepex.test');
      delete process.env.APP_URL;
      assert.deepEqual(withUserLinks('x'), { text: 'x', entities: [] });
    } finally {
      for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  test('messages link to whatever domain the site has', async () => {
    const none = { getAdminFirestoreDb: () => ({ collection: () => ({ where: () => ({ get: async () => ({ docs: [] }) }) }) }) } as never;
    const nothing = async () => {};
    const said: string[] = [];
    const before = { APP_URL: process.env.APP_URL, TON_PROOF_DOMAINS: process.env.TON_PROOF_DOMAINS };
    try {
      process.env.TON_PROOF_DOMAINS = 'old.example.org';
      for (const url of ['https://old.example.org', 'https://new.example.org/']) {
        process.env.APP_URL = url;
        await alertUser('tg_44', { id: 'pin_on', text: 'x' }, none, async (_id, _text, entities) => Boolean(said.push(entities!.at(-1)!.url)), nothing, nothing);
      }
      assert.deepEqual(said, ['https://old.example.org', 'https://new.example.org']);
      assert.deepEqual(siteHosts(), ['new.example.org', 'old.example.org']);

      // the bot still calls the old domain: that is this server, so it stays connected and can be moved
      process.env.TELEGRAM_BOT_TOKEN = '1:test';
      let hook = 'https://old.example.org/api/telegram/webhook';
      const tg = {
        call: async (method: string, p?: Record<string, unknown>) => {
          if (method === 'setWebhook') hook = String(p!.url);
          return method === 'getWebhookInfo' ? { url: hook } : method === 'getMyCommands' ? [] : {};
        },
        file: async () => assert.fail(),
      } as unknown as Tg;
      const old = await botStatus(true, tg);
      const moved = await connectBot(tg);
      assert.deepEqual([old.connected, old.oldDomain, moved.connected, moved.oldDomain], [true, true, true, false]);
      assert.equal(hook, 'https://new.example.org/api/telegram/webhook');
      hook = 'https://someone.example.com/api/telegram/webhook';
      const other = await botStatus(true, tg);
      assert.deepEqual([other.connected, other.otherHost], [false, 'someone.example.com']);
    } finally {
      delete process.env.TELEGRAM_BOT_TOKEN;
      for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  test('the server and the backup job write in English only', () => {
    const root = new URL('../../', import.meta.url);
    const files = ['server', 'backup', 'scripts'].flatMap((d) => readdirSync(new URL(d, root), { recursive: true }).map((f) => `${d}/${f}`));
    // letters, not digits: people may type Persian digits
    const found = files
      .filter((f) => /\.(ts|sh)$/.test(f) && !f.endsWith('.test.ts'))
      .flatMap((f) => readFileSync(new URL(f, root), 'utf8').split('\n').map((line, i) => ({ at: `${f}:${i + 1}`, line })))
      .filter(({ line }) => !/^\s*(\/\*|\*|\/\/)/.test(line) && /[\u0621-\u064A\u0671-\u06D3]/.test(line));
    assert.deepEqual(found.map((x) => x.at), []);
  });

  test('the password is never sent to a server without encryption', async () => {
    const seen: string[] = [];
    const server = net.createServer((s) => {
      s.write('220 test\r\n');
      s.on('error', () => {});
      s.on('data', (d) => {
        seen.push(String(d));
        s.write(/^EHLO/.test(String(d)) ? '250-test\r\n250 AUTH PLAIN LOGIN\r\n' : '502 no\r\n');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = String((server.address() as net.AddressInfo).port);
    await assert.rejects(sendMail('user@example.org', 'x'));
    server.close();
    assert.ok(seen.length > 0);
    assert.doesNotMatch(seen.join(''), /AUTH/);
  });

  test('the setup script and the server agree on the names', () => {
    const script = readFileSync(new URL('../../scripts/email-setup.sh', import.meta.url), 'utf8');
    for (const name of ['SMTP_USER', 'SMTP_PASS']) assert.ok(script.includes(`"${name}"`));
  });
});
