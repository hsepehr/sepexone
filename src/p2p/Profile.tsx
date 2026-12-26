import React, { useCallback, useEffect, useState } from 'react';
import { BadgeCheck, Globe2, Trash2 } from 'lucide-react';
import { api, COUNTRIES, country, countryName, CURRENCIES, currencyFlag, type Me, type MethodTag } from './lib';
import { Badge, Btn, Card, Empty, ErrorText, Field, Input, Modal, Notice, Select, TextArea, useL } from './ui';

export interface MyMethod {
  id: string;
  methodId: string;
  name: string;
  kind: string;
  color: string;
  country: string;
  accountLabel: string;
  methodStatus: 'approved' | 'pending' | 'rejected' | 'disabled';
  accountName: string;
  accountNumber: string;
  extra: string | null;
}

/** First-time P2P setup: nickname, country (from KYC when it can be read) and display currency. */
export function SetupProfile({ me, onDone }: { me: Me; onDone: () => void }) {
  const { L, fa } = useL();
  const [nickname, setNickname] = useState('');
  const [cc, setCc] = useState(me.kyc.country || me.suggested.country || '');
  const [fiat, setFiat] = useState(me.suggested.fiat);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (cc) setFiat(country(cc)?.currency || 'USD');
  }, [cc]);
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      await api('/api/p2p/profile', { nickname, country: cc, fiat });
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card className="mx-auto max-w-md p-6">
      <h2 className="text-lg font-bold">{L('Set up your P2P profile', 'پروفایل پی‌تو‌پی خود را بسازید')}</h2>
      <p className="mt-1 text-sm text-slate-400">{L('Other traders see only your nickname, never your email or name.', 'بقیه فقط نام کاربری شما را می‌بینند، نه ایمیل یا نامتان.')}</p>
      <Field className="mt-4" label={L('Nickname', 'نام کاربری')} hint={L('3-20 letters, digits, _ or . — cannot be changed later.', '۳ تا ۲۰ حرف لاتین، عدد، _ یا . — بعداً قابل تغییر نیست.')}>
        <Input value={nickname} onChange={(e) => setNickname(e.target.value)} dir="ltr" maxLength={20} />
      </Field>
      <Field className="mt-3" label={L('Country', 'کشور')} hint={me.kyc.country ? L('Taken from your verified identity.', 'از احراز هویت شما گرفته شد.') : L('Only an admin can change it later.', 'بعداً فقط ادمین می‌تواند تغییر دهد.')}>
        <Select value={cc} onChange={(e) => setCc(e.target.value)} disabled={Boolean(me.kyc.country)}>
          <option value="">{L('Choose…', 'انتخاب کنید…')}</option>
          {COUNTRIES.map((c) => (
            <option key={c.code} value={c.code}>
              {c.flag} {fa ? c.nameFa : c.name}
            </option>
          ))}
        </Select>
      </Field>
      <Field className="mt-3" label={L('Preferred currency', 'ارز پیش‌فرض')}>
        <Select value={fiat} onChange={(e) => setFiat(e.target.value)}>
          {CURRENCIES.map((c) => (
            <option key={c.code} value={c.code}>
              {currencyFlag(c.code)} {c.code} · {fa ? c.nameFa : c.name}
            </option>
          ))}
        </Select>
      </Field>
      <ErrorText>{error}</ErrorText>
      <Btn className="mt-5 w-full py-3" busy={busy} disabled={!nickname || !cc} onClick={save}>
        {L('Continue', 'ادامه')}
      </Btn>
    </Card>
  );
}

