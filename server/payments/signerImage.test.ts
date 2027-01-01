// The signer's image holds only what Dockerfile.signer copies, and runs on plain node. This starts the signer from
// exactly those files, so an import from outside them fails here and not when it is deployed.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });

test('the signer starts from the files its image contains', { timeout: 60_000 }, async () => {
  const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile.signer'), 'utf8');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signer-image-'));
  try {
    for (const [, args] of dockerfile.matchAll(/^COPY (.+)$/gm)) {
      for (const from of args.trim().split(/\s+/).slice(0, -1)) fs.cpSync(path.join(root, from), path.join(dir, from), { recursive: true });
    }
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(dir, 'node_modules'));
    const [cmd, ...args] = JSON.parse(/^CMD (.+)$/m.exec(dockerfile)![1]) as string[];
    const port = await freePort();
    // no keys and a database nobody answers on: it must still listen, as Cloud Run expects
    const child = spawn(cmd === 'node' ? process.execPath : cmd, args, {
      cwd: dir,
      env: { PATH: process.env.PATH, NODE_ENV: 'production', PORT: String(port), SIGNER_ON_DEMAND: '1', MARKET_MAKER: 'off', DATABASE_URL: 'postgres://x:x@127.0.0.1:1/x' },
    });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    try {
      let body = '';
      for (let i = 0; i < 100 && !body && child.exitCode === null; i++) {
        await new Promise((r) => setTimeout(r, 300));
        body = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text(), () => '');
      }
      assert.equal(body, 'ok', `the signer did not start:\n${output}`);
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
