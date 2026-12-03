import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowDownLeft, ArrowLeftRight, ArrowUpRight, Copy, ShieldCheck } from 'lucide-react';
import { useAuthBridge } from '../context/AuthBridgeContext';
import { authedGet, authedPost } from '../firebase';
import { formatUnits, parseUnits, toInput } from '../lib/units';

type RecipientType = 'account' | 'email' | 'telegram' | 'wallet';

interface TransferAsset {
  code: string;
  decimals: number;
  minAmount: string;
  dailyCap: string;
}
interface Me {
  accountNo: string;
  enabled: boolean;
  maxPerDay: number;
  assets: TransferAsset[];
  usedToday: { count: number; byAsset: Record<string, string> };
}
interface Preview {
  asset: string;
  amount: string;
  decimals: number;
  fee: string;
  recipient: { label: string; accountNo: string; via: RecipientType };
  confirmToken: string;
  expiresAt: number;
}
interface HistoryRow {
  id: string;
  direction: 'in' | 'out';
  asset: string;
  decimals: number;
  amount: string;
  counterparty: { label: string; accountNo: string };
  via: RecipientType;
  note: string | null;
  createdAt: string;
}

const TYPES: Array<{ id: RecipientType; fa: string; en: string; placeholderFa: string; placeholderEn: string }> = [
  { id: 'account', fa: 'شماره حساب', en: 'Account no.', placeholderFa: 'شماره حساب ۸ رقمی', placeholderEn: '8-digit account number' },
  { id: 'email', fa: 'ایمیل', en: 'Email', placeholderFa: 'ایمیل گیرنده', placeholderEn: 'Recipient email' },
  { id: 'telegram', fa: 'تلگرام', en: 'Telegram', placeholderFa: 'آیدی عددی تلگرام', placeholderEn: 'Numeric Telegram id' },
  { id: 'wallet', fa: 'آدرس کیف پول', en: 'Wallet', placeholderFa: 'آدرس کیف پول تأییدشده گیرنده', placeholderEn: "Recipient's verified wallet" },
];

