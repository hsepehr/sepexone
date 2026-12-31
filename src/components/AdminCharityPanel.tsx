/** Admin: Charity. The switch, the funds, payouts with their reports and pictures, and the tokens people can give. */
import React, { useState } from 'react';
import { ImagePlus, X } from 'lucide-react';
import { authedPost } from '../firebase';
import { photoUrl, usdText, type CharityToken, type Fund, type FundKind, type Report, type Words } from '../lib/charity';
import { newId } from '../lib/gifts';
import { toInput } from '../lib/units';
import { compressImage } from '../p2p/lib';
import { Badge, Btn, Card, Empty, ErrorText, Field, Input, Modal, Notice, Num, Select, TextArea } from '../p2p/ui';
import { TokenSelect } from './portfolio/TokenSelect';
import { securePost } from './security/SecondFactor';
import { Amount, shortTime, useLoad, usePager } from './admin/ui';

interface Payout {
  id: string;
  fund: string;
  asset: string;
  decimals: number;
  amount: string;
  returned: string;
  purpose: Words;
  place: string;
  toAccount: string | null;
  mine: boolean;
  reports: Report[];
  at: string;
}
interface Data {
  enabled: boolean;
  assets: CharityToken[];
  choices: Array<{ code: string; name: string }>;
  funds: Fund[];
  myAccount: string;
  payouts: Payout[];
}
type Lf = (en: string, fa: string) => string;
type Answer = { ok: boolean; error: string; id?: string };
type Run = (path: string, body: Record<string, unknown>, secure?: boolean) => Promise<Answer>;

const kinds = (L: Lf): Array<[FundKind, string]> => [
  ['food', L('Food', 'غذا')], ['education', L('Education', 'تعلیم و تربیه')], ['health', L('Health', 'صحت')], ['emergency', L('Emergency', 'حالت اضطراری')], ['general', L('General', 'عمومی')],
];
const amountOnly = (v: string) => v.replace(/[^\d.]/g, '');

