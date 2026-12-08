#!/usr/bin/env node
/**
 * Puts the licensed TradingView Advanced Charts files (charting_library/) in place without git.
 *
 * The repository is public, so the library never goes in it. Its folder is kept in a private Google
 * Cloud Storage bucket instead, and this script copies it from there:
 *   - before every build (npm's "prebuild" step) into public/charting_library/, which Vite copies to dist/
 *   - at server start (server.ts), into dist/charting_library/, when the build could not get it
 *
 * Where: TRADINGVIEW_LIBRARY_GCS = "<bucket>/<folder>", e.g. "sepex-one-tradingview/charting_library".
 * Access: the machine's Google service account (Firebase App Hosting: firebase-app-hosting-compute@...),
 * which needs the role "Storage Object Viewer" on that bucket. Locally, `gcloud auth login` works too.
 *
 * Never fails the build: without the files the Spot page draws its simple chart and the Futures chart
 * area stays empty, and everything else works.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MARKERS = ['charting_library.js', 'charting_library.standalone.js'];

const log = (msg) => console.log(`[charting_library] ${msg}`);

export function hasLibrary(dir) {
  return MARKERS.some((f) => fs.existsSync(path.join(dir, f)));
}

async function accessToken() {
  if (process.env.GOOGLE_OAUTH_ACCESS_TOKEN) return process.env.GOOGLE_OAUTH_ACCESS_TOKEN;
  // Google Cloud machines (Cloud Build, Cloud Run, App Hosting): the metadata server
  try {
    const r = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(3000),
    });
    if (r.ok) return (await r.json()).access_token;
  } catch {
    /* not on Google Cloud */
  }
  // a developer machine with the gcloud CLI
  try {
    return execFileSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

async function getOk(url, token) {
  const r = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200)}`);
  return r;
}

/**
 * Copies gs://<bucket>/<folder>/** into `dest`. Returns true when the library is there afterwards.
 * @param {string} dest
 * @param {string | undefined} source "<bucket>/<folder>"
 */
export async function fetchChartingLibrary(dest, source = process.env.TRADINGVIEW_LIBRARY_GCS) {
  if (hasLibrary(dest)) {
    log(`already in ${path.relative(ROOT, dest) || dest}`);
    return true;
  }
  const src = (source || '').trim().replace(/^gs:\/\//, '').replace(/\/+$/, '');
  if (!src) {
    log('not installed and TRADINGVIEW_LIBRARY_GCS is not set: skipping (see docs/tradingview-charts.md)');
    return false;
  }
  const [bucket, ...rest] = src.split('/');
  const prefix = rest.length ? `${rest.join('/')}/` : '';
  const token = await accessToken();
  if (!token) {
    log('no Google credentials here: skipping (see docs/tradingview-charts.md)');
    return false;
  }

  const base = `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(bucket)}/o`;
  const names = [];
  let pageToken = '';
  do {
    const q = new URLSearchParams({ prefix, fields: 'items(name),nextPageToken', maxResults: '1000' });
    if (pageToken) q.set('pageToken', pageToken);
    const d = await (await getOk(`${base}?${q}`, token)).json();
    for (const it of d.items || []) if (!it.name.endsWith('/')) names.push(it.name);
    pageToken = d.nextPageToken || '';
  } while (pageToken);
  if (!names.length) {
    log(`gs://${src}/ is empty`);
    return false;
  }

  // download into a temporary folder and move it in place at the end, so a half copy is never served
  const tmp = `${dest}.part-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  const root = path.resolve(tmp);
  let next = 0;
  const worker = async () => {
    while (next < names.length) {
      const name = names[next++];
      const file = path.resolve(root, name.slice(prefix.length));
      if (!file.startsWith(root + path.sep)) continue; // never write outside the folder
      const body = Buffer.from(await (await getOk(`${base}/${encodeURIComponent(name)}?alt=media`, token)).arrayBuffer());
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body);
    }
  };
  try {
    await Promise.all(Array.from({ length: 16 }, worker));
    if (!hasLibrary(tmp)) {
      log(`gs://${src}/ has no ${MARKERS[0]}: upload the charting_library folder itself`);
      return false;
    }
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(tmp, dest);
    log(`copied ${names.length} files from gs://${src}/`);
    return true;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// run as a script (npm "prebuild")
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  fetchChartingLibrary(path.join(ROOT, 'public', 'charting_library')).catch((err) => {
    log(`could not copy the library (${err.message}); the build goes on without it`);
  });
}
