/** Standalone P2P admin console at /p2p/admin, separate from the exchange admin panel. */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { GoogleAuthProvider, signInWithPopup } from 'firebase/auth';
import { auth } from '../../firebase';
import { api, ApiError, COUNTRIES, country, countryName, fmtAsset, fmtFiat, fmtPrice, formatUnits, parseUnits, useLang, useUser, when, type Order, type Stats } from '../lib';
import { Chat, statusBadge } from '../OrderView';
import { Badge, Btn, Card, Empty, ErrorText, Field, Input, LangProvider, Logo, Modal, Notice, Num, Select, TextArea, cx, useL } from '../ui';

type Section = 'overview' | 'appeals' | 'orders' | 'users' | 'methods' | 'countries' | 'requests' | 'ads' | 'settings';

export default function P2PAdminApp() {
  const [lang, setLang] = useLang();
  return (
    <LangProvider value={lang}>
      <Console lang={lang} setLang={setLang} />
    </LangProvider>
  );
}

interface Overview {
  counts: Record<string, number>;
  volume24h: Array<{ asset: string; volume: string }>;
}

function Console({ lang, setLang }: { lang: 'en' | 'fa'; setLang: (l: 'en' | 'fa') => void }) {
  const { L } = useL();
  const { user, ready } = useUser();
  const [section, setSection] = useState<Section>(() => (window.location.hash.replace('#', '') as Section) || 'overview');
  const [ov, setOv] = useState<Overview | null>(null);
  const [denied, setDenied] = useState('');
  const [openOrder, setOpenOrder] = useState<string | null>(null);

  const loadOv = useCallback(async () => {
    try {
      setOv(await api<Overview>('/api/p2p/admin/overview'));
      setDenied('');
    } catch (e) {
      setDenied(e instanceof ApiError && e.status === 403 ? L('This console is for P2P admins only.', 'این کنسول فقط برای ادمین پی‌تو‌پی است.') : (e as Error).message);
    }
  }, [L]);
  useEffect(() => {
    document.title = 'Sepex One P2P Admin';
  }, []);
  useEffect(() => {
    if (ready && user) {
      void loadOv();
    }
  }, [ready, user, loadOv]);
  useEffect(() => {
    window.location.hash = section;
  }, [section]);

  const c = ov?.counts || {};
  const nav: Array<[Section, string, number?]> = [
    ['overview', L('Overview', 'داشبورد')],
    ['appeals', L('Appeals', 'اعتراض‌ها'), c.appeals],
    ['orders', L('Orders', 'سفارش‌ها')],
    ['users', L('Users & advertisers', 'کاربران و آگهی‌دهنده‌ها'), c.advertiser_requests],
    ['methods', L('Payment methods', 'روش‌های پرداخت'), c.pending_methods],
    ['countries', L('Countries & fees', 'کشورها و کارمزد')],
    ['requests', L('Country requests', 'درخواست کشور'), c.country_requests],
    ['ads', L('Ads', 'آگهی‌ها')],
    ['settings', L('Switches & rules', 'کلیدها و قوانین')],
  ];

  if (ready && !user)
    return (
      <div className="grid min-h-screen place-items-center bg-[#0B0F19] text-slate-100">
        <Card className="p-6 text-center">
          <Logo suffix="P2P ADMIN" />
          <Btn className="mt-5" onClick={() => signInWithPopup(auth, new GoogleAuthProvider()).catch(() => {})}>
            {L('Sign in with Google', 'ورود با گوگل')}
          </Btn>
        </Card>
      </div>
    );

  return (
    <div className="min-h-screen bg-[#0B0F19] text-slate-100">
      <header className="flex h-16 items-center justify-between border-b border-[#1c2742] px-5">
        <Logo suffix="P2P ADMIN" />
        <div className="flex items-center gap-2">
          <a href="/?section=admin" className="hidden rounded-full border border-[#1c2742] px-3 py-1.5 text-sm text-slate-400 hover:text-white sm:block">
            {L('Main admin', 'ادمین اصلی')}
          </a>
          <a href="/p2p" className="rounded-full border border-[#1c2742] px-3 py-1.5 text-sm text-slate-400 hover:text-white">
            {L('Open P2P', 'باز کردن پی‌تو‌پی')}
          </a>
          <button onClick={() => void loadOv()} className="rounded-full border border-[#1c2742] px-3 py-1.5 text-sm text-slate-300 hover:text-white">
            {L('Refresh', 'تازه کردن')}
          </button>
          <button onClick={() => setLang(lang === 'fa' ? 'en' : 'fa')} className="rounded-full border border-[#1c2742] px-3 py-1.5 text-sm">
            {lang === 'fa' ? 'EN' : 'فا'}
          </button>
          <span className="hidden rounded-full bg-[#111a2e] px-3 py-1.5 text-sm text-slate-300 sm:block">{user?.email}</span>
        </div>
      </header>
      {denied ? (
        <div className="p-6">
          <Notice tone="red">{denied}</Notice>
        </div>
      ) : (
        <div className="flex flex-col md:flex-row">
          <aside className="flex gap-1 overflow-x-auto border-b border-[#1c2742] p-3 md:min-h-[calc(100vh-64px)] md:w-60 md:flex-none md:flex-col md:border-b-0 md:border-e">
            {nav.map(([id, label, n]) => (
              <button
                key={id}
                onClick={() => setSection(id)}
                className={cx('flex flex-none items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-start text-sm', section === id ? 'bg-[#111a2e] text-white' : 'text-slate-400 hover:text-white')}
              >
                {label}
                {n ? <Badge tone={id === 'appeals' ? 'red' : 'yellow'}>{n}</Badge> : null}
              </button>
            ))}
          </aside>
          <main className="min-w-0 flex-1 p-4 md:p-6">
            {section === 'overview' && <OverviewPage ov={ov} onGo={setSection} />}
            {section === 'appeals' && <OrdersPage status="appeal" onOpen={setOpenOrder} />}
            {section === 'orders' && <OrdersPage onOpen={setOpenOrder} />}
            {section === 'users' && <UsersPage onChanged={loadOv} />}
            {section === 'methods' && <MethodsPage onChanged={loadOv} />}
            {section === 'countries' && <CountriesPage />}
            {section === 'requests' && <RequestsPage onChanged={loadOv} />}
            {section === 'ads' && <AdsPage />}
            {section === 'settings' && <SettingsPage />}
          </main>
        </div>
      )}
      {openOrder && (
        <OrderDrawer
          id={openOrder}
          onClose={() => {
            setOpenOrder(null);
            void loadOv();
          }}
        />
      )}
    </div>
  );
}