/** Shown when the user's country is not open for P2P: they can ask the admin to add it. */
export function CountryClosed({ me, onDone }: { me: Me; onDone: () => void }) {
  const { L, fa } = useL();
  const cc = me.profile?.country || me.suggested.country || '';
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = me.countryRequests.find((r) => r.country === cc && r.status === 'open');
  const send = async () => {
    setBusy(true);
    setError('');
    try {
      await api('/api/p2p/country-request', { country: cc, message });
      onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card className="mx-auto max-w-md p-6 text-center">
      <Globe2 className="mx-auto h-10 w-10 text-slate-500" />
      <h2 className="mt-3 text-lg font-bold">
        {L('P2P is not open in', 'پی‌تو‌پی هنوز باز نیست در')} {country(cc)?.flag} {countryName(cc, fa)}
      </h2>
      <p className="mt-2 text-sm leading-7 text-slate-400">
        {L('We open countries one by one after checking local payment methods. Ask us to add yours.', 'کشورها را بعد از بررسی روش‌های پرداخت محلی یکی‌یکی باز می‌کنیم. درخواست اضافه شدن کشور خود را بفرستید.')}
      </p>
      {pending ? (
        <Badge tone="yellow" className="mt-4">{L('Your request is waiting for review', 'درخواست شما در انتظار بررسی است')}</Badge>
      ) : (
        <>
          <TextArea className="mt-4" placeholder={L('Which payment methods do people use there? (optional)', 'مردم آنجا از چه روش‌های پرداختی استفاده می‌کنند؟ (اختیاری)')} value={message} onChange={(e) => setMessage(e.target.value)} maxLength={500} />
          <ErrorText>{error}</ErrorText>
          <Btn className="mt-3 w-full" busy={busy} onClick={send}>
            {L('Ask to add my country', 'درخواست اضافه شدن کشورم')}
          </Btn>
        </>
      )}
    </Card>
  );
}

export function ProfilePage({ me, onChanged }: { me: Me; onChanged: () => void }) {
  const { L, fa } = useL();
  const p = me.profile!;
  const [methods, setMethods] = useState<MyMethod[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [proposing, setProposing] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    api<{ methods: MyMethod[] }>('/api/p2p/my/methods')
      .then((r) => setMethods(r.methods))
      .catch((e) => setError((e as Error).message));
  }, []);
  useEffect(load, [load]);
  const remove = async (id: string) => {
    if (!confirm(L('Remove this payment account?', 'این حساب پرداخت حذف شود؟'))) return;
    try {
      await api(`/api/p2p/my/methods/${id}/delete`, {});
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const setFiat = async (fiat: string) => {
    await api('/api/p2p/profile', { fiat }).catch(() => {});
    onChanged();
  };

  return (
    <div className="mx-auto max-w-3xl space-y-4">
      <Card className="p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 text-xl font-bold">
              {p.nickname}
              {p.merchant && <BadgeCheck className="h-5 w-5 text-amber-400" />}
            </div>
            <div className="mt-1 text-sm text-slate-400">
              {country(p.country)?.flag} {countryName(p.country, fa)} · {L('KYC', 'احراز هویت')}:{' '}
              {me.kyc.status === 'verified' ? <Badge tone="green">{L('Verified', 'تأیید شده')}</Badge> : <Badge tone="yellow">{me.kyc.status}</Badge>}
            </div>
          </div>
          <a href={`#/advertiser/${encodeURIComponent(p.nickname)}`} className="text-sm text-emerald-300 hover:underline">
            {L('View public profile', 'نمایش پروفایل عمومی')}
          </a>
        </div>
        <Field className="mt-4 max-w-xs" label={L('Preferred currency', 'ارز پیش‌فرض')}>
          <Select value={p.fiat} onChange={(e) => setFiat(e.target.value)}>
            {CURRENCIES.map((c) => (
              <option key={c.code} value={c.code}>
                {currencyFlag(c.code)} {c.code} · {fa ? c.nameFa : c.name}
              </option>
            ))}
          </Select>
        </Field>
      </Card>

      <Card className="p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-bold">{L('My payment accounts', 'حساب‌های دریافت من')}</h3>
          <div className="flex gap-2">
            <Btn kind="ghost" className="py-1.5" onClick={() => setProposing(true)}>
              {L('Suggest a method', 'پیشنهاد روش جدید')}
            </Btn>
            <Btn className="py-1.5" onClick={() => setAdding(true)}>
              + {L('Add', 'افزودن')}
            </Btn>
          </div>
        </div>
        <p className="mb-3 text-xs leading-6 text-slate-500">
          {L(`Accounts must be in your verified name (${me.kyc.name || '—'}). Buyers pay you directly; Sepex never receives the money.`, `حساب‌ها باید به نام احراز شده شما (${me.kyc.name || '—'}) باشد. خریدار مستقیم به شما پرداخت می‌کند و سیپیکس پول را دریافت نمی‌کند.`)}
        </p>
        <ErrorText>{error}</ErrorText>
        <div className="divide-y divide-[#151f36]">
          {methods?.map((m) => (
            <div key={m.id} className="flex items-center justify-between gap-3 py-3">
              <div className="min-w-0" style={{ borderInlineStart: `3px solid ${m.color}`, paddingInlineStart: 10 }}>
                <div className="font-semibold">
                  {m.name} <span className="text-xs text-slate-500">{country(m.country)?.flag}</span>{' '}
                  {m.methodStatus !== 'approved' && <Badge tone={m.methodStatus === 'pending' ? 'yellow' : 'red'}>{m.methodStatus === 'pending' ? L('Waiting for approval', 'در انتظار تأیید') : L('Not accepted', 'تأیید نشد')}</Badge>}
                </div>
                <div className="text-sm text-slate-400">
                  {m.accountName} · <span dir="ltr">{m.accountNumber}</span>
                  {m.extra ? ` · ${m.extra}` : ''}
                </div>
              </div>
              <button onClick={() => remove(m.id)} className="text-slate-500 hover:text-rose-300">
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          ))}
          {methods?.length === 0 && <Empty>{L('No payment accounts yet.', 'هنوز حساب پرداختی ندارید.')}</Empty>}
        </div>
      </Card>

      {me.countryRequests.length > 0 && (
        <Card className="p-5">
          <h3 className="mb-2 font-bold">{L('My country requests', 'درخواست‌های کشور من')}</h3>
          {me.countryRequests.map((r, i) => (
            <div key={i} className="flex justify-between py-1.5 text-sm">
              <span>
                {country(r.country)?.flag} {countryName(r.country, fa)}
              </span>
              <Badge tone={r.status === 'approved' ? 'green' : r.status === 'open' ? 'yellow' : 'red'}>{r.status}</Badge>
            </div>
          ))}
        </Card>
      )}

      {adding && (
        <AddAccount
          me={me}
          onClose={() => setAdding(false)}
          onSaved={() => {
            setAdding(false);
            load();
          }}
        />
      )}
      {proposing && (
        <ProposeMethod
          me={me}
          onClose={() => setProposing(false)}
          onSaved={() => {
            setProposing(false);
            load();
          }}
        />
      )}
    </div>
  );
}

function AddAccount({ me, onClose, onSaved }: { me: Me; onClose: () => void; onSaved: () => void }) {
  const { L, fa } = useL();
  const [cc, setCc] = useState(me.profile!.country);
  const [list, setList] = useState<Array<MethodTag & { country: string; account_label: string }>>([]);
  const [methodId, setMethodId] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [extra, setExtra] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<{ methods: Array<MethodTag & { country: string; account_label: string }> }>(`/api/p2p/methods?country=${cc}`)
      .then((r) => setList(r.methods))
      .catch(() => setList([]));
  }, [cc]);
  const chosen = list.find((m) => m.id === methodId);
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      await api('/api/p2p/my/methods', { methodId, accountNumber, extra });
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={L('Add payment account', 'افزودن حساب پرداخت')} onClose={onClose}>
      <Field label={L('Country', 'کشور')}>
        <Select value={cc} onChange={(e) => (setCc(e.target.value), setMethodId(''))}>
          {me.countries.map((c) => (
            <option key={c.code} value={c.code}>
              {country(c.code)?.flag} {countryName(c.code, fa)}
            </option>
          ))}
        </Select>
      </Field>
      <Field className="mt-3" label={L('Method', 'روش')} hint={list.length === 0 ? L('No approved methods here yet. You can suggest one.', 'هنوز روش تأییدشده‌ای نیست. می‌توانید پیشنهاد دهید.') : undefined}>
        <Select value={methodId} onChange={(e) => setMethodId(e.target.value)}>
          <option value="">{L('Choose…', 'انتخاب کنید…')}</option>
          {list.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </Select>
      </Field>
      <Field className="mt-3" label={L('Account holder', 'نام صاحب حساب')}>
        <Input value={me.kyc.name || ''} disabled />
      </Field>
      <Field className="mt-3" label={chosen?.account_label || L('Account number', 'شماره حساب')}>
        <Input value={accountNumber} onChange={(e) => setAccountNumber(e.target.value)} dir="ltr" maxLength={80} />
      </Field>
      <Field className="mt-3" label={L('Extra details (optional)', 'جزئیات بیشتر (اختیاری)')}>
        <Input value={extra} onChange={(e) => setExtra(e.target.value)} maxLength={200} placeholder={L('Branch, IBAN, city…', 'شعبه، IBAN، شهر…')} />
      </Field>
      <ErrorText>{error}</ErrorText>
      <Btn className="mt-4 w-full py-3" busy={busy} disabled={!methodId || !accountNumber} onClick={save}>
        {L('Save', 'ذخیره')}
      </Btn>
    </Modal>
  );
}

