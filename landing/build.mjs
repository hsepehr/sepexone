import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { LANGS, page } from './page.mjs';

const here = import.meta.dirname;
const dist = path.join(here, 'dist');
const appUrl = (process.env.APP_URL || 'https://app.sepex.fi').replace(/\/+$/, '');
const siteUrl = (process.env.SITE_URL || '').replace(/\/+$/, '');

fs.rmSync(dist, { recursive: true, force: true });
fs.cpSync(path.join(here, 'public'), dist, { recursive: true });

// the content's hash is in the name, so browsers can keep the file and still get a new version at once
const asset = (file) => {
  const body = fs.readFileSync(path.join(here, file));
  const { name, ext } = path.parse(file);
  const out = `${name}.${createHash('sha256').update(body).digest('hex').slice(0, 10)}${ext}`;
  fs.writeFileSync(path.join(dist, out), body);
  return `/${out}`;
};
const files = { css: asset('style.css'), js: asset('client.js') };

const read = (code) => JSON.parse(fs.readFileSync(path.join(here, 'text', `${code}.json`), 'utf8'));
const keys = Object.keys(read('en'));
for (const lang of LANGS) {
  const text = read(lang.code);
  const wrong = [...keys.filter((k) => !text[k]), ...Object.keys(text).filter((k) => !keys.includes(k))];
  if (wrong.length) throw new Error(`text/${lang.code}.json: missing or unknown: ${wrong.join(', ')}`);
  fs.mkdirSync(path.join(dist, lang.code));
  fs.writeFileSync(path.join(dist, lang.code, 'index.html'), page({ lang, t: text, appUrl, siteUrl, files }));
}
if (siteUrl) {
  const alternates = LANGS.map((l) => `<xhtml:link rel="alternate" hreflang="${l.code}" href="${siteUrl}/${l.code}/"/>`).join('');
  const urls = LANGS.map((l) => `<url><loc>${siteUrl}/${l.code}/</loc>${alternates}</url>`).join('\n');
  fs.writeFileSync(path.join(dist, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urls}\n</urlset>\n`);
  fs.writeFileSync(path.join(dist, 'robots.txt'), `User-agent: *\nAllow: /\n\nSitemap: ${siteUrl}/sitemap.xml\n`);
}
console.log(`landing: ${LANGS.length} languages, links to ${appUrl}`);