function H({ children, right }: { children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
      <h2 className="text-xl font-bold">{children}</h2>
      {right}
    </div>
  );
}

/* ---------------- overview ---------------- */
function OverviewPage({ ov, onGo }: { ov: Overview | null; onGo: (s: Section) => void }) {
  const { L } = useL();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  useEffect(() => {
    api<{ global: { enabled: boolean } }>('/api/p2p/admin/settings').then((s) => setEnabled(s.global.enabled)).catch(() => {});
  }, []);
  const toggle = async () => {
    const s = await api<{ global: { enabled: boolean } }>('/api/p2p/admin/settings', { enabled: !enabled });
    setEnabled(s.global.enabled);
  };
  const c = ov?.counts || {};
  const tiles: Array<[string, number | undefined, Section, string]> = [
    [L('Open appeals', 'اعتراض‌های باز'), c.appeals, 'appeals', 'text-rose-300'],
    [L('Open orders', 'سفارش‌های باز'), c.open_orders, 'orders', ''],
    [L('Completed (24h)', 'تکمیل‌شده (۲۴ ساعت)'), c.completed_24h, 'orders', 'text-emerald-300'],
    [L('Online ads', 'آگهی‌های فعال'), c.online_ads, 'ads', ''],
    [L('Advertiser applications', 'درخواست آگهی‌دهندگی'), c.advertiser_requests, 'users', 'text-amber-300'],
    [L('Payment methods to review', 'روش پرداخت برای بررسی'), c.pending_methods, 'methods', 'text-amber-300'],
    [L('Country requests', 'درخواست کشور'), c.country_requests, 'requests', 'text-amber-300'],
    [L('P2P profiles', 'پروفایل‌های پی‌تو‌پی'), c.profiles, 'users', ''],
  ];
  return (
    <div>
      <H
        right={
          enabled !== null && (
            <button onClick={toggle} className={cx('rounded-full px-4 py-2 text-sm font-bold', enabled ? 'bg-emerald-500/15 text-emerald-300' : 'bg-rose-500/15 text-rose-300')}>
              ● {enabled ? L('P2P is ON — switch off', 'پی‌تو‌پی روشن است — خاموش کن') : L('P2P is OFF — switch on', 'پی‌تو‌پی خاموش است — روشن کن')}
            </button>
          )
        }
      >
        {L('P2P overview', 'نمای کلی پی‌تو‌پی')}
      </H>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {tiles.map(([label, n, s, tone]) => (
          <button key={label} onClick={() => onGo(s)} className="rounded-2xl border border-[#1c2742] bg-[#0d1424] p-4 text-start hover:border-[#2a3a5e]">
            <div className="text-xs text-slate-400">{label}</div>
            <Num className={cx('mt-1 block text-2xl font-extrabold', tone)}>{n ?? '—'}</Num>
          </button>
        ))}
      </div>
      <Card className="mt-4 p-4">
        <div className="text-sm text-slate-400">{L('Volume (24h)', 'حجم (۲۴ ساعت)')}</div>
        <div className="mt-1 flex flex-wrap gap-4">
          {ov?.volume24h.length ? ov.volume24h.map((v) => <Num key={v.asset} className="text-lg font-bold">{fmtAsset(v.volume, v.asset === 'USDT' ? 6 : 9, 2)} {v.asset}</Num>) : <span className="text-slate-500">—</span>}
        </div>
      </Card>
    </div>
  );
}

