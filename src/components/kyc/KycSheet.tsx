import React, { useState } from 'react';
import { Camera, Check, ChevronLeft, IdCard, Loader2, Lock } from 'lucide-react';
import { authedPost } from '../../firebase';
import { Sheet } from '../portfolio/Sheet';
import { COUNTRIES, countryLabel, ID_TYPES, idTypeLabel, latinDigits, preparePhoto, uploadKycFile, type FileKind, type KycView } from './kycApi';
import { SelfieRecorder } from './SelfieRecorder';
import { currentLanguage, dateLocale, regionName, tr, trPair } from '../../i18n';

const input =
  'w-full min-h-11 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-base sm:text-sm text-white outline-none focus:border-emerald-500 placeholder:text-slate-500 [color-scheme:dark]';

function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-xs font-medium text-slate-300">{label}</span>
      {children}
      {error ? <span role="alert" className="mt-1 block text-xs text-rose-300">{error}</span> : hint ? <span className="mt-1 block text-[11px] leading-5 text-slate-500">{hint}</span> : null}
    </label>
  );
}

const yearsAgo = (n: number) => {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - n);
  return d.toISOString().slice(0, 10);
};

/** The verification itself, in four short steps. Files are saved one by one, so a lost connection costs one file at most. */
export function KycSheet({ kyc, onClose, onChange }: { kyc: KycView; onClose: () => void; onChange: (k: KycView) => void }) {
  const L = tr;
  const [step, setStep] = useState(0);
  /** Only these files are wanted again; null = the whole form. */
  const [resend, setResend] = useState(kyc.resend);
  const [form, setForm] = useState({
    idType: ID_TYPES.some((t) => t.id === kyc.idType) ? kyc.idType! : 'passport',
    country: COUNTRIES.some((c) => c.code === kyc.country) ? kyc.country! : '',
    fullName: kyc.fullName || '',
    idNumber: kyc.idNumber || '',
    birthDate: kyc.birthDate || '',
    idExpiry: kyc.idExpiry && kyc.idExpiry > new Date().toISOString() ? kyc.idExpiry : '',
    residenceCountry: kyc.residenceCountry || '',
    address: kyc.address || '',
    phone: kyc.phone || '',
    email: kyc.email || kyc.signInEmail || '',
    nationality: kyc.nationality || '',
    note: '',
  });
  const [sent, setFiles] = useState<FileKind[]>(kyc.files);
  // photos of the rejected request count too, while it is still the same kind of document
  const files = [...sent, ...(form.idType === kyc.idType ? kyc.kept : [])];
  const [previews, setPreviews] = useState<Partial<Record<FileKind, string>>>({});
  const [uploading, setUploading] = useState<FileKind | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [err, setErr] = useState('');
  const [sending, setSending] = useState(false);

  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => {
    setForm({ ...form, [k]: e.target.value });
    setErrors({ ...errors, [k]: '' });
  };
  const countries = COUNTRIES.map((c) => ({ ...c, label: regionName('region', c) })).sort((a, b) => a.label.localeCompare(b.label, currentLanguage()));
  const photos: Array<{ kind: FileKind; title: string }> =
    form.idType === 'passport'
      ? [{ kind: 'id_front', title: L('صفحه مشخصات پاسپورت', 'Passport page with your picture') }]
      : [
          { kind: 'id_front', title: L('روی مدرک', 'Front of the document') },
          { kind: 'id_back', title: L('پشت مدرک', 'Back of the document') },
        ];

  /** The same rules as the server, in the reader's language. */
  const problems = (n: number): Record<string, string> => {
    const e: Record<string, string> = {};
    if (n === 0) {
      if (!form.country) e.country = L('کشور را انتخاب کنید', 'Choose the country');
      if (!form.nationality) e.nationality = L('تابعیت را انتخاب کنید', 'Choose your nationality');
      if ((form.fullName.match(/\p{L}/gu) || []).length < 3 || /\d/.test(latinDigits(form.fullName))) e.fullName = L('نام کامل را مثل مدرک بنویسید', 'Write your full name as it is on the document');
      if (!/^[\p{L}\p{N} ./-]{3,60}$/u.test(form.idNumber.trim()) || !/\d/.test(latinDigits(form.idNumber))) e.idNumber = L('شماره مدرک را بررسی کنید', 'Check the document number');
      if (!form.birthDate || form.birthDate < '1900-01-01') e.birthDate = L('تاریخ تولد را بنویسید', 'Enter your birth date');
      else if (form.birthDate > yearsAgo(18)) e.birthDate = L('باید حداقل ۱۸ سال داشته باشید', 'You must be at least 18 years old');
      if (!form.idExpiry && form.idType === 'passport') e.idExpiry = L('تاریخ ختم پاسپورت را بنویسید', 'Enter the expiry date of the passport');
      else if (form.idExpiry && form.idExpiry < yearsAgo(0)) e.idExpiry = L('این مدرک ختم شده است. مدرک رسمی دیگری انتخاب کنید.', 'This document has expired. Choose another official one.');
    }
    if (n === 1 && photos.some((p) => !files.includes(p.kind))) e.photos = L('همه عکس‌ها را اضافه کنید', 'Add every photo');
    if (n === 2 && !files.includes('selfie')) e.selfie = L('ویدیو را ضبط و ذخیره کنید', 'Record the video and save it');
    if (n === 3) {
      if (!form.residenceCountry) e.residenceCountry = L('کشور را انتخاب کنید', 'Choose the country');
      if (form.address.trim().length < 8) e.address = L('آدرس کامل را بنویسید', 'Write your full address');
      if (!/^\+[1-9]\d{7,14}$/.test(latinDigits(form.phone).replace(/[\s().-]/g, '').replace(/^00/, '+'))) e.phone = L('با کد کشور بنویسید، مثل +14155550123', 'Include the country code, like +14155550123');
    }
    if (n === 3 && !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>".]{2,}$/.test(form.email.trim())) e.email = L('ایمیل را بررسی کنید', 'Check the email address');
    return e;
  };

  const next = async () => {
    const e = problems(step);
    setErrors(e);
    setErr('');
    if (Object.keys(e).length) return;
    if (step < 3) return setStep(step + 1);
    await send('/api/kyc', form);
  };

  const send = async (url: string, body: Record<string, unknown>) => {
    setErr('');
    setSending(true);
    try {
      const r = await authedPost<{ kyc: KycView }>(url, body);
      if (!r.ok) throw new Error(r.data.error || 'Failed');
      onChange(r.data.kyc);
      onClose();
    } catch (e2) {
      setErr((e2 as Error).message);
    } finally {
      setSending(false);
    }
  };

  const upload = async (kind: FileKind, data: Blob) => {
    setErr('');
    setUploading(kind);
    try {
      await uploadKycFile(kind, data);
      setFiles((f) => (f.includes(kind) ? f : [...f, kind]));
      setErrors({});
    } catch (e) {
      setErr(L('ذخیره نشد: {0}', 'Not saved: {0}', (e as Error).message));
      throw e;
    } finally {
      setUploading(null);
    }
  };

  const pickPhoto = (kind: FileKind) => async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    let photo: Blob;
    try {
      photo = await preparePhoto(f);
    } catch {
      return setErr(L('این عکس باز نشد. عکس JPG یا PNG انتخاب کنید.', 'This photo could not be opened. Choose a JPG or PNG.'));
    }
    try {
      await upload(kind, photo);
      setPreviews((p) => {
        if (p[kind]) URL.revokeObjectURL(p[kind]);
        return { ...p, [kind]: URL.createObjectURL(photo) };
      });
    } catch {
      /* upload() shows why */
    }
  };

  const titles = [L('مدرک شما', 'Your document'), L('عکس مدرک', 'Photos'), L('ویدیوی سلفی', 'Selfie video'), L('تماس و آدرس', 'Contact and address')];
  const countrySelect = (k: 'country' | 'residenceCountry' | 'nationality') => (
    <select className={input} value={form[k]} onChange={set(k)}>
      <option value="">{L('انتخاب کنید', 'Choose')}</option>
      {countries.map((c) => (
        <option key={c.code} value={c.code}>
          {c.label}
        </option>
      ))}
    </select>
  );

  const photoTile = ({ kind, title }: { kind: FileKind; title: string }) => {
    const ok = files.includes(kind);
    const busy = uploading === kind;
    return (
      <label
        key={kind}
        className={`flex min-h-36 cursor-pointer flex-col items-center justify-center gap-2 overflow-hidden rounded-xl border border-dashed text-center ${ok ? 'border-emerald-500/50 bg-emerald-500/5' : 'border-slate-600 bg-slate-900/60 hover:border-slate-400'} ${uploading && !busy ? 'pointer-events-none opacity-60' : ''}`}
      >
        {previews[kind] && !busy && <img src={previews[kind]} alt="" className="max-h-52 w-full object-contain" />}
        <span className="flex items-center gap-2 px-3 py-3 text-sm font-medium text-slate-200">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : ok ? <Check className="h-4 w-4 text-emerald-400" /> : <Camera className="h-4 w-4" />}
          {title}
          {ok && !busy && <span className="text-xs text-slate-400">({L('تعویض', 'change')})</span>}
        </span>
        <input type="file" accept="image/*" className="sr-only" disabled={Boolean(uploading)} onChange={(e) => void pickPhoto(kind)(e)} />
      </label>
    );
  };

  if (resend) {
    const ready = resend.every((kind) => files.includes(kind));
    return (
      <Sheet open onClose={onClose} title={L('ارسال دوباره', 'Send again')} icon={<IdCard className="h-5 w-5 text-emerald-400" />}>
        <div className="space-y-4">
          {kyc.reviewNote && (
            <p className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs leading-5 text-amber-100">
              <bdi>{kyc.reviewNote}</bdi>
            </p>
          )}
          <p className="text-xs leading-6 text-slate-400">{L('فقط همین را دوباره بفرستید. بقیه اطلاعات شما نگه داشته شده است.', 'Send only this again. The rest of your details are kept.')}</p>
          {photos.filter((p) => resend.includes(p.kind)).map(photoTile)}
          {resend.includes('selfie') && <SelfieRecorder L={L} code={kyc.selfieCode || ''} done={files.includes('selfie')} busy={uploading === 'selfie'} onVideo={(b) => upload('selfie', b)} />}
          {err && <p role="alert" className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs leading-5 text-rose-200">{err}</p>}
          <button type="button" disabled={!ready || sending || Boolean(uploading)} onClick={() => void send('/api/kyc/resend', {})} className="inline-flex min-h-11 w-full items-center justify-center rounded-xl bg-emerald-600 px-4 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50 cursor-pointer">
            {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : L('ارسال برای بررسی', 'Send for review')}
          </button>
          <button type="button" disabled={sending || Boolean(uploading)} onClick={() => { setErr(''); setResend(null); }} className="min-h-10 w-full text-xs text-slate-400 hover:text-white cursor-pointer">
            {L('مشخصات من هم اشتباه است، همه را از نو پر می‌کنم', 'My details are wrong too, fill in everything again')}
          </button>
        </div>
      </Sheet>
    );
  }

  return (
    <Sheet open onClose={onClose} title={titles[step]} subtitle={L('مرحله {0} از ۴', 'Step {0} of 4', (step + 1).toLocaleString(dateLocale('fa')))} icon={<IdCard className="h-5 w-5 text-emerald-400" />}>
      <div className="space-y-4">
        <div className="flex gap-1.5" aria-hidden>
          {titles.map((t, i) => (
            <span key={t} className={`h-1 flex-1 rounded-full ${i <= step ? 'bg-emerald-500' : 'bg-slate-800'}`} />
          ))}
        </div>

        {step === 0 && (
          <>
            {kyc.request === 'rejected' && kyc.reviewNote && (
              <p className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs leading-5 text-amber-100">
                <bdi>{kyc.reviewNote}</bdi>
                <span className="mt-1 block text-amber-200/80">{L('اطلاعات قبلی شما پر است؛ فقط بخش اشتباه را درست کنید.', 'Your earlier details are filled in; correct only what was wrong.')}</span>
              </p>
            )}
            <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label={L('نوع مدرک', 'Document type')}>
              {ID_TYPES.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="radio"
                  aria-checked={form.idType === t.id}
                  onClick={() => setForm({ ...form, idType: t.id })}
                  className={`min-h-11 rounded-xl border px-3 py-2 text-xs font-semibold cursor-pointer ${form.idType === t.id ? 'border-emerald-500 bg-emerald-500/10 text-emerald-200' : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-500'}`}
                >
                  {trPair(t)}
                </button>
              ))}
            </div>
            <p className="text-[11px] leading-5 text-slate-500">
              {L('پاسپورت ندارید یا ختم شده؟ هر مدرک رسمی دیگر که عکس و نام شما را دارد انتخاب کنید و در مرحله آخر دلیل را بنویسید.', 'No passport, or it has expired? Choose any other official document with your photo and name, and tell us why in the last step.')}
            </p>
            <div className="grid grid-cols-2 gap-3">
              <Field label={L('کشور صادرکننده مدرک', 'Country that issued it')} error={errors.country}>{countrySelect('country')}</Field>
              <Field label={L('تابعیت', 'Nationality')} error={errors.nationality}>{countrySelect('nationality')}</Field>
            </div>
            <Field label={L('نام کامل، دقیقاً مثل مدرک', 'Full name, exactly as on the document')} error={errors.fullName}>
              <input className={input} value={form.fullName} onChange={set('fullName')} maxLength={120} autoComplete="name" />
            </Field>
            <Field label={L('شماره مدرک', 'Document number')} error={errors.idNumber}>
              <input className={input} dir="ltr" value={form.idNumber} onChange={set('idNumber')} maxLength={60} autoComplete="off" />
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label={L('تاریخ تولد (میلادی)', 'Birth date')} error={errors.birthDate}>
                <input className={input} dir="ltr" type="date" min="1900-01-01" max={yearsAgo(18)} value={form.birthDate} onChange={set('birthDate')} />
              </Field>
              <Field
                label={L('تاریخ ختم (میلادی)', 'Expiry date')}
                error={errors.idExpiry}
                hint={form.idType === 'passport' ? undefined : L('اگر ندارد، خالی بگذارید', 'Leave empty if it has none')}
              >
                <input className={input} dir="ltr" type="date" value={form.idExpiry} onChange={set('idExpiry')} />
              </Field>
            </div>
          </>
        )}

        {step === 1 && (
          <>
            <p className="text-xs leading-6 text-slate-400">{L('همه گوشه‌ها دیده شود و نوشته‌ها خوانا باشد؛ بدون سایه و بازتاب نور.', 'All corners visible and the text readable; no glare or shadow.')}</p>
            {photos.map(photoTile)}
            {errors.photos && <p role="alert" className="text-xs text-rose-300">{errors.photos}</p>}
          </>
        )}

        {step === 2 && (
          <>
            <SelfieRecorder L={L} code={kyc.selfieCode || ''} done={files.includes('selfie')} busy={uploading === 'selfie'} onVideo={(b) => upload('selfie', b)} />
            {errors.selfie && <p role="alert" className="text-xs text-rose-300">{errors.selfie}</p>}
          </>
        )}

        {step === 3 && (
          <>
            <Field label={L('کشور محل زندگی', 'Country where you live')} error={errors.residenceCountry}>{countrySelect('residenceCountry')}</Field>
            <Field label={L('آدرس محل زندگی', 'Home address')} error={errors.address}>
              <textarea className={`${input} min-h-20`} value={form.address} onChange={set('address')} maxLength={300} placeholder={L('کوچه، خانه، شهر، ولایت', 'Street, house, city, region')} autoComplete="street-address" />
            </Field>
            <Field label={L('شماره موبایل با کد کشور', 'Mobile number with country code')} error={errors.phone}>
              <input className={input} dir="ltr" type="tel" inputMode="tel" value={form.phone} onChange={set('phone')} maxLength={24} placeholder="+14155550123" autoComplete="tel" />
            </Field>
            <Field label={L('ایمیل', 'Email')} error={errors.email}>
              <input className={input} dir="ltr" type="email" inputMode="email" value={form.email} onChange={set('email')} maxLength={254} autoComplete="email" />
            </Field>
            <Field label={L('یادداشت برای بررسی‌کننده (اختیاری)', 'Note for the reviewer (optional)')}>
              <textarea className={`${input} min-h-16`} value={form.note} onChange={set('note')} maxLength={300} placeholder={L('مثلاً: پاسپورتم ختم شده و مهاجر هستم', 'For example: my passport has expired and I am a refugee')} />
            </Field>
            <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3 text-xs leading-6 text-slate-300">
              <div className="font-semibold text-white">{form.fullName}</div>
              <div>
                {idTypeLabel(form.idType)} · {countryLabel(form.country)} · <bdi className="font-mono-num">{form.idNumber}</bdi>
              </div>
            </div>
          </>
        )}

        {err && <p role="alert" className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs leading-5 text-rose-200">{err}</p>}

        <div className="flex gap-2">
          {step > 0 && (
            <button type="button" disabled={sending} onClick={() => { setErr(''); setErrors({}); setStep(step - 1); }} className="inline-flex min-h-11 items-center gap-1 rounded-xl bg-slate-800 px-4 text-sm text-slate-200 hover:bg-slate-700 disabled:opacity-50 cursor-pointer">
              <ChevronLeft className="h-4 w-4 rtl:rotate-180" /> {L('قبلی', 'Back')}
            </button>
          )}
          <button type="button" disabled={sending || Boolean(uploading)} onClick={() => void next()} className="inline-flex min-h-11 flex-1 items-center justify-center rounded-xl bg-emerald-600 px-4 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50 cursor-pointer">
            {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : step < 3 ? L('بعدی', 'Next') : L('ارسال برای بررسی', 'Send for review')}
          </button>
        </div>
        <p className="flex items-center justify-center gap-1.5 text-center text-[11px] text-slate-500">
          <Lock className="h-3 w-3 shrink-0" /> {L('مدارک رمزگذاری می‌شود و فقط تیم بررسی آن را باز می‌کند.', 'Your documents are encrypted and only the review team can open them.')}
        </p>
      </div>
    </Sheet>
  );
}