export function AdminCharityPanel({ fa }: { fa: boolean }) {
  const L: Lf = (en, persian) => (fa ? persian : en);
  const { data, error, reload } = useLoad<Data>('/api/admin/charity');
  const [open, setOpen] = useState<{ what: 'fund'; fund?: Fund } | { what: 'pay'; fund: Fund } | { what: 'report' | 'return'; payout: Payout } | { what: 'remove'; report: Report } | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const { rows, pager } = usePager(data?.payouts ?? []);

  const run: Run = async (path, body, secure) => {
    const r = await (secure ? securePost : authedPost)<{ error?: string; id?: string }>(`/api/admin/charity/${path}`, body).catch((e: Error) => ({ ok: false, data: { error: e.message, id: undefined } }));
    if (r.ok) await reload();
    return { ok: r.ok, error: r.ok ? '' : r.data.error || L('Failed', 'انجام نشد'), id: r.data.id };
  };
  /** for the buttons of the page itself; forms show their own errors */
  const quick = async (path: string, body: Record<string, unknown>) => {
    setBusy(true);
    setProblem((await run(path, body)).error);
    setBusy(false);
  };
  if (!data) return <Card className="p-5 text-sm text-slate-400">{error || L('Loading…', 'در حال بارگذاری…')}</Card>;
  const close = () => setOpen(null);
  const titleOf = (id: string) => { const f = data.funds.find((x) => x.id === id); return f ? L(f.title.en, f.title.fa) : ''; };

  return (
    <div className="space-y-5">
      <Card className="space-y-3 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 font-bold">{L('Charity', 'خیریه')} {data.enabled ? <Badge tone="green">{L('On', 'روشن')}</Badge> : <Badge tone="yellow">{L('Off', 'خاموش')}</Badge>}</div>
          <Btn kind={data.enabled ? 'danger' : 'primary'} disabled={busy} onClick={() => void quick('settings', { enabled: !data.enabled })}>{data.enabled ? L('Turn off', 'خاموش کردن') : L('Turn on', 'روشن کردن')}</Btn>
        </div>
        <p className="text-sm leading-7 text-slate-400">{L('While it is off nobody can donate. The public page and all records stay visible, and you can still pay out.', 'وقتی خاموش است، کسی کمک نمی‌تواند. صفحهٔ عمومی و تمام ثبت‌ها دیده می‌شود و شما باز هم پرداخت می‌توانید.')}</p>
        {problem && <ErrorText>{problem}</ErrorText>}
      </Card>

      <Card>
        <div className="flex items-center justify-between gap-3 px-5 py-4">
          <h3 className="font-bold">{L('Funds', 'صندوق‌ها')}</h3>
          <Btn kind="ghost" onClick={() => setOpen({ what: 'fund' })}>{L('New fund', 'صندوق نو')}</Btn>
        </div>
        {!data.funds.length && <Empty>{L('No funds yet', 'هنوز صندوقی نیست')}</Empty>}
        <ul>
          {data.funds.map((f) => (
            <li key={f.id} className="space-y-2 border-t border-[#1c2742] px-5 py-4 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <bdi className="font-bold">{L(f.title.en, f.title.fa)}</bdi>
                {f.status === 'open' ? <Badge tone="green">{L('Open', 'باز')}</Badge> : f.status === 'closed' ? <Badge>{L('Closed', 'بسته')}</Badge> : <Badge tone="yellow">{L('Draft, only admins see it', 'پیش‌نویس، فقط ادمین می‌بیند')}</Badge>}
                {f.zakat && <Badge tone="blue">{L('Zakat', 'زکات')}</Badge>}
                {!f.matches && <Badge tone="red">{L('Sums differ, check the ledger', 'جمع‌ها برابر نیست، دفتر را ببینید')}</Badge>}
              </div>
              <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-slate-400">
                <span>{L('Raised', 'جمع شده')}: <Num className="text-white">{usdText(f.raisedUsd)}</Num></span>
                <span>{L('Paid out', 'پرداخت شده')}: <Num className="text-white">{usdText(f.paidUsd)}</Num></span>
                <span>{L('Donors', 'کمک‌کننده')}: <Num className="text-white">{f.donors}</Num></span>
                <span>{L('In the fund', 'در صندوق')}: {f.assets.length ? f.assets.map((a) => <Amount key={a.asset} units={a.left} decimals={a.decimals} asset={a.asset} className="me-2 text-white" />) : '0'}</span>
              </div>
              <div className="flex flex-wrap gap-2">
                <Btn className="!px-3 !py-1.5 text-xs" disabled={busy || !f.assets.some((a) => a.left !== '0')} onClick={() => setOpen({ what: 'pay', fund: f })}>{L('Pay out', 'پرداخت از صندوق')}</Btn>
                <Btn kind="ghost" className="!px-3 !py-1.5 text-xs" onClick={() => setOpen({ what: 'fund', fund: f })}>{L('Edit', 'تغییر')}</Btn>
                <Btn kind="ghost" className="!px-3 !py-1.5 text-xs" disabled={busy} onClick={() => void quick('fund/status', { id: f.id, status: f.status === 'open' ? 'closed' : 'open' })}>
                  {f.status === 'open' ? L('Stop donations', 'بستن کمک') : L('Open for donations', 'باز کردن برای کمک')}
                </Btn>
              </div>
            </li>
          ))}
        </ul>
      </Card>

      <Card>
        <h3 className="px-5 py-4 font-bold">{L('Payouts and reports', 'پرداخت‌ها و گزارش‌ها')}</h3>
        {!rows.length && <Empty>{L('No payouts yet', 'هنوز پرداختی نیست')}</Empty>}
        <ul>
          {rows.map((p) => (
            <li key={p.id} className="space-y-2 border-t border-[#1c2742] px-5 py-4 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <bdi className="min-w-0 break-words font-bold">{L(p.purpose.en || p.purpose.fa, p.purpose.fa || p.purpose.en)}</bdi>
                <Amount units={p.amount} decimals={p.decimals} asset={p.asset} className="font-bold text-white" />
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-400">
                <bdi>{titleOf(p.fund)}</bdi><bdi>{p.place}</bdi><span>{shortTime(p.at, fa)}</span>
                <span>{L('To account', 'به حساب')} <Num>#{p.toAccount}</Num></span>
                {p.returned !== '0' && <span>{L('Came back', 'برگشته')}: <Amount units={p.returned} decimals={p.decimals} asset={p.asset} /></span>}
                {!p.reports.some((r) => !r.removed) && <span className="text-amber-300">{L('No report yet: everyone sees "waiting for the report"', 'هنوز گزارش ندارد: همه «در انتظار گزارش» می‌بینند')}</span>}
              </div>
              {p.reports.map((r) => (
                <div key={r.id} className="space-y-2 rounded-xl border border-[#1c2742] p-3">
                  {r.removed ? <p className="text-xs text-slate-400">{L('Taken down:', 'برداشته شد:')} <bdi>{r.removed}</bdi></p> : (
                    <>
                      <p dir="auto" className="whitespace-pre-line break-words text-slate-300">{L(r.text.en || r.text.fa, r.text.fa || r.text.en)}</p>
                      <Pictures report={r} L={L} run={run} />
                      <button type="button" onClick={() => setOpen({ what: 'remove', report: r })} className="cursor-pointer text-xs text-rose-300 hover:text-rose-200">{L('Take the report down', 'برداشتن گزارش')}</button>
                    </>
                  )}
                </div>
              ))}
              <div className="flex flex-wrap gap-2">
                <Btn kind="ghost" className="!px-3 !py-1.5 text-xs" onClick={() => setOpen({ what: 'report', payout: p })}>{L('Add a report', 'افزودن گزارش')}</Btn>
                {p.mine && BigInt(p.returned) < BigInt(p.amount) && <Btn kind="ghost" className="!px-3 !py-1.5 text-xs" onClick={() => setOpen({ what: 'return', payout: p })}>{L('Return unspent money', 'برگشت پول مصرف‌نشده')}</Btn>}
              </div>
            </li>
          ))}
        </ul>
        {pager}
      </Card>

      <Tokens L={L} data={data} run={run} />

      {open?.what === 'fund' && <FundForm L={L} fund={open.fund} run={run} onClose={close} />}
      {open?.what === 'pay' && <PayForm L={L} fund={open.fund} myAccount={data.myAccount} run={run} onClose={close} />}
      {open?.what === 'report' && <ReportForm L={L} payout={open.payout} run={run} onClose={close} />}
      {open?.what === 'return' && <ReturnForm L={L} payout={open.payout} run={run} onClose={close} />}
      {open?.what === 'remove' && <RemoveForm L={L} report={open.report} run={run} onClose={close} />}
    </div>
  );
}

