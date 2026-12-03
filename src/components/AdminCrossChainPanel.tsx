import React, { useCallback, useEffect, useState } from 'react';
import { authedGet, authedPatch } from '../firebase';

interface XChainSettings {
  enabled: boolean;
  feeBps: number;
  feeWallet: string;
  updatedBy: string | null;
  updatedAt: string | null;
  maxFeeBps: number;
  apiKeySet: boolean;
}

/** Cross-chain swaps (0x Cross-Chain API): on/off, platform fee and the wallet that receives it. */
export function AdminCrossChainPanel({ fa }: { fa: boolean }) {
  const L = (f: string, e: string) => (fa ? f : e);
  const [info, setInfo] = useState<XChainSettings | null>(null);
  const [feePct, setFeePct] = useState('');
  const [wallet, setWallet] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  const apply = (d: XChainSettings) => {
    setInfo(d);
    setFeePct(String(d.feeBps / 100));
    setWallet(d.feeWallet);
  };

  const load = useCallback(async () => {
    const r = await authedGet<XChainSettings>('/api/admin/swap/xchain');
    if (r.ok) apply(r.data);
    else setMsg(r.data.error || 'Could not load');
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (patch: Partial<Pick<XChainSettings, 'enabled' | 'feeBps' | 'feeWallet'>>) => {
    setBusy(true);
    setMsg('');
    const r = await authedPatch<XChainSettings>('/api/admin/swap/xchain', patch);
    setBusy(false);
    if (r.ok) {
      apply(r.data);
      setMsg(L('ذخیره شد. تا ۳۰ ثانیه روی همه سرورها اعمال می‌شود.', 'Saved. Applies on every server within 30 s.'));
    } else setMsg(r.data.error || 'Failed');
  };

  const onSave = (e: React.FormEvent) => {
    e.preventDefault();
    const bps = Math.round(Number(feePct) * 100);
    if (!Number.isFinite(bps) || bps < 0 || (info && bps > info.maxFeeBps)) {
      setMsg(L(`کارمزد باید بین 0 و ${(info?.maxFeeBps || 100) / 100}٪ باشد.`, `Fee must be 0 to ${(info?.maxFeeBps || 100) / 100}%.`));
      return;
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(wallet.trim())) {
      setMsg(L('آدرس کیف پول EVM معتبر نیست.', 'Not a valid EVM wallet address.'));
      return;
    }
    void save({ feeBps: bps, feeWallet: wallet.trim() });
  };

  return (
    <section className="p-5 bg-[#111827] border border-slate-800 rounded-xl space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-white">{L('سواپ بین‌شبکه‌ای (0x Cross-Chain)', 'Cross-chain swap (0x Cross-Chain)')}</h2>
        {info && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void save({ enabled: !info.enabled })}
            className={`px-3 py-1 rounded text-xs font-semibold cursor-pointer disabled:opacity-50 ${
              info.enabled ? 'bg-emerald-600/20 text-emerald-300 border border-emerald-700' : 'bg-slate-700/40 text-slate-300 border border-slate-600'
            }`}
          >
            {info.enabled ? L('روشن · برای خاموش کردن بزنید', 'On · click to turn off') : L('خاموش · برای روشن کردن بزنید', 'Off · click to turn on')}
          </button>
        )}
      </div>

      {info && !info.apiKeySet && (
        <p className="text-xs text-amber-300">
          {L('ZEROX_API_KEY روی سرور تنظیم نشده؛ تب بین‌شبکه‌ای به کاربران نشان داده نمی‌شود.', 'ZEROX_API_KEY is not set on the server; the cross-chain tab is hidden from users.')}
        </p>
      )}

      {info && (
        <form onSubmit={onSave} className="grid gap-3 sm:grid-cols-[140px_1fr_auto] items-end">
          <label className="text-xs text-slate-400 space-y-1">
            <span>{L('کارمزد پلتفرم (٪)', 'Platform fee (%)')}</span>
            <input
              dir="ltr"
              inputMode="decimal"
              value={feePct}
              onChange={(e) => setFeePct(e.target.value.replace(',', '.'))}
              className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-700 rounded text-sm text-white font-mono-num"
            />
          </label>
          <label className="text-xs text-slate-400 space-y-1">
            <span>{L('کیف پول دریافت کارمزد (روی همه شبکه‌های EVM)', 'Fee wallet (same address on every EVM chain)')}</span>
            <input
              dir="ltr"
              value={wallet}
              onChange={(e) => setWallet(e.target.value)}
              placeholder="0x…"
              className="w-full px-3 py-2 bg-[#0B0F19] border border-slate-700 rounded text-sm text-white font-mono-num"
            />
          </label>
          <button
            type="submit"
            disabled={busy}
            className="px-4 py-2 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold cursor-pointer disabled:opacity-50"
          >
            {L('ذخیره', 'Save')}
          </button>
        </form>
      )}

      {info && (
        <p className="text-xs text-slate-500">
          {L(
            `کارمزد از توکن فروشی روی شبکه مبدا کم می‌شود و مستقیم به این کیف پول واریز می‌شود. پیشنهاد: 0.15 تا 0.3٪. حداکثر ${info.maxFeeBps / 100}٪.`,
            `Taken from the sell token on the origin chain and paid straight to this wallet. Suggested 0.15–0.3%. Max ${info.maxFeeBps / 100}%.`,
          )}
          {info.updatedAt && (
            <span dir="ltr" className="ms-1">
              · {info.updatedBy} · {new Date(info.updatedAt).toLocaleString()}
            </span>
          )}
        </p>
      )}

      {msg && <p className="text-xs text-slate-300">{msg}</p>}
    </section>
  );
}
