import React from 'react';
import { LEGAL, LEGAL_PUBLISHED, type LegalPageId } from './content';

/** Links to the legal pages; nothing until the texts are approved (LEGAL_PUBLISHED). */
export function LegalLinks({ fa, className = '' }: { fa: boolean; className?: string }) {
  if (!LEGAL_PUBLISHED) return null;
  return (
    <nav aria-label={fa ? 'قوانین و تماس' : 'Legal and contact'} className={`flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-slate-500 ${className}`}>
      {(Object.keys(LEGAL) as LegalPageId[]).map((id) => (
        <a key={id} href={`/${id}`} className="hover:text-slate-200">
          {fa ? LEGAL[id].title.fa : LEGAL[id].title.en}
        </a>
      ))}
    </nav>
  );
}
