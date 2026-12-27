import React, { useState } from 'react';
import { authedPost } from '../../firebase';
import { messagesChanged } from '../../lib/messagesChanged';
import { Notice, PrimaryButton } from '../portfolio/Sheet';
import { CodeInput, isBackupCode, isCode } from './CodeInput';
import { securePost, type Need } from './securePost';
import { tr } from '../../i18n';

export type PinMode = 'create' | 'change' | 'reset';

/** Choose the account's PIN: the first one, another one, or a new one in place of a forgotten one. */
export function PinForm({ mode, withCode = false, explain, onDone }: { mode: PinMode; withCode?: boolean; explain: (n: Need) => string; onDone: (pin: string) => void }) {
  const L = tr;
  const [current, setCurrent] = useState('');
  const [pin, setPin] = useState('');
  const [again, setAgain] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pin !== again) return setError(L('دو پین یکی نیستند.', 'The two PINs are not the same.'));
    setBusy(true);
    setError('');
    try {
      const r =
        mode === 'reset'
          ? await securePost('/api/security/pin/reset', { pin })
          : await authedPost(mode === 'change' ? '/api/security/pin/change' : '/api/security/pin', mode === 'change' ? { current, pin } : { pin, sfCode: withCode ? code : undefined });
      if (r.ok) {
        messagesChanged();
        return onDone(pin);
      }
      const n = r.data as Need;
      // securePost has already put its answers into words
      setError((mode !== 'reset' && n.need && explain(n)) || n.error || L('انجام نشد. دوباره امتحان کنید.', 'That did not work. Please try again.'));
      if (n.need === 'pin') setCurrent('');
      if (n.need === 'code') setCode('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const field = (label: string, value: string, set: (v: string) => void, focus = false) => (
    <label className="block space-y-1.5">
      <span className="block text-sm text-slate-300">{label}</span>
      <CodeInput pin value={value} onChange={set} focus={focus} label={label} />
    </label>
  );
  return (
    <form className="space-y-4" onSubmit={submit}>
      {error && <Notice kind="error">{error}</Notice>}
      {mode === 'change' && field(L('پین فعلی', 'Current PIN'), current, setCurrent, true)}
      {field(L('پین تازه، ۶ رقم', 'New PIN, 6 digits'), pin, setPin, mode !== 'change')}
      {field(L('تکرار پین تازه', 'Repeat the new PIN'), again, setAgain)}
      {withCode && (
        <label className="block space-y-1.5">
          <span className="block text-sm text-slate-300">{L('کد Google Authenticator', 'Code of your authenticator app')}</span>
          <CodeInput value={code} onChange={setCode} focus={false} />
        </label>
      )}
      <p className="text-xs leading-5 text-slate-400">{L('پین را به هیچ‌کس، حتی پشتیبانی، ندهید.', 'Never give your PIN to anyone, not even support.')}</p>
      <PrimaryButton disabled={busy || !isCode(pin) || !isCode(again) || (mode === 'change' && !isCode(current)) || (withCode && !isCode(code) && !isBackupCode(code))}>
        {L('ذخیره پین', 'Save PIN')}
      </PrimaryButton>
    </form>
  );
}