/** A dialog with a form: shows the error, closes when it worked. */
function FormModal({ L, title, save, onSave, onClose, disabled, children }: { L: Lf; title: string; save: string; onSave: () => Promise<Answer>; onClose: () => void; disabled?: boolean; children: React.ReactNode }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <Modal title={title} onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          const r = await onSave();
          setBusy(false);
          if (r.ok) onClose();
          else setError(r.error);
        }}
      >
        {children}
        {error && <ErrorText>{error}</ErrorText>}
        <div className="flex justify-end gap-2">
          <Btn type="button" kind="ghost" disabled={busy} onClick={onClose}>{L('Cancel', 'لغو')}</Btn>
          <Btn type="submit" busy={busy} disabled={disabled}>{save}</Btn>
        </div>
      </form>
    </Modal>
  );
}
interface FormProps {
  L: Lf;
  run: Run;
  onClose: () => void;
}

function FundForm({ L, fund: f, run, onClose }: FormProps & { fund?: Fund }) {
  const [v, setV] = useState({
    kind: f?.kind ?? 'food', zakat: f?.zakat ?? false, titleFa: f?.title.fa ?? '', titleEn: f?.title.en ?? '', aboutFa: f?.about.fa ?? '', aboutEn: f?.about.en ?? '',
    goalUsd: f?.goalUsd ? String(f.goalUsd) : '', unitUsd: f?.unit ? String(f.unit.usd) : '', unitFa: f?.unitWords.fa ?? '', unitEn: f?.unitWords.en ?? '',
  });
  const set = (k: keyof typeof v) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setV((o) => ({ ...o, [k]: e.target.value }));
  const fixed = Boolean(f?.donations);
  return (
    <FormModal L={L} title={f ? L('Edit fund', 'تغییر صندوق') : L('New fund', 'صندوق نو')} save={L('Save', 'ذخیره')} onClose={onClose} onSave={() => run('fund', { ...v, id: f?.id })}>
      <Field label={L('For what', 'برای چه')} hint={fixed ? L('People already gave to it, so the purpose is fixed.', 'مردم به آن کمک کرده‌اند، پس هدف آن عوض نمی‌شود.') : undefined}>
        <Select value={v.kind} onChange={set('kind')} disabled={fixed}>{kinds(L).map(([k, name]) => <option key={k} value={k}>{name}</option>)}</Select>
      </Field>
      <label className="flex items-start gap-3 text-sm">
        <input type="checkbox" checked={v.zakat} disabled={fixed} onChange={(e) => setV((o) => ({ ...o, zakat: e.target.checked }))} className="mt-0.5 h-5 w-5 accent-emerald-500 [color-scheme:dark]" />
        <span>{L('Zakat only', 'فقط زکات')}<span className="block text-xs leading-5 text-slate-500">{L('Zakat may only go to certain people, so keep it in a fund of its own.', 'زکات فقط به کسان معین می‌رسد، پس صندوق جدا داشته باشد.')}</span></span>
      </label>
      <Field label={L('Title in Persian', 'عنوان فارسی')}><Input dir="rtl" maxLength={80} value={v.titleFa} onChange={set('titleFa')} /></Field>
      <Field label={L('Title in English', 'عنوان انگلیسی')}><Input dir="ltr" maxLength={80} value={v.titleEn} onChange={set('titleEn')} /></Field>
      <Field label={L('Text in Persian', 'توضیح فارسی')}><TextArea dir="rtl" maxLength={1500} value={v.aboutFa} onChange={set('aboutFa')} /></Field>
      <Field label={L('Text in English', 'توضیح انگلیسی')}><TextArea dir="ltr" maxLength={1500} value={v.aboutEn} onChange={set('aboutEn')} /></Field>
      <Field label={L('Goal in USD (optional)', 'هدف به دالر (اختیاری)')}><Input dir="ltr" inputMode="decimal" value={v.goalUsd} onChange={(e) => setV((o) => ({ ...o, goalUsd: amountOnly(e.target.value) }))} /></Field>
      <Field label={L('Cost of one package in USD (optional)', 'مصرف یک بسته به دالر (اختیاری)')} hint={L('Givers then see how many packages their money buys.', 'کمک‌کننده می‌بیند با پولش چند بسته خریده می‌شود.')}>
        <Input dir="ltr" inputMode="decimal" value={v.unitUsd} onChange={(e) => setV((o) => ({ ...o, unitUsd: amountOnly(e.target.value) }))} />
      </Field>
      {v.unitUsd && (
        <>
          <Field label={L('What one package is, in Persian', 'یک بسته چیست، به فارسی')}><Input dir="rtl" maxLength={80} value={v.unitFa} onChange={set('unitFa')} /></Field>
          <Field label={L('What one package is, in English', 'یک بسته چیست، به انگلیسی')}><Input dir="ltr" maxLength={80} value={v.unitEn} onChange={set('unitEn')} /></Field>
        </>
      )}
    </FormModal>
  );
}

