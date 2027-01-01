import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LANGS } from './page.mjs';

const dist = path.join(import.meta.dirname, 'dist');
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8' };
const appUrl = (process.env.APP_URL || 'https://app.sepex.fi').replace(/\/+$/, '');
const codes = LANGS.map((l) => l.code);

/** The visitor's language: the one they picked here before, else the first one of their browser that we have. */
export function pickLanguage(cookie = '', accept = '') {
  const saved = /(?:^|;\s*)lang=([a-z]{2})(?:;|$)/.exec(cookie)?.[1];
  if (codes.includes(saved)) return saved;
  for (const part of accept.split(',')) {
    const code = part.trim().slice(0, 2).toLowerCase();
    if (codes.includes(code)) return code;
  }
  return 'en';
}

/**
 * sepex.fi was the exchange's own address, so old links still arrive here: invites (?ref=), gifts (?gift=),
 * ?section= pages, /p2p, /api. Anything that is not part of this site goes on to the same place in the exchange.
 */
export const belongsToExchange = (pathname, query = '') => pathname !== '/' || ['ref', 'gift', 'section', 'tab'].some((k) => new URLSearchParams(query).has(k));

// only files the build made can be served, so a path from a request never reaches the disk
const files = new Map();
if (fs.existsSync(dist)) {
  for (const f of fs.readdirSync(dist, { recursive: true, withFileTypes: true })) {
    if (!f.isFile()) continue;
    const full = path.join(f.parentPath, f.name);
    files.set(`/${path.relative(dist, full).split(path.sep).join('/')}`.replace(/index\.html$/, ''), { body: fs.readFileSync(full), type: TYPES[path.extname(full)] });
  }
}

export const server = http.createServer((req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (!req.url.startsWith('/')) return res.writeHead(400).end();
  const [pathname, query] = req.url.split('?');
  const go = (to) => res.writeHead(302, { Location: to + (query ? `?${query}` : ''), 'Cache-Control': 'no-store' }).end();
  if (files.has(`${pathname}/`)) return go(`${pathname}/`);
  const file = files.get(pathname);
  if (!file) {
    // 307 keeps the method and the body of a request
    if (belongsToExchange(pathname, query)) return res.writeHead(307, { Location: appUrl + req.url, 'Cache-Control': 'no-store' }).end();
    return go(`/${pickLanguage(req.headers.cookie, req.headers['accept-language'])}/`);
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405).end();
  const hashed = /\.[0-9a-f]{10}\.\w+$/.test(pathname);
  res.writeHead(200, { 'Content-Type': file.type, 'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'public, max-age=300' });
  res.end(req.method === 'HEAD' ? undefined : file.body);
});

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) server.listen(Number(process.env.PORT) || 8080);
