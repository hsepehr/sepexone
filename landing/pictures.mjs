/** Makes public/share and public/steps. Run by hand, see README.md. */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { LANGS as ALL, fontOf, logo, mark } from './page.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
// all languages, or only those named: node pictures.mjs fa ru
const LANGS = ALL.filter((l) => process.argv.length < 3 || process.argv.includes(l.code));
const here = import.meta.dirname;
const app = process.env.APP_URL || 'https://app.sepex.fi';
const out = (...p) => path.join(here, 'public', ...p);
fs.mkdirSync(out('share'), { recursive: true });
fs.mkdirSync(out('steps'), { recursive: true });

const proxy = process.env.HTTPS_PROXY ? { server: process.env.HTTPS_PROXY } : undefined;
const browser = await chromium.launch({ proxy });

async function share(lang) {
  const { title } = JSON.parse(fs.readFileSync(path.join(here, 'text', `${lang.code}.json`), 'utf8'));
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, ignoreHTTPSErrors: Boolean(proxy) });
  const font = fontOf(lang);
  await page.setContent(`<html lang="${lang.code}" dir="${lang.rtl ? 'rtl' : 'ltr'}"><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=${font.replaceAll(' ', '+')}:wght@800&display=block"><style>
*{box-sizing:border-box}html{overflow:hidden}body{margin:0;width:1200px;height:630px;padding:70px 80px;display:flex;flex-direction:column;justify-content:space-between;position:relative;overflow:clip;background:#0062E0;color:#FFF;font:800 ${lang.code === 'ru' ? 66 : 76}px/1.25 '${font}'}
.back{position:absolute;fill:#1474F5;top:-40px;height:710px;inset-inline-end:-90px}
.brand{position:relative;display:flex;align-items:center;gap:22px;font-size:46px;line-height:1}.logo{width:84px;height:84px}.logo rect{fill:#FFF}.logo path{fill:#0062E0}
p{position:relative;margin:0;max-width:940px;text-wrap:balance}small{position:relative;font-size:32px}</style>
${mark('back')}<div class="brand">${logo('')}<span>Sepex</span></div><p>${title}</p><small dir="ltr" style="text-align:${lang.rtl ? 'right' : 'left'}">sepex.fi</small></html>`, { waitUntil: 'networkidle' });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: out('share', `${lang.code}.png`) });
  await page.close();
}

async function steps(lang) {
  const shot = async (n, section, top, act) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 720 }, deviceScaleFactor: 2, ignoreHTTPSErrors: Boolean(proxy) });
    await context.addInitScript((code) => localStorage.setItem('sepex_lang', code), lang.code);
    const page = await context.newPage();
    await page.goto(`${app}/?section=${section}`);
    await page.locator('header button').last().waitFor();
    await page.waitForTimeout(5000);
    const y = await act?.(page) ?? top;
    await page.screenshot({ path: out('steps', `${lang.code}-${n}.jpg`), type: 'jpeg', quality: 78, clip: { x: 0, y, width: 390, height: 430 } });
    await context.close();
  };
  await shot(1, 'swap', 0, async (page) => {
    await page.locator('header button').last().click();
    await page.waitForTimeout(1500);
    return page.evaluate(() => {
      // the white "Continue with Google" button, whatever the language
      const google = [...document.querySelectorAll('button')].find((b) => b.offsetWidth > 200 && /^(rgb\(255, 255, 255\)|#fff)/.test(getComputedStyle(b).backgroundColor));
      return Math.max(0, Math.min(720 - 430, google.getBoundingClientRect().top - 155));
    });
  });
  await shot(2, 'portfolio', 72);
  await shot(3, 'swap', 0, async (page) => {
    const amount = page.locator('input[inputmode=decimal]').first();
    await amount.fill('10');
    await page.waitForTimeout(5000);
    return (await amount.boundingBox()).y - 74;
  });
}

await Promise.all(LANGS.map(share));
for (let i = 0; i < LANGS.length; i += 3) await Promise.all(LANGS.slice(i, i + 3).map(steps));
await browser.close();