function PayForm({ L, fund, myAccount, run, onClose }: FormProps & { fund: Fund; myAccount: string }) {
  const held = fund.assets.filter((a) => a.left !== '0');
  const [asset, setAsset] = useState(held[0]?.asset ?? '');
  const [amount, setAmount] = useState('');
  const [purposeFa, setFa] = useState('');
  const [purposeEn, setEn] = useState('');
  const [place, setPlace] = useState('');
  const [toAccount, setTo] = useState('');
  const a = held.find((x) => x.asset === asset);
  // the same form sent twice pays once; a changed form is another payout
  const form = JSON.stringify([asset, amount, purposeFa, purposeEn, place, toAccount]);
  const [request, setRequest] = useState({ form: '', id: '' });
  const pay = () => {
    const id = request.form === form ? request.id : newId();
    setRequest({ form, id });
    return run('payout', { requestId: id, fund: fund.id, asset, amount, purposeFa, purposeEn, place, toAccount }, true);
  };
  return (
    <FormModal L={L} title={L('Pay out of the fund', 'پرداخت از صندوق')} save={L('Pay out', 'پرداخت')} onClose={onClose} onSave={pay} disabled={!amount || !place || !(purposeFa || purposeEn)}>
      <Notice tone="blue">{L('The money goes to a Sepex account that buys the help. Everyone sees the amount, purpose and place at once, and it cannot be changed or deleted.', 'پول به یک حساب Sepex می‌رود که با آن کمک خریده می‌شود. مبلغ، هدف و جای آن همان لحظه برای همه نشان داده می‌شود و عوض یا پاک نمی‌شود.')}</Notice>
      <Field label={L('Token', 'توکن')}><Select value={asset} onChange={(e) => { setAsset(e.target.value); setAmount(''); }}>{held.map((x) => <option key={x.asset}>{x.asset}</option>)}</Select></Field>
      <Field label={L('Amount', 'مبلغ')} hint={a && <button type="button" onClick={() => setAmount(toInput(BigInt(a.left), a.decimals))} className="cursor-pointer text-sky-300">{L('In the fund', 'در صندوق')}: <Amount units={a.left} decimals={a.decimals} /></button>}>
        <Input dir="ltr" inputMode="decimal" value={amount} onChange={(e) => setAmount(amountOnly(e.target.value))} />
      </Field>
      <Field label={L('For what, in Persian', 'برای چه، به فارسی')}><Input dir="rtl" maxLength={300} value={purposeFa} onChange={(e) => setFa(e.target.value)} placeholder="۲۰ بستهٔ غذایی: برنج، آرد، روغن، حبوبات" /></Field>
      <Field label={L('For what, in English (for the other languages)', 'برای چه، به انگلیسی (برای زبان‌های دیگر)')}><Input dir="ltr" maxLength={300} value={purposeEn} onChange={(e) => setEn(e.target.value)} placeholder="20 food packages: rice, flour, oil, beans" /></Field>
      <Field label={L('Country and city', 'کشور و شهر')}><Input maxLength={80} value={place} onChange={(e) => setPlace(e.target.value)} /></Field>
      <Field label={L('Sepex account number that receives it', 'شمارهٔ حساب Sepex گیرنده')} hint={L('Empty = your own account. The public does not see it.', 'خالی = حساب خود شما. مردم آن را نمی‌بینند.')}>
        <Input dir="ltr" inputMode="numeric" maxLength={8} value={toAccount} onChange={(e) => setTo(e.target.value.replace(/\D/g, ''))} placeholder={myAccount} />
      </Field>
    </FormModal>
  );
}