/* ---------------- orders / appeals ---------------- */
function OrdersPage({ status, onOpen }: { status?: string; onOpen: (id: string) => void }) {
  const { L, fa } = useL();
  const [filter, setFilter] = useState(status || '');
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<Order[] | null>(null);
  const load = useCallback(() => {
    const qs = new URLSearchParams();
    if (filter) qs.set('status', filter);
    if (q.trim()) qs.set('q', q.trim());
    api<{ orders: Order[] }>(`/api/p2p/admin/orders?${qs}`).then((r) => setRows(r.orders)).catch(() => setRows([]));
  }, [filter, q]);
  useEffect(() => {
    const t = setTimeout(load, 300);
    return () => clearTimeout(t);
  }, [load]);
  return (
    <div>
      <H>{status ? L('Appeals', 'اعتراض‌ها') : L('Orders', 'سفارش‌ها')}</H>
      {!status && (
        <div className="mb-3 flex flex-wrap gap-2">
          <Select value={filter} onChange={(e) => setFilter(e.target.value)} className="w-52">
            <option value="">{L('All statuses', 'همه وضعیت‌ها')}</option>
            <option value="pending_payment">{L('Waiting for payment', 'در انتظار پرداخت')}</option>
            <option value="paid">{L('Paid', 'پرداخت‌شده')}</option>
            <option value="appeal">{L('Appeal', 'اعتراض')}</option>
            <option value="completed">{L('Completed', 'تکمیل')}</option>
            <option value="cancelled">{L('Cancelled', 'لغو')}</option>
          </Select>
          <Input className="w-64" placeholder={L('Order number or nickname', 'شماره سفارش یا نام کاربری')} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      )}
      <Card className="overflow-x-auto">
        <table className="w-full min-w-[760px] text-sm">
          <thead>
            <tr className="border-b border-[#1c2742] text-[13px] text-slate-400">
              {[L('Order', 'سفارش'), L('Buyer → Seller', 'خریدار ← فروشنده'), L('Amount', 'مقدار'), L('Fiat', 'فیات'), L('Status', 'وضعیت'), L('Created', 'ثبت')].map((h) => (
                <th key={h} className="px-4 py-3 text-start font-medium">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows?.map((o) => (
              <tr key={o.id} onClick={() => onOpen(o.id)} className="cursor-pointer border-b border-[#151f36] hover:bg-[#111a2e]">
                <td className="px-4 py-3">
                  <Num>{o.id}</Num>
                </td>
                <td className="px-4 py-3">
                  {o.buyer} → {o.seller}
                </td>
                <td className="px-4 py-3">
                  <Num>{fmtAsset(o.amount, o.decimals, 4)} {o.asset}</Num>
                </td>
                <td className="px-4 py-3">
                  <Num>{fmtFiat(o.fiatAmount, o.fiat)} {o.fiat}</Num>
                </td>
                <td className="px-4 py-3">{statusBadge(o, L)}</td>
                <td className="px-4 py-3 text-slate-400">{when(o.createdAt, fa)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {rows?.length === 0 && <Empty>{status ? L('No open appeals. 🎉', 'اعتراض بازی نیست. 🎉') : L('No orders.', 'سفارشی نیست.')}</Empty>}
      </Card>
    </div>
  );
}

function OrderDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const { L, fa } = useL();
  const [o, setO] = useState<Order | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(() => {
    api<{ order: Order }>(`/api/p2p/admin/orders/${id}`).then((r) => setO(r.order)).catch((e) => setError((e as Error).message));
  }, [id]);
  useEffect(load, [load]);
  const resolve = async (decision: 'release' | 'refund') => {
    const what = decision === 'release' ? L(`release the escrow to ${o?.buyer}`, `امانت به ${o?.buyer} آزاد شود`) : L(`return the escrow to ${o?.seller}`, `امانت به ${o?.seller} برگردد`);
    if (!confirm(`${L('Confirm', 'تأیید')}: ${what}?`)) return;
    setBusy(decision);
    setError('');
    try {
      await api(`/api/p2p/admin/orders/${id}/resolve`, { decision, note });
      load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy('');
    }
  };
  const open = o && ['pending_payment', 'paid', 'appeal'].includes(o.status);
  return (
    <Modal title={<>{L('Order', 'سفارش')} <Num>{id}</Num></>} onClose={onClose} wide>
      {!o ? (
        <Empty>{error || L('Loading…', 'در حال بارگذاری…')}</Empty>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-3">
            <div>{statusBadge(o, L)}</div>
            {o.appealReason && (
              <Notice tone="red">
                <b>{o.appealBy === 'buyer' ? L('Buyer', 'خریدار') : L('Seller', 'فروشنده')}:</b> {o.appealReason}
              </Notice>
            )}
            <div className="rounded-xl bg-[#111a2e] p-3 text-sm leading-7">
              <Row k={L('Escrow', 'امانت')} v={<Num>{fmtAsset(o.escrow, o.decimals, 6)} {o.asset}</Num>} />
              <Row k={L('Fiat', 'فیات')} v={<Num>{fmtFiat(o.fiatAmount, o.fiat)} {o.fiat}</Num>} />
              <Row k={L('Price', 'قیمت')} v={<Num>{fmtPrice(o.price)}</Num>} />
              <Row k={L('Method', 'روش')} v={o.paidMethod || o.payMethods.map((m) => m.name).join(', ')} />
              <Row k={L('Created', 'ثبت')} v={when(o.createdAt, fa)} />
              <Row k={L('Marked paid', 'اعلام پرداخت')} v={when(o.paidAt, fa)} />
              <Row k={L('Appeal', 'اعتراض')} v={when(o.appealAt, fa)} />
            </div>
            <div className="grid grid-cols-2 gap-2 text-sm">
              <div className="rounded-xl border border-[#1c2742] p-3">
                <div className="text-xs text-slate-400">{L('Buyer', 'خریدار')}</div>
                <b>{o.buyer}</b>
                <div className="text-xs text-slate-400">{o.buyerVerifiedName || '—'}</div>
              </div>
              <div className="rounded-xl border border-[#1c2742] p-3">
                <div className="text-xs text-slate-400">{L('Seller', 'فروشنده')}</div>
                <b>{o.seller}</b>
                <div className="text-xs text-slate-400">{o.sellerVerifiedName || '—'}</div>
              </div>
            </div>
            <div className="rounded-xl border border-[#1c2742] p-3 text-xs leading-6 text-slate-300">
              <div className="mb-1 text-slate-400">{L('Seller’s receiving accounts', 'حساب‌های دریافت فروشنده')}</div>
              {o.payMethods.map((m, i) => (
                <div key={i}>
                  {m.name}: {m.accountName} · <span dir="ltr">{m.accountNumber}</span>
                </div>
              ))}
            </div>
            {open ? (
              <div>
                <TextArea placeholder={L('Decision note (shown to both sides)…', 'یادداشت تصمیم (برای هر دو طرف)…')} value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
                <ErrorText>{error}</ErrorText>
                <div className="mt-2 flex flex-wrap gap-2">
                  <Btn busy={busy === 'release'} disabled={note.trim().length < 3} onClick={() => resolve('release')}>
                    {L('Release to buyer', 'آزادسازی به خریدار')}
                  </Btn>
                  <Btn kind="danger" busy={busy === 'refund'} disabled={note.trim().length < 3} onClick={() => resolve('refund')}>
                    {L('Refund seller', 'برگشت به فروشنده')}
                  </Btn>
                </div>
                <p className="mt-2 text-xs text-slate-500">{L('Each decision is one balanced ledger transaction and stays in the order history.', 'هر تصمیم یک تراکنش متوازن در دفتر کل است و در تاریخچه سفارش می‌ماند.')}</p>
              </div>
            ) : (
              o.resolveNote && <Notice tone="blue">{o.resolveNote}</Notice>
            )}
          </div>
          <Card className="overflow-hidden">
            <Chat base={`/api/p2p/admin/orders/${id}`} me="admin" />
          </Card>
        </div>
      )}
    </Modal>
  );
}

function Row({ k, v }: { k: React.ReactNode; v: React.ReactNode }) {
  return (
    <div className="flex justify-between gap-3">
      <span className="text-slate-400">{k}</span>
      <span className="text-end">{v}</span>
    </div>
  );
}

/* ---------------- users ---------------- */
interface AdminProfile {
  uid: string;
  nickname: string;
  country: string;
  status: 'active' | 'banned';
  banReason: string | null;
  advertiser: string;
  merchant: boolean;
  kyc: { status: string; name: string | null; country: string | null };
  stats: Stats;
  createdAt: string;
}
function UsersPage({ onChanged }: { onChanged: () => void }) {
  const { L, fa } = useL();
  const [which, setWhich] = useState('requested');
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<AdminProfile[] | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    const qs = new URLSearchParams();
    if (which) qs.set('which', which);
    if (q.trim()) qs.set('q', q.trim());
    api<{ profiles: AdminProfile[] }>(`/api/p2p/admin/profiles?${qs}`).then((r) => setRows(r.profiles)).catch((e) => setError((e as Error).message));
  }, [which, q]);
  useEffect(() => {
    const t = setTimeout(load, 300);
    return () => clearTimeout(t);
  }, [load]);
  const save = async (uid: string, body: Record<string, unknown>) => {
    setError('');
    try {
      await api(`/api/p2p/admin/profiles/${encodeURIComponent(uid)}`, body);
      load();
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div>
      <H>{L('Users & advertisers', 'کاربران و آگهی‌دهنده‌ها')}</H>
      <div className="mb-3 flex flex-wrap gap-2">
        {[
          ['requested', L('Applications', 'درخواست‌ها')],
          ['advertisers', L('Advertisers', 'آگهی‌دهنده‌ها')],
          ['banned', L('Restricted', 'محدود')],
          ['', L('All', 'همه')],
        ].map(([v, l]) => (
          <button key={v} onClick={() => setWhich(v)} className={cx('rounded-lg px-3.5 py-1.5 text-sm', which === v ? 'bg-[#16213a] text-white' : 'text-slate-400')}>
            {l}
          </button>
        ))}
        <Input className="w-60" placeholder={L('Nickname or name', 'نام کاربری یا نام')} value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <ErrorText>{error}</ErrorText>
      <div className="space-y-2">
        {rows?.map((p) => (
          <Card key={p.uid} className="flex flex-wrap items-center justify-between gap-3 p-4">
            <div>
              <div className="font-bold">
                {p.nickname} {p.merchant && <Badge tone="yellow">{L('Merchant', 'تاجر')}</Badge>} {p.status === 'banned' && <Badge tone="red">{L('Restricted', 'محدود')}</Badge>}{' '}
                <Badge tone={p.advertiser === 'approved' ? 'green' : p.advertiser === 'requested' ? 'yellow' : 'slate'}>{p.advertiser}</Badge>
              </div>
              <div className="mt-1 text-xs leading-6 text-slate-400">
                {country(p.country)?.flag} {countryName(p.country, fa)} · KYC {p.kyc.status} · {p.kyc.name || '—'} ({p.kyc.country || '—'}) ·{' '}
                <Num>{p.stats.trades30d}</Num> {L('orders/30d', 'معامله/۳۰ روز')} · {p.stats.completion30d ?? '—'}% · 👍 {p.stats.positive ?? '—'}%
              </div>
              {p.banReason && <div className="text-xs text-rose-300">{p.banReason}</div>}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {p.advertiser !== 'approved' && (
                <Btn className="py-1.5" onClick={() => save(p.uid, { advertiser: 'approved' })}>
                  {L('Approve advertiser', 'تأیید آگهی‌دهنده')}
                </Btn>
              )}
              {p.advertiser === 'requested' && (
                <Btn kind="ghost" className="py-1.5" onClick={() => save(p.uid, { advertiser: 'rejected', note: prompt(L('Reason (shown to user)', 'دلیل (به کاربر نشان داده می‌شود)')) || null })}>
                  {L('Reject', 'رد')}
                </Btn>
              )}
              {p.advertiser === 'approved' && (
                <Btn kind="ghost" className="py-1.5" onClick={() => save(p.uid, { advertiser: 'none' })}>
                  {L('Remove advertiser', 'لغو آگهی‌دهندگی')}
                </Btn>
              )}
              <Btn kind="ghost" className="py-1.5" onClick={() => save(p.uid, { merchant: !p.merchant })}>
                {p.merchant ? L('Remove badge', 'حذف نشان') : L('Merchant badge', 'نشان تاجر')}
              </Btn>
              {p.status === 'active' ? (
                <Btn kind="ghost" className="py-1.5 text-rose-300" onClick={() => {
                  const r = prompt(L('Reason for restriction', 'دلیل محدودیت'));
                  if (r) void save(p.uid, { status: 'banned', banReason: r });
                }}>
                  {L('Restrict', 'محدود کردن')}
                </Btn>
              ) : (
                <Btn kind="ghost" className="py-1.5" onClick={() => save(p.uid, { status: 'active' })}>
                  {L('Lift restriction', 'رفع محدودیت')}
                </Btn>
              )}
            </div>
          </Card>
        ))}
        {rows?.length === 0 && (
          <Card>
            <Empty>{L('Nobody here.', 'موردی نیست.')}</Empty>
          </Card>
        )}
      </div>
    </div>
  );
}

/* ---------------- payment methods ---------------- */
interface AdminMethod {
  id: string;
  country: string;
  name: string;
  kind: string;
  account_label: string;
  website: string | null;
  color: string;
  status: string;
  proposer: string | null;
  admin_note: string | null;
}
function MethodsPage({ onChanged }: { onChanged: () => void }) {
  const { L, fa } = useL();
  const [status, setStatus] = useState('pending');
  const [rows, setRows] = useState<AdminMethod[] | null>(null);
  const [edit, setEdit] = useState<Partial<AdminMethod> | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    api<{ methods: AdminMethod[] }>(`/api/p2p/admin/methods${status ? `?status=${status}` : ''}`).then((r) => setRows(r.methods)).catch((e) => setError((e as Error).message));
  }, [status]);
  useEffect(load, [load]);
  const save = async (body: Record<string, unknown>) => {
    setError('');
    try {
      await api('/api/p2p/admin/methods', body);
      setEdit(null);
      load();
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div>
      <H right={<Btn onClick={() => setEdit({ country: 'AF', kind: 'mobile_wallet', color: '#22c55e', status: 'approved' })}>+ {L('Add method', 'افزودن روش')}</Btn>}>
        {L('Payment methods', 'روش‌های پرداخت')}
      </H>
      <Notice tone="blue" className="mb-3">
        {L('Approve only providers that are licensed or well known in that country. Users can only receive money through approved methods.', 'فقط شرکت‌هایی را تأیید کنید که در آن کشور مجوز دارند یا شناخته‌شده‌اند. کاربران فقط از طریق روش‌های تأییدشده پول دریافت می‌کنند.')}
      </Notice>
      <div className="mb-3 flex gap-2">
        {[
          ['pending', L('To review', 'برای بررسی')],
          ['approved', L('Approved', 'تأییدشده')],
          ['rejected', L('Rejected', 'ردشده')],
          ['disabled', L('Disabled', 'غیرفعال')],
          ['', L('All', 'همه')],
        ].map(([v, l]) => (
          <button key={v} onClick={() => setStatus(v)} className={cx('rounded-lg px-3.5 py-1.5 text-sm', status === v ? 'bg-[#16213a] text-white' : 'text-slate-400')}>
            {l}
          </button>
        ))}
      </div>
      <ErrorText>{error}</ErrorText>
      <Card className="divide-y divide-[#151f36]">
        {rows?.map((m) => (
          <div key={m.id} className="flex flex-wrap items-center justify-between gap-3 p-4">
            <div style={{ borderInlineStart: `3px solid ${m.color}`, paddingInlineStart: 10 }}>
              <div className="font-bold">
                {m.name} <span className="text-sm font-normal text-slate-400">{country(m.country)?.flag} {countryName(m.country, fa)} · {m.kind}</span>{' '}
                <Badge tone={m.status === 'approved' ? 'green' : m.status === 'pending' ? 'yellow' : 'red'}>{m.status}</Badge>
              </div>
              <div className="text-xs text-slate-400">
                {m.account_label}
                {m.website && (
                  <>
                    {' · '}
                    <a href={m.website} target="_blank" rel="noreferrer noopener" className="text-sky-300 hover:underline" dir="ltr">
                      {m.website}
                    </a>
                  </>
                )}
                {m.proposer && <> · {L('suggested by', 'پیشنهاد')} {m.proposer}</>}
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {m.status !== 'approved' && (
                <Btn className="py-1.5" onClick={() => save({ id: m.id, status: 'approved' })}>
                  {L('Approve', 'تأیید')}
                </Btn>
              )}
              {m.status === 'pending' && (
                <Btn kind="ghost" className="py-1.5" onClick={() => save({ id: m.id, status: 'rejected', note: prompt(L('Reason', 'دلیل')) })}>
                  {L('Reject', 'رد')}
                </Btn>
              )}
              {m.status === 'approved' && (
                <Btn kind="ghost" className="py-1.5" onClick={() => save({ id: m.id, status: 'disabled' })}>
                  {L('Disable', 'غیرفعال')}
                </Btn>
              )}
              <Btn kind="ghost" className="py-1.5" onClick={() => setEdit(m)}>
                {L('Edit', 'ویرایش')}
              </Btn>
            </div>
          </div>
        ))}
        {rows?.length === 0 && <Empty>{L('Nothing here.', 'موردی نیست.')}</Empty>}
      </Card>
      {edit && <MethodForm m={edit} onClose={() => setEdit(null)} onSave={save} />}
    </div>
  );
}

function MethodForm({ m, onClose, onSave }: { m: Partial<AdminMethod>; onClose: () => void; onSave: (b: Record<string, unknown>) => void }) {
  const { L, fa } = useL();
  const [f, setF] = useState({ country: m.country || 'AF', name: m.name || '', kind: m.kind || 'mobile_wallet', accountLabel: m.account_label || '', website: m.website || '', color: m.color || '#22c55e', status: m.status || 'approved' });
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });
  return (
    <Modal title={m.id ? L('Edit method', 'ویرایش روش') : L('Add method', 'افزودن روش')} onClose={onClose}>
      {!m.id && (
        <Field label={L('Country', 'کشور')}>
          <Select value={f.country} onChange={set('country')}>
            {COUNTRIES.map((c) => (
              <option key={c.code} value={c.code}>
                {c.flag} {fa ? c.nameFa : c.name}
              </option>
            ))}
          </Select>
        </Field>
      )}
      <Field className="mt-3" label={L('Name', 'نام')}>
        <Input value={f.name} onChange={set('name')} maxLength={40} />
      </Field>
      <div className="mt-3 grid grid-cols-2 gap-3">
        <Field label={L('Type', 'نوع')}>
          <Select value={f.kind} onChange={set('kind')}>
            {['mobile_wallet', 'bank', 'remittance', 'cash', 'other'].map((k) => (
              <option key={k}>{k}</option>
            ))}
          </Select>
        </Field>
        <Field label={L('Colour', 'رنگ')}>
          <Input type="color" value={f.color} onChange={set('color')} className="h-[42px] p-1" />
        </Field>
      </div>
      <Field className="mt-3" label={L('Account field label', 'برچسب فیلد حساب')}>
        <Input value={f.accountLabel} onChange={set('accountLabel')} maxLength={40} placeholder="Phone number" />
      </Field>
      <Field className="mt-3" label={L('Website', 'وب‌سایت')}>
        <Input value={f.website} onChange={set('website')} maxLength={200} dir="ltr" />
      </Field>
      <Btn className="mt-4 w-full" disabled={f.name.trim().length < 2} onClick={() => onSave({ ...f, id: m.id })}>
        {L('Save', 'ذخیره')}
      </Btn>
    </Modal>
  );
}

/* ---------------- countries ---------------- */
interface Settings {
  global: Record<string, number | boolean | string>;
  assets: Array<{ asset: string; decimals: number; enabled: boolean; min_amount: string }>;
  countries: Array<{ code: string; enabled: boolean; fee_bps: number }>;
  allAssets: Array<{ code: string; name: string; decimals: number; is_active: boolean }>;
  rates?: Record<string, { rate: string; updatedAt: string }>;
  telegramReady?: boolean;
}
function CountriesPage() {
  const { L, fa } = useL();
  const [s, setS] = useState<Settings | null>(null);
  const [q, setQ] = useState('');
  const [error, setError] = useState('');
  const [fees, setFees] = useState<Record<string, string>>({});
  useEffect(() => {
    api<Settings>('/api/p2p/admin/settings').then(setS).catch((e) => setError((e as Error).message));
  }, []);
  const save = async (code: string, body: Record<string, unknown>) => {
    setError('');
    try {
      await api<Settings>(`/api/p2p/admin/countries/${code}`, body);
      setS(await api<Settings>('/api/p2p/admin/settings'));
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const [refreshing, setRefreshing] = useState(false);
  const refreshRates = async () => {
    setRefreshing(true);
    setError('');
    try {
      await api('/api/p2p/admin/rates/refresh', {});
      setS(await api<Settings>('/api/p2p/admin/settings'));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRefreshing(false);
    }
  };
  const byCode = useMemo(() => new Map((s?.countries || []).map((c) => [c.code, c])), [s]);
  const list = COUNTRIES.filter((c) => !q || `${c.name} ${c.nameFa} ${c.code} ${c.currency}`.toLowerCase().includes(q.toLowerCase())).sort(
    (a, b) => Number(Boolean(byCode.get(b.code)?.enabled)) - Number(Boolean(byCode.get(a.code)?.enabled)),
  );
  return (
    <div>
      <H>{L('Countries & fees', 'کشورها و کارمزد')}</H>
      <p className="mb-3 text-sm text-slate-400">
        {L('Only users from open countries can trade. Fee is charged to the advertiser, in crypto, when an order completes (100 = 1%).', 'فقط کاربران کشورهای باز می‌توانند معامله کنند. کارمزد از آگهی‌دهنده و به کریپتو هنگام تکمیل سفارش گرفته می‌شود (۱۰۰ = ۱٪).')}
      </p>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <Input className="max-w-sm" placeholder={L('Search country or currency', 'جستجوی کشور یا ارز')} value={q} onChange={(e) => setQ(e.target.value)} />
        <Btn kind="ghost" className="py-2" busy={refreshing} onClick={refreshRates}>
          {L('Refresh market rates', 'به‌روزرسانی نرخ بازار')}
        </Btn>
        <span className="text-xs text-slate-500">{L('Rates are used for floating-price ads and refresh by themselves every 6 hours.', 'نرخ‌ها برای آگهی‌های قیمت شناور است و هر ۶ ساعت خودکار به‌روز می‌شود.')}</span>
      </div>
      <ErrorText>{error}</ErrorText>
      <Card className="divide-y divide-[#151f36]">
        {list.slice(0, 80).map((c) => {
          const row = byCode.get(c.code);
          const on = Boolean(row?.enabled);
          return (
            <div key={c.code} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
              <div className="min-w-[200px]">
                {c.flag} <b>{fa ? c.nameFa : c.name}</b> <span className="text-xs text-slate-500">{c.code} · {c.currency}</span>
                {on && s?.rates?.[c.currency] && (
                  <div className="text-[11px] text-slate-500">
                    1 USD = <Num className="text-slate-300">{s.rates[c.currency].rate.replace(/(\.\d{2})\d+$/, '$1')}</Num> {c.currency}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-2">
                {row && (
                  <>
                    <span className="whitespace-nowrap text-xs text-slate-400">{L('Fee bps', 'کارمزد bps')}</span>
                    <div className="w-20">
                      <Input className="py-1.5" inputMode="numeric" value={fees[c.code] ?? String(row.fee_bps)} onChange={(e) => setFees({ ...fees, [c.code]: e.target.value })} />
                    </div>
                    {fees[c.code] !== undefined && fees[c.code] !== String(row.fee_bps) && (
                      <Btn className="py-1.5" onClick={() => save(c.code, { feeBps: Number(fees[c.code]) })}>
                        {L('Save', 'ذخیره')}
                      </Btn>
                    )}
                  </>
                )}
                <button onClick={() => save(c.code, { enabled: !on })} className={cx('whitespace-nowrap rounded-full px-3 py-1 text-xs font-bold', on ? 'bg-emerald-500/15 text-emerald-300' : 'bg-slate-500/15 text-slate-400')}>
                  ● {on ? L('Open', 'باز') : L('Closed', 'بسته')}
                </button>
              </div>
            </div>
          );
        })}
      </Card>
    </div>
  );
}

/* ---------------- country requests ---------------- */
function RequestsPage({ onChanged }: { onChanged: () => void }) {
  const { L, fa } = useL();
  const [rows, setRows] = useState<Array<{ id: string; country: string; message: string | null; status: string; nickname: string | null; votes: number; created_at: string }> | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(() => {
    api<{ requests: NonNullable<typeof rows> }>('/api/p2p/admin/country-requests').then((r) => setRows(r.requests)).catch((e) => setError((e as Error).message));
  }, []);
  useEffect(load, [load]);
  const review = async (id: string, approve: boolean) => {
    try {
      await api(`/api/p2p/admin/country-requests/${id}`, { approve, note: approve ? null : prompt(L('Reason (optional)', 'دلیل (اختیاری)')) });
      load();
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div>
      <H>{L('Country requests', 'درخواست‌های کشور')}</H>
      <ErrorText>{error}</ErrorText>
      <Card className="divide-y divide-[#151f36]">
        {rows?.map((r) => (
          <div key={r.id} className="flex flex-wrap items-center justify-between gap-3 p-4">
            <div>
              <div className="font-bold">
                {country(r.country)?.flag} {countryName(r.country, fa)}{' '}
                {r.status === 'open' && (
                  <Badge tone="yellow">
                    {r.votes} {L('waiting', 'در انتظار')}
                  </Badge>
                )}{' '}
                {r.status !== 'open' && <Badge tone={r.status === 'approved' ? 'green' : 'red'}>{r.status}</Badge>}
              </div>
              <div className="text-xs text-slate-400">
                {r.nickname || '—'} · {when(r.created_at, fa)}
              </div>
              {r.message && <div className="mt-1 text-sm text-slate-300">“{r.message}”</div>}
            </div>
            {r.status === 'open' && (
              <div className="flex gap-1.5">
                <Btn className="py-1.5" onClick={() => review(r.id, true)}>
                  {L('Open country', 'باز کردن کشور')}
                </Btn>
                <Btn kind="ghost" className="py-1.5" onClick={() => review(r.id, false)}>
                  {L('Decline', 'رد')}
                </Btn>
              </div>
            )}
          </div>
        ))}
        {rows?.length === 0 && <Empty>{L('No requests.', 'درخواستی نیست.')}</Empty>}
      </Card>
    </div>
  );
}

/* ---------------- ads ---------------- */
function AdsPage() {
  const { L } = useL();
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<Array<{ id: string; side: string; asset: string; fiat: string; price: string; remaining: string; decimals: number; status: string; nickname: string; minFiat: string; maxFiat: string; feeBps: number }> | null>(null);
  const load = useCallback(() => {
    api<{ ads: NonNullable<typeof rows> }>(`/api/p2p/admin/ads${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ''}`).then((r) => setRows(r.ads)).catch(() => setRows([]));
  }, [q]);
  useEffect(() => {
    const t = setTimeout(load, 300);
    return () => clearTimeout(t);
  }, [load]);
  const act = async (id: string, action: 'offline' | 'close') => {
    if (action === 'close' && !confirm(L('Close this ad and return its locked balance to the advertiser?', 'آگهی بسته و موجودی قفل‌شده به آگهی‌دهنده برگردد؟'))) return;
    await api(`/api/p2p/admin/ads/${id}`, { action }).catch((e) => alert((e as Error).message));
    load();
  };
  return (
    <div>
      <H>{L('Ads', 'آگهی‌ها')}</H>
      <Input className="mb-3 max-w-xs" placeholder={L('Advertiser nickname', 'نام کاربری آگهی‌دهنده')} value={q} onChange={(e) => setQ(e.target.value)} />
      <Card className="divide-y divide-[#151f36]">
        {rows?.map((a) => (
          <div key={a.id} className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm">
            <div>
              <b className={a.side === 'sell' ? 'text-rose-300' : 'text-emerald-300'}>{a.side.toUpperCase()}</b> {a.asset} · <Num>{fmtPrice(a.price)}</Num> {a.fiat} · {a.nickname}{' '}
              <Badge tone={a.status === 'online' ? 'green' : 'slate'}>{a.status}</Badge>
              <div className="text-xs text-slate-400">
                <Num>{formatUnits(a.remaining, a.decimals, 4)}</Num> {a.asset} · <Num>{fmtFiat(a.minFiat, a.fiat)}–{fmtFiat(a.maxFiat, a.fiat)}</Num> · fee {a.feeBps} bps
              </div>
            </div>
            <div className="flex gap-1.5">
              {a.status === 'online' && (
                <Btn kind="ghost" className="py-1.5" onClick={() => act(a.id, 'offline')}>
                  {L('Take offline', 'غیرفعال کن')}
                </Btn>
              )}
              <Btn kind="ghost" className="py-1.5 text-rose-300" onClick={() => act(a.id, 'close')}>
                {L('Close', 'بستن')}
              </Btn>
            </div>
          </div>
        ))}
        {rows?.length === 0 && <Empty>{L('No ads.', 'آگهی نیست.')}</Empty>}
      </Card>
    </div>
  );
}

/* ---------------- settings ---------------- */
function SettingsPage() {
  const { L } = useL();
  const [s, setS] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [mins, setMins] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState('');
  const [error, setError] = useState('');
  const apply = (x: Settings) => {
    setS(x);
    setDraft(Object.fromEntries(['appeal_after_minutes', 'max_open_orders', 'cancel_limit_per_day', 'max_active_ads'].map((k) => [k, String(x.global[k])])));
    setMins(Object.fromEntries(x.assets.map((a) => [a.asset, formatUnits(a.min_amount, a.decimals).replace(/,/g, '')])));
  };
  useEffect(() => {
    api<Settings>('/api/p2p/admin/settings').then(apply).catch((e) => setError((e as Error).message));
  }, []);
  const save = async (path: string, body: Record<string, unknown>) => {
    setError('');
    setMsg('');
    try {
      const r = await api<Settings>(path, body);
      apply({ ...r, allAssets: s?.allAssets || [], telegramReady: s?.telegramReady });
      setMsg(L('Saved', 'ذخیره شد'));
    } catch (e) {
      setError((e as Error).message);
    }
  };
  if (!s) return <Empty>{error || L('Loading…', 'در حال بارگذاری…')}</Empty>;
  const toggles: Array<[string, string]> = [
    ['enabled', L('P2P trading switched on', 'معاملات پی‌تو‌پی روشن')],
    ['kyc_required', L('KYC required for P2P', 'احراز هویت برای پی‌تو‌پی اجباری')],
    ['advertisers_need_approval', L('Advertisers need approval', 'آگهی‌دهنده‌ها نیاز به تأیید دارند')],
    ['floating_prices', L('Floating prices (% of market rate)', 'قیمت شناور (درصد از نرخ بازار)')],
    ['telegram_alerts', L('Order alerts to the user’s linked Telegram', 'ارسال هشدار سفارش به تلگرام متصل کاربر')],
  ];
  const nums: Array<[string, string]> = [
    ['appeal_after_minutes', L('Appeal opens after (minutes)', 'اعتراض بعد از (دقیقه)')],
    ['max_open_orders', L('Open orders per user', 'سفارش باز برای هر کاربر')],
    ['cancel_limit_per_day', L('Cancellations per day before pause', 'تعداد لغو در روز قبل از توقف')],
    ['max_active_ads', L('Ads per advertiser', 'آگهی برای هر آگهی‌دهنده')],
  ];
  const assetRows = s.allAssets.map((a) => ({ ...a, p2p: s.assets.find((x) => x.asset === a.code) }));
  return (
    <div className="max-w-3xl space-y-4">
      <H>{L('Switches & rules', 'کلیدها و قوانین')}</H>
      <Card className="divide-y divide-[#151f36]">
        {toggles.map(([k, label]) => (
          <div key={k} className="flex items-center justify-between px-4 py-3">
            <span>
              {label}
              {k === 'telegram_alerts' && !s.telegramReady && (
                <span className="block text-xs text-amber-300/80">{L('Needs TELEGRAM_BOT_TOKEN on the server.', 'نیاز به TELEGRAM_BOT_TOKEN روی سرور دارد.')}</span>
              )}
            </span>
            <button onClick={() => save('/api/p2p/admin/settings', { [k]: !s.global[k] })} className={cx('rounded-full px-3 py-1 text-xs font-bold', s.global[k] ? 'bg-emerald-500/15 text-emerald-300' : 'bg-slate-500/15 text-slate-400')}>
              ● {s.global[k] ? L('On', 'روشن') : L('Off', 'خاموش')}
            </button>
          </div>
        ))}
      </Card>
      <Card className="p-4">
        <div className="grid gap-3 sm:grid-cols-2">
          {nums.map(([k, label]) => (
            <Field key={k} label={label}>
              <Input inputMode="numeric" value={draft[k] || ''} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })} />
            </Field>
          ))}
        </div>
        <Btn className="mt-3" onClick={() => save('/api/p2p/admin/settings', Object.fromEntries(Object.entries(draft).map(([k, v]) => [k, Number(v)])))}>
          {L('Save rules', 'ذخیره قوانین')}
        </Btn>
      </Card>
      <Card className="p-4">
        <h3 className="mb-1 font-bold">{L('Assets', 'دارایی‌ها')}</h3>
        <p className="mb-3 text-xs text-slate-400">{L('Start with USDT. Open other tokens later if there is demand.', 'با USDT شروع کنید. توکن‌های دیگر را بعداً در صورت تقاضا باز کنید.')}</p>
        <div className="divide-y divide-[#151f36]">
          {assetRows.map((a) => (
            <div key={a.code} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
              <div>
                <b>{a.code}</b> <span className="text-xs text-slate-500">{a.name}</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-xs text-slate-400">{L('Min order', 'حداقل سفارش')}</span>
                <Input className="w-28 py-1.5" value={mins[a.code] ?? '0'} onChange={(e) => setMins({ ...mins, [a.code]: e.target.value })} />
                <Btn kind="ghost" className="py-1.5" disabled={parseUnits(mins[a.code] || '0', a.decimals) === null} onClick={() => save(`/api/p2p/admin/assets/${a.code}`, { minAmount: mins[a.code] || '0' })}>
                  {L('Save', 'ذخیره')}
                </Btn>
                <button
                  onClick={() => save(`/api/p2p/admin/assets/${a.code}`, { enabled: !a.p2p?.enabled })}
                  className={cx('rounded-full px-3 py-1 text-xs font-bold', a.p2p?.enabled ? 'bg-emerald-500/15 text-emerald-300' : 'bg-slate-500/15 text-slate-400')}
                >
                  ● {a.p2p?.enabled ? L('Open', 'باز') : L('Closed', 'بسته')}
                </button>
              </div>
            </div>
          ))}
        </div>
      </Card>
      {msg && <div className="text-sm text-emerald-300">{msg}</div>}
      <ErrorText>{error}</ErrorText>
    </div>
  );
}