function ProposeMethod({ me, onClose, onSaved }: { me: Me; onClose: () => void; onSaved: () => void }) {
  const { L, fa } = useL();
  const [cc, setCc] = useState(me.profile!.country);
  const [name, setName] = useState('');
  const [kind, setKind] = useState('mobile_wallet');
  const [accountLabel, setAccountLabel] = useState('');
  const [website, setWebsite] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      await api('/api/p2p/methods/propose', { country: cc, name, kind, accountLabel, website });
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={L('Suggest a payment method', 'پیشنهاد روش پرداخت')} onClose={onClose}>
      <Notice tone="blue">
        {L('Our team checks that the provider is licensed or well known in that country before approving it.', 'تیم ما قبل از تأیید بررسی می‌کند که این شرکت در آن کشور ثبت‌شده یا شناخته‌شده باشد.')}
      </Notice>
      <Field className="mt-3" label={L('Country', 'کشور')}>
        <Select value={cc} onChange={(e) => setCc(e.target.value)}>
          {me.countries.map((c) => (
            <option key={c.code} value={c.code}>
              {country(c.code)?.flag} {countryName(c.code, fa)}
            </option>
          ))}
        </Select>
      </Field>
      <Field className="mt-3" label={L('Name', 'نام')}>
        <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} placeholder="JazzCash, HesabPay, Wise…" />
      </Field>
      <Field className="mt-3" label={L('Type', 'نوع')}>
        <Select value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="mobile_wallet">{L('Mobile wallet', 'کیف پول موبایلی')}</option>
          <option value="bank">{L('Bank transfer', 'انتقال بانکی')}</option>
          <option value="remittance">{L('Remittance / hawala', 'حواله')}</option>
          <option value="cash">{L('Cash in person', 'نقد حضوری')}</option>
          <option value="other">{L('Other', 'دیگر')}</option>
        </Select>
      </Field>
      <Field className="mt-3" label={L('Account field name', 'نام فیلد حساب')}>
        <Input value={accountLabel} onChange={(e) => setAccountLabel(e.target.value)} maxLength={40} placeholder={L('Phone number, IBAN…', 'شماره تلفن، IBAN…')} />
      </Field>
      <Field className="mt-3" label={L('Official website', 'وب‌سایت رسمی')}>
        <Input value={website} onChange={(e) => setWebsite(e.target.value)} maxLength={200} dir="ltr" placeholder="https://" />
      </Field>
      <ErrorText>{error}</ErrorText>
      <Btn className="mt-4 w-full py-3" busy={busy} disabled={name.trim().length < 2} onClick={save}>
        {L('Send for review', 'ارسال برای بررسی')}
      </Btn>
    </Modal>
  );
}
