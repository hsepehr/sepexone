import React, { useEffect, useState } from 'react';
import { CheckCircle2, Loader2, Send, Upload } from 'lucide-react';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { authedGet, authedPost } from '../../firebase';
import { securePost } from '../security/SecondFactor';
import { pick } from './AccountBits';

interface PayoutInfo {
  enabled: boolean;
  label: string;
  maxLinesPerDay: number;
  linesToday: number;
  assets: { code: string; decimals: number; dailyCap: string; usedToday: string }[];
}
interface Batch {
  id: string;
  asset: string;
  decimals: number;
  lines: number;
  total: string;
  createdAt: string;
}
interface PreviewLine {
  line: number;
  recipient: string;
  amount: string;
  note: string | null;
  ok: boolean;
  error?: string;
  label?: string;
  accountNo?: string;
}
interface Preview {
  asset: string;
  decimals: number;
  lines: PreviewLine[];
  count: number;
  errors: number;
  total: string;
  balance: string;
  problems: string[];
  confirmToken: string | null;
}

const whole = (units: string, decimals: number) => {
  const v = BigInt(units || '0');
  const b = 10n ** BigInt(decimals);
  const frac = (v % b).toString().padStart(decimals, '0').replace(/0+$/, '');
  return `${(v / b).toLocaleString('en-US')}${frac ? '.' + frac : ''}`;
};

const input =
  'w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white outline-none focus:border-emerald-500 placeholder:text-slate-500';

/**
 * Fee-free sending from a project owner's exchange balance to many users at once (single or CSV).
 * Shown only to accounts the admin allowed.
 */
