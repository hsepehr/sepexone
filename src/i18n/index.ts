/**
 * Page languages. Text is written in the code as a Persian and an English sentence, `tr('سلام', 'Hello')`,
 * and the English sentence is the key for every other language (src/i18n/dict/<code>.json, loaded only when
 * that language is used). A sentence missing from a dictionary shows in English.
 *
 * Values go in as {0}, {1}…: `tr('{0} دقیقه پیش', '{0} min ago', minutes)`.
 * After adding text run `npm run i18n:check`: it lists the sentences that still need a translation.
 */
export const LANGUAGES = [
  { code: 'en', name: 'English', rtl: false, locale: 'en-GB' },
  { code: 'fa', name: 'فارسی', rtl: true, locale: 'fa-IR' },
  { code: 'ps', name: 'پښتو', rtl: true, locale: 'ps-AF-u-ca-gregory' },
  { code: 'ar', name: 'العربية', rtl: true, locale: 'ar-u-ca-gregory-nu-latn' },
  { code: 'ur', name: 'اردو', rtl: true, locale: 'ur-PK' },
  { code: 'tr', name: 'Türkçe', rtl: false, locale: 'tr-TR' },
  { code: 'ru', name: 'Русский', rtl: false, locale: 'ru-RU' },
  { code: 'fr', name: 'Français', rtl: false, locale: 'fr-FR' },
  { code: 'es', name: 'Español', rtl: false, locale: 'es-ES' },
  { code: 'id', name: 'Bahasa Indonesia', rtl: false, locale: 'id-ID' },
] as const;

export type Language = (typeof LANGUAGES)[number]['code'];
type Dict = Record<string, string>;
type Vars = Array<string | number | null | undefined>;

const STORAGE_KEY = 'sepex_lang';
const loaders = import.meta.glob<{ default: Dict }>('./dict/*.json');
const loaded: Partial<Record<Language, Dict>> = {};
let current: Language = 'en';

const isLanguage = (v: unknown): v is Language => LANGUAGES.some((l) => l.code === v);
const info = () => LANGUAGES.find((l) => l.code === current)!;

/** The language chosen before; on a first visit, the first of the browser's languages that we have. */
export function savedLanguage(): Language {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (isLanguage(saved)) return saved;
  } catch {
    /* storage blocked */
  }
  for (const l of typeof navigator === 'undefined' ? [] : navigator.languages || []) {
    const code = l.toLowerCase().split('-')[0];
    if (isLanguage(code)) return code;
    if (code === 'prs') return 'fa';
  }
  return 'en';
}

/** Loads a language's texts and makes it the page language. If they can't be loaded, the page stays in English text. */
export async function activateLanguage(lang: Language): Promise<void> {
  const load = loaders[`./dict/${lang}.json`];
  if (load && !loaded[lang]) {
    try {
      loaded[lang] = (await load()).default;
    } catch (e) {
      console.warn('[i18n] could not load', lang, e);
    }
  }
  current = lang;
  document.documentElement.lang = lang;
  document.documentElement.dir = info().rtl ? 'rtl' : 'ltr';
}

export function rememberLanguage(lang: Language) {
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    /* storage blocked */
  }
}

export const currentLanguage = () => current;
export const isRtl = () => info().rtl;
export const textDir = (): 'rtl' | 'ltr' => (info().rtl ? 'rtl' : 'ltr');

const fill = (text: string, vars: Vars) => (vars.length ? text.replace(/\{(\d)\}/g, (m, i) => (Number(i) < vars.length ? String(vars[Number(i)] ?? '') : m)) : text);

/** The sentence in the page language. */
export function tr(fa: string, en: string, ...vars: Vars): string {
  return fill(current === 'fa' ? fa : loaded[current]?.[en] || en, vars);
}
/** Same with the English sentence first, as the P2P pages write it. */
export const trEn = (en: string, fa: string, ...vars: Vars) => tr(fa, en, ...vars);
/** `trEn` for a page that is in English whatever the site language is (the admin pages have no other languages). */
export const onlyEnglish = (en: string, _fa: string, ...vars: Vars) => fill(en, vars);
/** `tr` for a stored `{ fa, en }` pair. */
export const trPair = (text: { fa: string; en: string }) => tr(text.fa, text.en);

/** A whole table of texts (strings, or functions that put values into a sentence) in the page language. */
export function trTable<T extends object>(table: { fa: { [K in keyof T]: unknown }; en: T }): T {
  if (current === 'fa') return table.fa as T;
  const dict = loaded[current];
  if (!dict) return table.en;
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return dict[v] || v;
    if (typeof v === 'function') {
      const key = v(...Array.from({ length: v.length }, (_, i) => `{${i}}`)) as string;
      return (...args: Vars) => fill(dict[key] || key, args);
    }
    if (v && typeof v === 'object' && !Array.isArray(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(table.en) as T;
}

/** Locale for dates: Persian and English keep the one the page asks for. Browsers without Pashto use English. */
export function dateLocale(fa = 'fa-IR', en = 'en-GB'): string[] {
  return current === 'fa' ? [fa] : current === 'en' ? [en] : [info().locale, 'en-GB'];
}

/** A country's or currency's name in the page language. */
export function regionName(type: 'region' | 'currency', item: { code: string; name: string; nameFa: string }): string {
  if (current === 'fa') return item.nameFa;
  if (current === 'en') return item.name;
  const own = loaded[current]?.[`${type}:${item.code}`];
  if (own) return own;
  try {
    if (Intl.DisplayNames.supportedLocalesOf([current]).length) return new Intl.DisplayNames([current], { type }).of(item.code) || item.name;
  } catch {
    /* unknown code */
  }
  return item.name;
}
