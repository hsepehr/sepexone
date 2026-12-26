/** Nickname and photo checks. No database needed: npm run test:profile */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanName, photoType, ProfileError } from './profile.ts';

test('names keep every language, Persian half-spaces and emoji', () => {
  assert.equal(cleanName('  Sawera  '), 'Sawera');
  assert.equal(cleanName('می\u200cخواهم'), 'می\u200cخواهم');
  assert.equal(cleanName('Ali 👨\u200d💻'), 'Ali 👨\u200d💻');
  assert.equal(cleanName('a \n\t b'), 'a b');
});

test('names lose hidden characters that can disguise them', () => {
  assert.equal(cleanName('Ali\u202egnp\u200b\u0000'), 'Alignp');
  assert.equal(cleanName('\u2066Sara\u2069\ufeff'), 'Sara');
});

test('names have 2 to 40 characters and at least one letter or number', () => {
  const bad = (v: unknown) => assert.throws(() => cleanName(v), (e: unknown) => e instanceof ProfileError && e.status === 400);
  bad(undefined);
  bad('');
  bad('a');
  bad('\u200c\u200c\u200c');
  bad('...');
  bad('x'.repeat(41));
  assert.equal(cleanName('x'.repeat(40)).length, 40);
});

test('photo type comes from the bytes', () => {
  assert.equal(photoType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])), 'image/jpeg');
  assert.equal(photoType(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0])), 'image/png');
  assert.equal(photoType(Buffer.from('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
  assert.equal(photoType(Buffer.from('<svg onload="alert(1)"/>')), null);
  assert.equal(photoType(Buffer.from('<html></html>')), null);
  assert.equal(photoType(Buffer.alloc(0)), null);
});
