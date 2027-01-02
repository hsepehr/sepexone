#!/usr/bin/env node
/**
 * Writes a compressed copy (.br and .gz) next to every script, style and similar text file of dist/, after the build
 * (npm's "postbuild" step). server/precompressed.ts sends those copies, so a visitor downloads about a quarter of
 * the bytes and the server spends no CPU on compressing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);
const TEXT = /\.(js|mjs|css|svg|json|wasm)$/;
/** Smaller files fit in one network packet anyway. */
const MIN_BYTES = 1024;

/** @param {string} dir */
export async function precompress(dir) {
  const files = fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && TEXT.test(f.name))
    .map((f) => path.join(f.parentPath, f.name));
  let count = 0;
  let before = 0;
  let after = 0;
  const worker = async () => {
    for (let file = files.pop(); file; file = files.pop()) {
      const body = fs.readFileSync(file);
      if (body.length < MIN_BYTES) continue;
      const [br, gz] = await Promise.all([
        brotli(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length } }),
        gzip(body, { level: 9 }),
      ]);
      if (br.length >= body.length || gz.length >= body.length) continue;
      fs.writeFileSync(`${file}.br`, br);
      fs.writeFileSync(`${file}.gz`, gz);
      count++;
      before += body.length;
      after += br.length;
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return { count, before, after };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist');
  const mb = (n) => `${(n / 1e6).toFixed(1)} MB`;
  precompress(dist)
    .then((r) => console.log(`[precompress] ${r.count} files, ${mb(r.before)} -> ${mb(r.after)}`))
    // the site works without the copies, only slower
    .catch((err) => console.warn(`[precompress] skipped: ${err.message}`));
}
