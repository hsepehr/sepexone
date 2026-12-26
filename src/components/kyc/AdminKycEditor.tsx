import React, { useState } from 'react';
import { authedPost } from '../../firebase';
import { adminUploadKycFile, COUNTRIES, ID_TYPES, preparePhoto, type FileKind } from './kycApi';

export type EditableDetails = Record<'fullName' | 'idType' | 'country' | 'nationality' | 'idNumber' | 'idExpiry' | 'birthDate' | 'residenceCountry' | 'address' | 'phone' | 'email', string | null>;
type Field = keyof EditableDetails;

export const fieldLabel = (field: string, fa: boolean): string => {
  const names: Record<string, [string, string]> = {
    fullName: ['نام کامل', 'Full name'],
    idType: ['نوع مدرک', 'Document type'],
    country: ['کشور صادرکننده', 'Issuing country'],
    nationality: ['تابعیت', 'Nationality'],
    idNumber: ['شماره مدرک', 'Document number'],
    idExpiry: ['ختم اعتبار', 'Expires'],
    birthDate: ['تاریخ تولد', 'Born'],
    residenceCountry: ['کشور محل زندگی', 'Lives in'],
    address: ['آدرس', 'Address'],
    phone: ['موبایل', 'Mobile'],
    email: ['ایمیل', 'Email'],
    id_front: ['روی مدرک', 'Front'],
    id_back: ['پشت مدرک', 'Back'],
    selfie: ['ویدیوی سلفی', 'Selfie video'],
    revoke: ['لغو تأیید', 'Verification withdrawn'],
    reset: ['ثبت از نو', 'Form reset'],
  };
  return names[field]?.[fa ? 0 : 1] ?? field;
};

const FIELDS: Field[] = ['fullName', 'idType', 'country', 'idNumber', 'idExpiry', 'birthDate', 'nationality', 'phone', 'email', 'residenceCountry', 'address'];
const input = 'w-full rounded-md border border-slate-700 bg-slate-900 px-2 py-1.5 text-xs text-white outline-none focus:border-sky-500 [color-scheme:dark]';
const btn = 'rounded-md px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50 cursor-pointer';

/** An admin corrects a request, before or after approval, e.g. with a photo the user sent by chat. The server logs every change. */
export function AdminKycEditor({ uid, details, fa, onSaved, onClose }: { uid: string; details: EditableDetails; fa: boolean; onSaved: (msg: string) => Promise<void>; onClose: () => void }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [form, setForm] = useState<EditableDetails>(details);
  const [reason, setReason] = useState('');
  const [picked, setPicked] = useState<Partial<Record<FileKind, File>>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const changed = FIELDS.filter((f) => (form[f] || '') !== (details[f] || ''));
  const kinds: FileKind[] = form.idType === 'passport' ? ['id_front', 'selfie'] : ['id_front', 'id_back', 'selfie'];
  const files = kinds.filter((k) => picked[k]);

  const save = async () => {
    setBusy(true);
    setErr('');
    let saved = false;
    try {
      if (changed.length) {
        const r = await authedPost('/api/admin/kyc/details', { uid, reason, changes: Object.fromEntries(changed.map((f) => [f, form[f]])) });
        if (!r.ok) throw new Error(r.data.error || 'Failed');
        saved = true;
      }
      for (const kind of files) {
        const file = picked[kind]!;
        const data =
          kind === 'selfie'
            ? file
            : await preparePhoto(file).catch(() => {
                throw new Error(L('این عکس باز نشد. عکس JPG یا PNG انتخاب کنید.', 'This photo could not be opened. Choose a JPG or PNG.'));
              });
        await adminUploadKycFile(uid, kind, data, reason);
        saved = true;
        setPicked((p) => ({ ...p, [kind]: undefined }));
      }
      onClose();
      await onSaved(L('اصلاح شد و ثبت شد.', 'Corrected and logged.'));
    } catch (e) {
      setErr((e as Error).message);
      if (saved) await onSaved(L('بخشی از تغییرات ذخیره شد.', 'Some of the changes were saved.'));
    } finally {
      setBusy(false);
    }
  };

  const control = (f: Field) => {
    const props = { className: input, value: form[f] || '', onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setForm({ ...form, [f]: e.target.value }) };
    if (f === 'idType') return <select {...props}>{ID_TYPES.map((t) => <option key={t.id} value={t.id}>{fa ? t.fa : t.en}</option>)}</select>;
    if (f === 'country' || f === 'nationality' || f === 'residenceCountry')
      return (
        <select {...props}>
          <option value="">{L('انتخاب کنید', 'Choose')}</option>
          {COUNTRIES.map((c) => <option key={c.code} value={c.code}>{fa ? c.nameFa : c.name}</option>)}
        </select>
      );
    if (f === 'idExpiry' || f === 'birthDate') return <input {...props} type="date" dir="ltr" />;
    return <input {...props} dir={f === 'fullName' || f === 'address' ? 'auto' : 'ltr'} maxLength={300} />;
  };

  return (
    <div className="space-y-3 rounded-lg border border-sky-500/30 bg-sky-500/5 p-3">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {FIELDS.map((f) => (
          <label key={f} className={f === 'address' ? 'col-span-2' : ''}>
            <span className={`mb-1 block text-[11px] ${changed.includes(f) ? 'text-sky-300' : 'text-slate-400'}`}>{fieldLabel(f, fa)}</span>
            {control(f)}
          </label>
        ))}
      </div>
      <div className="grid gap-2 sm:grid-cols-3">
        {kinds.map((k) => (
          <label key={k} className={`cursor-pointer rounded-md border border-dashed px-2 py-2 text-center ${picked[k] ? 'border-sky-500 text-sky-200' : 'border-slate-600 text-slate-300 hover:border-slate-400'}`}>
            {picked[k] ? <bdi className="block truncate">{picked[k]!.name}</bdi> : L(`عوض کردن: ${fieldLabel(k, fa)}`, `Replace: ${fieldLabel(k, fa)}`)}
            <input type="file" className="sr-only" accept={k === 'selfie' ? 'video/*' : 'image/*'} disabled={busy} onChange={(e) => setPicked({ ...picked, [k]: e.target.files?.[0] })} />
          </label>
        ))}
      </div>
      <p className="text-[11px] text-slate-400">{L('عکس نو با نشان «ادمین اضافه کرد» دیده می‌شود. عکس قبلی کاربر تا تصمیم بعدی می‌ماند.', 'A new photo is marked “added by admin”. The user’s own photo stays until the next decision.')}</p>
      <div className="flex flex-wrap items-center gap-2">
        <input className={`${input} flex-1 min-w-48 sm:w-auto`} maxLength={300} placeholder={L('دلیل، مثلاً: کاربر عکس را در چت فرستاد', 'Reason, e.g. the user sent the photo by chat')} value={reason} onChange={(e) => setReason(e.target.value)} />
        <button type="button" disabled={busy || !reason.trim() || !(changed.length || files.length)} onClick={() => void save()} className={`${btn} bg-sky-700 hover:bg-sky-600`}>
          {busy ? L('در حال ذخیره…', 'Saving…') : L('ذخیره اصلاح', 'Save correction')}
        </button>
        <button type="button" disabled={busy} onClick={onClose} className={`${btn} bg-slate-700 hover:bg-slate-600`}>
          {L('انصراف', 'Cancel')}
        </button>
      </div>
      {err && <p role="alert" className="text-rose-300">{err}</p>}
    </div>
  );
}

