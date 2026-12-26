/**
 * Lists the sentences of the site that a language in src/i18n/dict/ does not have yet, and the ones it no longer needs.
 *   npm run i18n:check               summary, exit code 1 when something is missing
 *   npm run i18n:check -- --list fr  the missing English sentences of one language, as JSON
 *   npm run i18n:check -- --prune    removes sentences the site no longer has
 * The admin pages and the legal texts exist in Persian and English only, so they are left out.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'vite';

const root = fileURLToPath(new URL('../src/', import.meta.url));
const dictDir = join(root, 'i18n/dict');
const PERSIAN = /[\u0600-\u06FF]/;
const skip = (p) => /(^|\/)Admin|^p2p\/admin\/|^legal\//.test(p);

const keys = new Map();
const problems = [];
const text = (n) => (n?.type === 'Literal' && typeof n.value === 'string' ? n.value : n?.type === 'TemplateLiteral' && !n.expressions.length ? n.quasis[0].value.cooked : null);
const prop = (o, name) => o.properties.find((p) => p.type === 'Property' && (p.key.name ?? p.key.value) === name)?.value;

/** Every sentence below `en` of a `{ fa, en }` table; a function counts as its template with {0}, {1}… */
function collect(n, file) {
  const s = text(n);
  if (s !== null) keys.set(s, file);
  else if (n?.type === 'ArrowFunctionExpression' && n.body.type === 'TemplateLiteral') {
    const names = n.params.map((p) => p.name);
    keys.set(n.body.quasis.map((q, i) => q.value.cooked + (i < n.body.expressions.length ? `{${names.indexOf(n.body.expressions[i].name)}}` : '')).join(''), file);
  } else if (n?.type === 'ObjectExpression') for (const p of n.properties) if ((p.key?.name ?? p.key?.value) !== 'admin') collect(p.value, file);
}

function visit(n, file) {
  if (!n || typeof n !== 'object') return;
  if (Array.isArray(n)) return n.forEach((x) => visit(x, file));
  if (n.type === 'CallExpression' && ['tr', 'trEn', 'L'].includes(n.callee.name) && n.arguments.length >= 2) {
    const pair = [text(n.arguments[0]), text(n.arguments[1])];
    const en = n.callee.name === 'tr' || (n.callee.name === 'L' && !file.startsWith('p2p/')) ? pair[1] : pair[0];
    if (en !== null) keys.set(en, file);
    else if (n.arguments.slice(0, 2).some((a) => a.type === 'TemplateLiteral')) problems.push(`${file}: a sentence is built with \${…}; write {0} and pass the value after the two sentences`);
  }
  if (n.type === 'ConditionalExpression' && ['Literal', 'TemplateLiteral'].includes(n.consequent.type) && PERSIAN.test(n.consequent.value ?? n.consequent.quasis?.map((q) => q.value.raw).join('')) && !PERSIAN.test(n.alternate.value ?? n.alternate.quasis?.map((q) => q.value.raw).join('') ?? '') && ['Literal', 'TemplateLiteral'].includes(n.alternate.type))
    problems.push(`${file}: \`fa ? … : …\` shows English in the other languages; use tr(fa, en)`);
  if (n.type === 'ObjectExpression' && prop(n, 'fa') && prop(n, 'en')) collect(prop(n, 'en'), file);
  if (n.type === 'ObjectExpression' && prop(n, 'phFa') && prop(n, 'phEn')) collect(prop(n, 'phEn'), file);
  if (n.type === 'VariableDeclarator' && n.id.name === 'EN' && n.init) collect(n.init, file);
  for (const [k, v] of Object.entries(n)) if (k !== 'type' && v && typeof v === 'object') visit(v, file);
}

for (const f of readdirSync(root, { recursive: true })) {
  const file = relative('.', f).replaceAll('\\', '/');
  if (!/\.tsx?$/.test(file) || skip(file)) continue;
  visit(parseSync(file, readFileSync(join(root, file), 'utf8')).program, file);
}

const args = process.argv.slice(2);
let missing = 0;
for (const f of readdirSync(dictDir).sort()) {
  const lang = f.replace('.json', '');
  const path = join(dictDir, f);
  const dict = JSON.parse(readFileSync(path, 'utf8'));
  const lacks = [...keys.keys()].filter((k) => !dict[k]);
  const extra = Object.keys(dict).filter((k) => !keys.has(k) && !/^(region|currency):/.test(k));
  const vars = (s) => [...new Set(s.match(/\{\d\}/g) || [])].sort().join();
  const wrong = Object.entries(dict).filter(([k, v]) => keys.has(k) && vars(k) !== vars(v));
  missing += lacks.length + wrong.length;
  if (args[0] === '--list') {
    if (args[1] === lang) console.log(JSON.stringify(lacks, null, 1));
    continue;
  }
  if (args[0] === '--prune' && extra.length) {
    for (const k of extra) delete dict[k];
    writeFileSync(path, `${JSON.stringify(dict, null, 1)}\n`);
  }
  console.log(`${lang}: ${keys.size - lacks.length}/${keys.size} translated, ${lacks.length} missing, ${extra.length} unused`);
  for (const [k] of wrong) console.log(`  values {0}, {1}… differ: ${k}`);
}
if (args[0] !== '--list') for (const p of new Set(problems)) console.log(p);
process.exitCode = missing || problems.length ? 1 : 0;
