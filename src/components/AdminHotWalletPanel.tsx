import React, { Fragment, useCallback, useEffect, useState } from 'react';
import { authedGet, authedPatch, authedPost } from '../firebase';
import { formatUnits, parseUnits, toInput } from '../lib/units';
import { fmtUsd, useAssetMeta } from './portfolio/assetMeta';

interface HotAsset {
  code: string;
  decimals: number;
  withdrawalsEnabled: boolean;
  balance: string | null;
  /** GRAM itself, not a token on TON */
  native: boolean;
  withdrawalFee: string;
  minWithdrawal: string;
  autoApproveMax: string;
  hotDailyCap: string;
  lowBalance: string;
  usedToday: string;
  queued: number;
}
interface SignerInfo {
  lastSeen: string;
  secondsAgo: number;
  result: string;
  error: string | null;
  address: string;
  addressMatches: boolean;
  version: string | null;
  startedAt: string | null;
  intervalSeconds?: number;
  /** When /api/cron/payments-tick last ran (it wakes the signer only when a payout waits). */
  cronSecondsAgo?: number | null;
}
interface HotInfo {
  address: string | null;
  paused: boolean;
  /** nano GRAM the hot wallet spends on one payout */
  payoutCost: { native: string; token: string; tokenMax: string };
  signer: SignerInfo | null;
  updatedBy: string | null;
  updatedAt: string | null;
  balanceError: string | null;
  assets: HotAsset[];
  rules?: { firstNeedsAdmin: boolean; kycAboveUsd: number | null; windowDays: number };
}

