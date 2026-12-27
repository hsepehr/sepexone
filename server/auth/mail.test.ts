/** Security alerts by email. Needs no database: npm run test:mail */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { beforeEach, describe, test } from 'node:test';
import type { SecureRouteDeps } from '../secureRoutes.ts';
import { alertHtml, emailAlert, sendMail } from './mail.ts';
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

  test('the page is right-to-left for Persian and keeps text as text', () => {
    const html = alertHtml('سلام <b>\nخط دو\n\nHello', 'https://sepex.test');
    assert.match(html, /<p dir="rtl"[^>]*>سلام &lt;b&gt;<br>خط دو<\/p><p dir="ltr"[^>]*>Hello<\/p>/);
    assert.match(newWalletText('TON', 'UQabc'), /[\u0600-\u06FF][^]*\n\n[^\u0600-\u06FF]*$/);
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
