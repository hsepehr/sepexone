import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { verifyTelegramInitDataStrict, verifyTelegramLoginWidget } from '../secureRoutes';

const BOT = '123456:TEST-token';
const now = () => Math.floor(Date.now() / 1000);

function signWidget(fields: Record<string, string>) {
  const dcs = Object.keys(fields).sort().map((k) => `${k}=${fields[k]}`).join('\n');
  const key = crypto.createHash('sha256').update(BOT).digest();
  return crypto.createHmac('sha256', key).update(dcs).digest('hex');
}

test('website login widget: valid data is accepted', () => {
  const f = { id: '42', first_name: 'Ali', username: 'ali', photo_url: 'https://t.me/i/userpic/320/a.jpg', auth_date: String(now()) };
  const r = verifyTelegramLoginWidget({ ...f, id: 42, hash: signWidget(f) }, BOT, 86400);
  assert.equal(r.valid, true);
});

test('website login widget: tampered or old data is rejected', () => {
  const f = { id: '42', first_name: 'Ali', auth_date: String(now()) };
  const hash = signWidget(f);
  assert.equal(verifyTelegramLoginWidget({ ...f, first_name: 'Eve', hash }, BOT, 86400).valid, false);
  const old = { id: '42', auth_date: String(now() - 200000) };
  assert.equal(verifyTelegramLoginWidget({ ...old, hash: signWidget(old) }, BOT, 86400).valid, false);
});

test('mini app initData: valid data is accepted', () => {
  const p = new URLSearchParams({ auth_date: String(now()), user: JSON.stringify({ id: 7, first_name: 'Sara' }) });
  const dcs = [...p.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT).digest();
  p.set('hash', crypto.createHmac('sha256', secret).update(dcs).digest('hex'));
  assert.equal(verifyTelegramInitDataStrict(p.toString(), BOT, 86400).valid, true);
});