/** Internal transfer: exchange balance -> another Sepex One user. Instant, no network fee. */
export function TransferPanel() {
  const { language, user } = useAuthBridge();
  const fa = language === 'fa';

  const [me, setMe] = useState<Me | null>(null);
  const [unavailable, setUnavailable] = useState('');
  const [balances, setBalances] = useState<Record<string, string>>({});
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [asset, setAsset] = useState('');
  const [type, setType] = useState<RecipientType>('account');
  const [recipient, setRecipient] = useState('');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [now, setNow] = useState(Date.now());

  const load = useCallback(async () => {
    if (!user) return;
    const [m, b, h] = await Promise.all([
      authedGet<Me>('/api/transfers/me'),
      authedGet<{ balances: Array<{ asset: string; kind: string; balance: string }> }>('/api/ledger/balances'),
      authedGet<{ transfers: HistoryRow[] }>('/api/transfers'),
    ]);
    if (m.ok) {
      setMe(m.data);
      setUnavailable('');
      setAsset((prev) => prev || m.data.assets[0]?.code || '');
    } else if (m.status === 503) {
      setUnavailable(m.data.error || 'Not available yet');
    }
    if (b.ok) {
      const map: Record<string, string> = {};
      for (const r of b.data.balances || []) if (r.kind === 'available') map[r.asset] = r.balance;
      setBalances(map);
    }
    if (h.ok) setHistory(h.data.transfers || []);
  }, [user]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!preview) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [preview]);

  const assetInfo = useMemo(() => me?.assets.find((a) => a.code === asset), [me, asset]);
  const decimals = assetInfo?.decimals ?? 9;
  const available = BigInt(balances[asset] || '0');
  const usedToday = BigInt(me?.usedToday.byAsset[asset] || '0');
  const leftToday = assetInfo ? BigInt(assetInfo.dailyCap) - usedToday : 0n;

  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text);
    setNotice(fa ? 'کپی شد.' : 'Copied.');
  };

  const review = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setNotice('');
    const units = parseUnits(amount, decimals);
    if (units === null || units <= 0n) {
      setError(fa ? 'مقدار نامعتبر است.' : 'Invalid amount.');
      return;
    }
    if (units > available) {
      setError(fa ? 'موجودی کافی نیست.' : 'Insufficient balance.');
      return;
    }
    setBusy(true);
    try {
      const r = await authedPost<{ preview?: Preview }>('/api/transfers/preview', {
        asset,
        amount: amount.trim().replace(/,/g, ''),
        recipientType: type,
        recipient: recipient.trim(),
        note: note.trim() || undefined,
      });
      if (!r.ok || !r.data.preview) throw new Error(r.data.error || 'Could not check the transfer');
      setPreview(r.data.preview);
      setNow(Date.now());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const confirm = async () => {
    if (!preview) return;
    setBusy(true);
    setError('');
    try {
      const r = await authedPost<{ transfer?: { id: string } }>('/api/transfers/confirm', { confirmToken: preview.confirmToken });
      if (!r.ok || !r.data.transfer) throw new Error(r.data.error || 'Transfer failed');
      setNotice(
        fa
          ? `انتقال انجام شد (${r.data.transfer.id}). ${formatUnits(preview.amount, preview.decimals)} ${preview.asset} به ${preview.recipient.label} رسید.`
          : `Sent (${r.data.transfer.id}). ${formatUnits(preview.amount, preview.decimals)} ${preview.asset} arrived at ${preview.recipient.label}.`,
      );
      setPreview(null);
      setAmount('');
      setNote('');
      void load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setPreview(null);
    } finally {
      setBusy(false);
    }
  };

  if (!user) return null;

  const secondsLeft = preview ? Math.max(0, Math.floor((preview.expiresAt - now) / 1000)) : 0;
  const typeInfo = TYPES.find((t) => t.id === type)!;

  return (
    <section className="p-5 bg-[#111827] border border-slate-800 rounded-xl space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-white flex items-center gap-2">
          <ArrowLeftRight className="w-4 h-4 text-violet-400" />
          {fa ? 'انتقال داخلی به کاربر دیگر' : 'Internal transfer to another user'}
        </h2>
        {me && (
          <button
            type="button"
            onClick={() => copy(me.accountNo)}
            className="flex items-center gap-2 px-3 py-1.5 text-xs bg-slate-900 border border-slate-700 rounded-lg text-slate-200 hover:border-slate-500 cursor-pointer"
            title={fa ? 'این شماره را برای دریافت انتقال به دیگران بدهید' : 'Share this number to receive transfers'}
          >
            {fa ? 'شماره حساب شما:' : 'Your account no.:'}
            <span className="font-mono-num text-white tracking-wider" dir="ltr">{me.accountNo}</span>
            <Copy className="w-3.5 h-3.5" />
          </button>
        )}
      </div>

      <p className="text-[11px] text-slate-400 leading-relaxed">
        {fa
          ? 'انتقال داخلی فوری است و کارمزد شبکه ندارد؛ پول از موجودی صرافی شما به موجودی صرافی گیرنده می‌رود و روی بلاکچین ثبت نمی‌شود. انتقال قابل برگشت نیست، پس قبل از تأیید نام گیرنده را چک کنید.'
          : 'Internal transfers are instant and have no network fee: funds move between exchange balances, nothing goes on-chain. Transfers cannot be reversed, so check the recipient before confirming.'}
      </p>

      {unavailable && <p className="text-xs text-amber-300">{unavailable}</p>}
      {error && <p className="text-xs text-rose-300">{error}</p>}
      {notice && <p className="text-xs text-emerald-300">{notice}</p>}

      {me && (!me.enabled || me.assets.length === 0) && (
        <p className="text-xs text-slate-500">{fa ? 'انتقال داخلی هنوز توسط مدیر فعال نشده است.' : 'Internal transfers are not enabled yet.'}</p>
      )}

      {me && me.enabled && me.assets.length > 0 && !preview && (
        <form onSubmit={review} className="p-4 bg-[#0B0F19] border border-slate-800 rounded-lg space-y-3">
          <div className="flex flex-wrap gap-1 p-1 bg-slate-900 border border-slate-800 rounded-lg w-fit">
            {TYPES.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setType(t.id)}
                className={`px-3 py-1.5 text-xs rounded-md cursor-pointer ${type === t.id ? 'bg-violet-600 text-white' : 'text-slate-400 hover:text-white'}`}
              >
                {fa ? t.fa : t.en}
              </button>
            ))}
          </div>
          <input
            value={recipient}
            onChange={(e) => setRecipient(e.target.value)}
            required
            dir="ltr"
            inputMode={type === 'account' || type === 'telegram' ? 'numeric' : type === 'email' ? 'email' : 'text'}
            placeholder={fa ? typeInfo.placeholderFa : typeInfo.placeholderEn}
            className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded text-xs text-white font-mono-num"
          />
          <div className="flex gap-2">
            <select value={asset} onChange={(e) => setAsset(e.target.value)} className="px-2 py-2 bg-slate-900 border border-slate-700 rounded text-xs text-white">
              {me.assets.map((a) => (
                <option key={a.code} value={a.code}>{a.code}</option>
              ))}
            </select>
            <input
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              required
              dir="ltr"
              inputMode="decimal"
              placeholder={fa ? 'مقدار' : 'Amount'}
              className="flex-1 min-w-0 px-3 py-2 bg-slate-900 border border-slate-700 rounded text-xs text-white font-mono-num"
            />
            <button
              type="button"
              onClick={() => {
                const max = available < leftToday ? available : leftToday;
                setAmount(toInput(max > 0n ? max : 0n, decimals));
              }}
              className="px-3 py-2 text-xs bg-slate-800 hover:bg-slate-700 text-slate-200 rounded cursor-pointer"
            >
              {fa ? 'حداکثر' : 'Max'}
            </button>
          </div>
          <div className="flex flex-wrap justify-between gap-2 text-[11px] text-slate-400">
            <span>
              {fa ? 'قابل انتقال: ' : 'Available: '}
              <span className="font-mono-num text-slate-200">{formatUnits(available, decimals, 6)} {asset}</span>
            </span>
            {assetInfo && (
              <span>
                {fa ? 'سقف باقی‌مانده امروز: ' : 'Left today: '}
                <span className="font-mono-num text-slate-200">{formatUnits(leftToday > 0n ? leftToday : 0n, decimals, 6)}</span>
                {' · '}
                {fa ? 'حداقل: ' : 'Min: '}
                <span className="font-mono-num text-slate-200">{formatUnits(assetInfo.minAmount, decimals, 6)}</span>
              </span>
            )}
          </div>
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={140}
            placeholder={fa ? 'یادداشت (اختیاری، گیرنده می‌بیند)' : 'Note (optional, the recipient sees it)'}
            className="w-full px-3 py-2 bg-slate-900 border border-slate-700 rounded text-xs text-white"
          />
          <button type="submit" disabled={busy} className="w-full py-2 bg-violet-600 hover:bg-violet-500 disabled:opacity-50 text-white text-xs font-semibold rounded cursor-pointer">
            {busy ? (fa ? 'در حال بررسی…' : 'Checking…') : fa ? 'بررسی انتقال' : 'Review transfer'}
          </button>
        </form>
      )}

      {preview && (
        <div className="p-4 bg-[#0B0F19] border border-violet-500/40 rounded-lg space-y-3">
          <h3 className="text-sm font-semibold text-white flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-violet-400" /> {fa ? 'تأیید انتقال' : 'Confirm transfer'}
          </h3>
          <dl className="grid grid-cols-2 gap-y-2 text-xs">
            <dt className="text-slate-400">{fa ? 'گیرنده' : 'Recipient'}</dt>
            <dd className="text-white">
              {preview.recipient.label} <span className="font-mono-num text-slate-400" dir="ltr">#{preview.recipient.accountNo}</span>
            </dd>
            <dt className="text-slate-400">{fa ? 'مقدار' : 'Amount'}</dt>
            <dd className="text-white font-mono-num" dir="ltr">{formatUnits(preview.amount, preview.decimals)} {preview.asset}</dd>
            <dt className="text-slate-400">{fa ? 'کارمزد' : 'Fee'}</dt>
            <dd className="text-emerald-300">{fa ? 'رایگان' : 'Free'}</dd>
            {note.trim() && (
              <>
                <dt className="text-slate-400">{fa ? 'یادداشت' : 'Note'}</dt>
                <dd className="text-slate-200 break-words">{note.trim()}</dd>
              </>
            )}
          </dl>
          <p className="text-[11px] text-amber-300">
            {fa
              ? `اگر نام گیرنده درست نیست، تأیید نکنید. این تأیید ${secondsLeft} ثانیه دیگر منقضی می‌شود.`
              : `If this is not the person you meant, do not confirm. This confirmation expires in ${secondsLeft}s.`}
          </p>
          <div className="flex gap-2">
            <button type="button" onClick={() => setPreview(null)} disabled={busy} className="flex-1 py-2 bg-slate-800 hover:bg-slate-700 text-white text-xs rounded cursor-pointer">
              {fa ? 'برگشت' : 'Back'}
            </button>
            <button
              type="button"
              onClick={confirm}
              disabled={busy || secondsLeft === 0}
              className="flex-1 py-2 bg-violet-600 hover:bg-violet-500 disabled:opacity-50 text-white text-xs font-semibold rounded cursor-pointer"
            >
              {busy ? (fa ? 'در حال ارسال…' : 'Sending…') : fa ? 'تأیید و ارسال' : 'Confirm & send'}
            </button>
          </div>
        </div>
      )}

      {history.length > 0 && (
        <div className="overflow-x-auto">
          <h3 className="text-xs font-semibold text-slate-300 mb-1">{fa ? 'تاریخچه انتقال‌های داخلی' : 'Internal transfer history'}</h3>
          <table className="w-full text-xs">
            <thead className="text-slate-400">
              <tr>
                <th className="text-start py-2">{fa ? 'نوع' : 'Type'}</th>
                <th className="text-start py-2">{fa ? 'مقدار' : 'Amount'}</th>
                <th className="text-start py-2">{fa ? 'طرف مقابل' : 'Counterparty'}</th>
                <th className="text-start py-2">{fa ? 'زمان' : 'Time'}</th>
              </tr>
            </thead>
            <tbody>
              {history.map((h) => (
                <tr key={h.id} className="border-t border-slate-800 text-slate-200 align-top">
                  <td className="py-2">
                    {h.direction === 'out' ? (
                      <span className="inline-flex items-center gap-1 text-rose-300"><ArrowUpRight className="w-3.5 h-3.5" />{fa ? 'ارسال' : 'Sent'}</span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-emerald-300"><ArrowDownLeft className="w-3.5 h-3.5" />{fa ? 'دریافت' : 'Received'}</span>
                    )}
                  </td>
                  <td className="py-2 font-mono-num" dir="ltr">
                    {h.direction === 'out' ? '-' : '+'}
                    {formatUnits(h.amount, h.decimals, 6)} {h.asset}
                  </td>
                  <td className="py-2">
                    {h.counterparty.label} <span className="font-mono-num text-slate-500" dir="ltr">#{h.counterparty.accountNo}</span>
                    {h.note && <div className="text-[11px] text-slate-400 break-words">{h.note}</div>}
                  </td>
                  <td className="py-2 text-slate-400 whitespace-nowrap">{new Date(h.createdAt).toLocaleString(fa ? 'fa-IR' : 'en-US')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