/** Hot wallet for automatic withdrawals: balances, limits and the emergency stop. The key is never here. */
export function AdminHotWalletPanel({ fa }: { fa: boolean }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [info, setInfo] = useState<HotInfo | null>(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await authedGet<HotInfo>('/api/admin/hot-wallet');
    if (r.ok) setInfo(r.data);
    else setMsg((r.data as { error?: string }).error || 'Could not load');
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const togglePause = async () => {
    if (!info) return;
    const next = !info.paused;
    const q = next
      ? L('پرداخت خودکار متوقف شود؟ برداشت‌ها در صف می‌مانند.', 'Stop automatic payouts? Withdrawals stay queued.')
      : L('پرداخت خودکار از کیف پول داغ روشن شود؟', 'Turn on automatic payouts from the hot wallet?');
    if (!window.confirm(q)) return;
    setBusy(true);
    const r = await authedPost('/api/admin/hot-wallet/pause', { paused: next });
    setBusy(false);
    setMsg(r.ok ? L('ذخیره شد.', 'Saved.') : (r.data as { error?: string }).error || 'Failed');
    void load();
  };

  const saveRules = async (firstNeedsAdmin: boolean, kycAboveUsd: number | null) => {
    setBusy(true);
    const r = await authedPost('/api/admin/withdrawal-rules', { firstNeedsAdmin, kycAboveUsd });
    setBusy(false);
    setMsg(r.ok ? L('قوانین ذخیره شد.', 'Rules saved.') : (r.data as { error?: string }).error || 'Failed');
    void load();
  };
  const toggleFirst = () => {
    const r = info?.rules;
    if (!r) return;
    if (r.firstNeedsAdmin && !window.confirm(L('اولین برداشت حساب‌های تازه دیگر بررسی نشود؟ حساب‌های جعلی راحت‌تر پول بیرون می‌برند.', 'Stop checking the first withdrawal of new accounts? Fake accounts could take money out more easily.'))) return;
    void saveRules(!r.firstNeedsAdmin, r.kycAboveUsd);
  };
  const editKyc = () => {
    const r = info?.rules;
    if (!r) return;
    const v = window.prompt(
      L('احراز هویت برای برداشت بیش از چند دلار در ۳۰ روز؟ (0 = همیشه، خالی = خاموش)', 'Identity check above how many dollars in 30 days? (0 = always, empty = off)'),
      r.kycAboveUsd === null ? '' : String(r.kycAboveUsd),
    );
    if (v === null) return;
    const n = v.trim() === '' ? null : Number(v.trim().replace(/,/g, ''));
    if (n !== null && !Number.isFinite(n)) return setMsg(L('عدد درست نیست.', 'Not a number.'));
    void saveRules(r.firstNeedsAdmin, n);
  };

  // The signer sleeps (zero cost) and runs a pass when woken: by cron-job.org, after an approval, or here.
  const runNow = async () => {
    setBusy(true);
    setMsg(L('سرویس امضا بیدار می‌شود و یک دور کار می‌کند (تا ۲ دقیقه)...', 'Waking the signer for one pass (up to 2 minutes)...'));
    const r = await authedPost<{ ton?: string; bsc?: string | null; futures?: string | null; deposits?: Record<string, number> | null; promoted?: number }>(
      '/api/admin/signer/run',
      {},
    );
    setBusy(false);
    if (r.ok) {
      const dep = r.data.deposits ? Object.entries(r.data.deposits).map(([k, v]) => `${k}: ${v}`).join(', ') : '';
      setMsg(
        `${L('انجام شد', 'Done')} · TON: ${r.data.ton ?? '-'}${r.data.bsc ? ` · BSC: ${r.data.bsc}` : ''}${r.data.futures ? ` · Futures: ${r.data.futures}` : ''}${dep ? ` · ${L('واریزها', 'deposits')}: ${dep}` : ''}`,
      );
    } else setMsg(r.data.error || 'Failed');
    void load();
  };

  const save = async (a: HotAsset, patch: Record<string, string>) => {
    if (Object.keys(patch).length) {
      setBusy(true);
      const r = await authedPatch(`/api/admin/spot/assets/${a.code}`, patch);
      setBusy(false);
      setMsg(r.ok ? `${a.code}: ${L('محدودیت‌ها و کارمزد ذخیره شد.', 'Limits and fee saved.')}` : (r.data as { error?: string }).error || 'Failed');
      if (!r.ok) return;
    }
    setEditing(null);
    void load();
  };

  return (
    <section className="p-5 bg-[#111827] border border-slate-800 rounded-xl space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-white">{L('کیف پول داغ (برداشت خودکار)', 'Hot wallet (automatic withdrawals)')}</h2>
        {info && (
          <button
            type="button"
            disabled={busy}
            onClick={togglePause}
            className={`px-3 py-1 rounded text-xs font-semibold cursor-pointer ${
              info.paused ? 'bg-emerald-600 text-white' : 'bg-rose-600 text-white'
            }`}
          >
            {info.paused ? L('روشن کردن پرداخت خودکار', 'Turn on payouts') : L('توقف اضطراری', 'Emergency stop')}
          </button>
        )}
      </div>
      {info && (
        <div className="text-xs text-slate-300 space-y-1">
          <p>
            {L('وضعیت: ', 'Status: ')}
            <span className={info.paused ? 'text-amber-300' : 'text-emerald-300'}>
              {info.paused ? L('متوقف (هیچ پرداخت خودکاری انجام نمی‌شود)', 'Paused (no automatic payouts)') : L('فعال', 'Active')}
            </span>
          </p>
          <p className="break-all">
            {L('آدرس: ', 'Address: ')}
            {info.address ? (
              <a href={`https://tonviewer.com/${info.address}`} target="_blank" rel="noreferrer" className="font-mono-num text-sky-300">
                {info.address}
              </a>
            ) : (
              <span className="text-amber-300">{L('تنظیم نشده (HOT_WALLET_ADDRESS)', 'Not set (HOT_WALLET_ADDRESS)')}</span>
            )}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <SignerLine fa={fa} signer={info.signer} />
            <button
              type="button"
              disabled={busy}
              onClick={runNow}
              className="px-2 py-0.5 rounded bg-sky-700 hover:bg-sky-600 disabled:opacity-50 text-white text-[11px] font-semibold cursor-pointer"
            >
              {L('همین حالا اجرا کن', 'Run now')}
            </button>
          </div>
          {info.balanceError && <p className="text-rose-300">{L('خطای خواندن موجودی: ', 'Balance error: ')}{info.balanceError}</p>}
        </div>
      )}
      {info?.rules && (
        <div className="rounded-lg border border-slate-800 p-3 text-xs text-slate-300 space-y-1.5">
          <p className="font-semibold text-white">{L('قوانین برداشت (TON و BSC)', 'Withdrawal rules (TON and BSC)')}</p>
          <p>
            {L('اولین برداشت هر حساب: ', 'First withdrawal of each account: ')}
            <span className={info.rules.firstNeedsAdmin ? 'text-emerald-300' : 'text-rose-300'}>
              {info.rules.firstNeedsAdmin ? L('تأیید ادمین لازم است', 'needs admin approval') : L('بدون بررسی', 'not checked')}
            </span>{' '}
            <button type="button" disabled={busy} onClick={toggleFirst} className="text-sky-300 cursor-pointer">
              {info.rules.firstNeedsAdmin ? L('خاموش کردن', 'Turn off') : L('روشن کردن', 'Turn on')}
            </button>
          </p>
          <p>
            {L('احراز هویت: ', 'Identity check: ')}
            <span className={info.rules.kycAboveUsd === null ? 'text-rose-300' : 'text-emerald-300'}>
              {info.rules.kycAboveUsd === null
                ? L('خاموش', 'off')
                : info.rules.kycAboveUsd === 0
                  ? L('برای هر برداشت', 'for every withdrawal')
                  : L(`برای بیش از ${info.rules.kycAboveUsd} دلار در ${info.rules.windowDays} روز`, `above $${info.rules.kycAboveUsd} in ${info.rules.windowDays} days`)}
            </span>{' '}
            <button type="button" disabled={busy} onClick={editKyc} className="text-sky-300 cursor-pointer">
              {L('تغییر', 'Change')}
            </button>
          </p>
        </div>
      )}
      {msg && <p className="text-xs text-slate-300">{msg}</p>}
      {info && (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-slate-500 text-start">
                <th className="py-1 text-start">{L('دارایی', 'Asset')}</th>
                <th className="py-1 text-start">{L('موجودی', 'Balance')}</th>
                <th className="py-1 text-start">{L('کارمزد برداشت', 'Withdrawal fee')}</th>
                <th className="py-1 text-start">{L('خودکار تا', 'Auto up to')}</th>
                <th className="py-1 text-start">{L('امروز / سقف روزانه', 'Today / daily cap')}</th>
                <th className="py-1 text-start">{L('در صف', 'Queued')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {info.assets.map((a) => {
                const low = a.balance !== null && BigInt(a.lowBalance) > 0n && BigInt(a.balance) < BigInt(a.lowBalance);
                return (
                  <Fragment key={a.code}>
                  <tr className="border-t border-slate-800 text-slate-200">
                    <td className="py-2">
                      {a.code}
                      {!a.withdrawalsEnabled && <span className="text-slate-500"> ({L('برداشت خاموش', 'withdrawals off')})</span>}
                    </td>
                    <td className={`py-2 font-mono-num ${low ? 'text-rose-300' : ''}`}>{a.balance === null ? '-' : formatUnits(a.balance, a.decimals, 4)}</td>
                    <td className="py-2 font-mono-num">{formatUnits(a.withdrawalFee, a.decimals)}</td>
                    <td className="py-2 font-mono-num">{formatUnits(a.autoApproveMax, a.decimals)}</td>
                    <td className="py-2 font-mono-num">
                      {formatUnits(a.usedToday, a.decimals, 4)} / {formatUnits(a.hotDailyCap, a.decimals)}
                    </td>
                    <td className="py-2 font-mono-num">{a.queued}</td>
                    <td className="py-2 text-end">
                      <button type="button" disabled={busy} onClick={() => setEditing(editing === a.code ? null : a.code)} className="text-sky-300 cursor-pointer">
                        {L('محدودیت‌ها و کارمزد', 'Limits & fee')}
                      </button>
                    </td>
                  </tr>
                  {editing === a.code && (
                    <tr>
                      <td colSpan={7} className="pb-3">
                        <LimitsForm fa={fa} asset={a} cost={info.payoutCost} busy={busy} onSave={(p) => void save(a, p)} onCancel={() => setEditing(null)} />
                      </td>
                    </tr>
                  )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <p className="text-[11px] text-slate-500">
        {L(
          'بیشتر از این سقف‌ها در «نیاز به تأیید» می‌ماند. اگر موجودی کافی نباشد، برداشت در صف می‌ماند و در تلگرام هشدار می‌آید؛ از کیف پول سرد شارژ کنید.',
          'Anything above these limits goes to "Needs approval". If the balance is short, payouts wait in the queue and a Telegram alert is sent; refill from the cold wallet.',
        )}
      </p>
    </section>
  );
}

/** Fee and limits of one token, with what a payout really costs, so the fee is not set below it unnoticed. */
function LimitsForm({ fa, asset: a, cost, busy, onSave, onCancel }: {
  fa: boolean;
  asset: HotAsset;
  cost: HotInfo['payoutCost'];
  busy: boolean;
  onSave: (patch: Record<string, string>) => void;
  onCancel: () => void;
}) {
  const L = (f: string, e: string) => (fa ? f : e);
  const { price } = useAssetMeta();
  const fields = [
    { key: 'withdrawal_fee', label: L('کارمزد هر برداشت', 'Fee for each withdrawal'), now: a.withdrawalFee },
    { key: 'min_withdrawal', label: L('حداقل برداشت', 'Minimum withdrawal'), now: a.minWithdrawal },
    { key: 'auto_approve_max', label: L('تأیید خودکار هر برداشت تا (0 = همه نیاز به تأیید)', 'Auto-approve each withdrawal up to (0 = all need approval)'), now: a.autoApproveMax },
    { key: 'hot_daily_cap', label: L('سقف پرداخت خودکار روزانه برای همهٔ کاربران', 'Daily automatic payouts, all users together'), now: a.hotDailyCap },
    { key: 'hot_low_balance', label: L('هشدار تلگرام وقتی موجودی کمتر از (0 = بدون هشدار)', 'Telegram alert when balance is below (0 = off)'), now: a.lowBalance },
  ];
  const [text, setText] = useState<Record<string, string>>(() => Object.fromEntries(fields.map((f) => [f.key, toInput(BigInt(f.now), a.decimals)])));
  const units = (key: string) => parseUnits(text[key].trim(), a.decimals);
  const bad = fields.some((f) => units(f.key) === null);
  const patch = bad ? {} : Object.fromEntries(fields.filter((f) => units(f.key) !== BigInt(f.now)).map((f) => [f.key, toInput(units(f.key)!, a.decimals)]));

  const gram = (nano: string) => Number(nano) / 1e9;
  const usual = gram(a.native ? cost.native : cost.token);
  const most = gram(a.native ? cost.native : cost.tokenMax);
  const usd = (g: number) => (price('GRAM') ? ` (${fmtUsd(g * price('GRAM'))})` : '');
  const fee = units('withdrawal_fee');
  const min = units('min_withdrawal');
  const feeWhole = fee === null ? 0 : Number(toInput(fee, a.decimals));
  // in GRAM; null when a price is missing, and then there is nothing to compare
  const feeGram = a.native ? feeWhole : price(a.code) && price('GRAM') ? (feeWhole * price(a.code)) / price('GRAM') : null;
  const feeUsd = price(a.code) ? feeWhole * price(a.code) : 0;

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSave(patch);
      }}
      className="rounded-lg border border-slate-800 bg-slate-950/40 p-3 space-y-3 text-xs text-slate-300"
    >
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.map((f) => (
          <label key={f.key} className="block space-y-1">
            <span className="text-slate-400">{f.label}</span>
            <span className={`flex items-center gap-2 rounded-lg border bg-slate-950 px-3 py-2 ${units(f.key) === null ? 'border-rose-500' : 'border-slate-700'}`} dir="ltr">
              <input
                name={f.key}
                inputMode="decimal"
                value={text[f.key]}
                onChange={(e) => setText({ ...text, [f.key]: e.target.value })}
                className="min-w-0 flex-1 bg-transparent font-mono-num text-white outline-none"
              />
              {f.key === 'withdrawal_fee' && feeUsd > 0 && <span className="text-slate-500">≈ {fmtUsd(feeUsd)}</span>}
              <span className="text-slate-500">{a.code}</span>
            </span>
          </label>
        ))}
      </div>
      <p className="text-slate-400">
        {a.native
          ? L(`هزینه واقعی هر پرداخت برای هات والت حدود ${usual} GRAM${usd(usual)} است.`, `Each payout really costs the hot wallet about ${usual} GRAM${usd(usual)}.`)
          : L(
              `هزینه واقعی هر پرداخت برای هات والت معمولاً حدود ${usual} GRAM${usd(usual)} است، و اگر گیرنده قبلاً این توکن را نداشته باشد حداکثر ${most} GRAM${usd(most)}.`,
              `Each payout really costs the hot wallet about ${usual} GRAM${usd(usual)}, and at most ${most} GRAM${usd(most)} when the receiver never had this token before.`,
            )}
      </p>
      {feeGram !== null && feeGram < most && (
        <p className="text-amber-300">
          {feeGram < usual
            ? L('این کارمزد از هزینه واقعی کمتر است؛ صرافی در هر برداشت ضرر می‌کند.', 'This fee is below the real cost; the exchange loses money on every withdrawal.')
            : L('این کارمزد هزینه معمول را می‌پوشاند، ولی نه پرداخت به کسی که این توکن را نداشته است.', 'This fee covers the usual cost, but not a payout to someone who never had this token.')}
        </p>
      )}
      {fee !== null && min !== null && min <= fee && (
        <p className="text-amber-300">
          {L('حداقل برداشت بیشتر از کارمزد نیست. برداشت‌های کوچک‌تر یا برابر کارمزد رد می‌شوند؛ بهتر است حداقل را بالاتر بگذارید.', 'The minimum withdrawal is not above the fee. Withdrawals up to the fee are refused; better set a higher minimum.')}
        </p>
      )}
      <div className="flex gap-2">
        <button type="submit" disabled={busy || bad} className="rounded bg-brand-600 px-4 py-1.5 font-semibold text-white disabled:opacity-50 cursor-pointer">
          {L('ذخیره', 'Save')}
        </button>
        <button type="button" onClick={onCancel} className="rounded bg-slate-700 px-4 py-1.5 font-semibold text-white cursor-pointer">
          {L('لغو', 'Cancel')}
        </button>
      </div>
    </form>
  );
}

/** Is the separate signer service running? It writes a heartbeat after every pass (every SIGNER_INTERVAL_MS, default 30 min). */
export function SignerLine({ fa, signer }: { fa: boolean; signer: SignerInfo | null }) {
  const L = (f: string, e: string) => (fa ? f : e);
  if (!signer) {
    return (
      <p className="text-rose-300">
        {L(
          'سرویس امضا (sepex-signer): هیچ‌وقت اجرا نشده. بدون آن هیچ برداشتی پرداخت نمی‌شود؛ فرمان Cloud Shell را اجرا کنید.',
          'Signer (sepex-signer): has never run. Without it no withdrawal is paid; run the Cloud Shell setup.',
        )}
      </p>
    );
  }
  const every = signer.intervalSeconds ?? 10;
  // A pass can start up to one interval after the last one, plus time for the pass itself.
  // The signer sleeps between passes; it is woken by cron (e.g. hourly) only when a payout waits, by approvals and
  // by the Run now button. So "healthy" means the cron ran recently (or the signer itself did).
  const cronAgo = signer.cronSecondsAgo ?? null;
  const offline = signer.secondsAgo > every + 300 && (cronAgo === null || cronAgo > every + 300);
  const fmt = (s: number) => (s < 120 ? `${s}s` : s < 7200 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`);
  const everyText = every >= 120 ? L(`هر ${Math.round(every / 60)} دقیقه`, `every ${Math.round(every / 60)} min`) : L(`هر ${every} ثانیه`, `every ${every}s`);
  const ago = signer.secondsAgo < 120 ? `${signer.secondsAgo}s` : signer.secondsAgo < 7200 ? `${Math.round(signer.secondsAgo / 60)}m` : `${Math.round(signer.secondsAgo / 3600)}h`;
  const labels: Record<string, string> = {
    idle: L('آماده، چیزی در صف نیست', 'ready, nothing queued'),
    signed: L('یک پرداخت فرستاده شد', 'sent a payout'),
    waiting: L('منتظر تأیید شبکه', 'waiting for the network'),
    waiting_index: L('منتظر تأیید شبکه', 'waiting for the network'),
    resigned: L('دوباره فرستاد', 're-sent'),
    completed: L('پرداخت انجام شد', 'payout completed'),
    failed: L('پرداخت ناموفق (صف «خطای پرداخت»)', 'payout failed (see Failed payouts)'),
    paused: L('متوقف توسط ادمین', 'paused by admin'),
    insufficient_funds: L('موجودی کافی نیست، شارژ کنید', 'not enough balance, refill'),
    error: L('خطا', 'error'),
    started: L('تازه روشن شد', 'just started'),
    startup_error: L('روشن نمی‌شود (تنظیمات)', 'cannot start (configuration)'),
  };
  return (
    <div className={offline || signer.error || !signer.addressMatches ? 'text-rose-300' : 'text-emerald-300'}>
      <p>
        {L('سرویس امضا: ', 'Signer: ')}
        {offline
          ? L(`مدتی اجرا نشده (آخرین بار ${ago} پیش؛ cron را بررسی کنید)`, `not run lately (last ${ago} ago; check the cron)`)
          : L(`خواب، آماده (آخرین اجرا ${ago} پیش`, `asleep, ready (last pass ${ago} ago`)}
        {!offline && (cronAgo !== null ? L(`، بررسی cron ${fmt(cronAgo)} پیش)`, `, cron checked ${fmt(cronAgo)} ago)`) : ')')}
        {' · '}
        {labels[signer.result] || signer.result}
        <span className="text-slate-500"> · {everyText}</span>
        {signer.version && <span className="text-slate-500"> · {L('نسخه', 'version')} {signer.version.slice(0, 7)}</span>}
      </p>
      {signer.error && <p className="break-all">{signer.error}</p>}
      {!signer.addressMatches && (
        <p>{L(`سرویس امضا کیف پول دیگری دارد: ${signer.address}`, `The signer uses a different wallet: ${signer.address}`)}</p>
      )}
    </div>
  );
}
