import React, { useEffect, useMemo, useRef, useState } from 'react';
import { BadgeCheck, Check, Search, TriangleAlert, X } from 'lucide-react';
import { TokenIcon } from './TokenIcon';
import { chainLogo, formatAmount, formatUsd, guessLogo, sameAddress, type SwapAsset } from './tokens';

export interface PickerRow {
  asset: SwapAsset;
  balance: number;
  usdValue: number | null;
}

interface Props {
  open: boolean;
  onClose: () => void;
  chain: 'TON' | 'EVM';
  chainId: number;
  rows: PickerRow[];
  selectedAddress: string;
  onSelect: (asset: SwapAsset) => void;
  lang: 'fa' | 'en';
}

const TON_ADDR_RE = /^[EUk0][Qf][A-Za-z0-9_-]{46}$|^-?\d:[0-9a-fA-F]{64}$/;
const EVM_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

export function TokenPickerModal({ open, onClose, chain, chainId, rows, selectedAddress, onSelect, lang }: Props) {
  const fa = lang === 'fa';
  const [query, setQuery] = useState('');
  const [imported, setImported] = useState<SwapAsset | null>(null);
  const [lookup, setLookup] = useState<'idle' | 'loading' | 'none'>('idle');
  const [remote, setRemote] = useState<SwapAsset[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setImported(null);
    setRemote([]);
    const t = setTimeout(() => inputRef.current?.focus(), 50);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => {
      clearTimeout(t);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);

  const q = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!q) return rows;
    return rows.filter(
      (r) =>
        r.asset.symbol.toLowerCase().includes(q) ||
        r.asset.name.toLowerCase().includes(q) ||
        r.asset.address.toLowerCase() === q,
    );
  }, [rows, q]);

  // A pasted contract address that is not in the list: look it up on-chain (TON jetton or EVM ERC-20).
  useEffect(() => {
    setImported(null);
    const raw = query.trim();
    const isTon = chain === 'TON' && TON_ADDR_RE.test(raw);
    const isEvm = chain === 'EVM' && EVM_ADDR_RE.test(raw);
    if ((!isTon && !isEvm) || filtered.length > 0) {
      setLookup('idle');
      return;
    }
    setLookup('loading');
    let cancelled = false;
    const url = isTon ? `/api/ton/jetton/${encodeURIComponent(raw)}` : `/api/evm/token/${raw}?chainId=${chainId}`;
    fetch(url)
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((d: Record<string, unknown>) => {
        if (cancelled) return;
        if (isTon) {
          setImported({
            address: String(d.address || raw),
            symbol: String(d.symbol || 'JETTON'),
            name: String(d.name || ''),
            decimals: Number(d.decimals ?? 9),
            logoUrl: String(d.logoUrl || ''),
            verified: Boolean(d.verifiedOnChain),
          });
        } else {
          if (Number(d.chainId) !== chainId || !d.symbol) throw new Error('other chain');
          setImported({
            address: String(d.tokenAddress || raw),
            symbol: String(d.symbol),
            name: String(d.name || d.symbol),
            decimals: Number(d.decimals ?? 18),
            logoUrl: String(d.logoUrl || ''),
            usdPrice: d.priceUsd ? Number(d.priceUsd) : null,
            verified: false,
            chainId,
          });
        }
        setLookup('idle');
      })
      .catch(() => !cancelled && setLookup('none'));
    return () => {
      cancelled = true;
    };
  }, [chain, chainId, query, filtered.length]);

  // TON: search STON.fi's full token list by name/symbol for tokens that are not in the short list.
  useEffect(() => {
    setRemote([]);
    const raw = query.trim();
    if (chain !== 'TON' || raw.length < 2 || TON_ADDR_RE.test(raw)) return;
    let cancelled = false;
    const t = setTimeout(() => {
      fetch(`/api/swap/stonfi/assets?q=${encodeURIComponent(raw)}`)
        .then((r) => (r.ok ? r.json() : Promise.reject()))
        .then((d: { assets?: SwapAsset[] }) => {
          if (cancelled) return;
          const known = new Set(rows.map((r) => r.asset.address.toLowerCase()));
          setRemote((d.assets || []).filter((a) => !known.has(a.address.toLowerCase())));
        })
        .catch(() => {});
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [chain, query, rows]);

  if (!open) return null;

  const mine = filtered.filter((r) => r.balance > 0).sort((a, b) => (b.usdValue || 0) - (a.usdValue || 0));
  const others = filtered.filter((r) => !(r.balance > 0));
  const popular = rows.filter((r) => r.asset.verified).slice(0, 5);
  const badge = chain === 'EVM' ? chainLogo(chainId) : undefined;

  const renderRow = (r: PickerRow) => {
    const a = r.asset;
    const selected = sameAddress(a.address, selectedAddress);
    const price = a.usdPrice ? formatUsd(a.usdPrice) : '';
    return (
      <button
        key={a.address}
        type="button"
        onClick={() => onSelect(a)}
        className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-start transition-colors cursor-pointer ${
          selected ? 'bg-emerald-500/10' : 'hover:bg-white/[0.04]'
        }`}
      >
        <TokenIcon
          symbol={a.symbol}
          logoUrl={a.logoUrl}
          fallbackUrl={guessLogo(chain, a.address, a.chainId || chainId)}
          size={40}
          badgeUrl={badge}
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span dir="ltr" className="font-semibold text-white truncate">
              {a.symbol}
            </span>
            {a.verified ? (
              <BadgeCheck className="w-4 h-4 text-sky-400 shrink-0" />
            ) : (
              <TriangleAlert className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            )}
          </div>
          <div className="text-xs text-slate-400 truncate text-start">
            {price ? (
              <>
                <bdi className="text-slate-300">{price}</bdi>
                <span className="mx-1 text-slate-600">·</span>
                <bdi>{a.name}</bdi>
              </>
            ) : (
              <bdi>{a.name}</bdi>
            )}
          </div>
        </div>
        <div dir="ltr" className="text-end shrink-0">
          {r.balance > 0 ? (
            <>
              <div className="text-sm font-semibold text-white font-mono-num">{formatAmount(r.balance)}</div>
              {r.usdValue ? <div className="text-xs text-slate-400 font-mono-num">{formatUsd(r.usdValue)}</div> : null}
            </>
          ) : selected ? (
            <Check className="w-4 h-4 text-emerald-400" />
          ) : null}
        </div>
      </button>
    );
  };

  return (
    <div className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center" role="dialog" aria-modal="true">
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={onClose} />
      <div className="relative w-full sm:max-w-[440px] h-[88vh] sm:h-[640px] flex flex-col bg-[#0d1424] border border-slate-800 rounded-t-3xl sm:rounded-3xl shadow-2xl shadow-black/60">
        <div className="sm:hidden mx-auto mt-2.5 h-1 w-10 rounded-full bg-slate-700" />
        <div className="flex items-center justify-between px-5 pt-4 pb-3">
          <h2 className="text-base font-semibold text-white">{fa ? 'انتخاب توکن' : 'Select a token'}</h2>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-white/5 cursor-pointer"
            aria-label="Close"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="px-5">
          <div className="flex items-center gap-2 px-3.5 py-3 bg-[#0B0F19] border border-slate-800 focus-within:border-emerald-500/60 rounded-2xl">
            <Search className="w-4 h-4 text-slate-500 shrink-0" />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={fa ? 'جستجوی نام، نماد یا آدرس قرارداد' : 'Search name, symbol or paste address'}
              className="w-full bg-transparent text-sm text-white placeholder:text-slate-500 focus:outline-none"
            />
          </div>
          {popular.length > 0 && !q && (
            <div className="flex flex-wrap gap-2 mt-3">
              {popular.map((r) => (
                <button
                  key={`chip-${r.asset.address}`}
                  type="button"
                  onClick={() => onSelect(r.asset)}
                  className={`flex items-center gap-1.5 ps-1.5 pe-3 py-1.5 rounded-full border text-sm font-medium cursor-pointer transition-colors ${
                    sameAddress(r.asset.address, selectedAddress)
                      ? 'border-emerald-500/60 bg-emerald-500/10 text-white'
                      : 'border-slate-800 bg-white/[0.03] text-slate-200 hover:border-slate-600'
                  }`}
                >
                  <TokenIcon
                    symbol={r.asset.symbol}
                    logoUrl={r.asset.logoUrl}
                    fallbackUrl={guessLogo(chain, r.asset.address, r.asset.chainId || chainId)}
                    size={22}
                  />
                  <span dir="ltr">{r.asset.symbol}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="mt-3 border-t border-slate-800/80 flex-1 overflow-y-auto px-2 pb-3 [scrollbar-width:thin]">
          {mine.length > 0 && (
            <>
              <div className="px-3 pt-3 pb-1 text-[11px] font-semibold tracking-wider text-slate-500 uppercase">
                {fa ? 'توکن‌های من' : 'My tokens'}
              </div>
              {mine.map(renderRow)}
            </>
          )}
          {others.length > 0 && (
            <>
              <div className="px-3 pt-3 pb-1 text-[11px] font-semibold tracking-wider text-slate-500 uppercase">
                {fa ? 'همه توکن‌ها' : 'All tokens'}
              </div>
              {others.map(renderRow)}
            </>
          )}
          {remote.length > 0 && (
            <>
              <div className="px-3 pt-3 pb-1 text-[11px] font-semibold tracking-wider text-slate-500 uppercase">
                {fa ? 'نتایج بیشتر از STON.fi' : 'More from STON.fi'}
              </div>
              {remote.map((a) => renderRow({ asset: a, balance: 0, usdValue: null }))}
            </>
          )}
          {imported && (
            <>
              <div className="px-3 pt-3 pb-1 text-[11px] font-semibold tracking-wider text-slate-500 uppercase">
                {fa ? 'یافته‌شده با آدرس' : 'Found by address'}
              </div>
              {renderRow({ asset: imported, balance: 0, usdValue: null })}
              {!imported.verified && (
                <p className="mx-3 mt-1 text-xs text-amber-300/90">
                  {fa
                    ? 'این توکن تأیید نشده است. پیش از معامله آدرس قرارداد را بررسی کنید.'
                    : 'This token is not verified. Check the contract address before trading.'}
                </p>
              )}
            </>
          )}
          {filtered.length === 0 && !imported && remote.length === 0 && (
            <div className="px-3 py-10 text-center text-sm text-slate-500">
              {lookup === 'loading' ? (fa ? 'در حال جستجو...' : 'Looking up token...') : fa ? 'توکنی یافت نشد' : 'No tokens found'}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