/** Takes an approved verification back, or empties the form so the user registers again. */
export function AdminKycWithdraw({ canRevoke, busy, fa, onSend, onClose }: { canRevoke: boolean; busy: boolean; fa: boolean; onSend: (mode: 'revoke' | 'reset', reason: string, block: boolean) => void; onClose: () => void }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [mode, setMode] = useState<'revoke' | 'reset'>(canRevoke ? 'revoke' : 'reset');
  const [reason, setReason] = useState('');
  const [block, setBlock] = useState(canRevoke);
  const options = [
    { id: 'revoke' as const, show: canRevoke, title: L('لغو تأیید', 'Withdraw verification'), text: L('مشخصات و مدارک می‌ماند. کاربر فقط بخش اشتباه را درست می‌کند.', 'Details and documents stay. The user corrects only what was wrong.') },
    { id: 'reset' as const, show: true, title: L('ثبت از نو', 'Start over'), text: L('مشخصات و همه مدارک پاک می‌شود. کاربر فورم خالی را از نو پر می‌کند. برگشت ندارد.', 'Details and all documents are deleted. The user fills in an empty form. This cannot be undone.') },
  ];
  return (
    <div className="space-y-3 rounded-lg border border-rose-500/30 bg-rose-500/5 p-3">
      <div className="grid gap-2 sm:grid-cols-2">
        {options.filter((o) => o.show).map((o) => (
          <label key={o.id} className={`flex cursor-pointer gap-2 rounded-md border p-2 ${mode === o.id ? 'border-rose-400 bg-rose-500/10' : 'border-slate-700'}`}>
            <input type="radio" name="kyc-withdraw" className="mt-0.5" checked={mode === o.id} onChange={() => setMode(o.id)} />
            <span>
              <span className="block font-semibold text-white">{o.title}</span>
              <span className="block leading-5 text-slate-400">{o.text}</span>
            </span>
          </label>
        ))}
      </div>
      <label className="flex cursor-pointer items-center gap-2 text-slate-200">
        <input type="checkbox" checked={block} onChange={(e) => setBlock(e.target.checked)} />
        {L('تا تأیید دوباره، برداشت و ارسال از این حساب متوقف باشد', 'Pause withdrawals and sending from this account until it is verified again')}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <input className={`${input} flex-1 min-w-48 sm:w-auto`} maxLength={300} placeholder={L('دلیل (کاربر می‌بیند)', 'Reason (the user sees it)')} value={reason} onChange={(e) => setReason(e.target.value)} />
        <button type="button" disabled={busy || !reason.trim()} onClick={() => onSend(mode, reason, block)} className={`${btn} bg-rose-700 hover:bg-rose-600`}>
          {options.find((o) => o.id === mode)!.title}
        </button>
        <button type="button" disabled={busy} onClick={onClose} className={`${btn} bg-slate-700 hover:bg-slate-600`}>
          {L('انصراف', 'Cancel')}
        </button>
      </div>
    </div>
  );
}