export function PayoutCard() {
  const { language } = useAuthBridge();
  const L = (fa: string, en: string) => pick(language, fa, en);
  const [info, setInfo] = useState<PayoutInfo | null>(null);
  const [batches, setBatches] = useState<Batch[]>([]);
  const [asset, setAsset] = useState('');
  const [mode, setMode] = useState<'one' | 'csv'>('one');
  const [recipient, setRecipient] = useState('');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [csv, setCsv] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [done, setDone] = useState('');

  const load = () =>
    authedGet<{ allowed: boolean; info: PayoutInfo | null; batches: Batch[] }>('/api/payouts/me')
      .then((r) => {
        if (!r.ok || !r.data.allowed || !r.data.info) return;
        setInfo(r.data.info);
        setBatches(r.data.batches);
        setAsset((a) => a || r.data.info!.assets[0]?.code || '');
      })
      .catch(() => {});
  useEffect(() => {
    void load();
  }, []);

  if (!info) return null;
  const cap = info.assets.find((a) => a.code === asset);

  const check = async () => {
    setBusy(true);
    setErr('');
    setDone('');
    setPreview(null);
    try {
      const body = mode === 'one' ? { asset, lines: [{ recipient, amount, note }] } : { asset, csv };
      const r = await authedPost<{ preview: Preview }>('/api/payouts/preview', body);
      if (!r.ok) throw new Error(r.data.error || 'Failed');
      setPreview(r.data.preview);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const send = async () => {
    if (!preview?.confirmToken) return;
    setBusy(true);
    setErr('');
    try {
      const r = await securePost<{ batch: { id: string; lines: number } }>('/api/payouts/confirm', { confirmToken: preview.confirmToken });
      if (!r.ok) throw new Error(r.data.error || 'Failed');
      setDone(L(`ارسال شد به ${r.data.batch.lines} نفر.`, `Sent to ${r.data.batch.lines} recipient(s).`));
      setPreview(null);
      setRecipient('');
      setAmount('');
      setNote('');
      setCsv('');
      await load();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const onFile = async (f: File | undefined) => {
    if (!f) return;
    setCsv(await f.text());
    setPreview(null);
  };

  return (
    <section className="rounded-2xl bg-[#111827] border border-emerald-500/20 p-4 sm:p-5 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-white flex items-center gap-2">
            <Send className="w-4 h-4 text-emerald-400" />
            {L('ارسال پروژه به کاربران', 'Project payouts')} · <span className="text-emerald-300">{info.label}</span>
          </h3>
          <p className="text-xs text-slate-400 mt-1 leading-5">
            {L(
              'از موجودی صرافی خودتان به کاربران SepexOne، فوری و بدون کارمزد. گیرنده: شماره حساب ۸ رقمی، ایمیل، آیدی تلگرام یا آدرس کیف پول تأییدشده.',
              'From your own exchange balance to SepexOne users, instant and fee-free. Recipient: 8-digit account number, email, Telegram id or verified wallet.',
            )}
          </p>
        </div>
        {!info.enabled && <span className="rounded-full bg-rose-500/15 px-2 py-0.5 text-[11px] text-rose-300">{L('غیرفعال', 'Paused')}</span>}
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <select className={`${input} w-auto`} value={asset} onChange={(e) => { setAsset(e.target.value); setPreview(null); }}>
          {info.assets.map((a) => (
            <option key={a.code} value={a.code}>
              {a.code}
            </option>
          ))}
        </select>
        {cap && (
          <span className="text-slate-400">
            {L('امروز', 'Today')}: <span className="font-mono-num text-slate-200">{whole(cap.usedToday, cap.decimals)}</span> /{' '}
            <span className="font-mono-num">{whole(cap.dailyCap, cap.decimals)}</span> {cap.code} ·{' '}
            <span className="font-mono-num">{info.linesToday}</span>/<span className="font-mono-num">{info.maxLinesPerDay}</span> {L('ردیف', 'lines')}
          </span>
        )}
      </div>

      <div className="flex gap-2">
        {(['one', 'csv'] as const).map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => { setMode(m); setPreview(null); }}
            className={`rounded-lg px-3 py-1.5 text-xs font-semibold cursor-pointer ${mode === m ? 'bg-emerald-600 text-white' : 'bg-slate-800 text-slate-300'}`}
          >
            {m === 'one' ? L('یک نفر', 'One person') : L('گروهی (CSV)', 'Many (CSV)')}
          </button>
        ))}
      </div>

      {mode === 'one' ? (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <input className={input} dir="ltr" placeholder={L('گیرنده', 'Recipient')} value={recipient} onChange={(e) => setRecipient(e.target.value)} />
          <input className={input} dir="ltr" placeholder={L('مقدار', 'Amount')} value={amount} onChange={(e) => setAmount(e.target.value)} />
          <input className={input} placeholder={L('یادداشت (اختیاری)', 'Note (optional)')} value={note} onChange={(e) => setNote(e.target.value)} maxLength={140} />
        </div>
      ) : (
        <div className="space-y-2">
          <textarea
            className={`${input} font-mono-num h-32`}
            dir="ltr"
            placeholder={'recipient,amount,note\n12345678,10,Airdrop\nali@example.com,2.5'}
            value={csv}
            onChange={(e) => { setCsv(e.target.value); setPreview(null); }}
          />
          <label className="inline-flex items-center gap-1.5 text-xs text-sky-300 cursor-pointer">
            <Upload className="w-4 h-4" /> {L('بارگذاری فایل CSV', 'Upload a CSV file')}
            <input type="file" accept=".csv,text/csv,text/plain" className="hidden" onChange={(e) => onFile(e.target.files?.[0])} />
          </label>
          <p className="text-[11px] text-slate-500">{L('هر خط: گیرنده، مقدار، یادداشت. حداکثر ۵۰۰ خط.', 'One line each: recipient, amount, note. Up to 500 lines.')}</p>
        </div>
      )}

      <button
        type="button"
        disabled={busy || !asset || (mode === 'one' ? !recipient || !amount : !csv.trim())}
        onClick={check}
        className="w-full rounded-lg bg-slate-700 hover:bg-slate-600 disabled:opacity-50 py-2 text-xs font-semibold text-white cursor-pointer"
      >
        {busy && !preview ? <Loader2 className="w-4 h-4 animate-spin mx-auto" /> : L('بررسی', 'Check')}
      </button>

      {err && <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-2 text-xs text-rose-200">{err}</div>}
      {done && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-2 text-xs text-emerald-200 flex items-center gap-1.5">
          <CheckCircle2 className="w-4 h-4" /> {done}
        </div>
      )}

      {preview && (
        <div className="space-y-2">
          <div className="max-h-64 overflow-y-auto rounded-lg border border-slate-800 divide-y divide-slate-800 text-xs">
            {preview.lines.map((l) => (
              <div key={l.line} className={`flex flex-wrap items-center gap-2 px-3 py-1.5 ${l.ok ? '' : 'bg-rose-500/5'}`}>
                <span className="text-slate-500 font-mono-num w-6">{l.line}</span>
                <span className="font-mono-num text-slate-300" dir="ltr">{l.recipient}</span>
                {l.ok && <span className="text-slate-400">→ {l.label} <span className="font-mono-num">#{l.accountNo}</span></span>}
                <span className="ms-auto font-mono-num text-white">{l.amount} {preview.asset}</span>
                {!l.ok && <span className="w-full text-rose-300">{l.error}</span>}
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-slate-300">
              {L('جمع', 'Total')}: <span className="font-mono-num text-white">{whole(preview.total, preview.decimals)} {preview.asset}</span> ·{' '}
              {L('کارمزد ۰', 'Fee 0')} · {L('موجودی', 'Balance')}: <span className="font-mono-num">{whole(preview.balance, preview.decimals)}</span>
            </span>
            {preview.errors > 0 && <span className="text-rose-300">{L(`${preview.errors} خط اشتباه است؛ درست کنید و دوباره بررسی کنید.`, `${preview.errors} line(s) are wrong; fix and check again.`)}</span>}
            {preview.problems.includes('Insufficient balance') && <span className="text-rose-300">{L('موجودی کافی نیست.', 'Not enough balance.')}</span>}
          </div>
          <button
            type="button"
            disabled={busy || !preview.confirmToken}
            onClick={send}
            className="w-full rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 py-2.5 text-xs font-semibold text-white cursor-pointer"
          >
            {busy ? <Loader2 className="w-4 h-4 animate-spin mx-auto" /> : L(`ارسال به ${preview.count} نفر`, `Send to ${preview.count}`)}
          </button>
        </div>
      )}

      {batches.length > 0 && (
        <div className="space-y-1 pt-2 border-t border-slate-800">
          <h4 className="text-xs font-semibold text-slate-300">{L('ارسال‌های قبلی', 'Earlier payouts')}</h4>
          {batches.slice(0, 10).map((b) => (
            <div key={b.id} className="flex items-center gap-3 text-xs text-slate-400">
              <span className="font-mono-num text-slate-500">{b.id}</span>
              <span className="font-mono-num text-slate-200">{whole(b.total, b.decimals)} {b.asset}</span>
              <span>{b.lines} {L('نفر', 'recipients')}</span>
              <span className="ms-auto">{new Date(b.createdAt).toLocaleString(language === 'fa' ? 'fa-IR' : 'en-GB', { dateStyle: 'short', timeStyle: 'short' })}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
