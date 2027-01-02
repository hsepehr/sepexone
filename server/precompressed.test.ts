import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import zlib from 'node:zlib';
import express from 'express';
import { precompress } from '../scripts/precompress.mjs';
import { precompressed } from './precompressed.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'precompressed-'));
const site = path.join(dir, 'site');
const big = 'const a = 1;\n'.repeat(500);
let server: http.Server;

/** http.get, because fetch hides the encoding */
const get = (url: string, encoding: string) =>
  new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    http
      .get({ port: (server.address() as AddressInfo).port, path: url, headers: { 'accept-encoding': encoding } }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (d) => parts.push(d));
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(parts) }));
      })
      .on('error', reject);
  });

before(async () => {
  fs.mkdirSync(path.join(site, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(site, 'sub', 'big.js'), big);
  fs.writeFileSync(path.join(site, 'small.js'), 'let b;');
  fs.writeFileSync(path.join(dir, 'secret.js'), big);
  fs.writeFileSync(path.join(dir, 'secret.js.br'), 'secret');
  await precompress(site);
  const app = express();
  app.use('/s', precompressed(site, () => 'public, max-age=60'), express.static(site));
  app.use((_req, res) => void res.status(404).send('no'));
  server = await new Promise((r) => {
    const s = app.listen(0, () => r(s));
  });
});
after(() => {
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('brotli, else gzip, with the type and cache time of the file itself', async () => {
  const br = await get('/s/sub/big.js', 'gzip, deflate, br');
  assert.equal(br.headers['content-encoding'], 'br');
  assert.match(br.headers['content-type']!, /javascript/);
  assert.equal(br.headers['cache-control'], 'public, max-age=60');
  assert.match(br.headers.vary!, /Accept-Encoding/);
  assert.equal(zlib.brotliDecompressSync(br.body).toString(), big);
  const gz = await get('/s/sub/big.js', 'gzip');
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.equal(zlib.gunzipSync(gz.body).toString(), big);
});

test('a browser without compression, and a file without a copy, get the plain file', async () => {
  const plain = await get('/s/sub/big.js', 'identity');
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.match(plain.headers.vary!, /Accept-Encoding/);
  assert.equal(plain.body.toString(), big);
  assert.equal((await get('/s/small.js', 'br')).body.toString(), 'let b;');
});

test('nothing outside the folder is served', async () => {
  for (const p of ['/s/..%2fsecret.js', '/s/%2e%2e/secret.js', '/s/%zz.js']) assert.notEqual((await get(p, 'br')).body.toString(), 'secret');
});
