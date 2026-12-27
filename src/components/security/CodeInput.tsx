import React from 'react';
import { tr } from '../../i18n';

/** Persian and Arabic keyboards type their own digits; hidden behind dots, nobody would see why two PINs differ. */
const digits = (v: string) => v.replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0)).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/\D/g, '');

/** The input for a 6-digit code, a backup code, or the PIN (shown as dots). */
export function CodeInput({ value, onChange, backup = false, pin = false, focus = true, label }: { value: string; onChange: (v: string) => void; backup?: boolean; pin?: boolean; focus?: boolean; label?: string }) {
  return (
    <input
      value={value}
      onChange={(e) => onChange(pin ? digits(e.target.value).slice(0, 6) : e.target.value.slice(0, 14))}
      autoFocus={focus}
      dir="ltr"
      inputMode={backup ? 'text' : 'numeric'}
      autoComplete={backup || pin ? 'off' : 'one-time-code'}
      aria-label={label ?? (backup ? tr('کد پشتیبان', 'Backup code') : tr('کد', 'Code'))}
      placeholder={backup ? 'ABCDE-FGHIJ' : pin ? '••••••' : '000000'}
      // not type="password": browsers would offer to save it as the site's password
      style={pin ? ({ WebkitTextSecurity: 'disc' } as React.CSSProperties) : undefined}
      className={`w-full rounded-2xl border border-slate-700 bg-[#0B0F19] px-4 py-4 text-center font-mono-num text-white placeholder:text-slate-700 focus:border-emerald-500 focus:outline-none ${backup ? 'text-xl tracking-widest' : 'text-3xl tracking-[0.35em]'}`}
    />
  );
}
/** Six digits, Persian ones too. */
export const isCode = (v: string) => /^[0-9۰-۹٠-٩]{6}$/.test(v.replace(/\s/g, ''));
export const isBackupCode = (v: string) => /^[A-Za-z2-7]{10}$/.test(v.replace(/[\s-]/g, ''));