function ReportForm({ L, payout, run, onClose }: FormProps & { payout: Payout }) {
  const [textFa, setFa] = useState('');
  const [textEn, setEn] = useState('');
  const [families, setFamilies] = useState('');
  const [people, setPeople] = useState('');
  const [files, setFiles] = useState<string[]>([]);
  const [saved, setSaved] = useState('');
  const save = async (): Promise<Answer> => {
    let id = saved;
    if (!id) {
      const r = await run('report', { payout: payout.id, textFa, textEn, families, people });
      if (!r.ok || !r.id) return r;
      setSaved((id = r.id));
    }
    // a picture that failed stays in the form, so "save" tries only the rest again
    let left = files;
    for (const image of files) {
      const r = await run('photo', { report: id, image });
      if (!r.ok) return { ok: false, error: `${L('The report is saved, but a picture was not:', 'گزارش ذخیره شد، ولی یک عکس نشد:')} ${r.error}` };
      setFiles((left = left.slice(1)));
    }
    return { ok: true, error: '' };
  };
  return (
    <FormModal L={L} title={L('What was done with the money', 'با این پول چه شد')} save={L('Publish for everyone', 'نشر برای همه')} onClose={onClose} onSave={save} disabled={!textFa.trim() && !textEn.trim()}>
      <Notice>{L('Do not show faces, names or addresses of the people who got help. Pictures of receipts and goods are enough.', 'روی، نام و آدرس کسانی که کمک گرفتند را نشر نکنید. عکس رسید و اجناس کافی است.')}</Notice>
      <Field label={L('Report in Persian', 'گزارش فارسی')}><TextArea dir="rtl" maxLength={1500} disabled={Boolean(saved)} value={textFa} onChange={(e) => setFa(e.target.value)} /></Field>
      <Field label={L('Report in English (for the other languages)', 'گزارش انگلیسی (برای زبان‌های دیگر)')}><TextArea dir="ltr" maxLength={1500} disabled={Boolean(saved)} value={textEn} onChange={(e) => setEn(e.target.value)} /></Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label={L('Families helped', 'چند فامیل')}><Input dir="ltr" inputMode="numeric" disabled={Boolean(saved)} value={families} onChange={(e) => setFamilies(e.target.value.replace(/\D/g, ''))} /></Field>
        <Field label={L('People helped', 'چند نفر')}><Input dir="ltr" inputMode="numeric" disabled={Boolean(saved)} value={people} onChange={(e) => setPeople(e.target.value.replace(/\D/g, ''))} /></Field>
      </div>
      <PickPictures L={L} max={12 - files.length} onPicked={(more) => setFiles((old) => [...old, ...more])} />
      {files.length > 0 && (
        <div className="grid grid-cols-4 gap-2">
          {files.map((src, i) => <Thumb key={i} src={src} label={L('Remove picture', 'برداشتن عکس')} onRemove={() => setFiles((old) => old.filter((_, n) => n !== i))} />)}
        </div>
      )}
    </FormModal>
  );
}

