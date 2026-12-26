import React, { useEffect, useState } from 'react';
import { currentLanguage } from '../i18n';
import { LEGAL, LEGAL_PUBLISHED, LEGAL_UPDATED, OPERATOR, type LegalPageId } from './content';

const GAPS: Record<keyof typeof OPERATOR, { fa: string; en: string }> = {
  name: { fa: 'نام شخص یا شرکت مسئول', en: 'name of the responsible person or company' },
  country: { fa: 'کشور', en: 'country' },
  telegram: { fa: 'حساب تلگرام پشتیبانی', en: 'support Telegram account' },
  email: { fa: 'ایمیل پشتیبانی', en: 'support email' },
};

/** Text with {name}, {country}, {telegram}, {email} filled in; an empty one is a visible gap. */
function Filled({ text, fa }: { text: string; fa: boolean }) {
  return (
    <>
      {text.split(/\{(name|country|telegram|email)\}/).map((part, i) => {
        if (i % 2 === 0) return part;
        const key = part as keyof typeof OPERATOR;
        const value = OPERATOR[key];
        if (!value) {
          return (
            <mark key={i} className="rounded bg-amber-500/20 px-1.5 py-0.5 text-amber-200">
              [{fa ? GAPS[key].fa : GAPS[key].en}]
            </mark>
          );
        }
        if (key !== 'telegram' && key !== 'email') return value;
        return (
          <a key={i} dir="ltr" href={key === 'email' ? `mailto:${value}` : value} className="text-emerald-300 hover:underline">
            {value.replace('https://t.me/', '@')}
          </a>
        );
      })}
    </>
  );
}

/** Terms, privacy, risk and contact: a page of its own, readable without signing in. */
export default function LegalPage({ page }: { page: LegalPageId }) {
  // these texts exist in Persian and English only, so the button here does not change the site's language
  const [fa, setFa] = useState(() => currentLanguage() === 'fa');
  const doc = LEGAL[page];
  const title = fa ? doc.title.fa : doc.title.en;

  useEffect(() => {
    document.title = `${title} | Sepex`;
  }, [title]);
  useEffect(() => {
    document.documentElement.lang = fa ? 'fa' : 'en';
    document.documentElement.dir = fa ? 'rtl' : 'ltr';
  }, [fa]);
  useEffect(() => {
    if (LEGAL_PUBLISHED) return;
    const meta = document.createElement('meta');
    meta.name = 'robots';
    meta.content = 'noindex';
    document.head.appendChild(meta);
    return () => meta.remove();
  }, []);

  return (
    <div dir={fa ? 'rtl' : 'ltr'} className="min-h-screen bg-[#0B0F19] text-slate-200">
      <header className="border-b border-slate-800">
        <div className="mx-auto flex h-16 max-w-3xl items-center justify-between px-4">
          <a href="/" className="flex items-center gap-2 font-bold text-white">
            <img src="/sepex-icon.svg" alt="" width={32} height={32} className="h-8 w-8" />
            <span dir="ltr">Sepex</span>
          </a>
          <button
            type="button"
            onClick={() => setFa(!fa)}
            className="min-h-[36px] cursor-pointer rounded-lg border border-slate-800 bg-slate-900 px-2.5 text-xs font-medium text-slate-300 hover:text-white"
          >
            {fa ? 'EN' : 'فا'}
          </button>
        </div>
      </header>
      <main className="mx-auto max-w-3xl px-4 py-8">
        {!LEGAL_PUBLISHED && (
          <p className="mb-6 rounded-xl border border-amber-700/60 bg-amber-950/40 p-3 text-sm leading-relaxed text-amber-200">
            {fa
              ? 'پیش‌نویس: این متن هنوز تأیید نشده و اعتبار ندارد. جاهای مشخص‌شده باید کامل شود.'
              : 'Draft: this text is not approved yet and is not in force. The marked gaps still have to be filled in.'}
          </p>
        )}
        <nav className="mb-6 flex flex-wrap gap-2 text-sm">
          {(Object.keys(LEGAL) as LegalPageId[]).map((id) => (
            <a
              key={id}
              href={`/${id}`}
              aria-current={id === page ? 'page' : undefined}
              className={`rounded-full border px-3 py-1.5 ${id === page ? 'border-emerald-500/60 bg-emerald-500/10 text-emerald-300' : 'border-slate-800 text-slate-400 hover:text-white'}`}
            >
              {fa ? LEGAL[id].title.fa : LEGAL[id].title.en}
            </a>
          ))}
        </nav>
        <h1 className="text-2xl font-bold text-white">{title}</h1>
        {page !== 'contact' && (
          <p className="mt-1 text-xs text-slate-500">
            {fa ? 'آخرین تغییر: ' : 'Last changed: '}
            <span dir="ltr">{LEGAL_UPDATED}</span>
          </p>
        )}
        {doc.sections.map((s) => (
          <section key={s.h.en} className="mt-7">
            <h2 className="text-base font-semibold text-white">{fa ? s.h.fa : s.h.en}</h2>
            {s.p.map((p) => (
              <p key={p.en} className="mt-2 text-sm leading-7 text-slate-300">
                <Filled text={fa ? p.fa : p.en} fa={fa} />
              </p>
            ))}
          </section>
        ))}
      </main>
    </div>
  );
}
