import React, { useCallback, useEffect, useState } from 'react';
import { authedGet, authedPatch, authedPost } from '../firebase';
import { formatUnits } from '../lib/units';

interface HotAsset {
  code: string;
  decimals: number;
  withdrawalsEnabled: boolean;
  balance: string | null;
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
    const r = await authedPost<{ ton?: string; bsc?: string | null; deposits?: Record<string, number> | null; promoted?: number }>(
      '/api/admin/signer/run',
      {},
    );
    setBusy(false);
    if (r.ok) {
      const dep = r.data.deposits ? Object.entries(r.data.deposits).map(([k, v]) => `${k}: ${v}`).join(', ') : '';
      setMsg(
        `${L('انجام شد', 'Done')} · TON: ${r.data.ton ?? '-'}${r.data.bsc ? ` · BSC: ${r.data.bsc}` : ''}${dep ? ` · ${L('واریزها', 'deposits')}: ${dep}` : ''}`,
      );
    } else setMsg(r.data.error || 'Failed');
    void load();
  };

  const editLimits = async (a: HotAsset) => {
    const plain = (v: string) => formatUnits(v, a.decimals).replace(/,/g, '');
    const auto_approve_max = window.prompt(
      `${L('تأیید خودکار هر برداشت تا (0 = همه نیاز به تأیید)', 'Auto-approve each withdrawal up to (0 = all need approval)')} (${a.code})`,
      plain(a.autoApproveMax),
    );
    if (auto_approve_max === null) return;
    const hot_daily_cap = window.prompt(
      `${L('سقف پرداخت خودکار روزانه برای همهٔ کاربران', 'Daily automatic payouts, all users together')} (${a.code})`,
      plain(a.hotDailyCap),
    );
    if (hot_daily_cap === null) return;
    const hot_low_balance = window.prompt(
      `${L('هشدار تلگرام وقتی موجودی کمتر از (0 = بدون هشدار)', 'Telegram alert when balance is below (0 = off)')} (${a.code})`,
      plain(a.lowBalance),
    );
    if (hot_low_balance === null) return;
    setBusy(true);
    const r = await authedPatch(`/api/admin/spot/assets/${a.code}`, { auto_approve_max, hot_daily_cap, hot_low_balance });
    setBusy(false);
    setMsg(r.ok ? L('محدودیت‌ها ذخیره شد.', 'Limits saved.') : (r.data as { error?: string }).error || 'Failed');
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
                  <tr key={a.code} className="border-t border-slate-800 text-slate-200">
                    <td className="py-2">
                      {a.code}
                      {!a.withdrawalsEnabled && <span className="text-slate-500"> ({L('برداشت خاموش', 'withdrawals off')})</span>}
                    </td>
                    <td className={`py-2 font-mono-num ${low ? 'text-rose-300' : ''}`}>{a.balance === null ? '-' : formatUnits(a.balance, a.decimals, 4)}</td>
                    <td className="py-2 font-mono-num">{formatUnits(a.autoApproveMax, a.decimals)}</td>
                    <td className="py-2 font-mono-num">
                      {formatUnits(a.usedToday, a.decimals, 4)} / {formatUnits(a.hotDailyCap, a.decimals)}
                    </td>
                    <td className="py-2 font-mono-num">{a.queued}</td>
                    <td className="py-2 text-end">
                      <button type="button" disabled={busy} onClick={() => void editLimits(a)} className="text-sky-300 cursor-pointer">
                        {L('محدودیت‌ها', 'Limits')}
                      </button>
                    </td>
                  </tr>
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