/** Pictures are made small in the browser, which also drops the location a phone stores in them. */
function PickPictures({ L, max, onPicked }: { L: Lf; max: number; onPicked: (images: string[]) => void | Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (max <= 0) return null;
  return (
    <div>
      <label className="flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-[#2a3a5f] px-4 py-3 text-sm text-slate-300 focus-within:border-emerald-600 hover:text-white">
        <ImagePlus className="h-4 w-4" />
        {busy ? '…' : L('Add receipts and pictures (up to 12)', 'افزودن رسید و عکس (تا ۱۲)')}
        <input
          type="file"
          accept="image/*"
          multiple
          disabled={busy}
          className="sr-only"
          onChange={async (e) => {
            const picked = [...(e.target.files ?? [])].slice(0, max);
            e.target.value = '';
            setBusy(true);
            setError('');
            const images: string[] = [];
            for (const f of picked) {
              try {
                images.push(await compressImage(f));
              } catch {
                setError(`${L('This file is not a picture that can be read:', 'این فایل عکس خوانا نیست:')} ${f.name}`);
              }
            }
            await onPicked(images);
            setBusy(false);
          }}
        />
      </label>
      {error && <ErrorText>{error}</ErrorText>}
    </div>
  );
}
function Thumb({ src, label, onRemove }: { src: string; label: string; onRemove: () => void }) {
  return (
    <div className="relative aspect-square overflow-hidden rounded-xl border border-[#1c2742]">
      <img src={src} alt="" className="h-full w-full object-cover" />
      <button type="button" onClick={onRemove} aria-label={label} className="absolute end-1 top-1 grid h-7 w-7 cursor-pointer place-items-center rounded-full bg-black/70 text-white"><X className="h-3.5 w-3.5" /></button>
    </div>
  );
}
function Pictures({ report, L, run }: { report: Report; L: Lf; run: Run }) {
  const [error, setError] = useState('');
  return (
    <div className="space-y-2">
      {report.photos.length > 0 && (
        <div className="grid grid-cols-4 gap-2 sm:grid-cols-8">
          {report.photos.map((p) => (
            <Thumb key={p} src={photoUrl(p)} label={L('Delete picture', 'پاک کردن عکس')} onRemove={async () => { if (window.confirm(L('Delete this picture for good?', 'این عکس برای همیشه پاک شود؟'))) setError((await run('photo/remove', { id: p })).error); }} />
          ))}
        </div>
      )}
      <PickPictures
        L={L}
        max={12 - report.photos.length}
        onPicked={async (images) => {
          setError('');
          for (const image of images) {
            const r = await run('photo', { report: report.id, image });
            if (!r.ok) return setError(r.error);
          }
        }}
      />
      {error && <ErrorText>{error}</ErrorText>}
    </div>
  );
}

function ReturnForm({ L, payout: p, run, onClose }: FormProps & { payout: Payout }) {
  const [amount, setAmount] = useState('');
  const [request, setRequest] = useState({ amount: '', id: '' });
  const most = BigInt(p.amount) - BigInt(p.returned);
  return (
    <FormModal
      L={L} title={L('Return unspent money to the fund', 'برگشت پول مصرف‌نشده به صندوق')} save={L('Return', 'برگشت')} onClose={onClose} disabled={!amount}
      onSave={() => {
        const id = request.amount === amount ? request.id : newId();
        setRequest({ amount, id });
        return run('return', { requestId: id, payout: p.id, amount }, true);
      }}
    >
      <p className="text-sm leading-7 text-slate-300">{L('It is taken from your own Sepex balance, and everyone sees it.', 'از موجودی خود شما در Sepex کم می‌شود و همه آن را می‌بینند.')}</p>
      <Field label={<><span>{L('Amount', 'مبلغ')} ({p.asset})</span><span>{L('at most', 'حداکثر')} <Amount units={most.toString()} decimals={p.decimals} /></span></>}>
        <Input dir="ltr" inputMode="decimal" value={amount} onChange={(e) => setAmount(amountOnly(e.target.value))} />
      </Field>
    </FormModal>
  );
}

function RemoveForm({ L, report, run, onClose }: FormProps & { report: Report }) {
  const [reason, setReason] = useState('');
  return (
    <FormModal L={L} title={L('Take the report down', 'برداشتن گزارش')} save={L('Take down', 'برداشتن')} onClose={onClose} disabled={!reason.trim()} onSave={() => run('report/remove', { id: report.id, reason })}>
      <p className="text-sm leading-7 text-slate-300">{L('Its pictures are deleted for good. Everyone sees that a report was taken down, and your reason.', 'عکس‌های آن برای همیشه پاک می‌شود. همه می‌بینند که گزارشی برداشته شد و دلیل شما را هم می‌خوانند.')}</p>
      <Field label={L('Reason', 'دلیل')}><Input maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
    </FormModal>
  );
}

function Tokens({ L, data, run }: { L: Lf; data: Data; run: Run }) {
  const [asset, setAsset] = useState('');
  const [min, setMin] = useState('');
  const [error, setError] = useState('');
  const small = '!px-3 !py-1.5 text-xs';
  return (
    <Card>
      <h3 className="px-5 py-4 font-bold">{L('Tokens people can give', 'توکن‌هایی که مردم کمک می‌توانند')}</h3>
      {!data.assets.length && <p className="border-t border-[#1c2742] px-5 py-4 text-sm text-amber-300">{L('No token yet, so nobody can donate.', 'هنوز توکنی نیست، پس کسی کمک نمی‌تواند.')}</p>}
      <ul>
        {data.assets.map((t) => (
          <li key={t.code} className="flex flex-wrap items-center justify-between gap-3 border-t border-[#1c2742] px-5 py-3 text-sm">
            <bdi className="font-bold">{t.code}</bdi>
            <span className="text-xs text-slate-400">{L('Smallest donation', 'حداقل کمک')}: <Amount units={t.minAmount} decimals={t.decimals} className="text-white" /></span>
            <Btn kind="ghost" className={small} onClick={async () => setError((await run('asset/remove', { asset: t.code })).error)}>{L('Remove', 'برداشتن')}</Btn>
          </li>
        ))}
      </ul>
      <form
        className="grid items-end gap-3 border-t border-[#1c2742] p-5 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_auto]"
        onSubmit={async (e) => {
          e.preventDefault();
          const r = await run('asset', { asset, minAmount: min });
          setError(r.error);
          if (r.ok) { setAsset(''); setMin(''); }
        }}
      >
        <div>
          <span className="mb-1 block text-xs text-slate-400">{L('Add a token', 'افزودن توکن')}</span>
          <TokenSelect label={L('Add a token', 'افزودن توکن')} options={data.choices} value={asset} onChange={setAsset} />
        </div>
        <Field label={L('Smallest donation (optional)', 'حداقل کمک (اختیاری)')}><Input value={min} onChange={(e) => setMin(amountOnly(e.target.value))} inputMode="decimal" dir="ltr" /></Field>
        <Btn type="submit" disabled={!asset}>{L('Add', 'افزودن')}</Btn>
      </form>
      {error && <div className="px-5 pb-5"><ErrorText>{error}</ErrorText></div>}
    </Card>
  );
}
