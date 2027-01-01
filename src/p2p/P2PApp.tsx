/** Standalone P2P app at /p2p: its own layout, separate from the exchange screens. */
import React, { useCallback, useEffect, useState } from 'react';
import { GoogleAuthProvider, signInWithPopup } from 'firebase/auth';
import { ArrowLeftRight, ClipboardList, Megaphone, UserRound } from 'lucide-react';
import { auth } from '../firebase';
import { api, useLang, useUser, type Me } from './lib';
import { AdPage, AdvertiserPage, Market } from './Market';
import { OrderPage, OrdersList } from './OrderView';
import { MyAds } from './Ads';
import { CountryClosed, ProfilePage, SetupProfile } from './Profile';
import { Btn, Card, LangProvider, Logo, Notice, cx, useL } from './ui';
import { useAlerts, type Alert } from './alertsCore';
import { AlertBell, AlertToast, NotifyPrompt } from './AlertsUI';
import { LanguageMenu } from '../components/LanguageMenu';
import { SecondFactorDialog } from '../components/security/SecondFactor';
import { type Language } from '../i18n';

type Route = { page: 'market' } | { page: 'orders' } | { page: 'order'; id: string } | { page: 'ad'; id: string } | { page: 'ads' } | { page: 'profile' } | { page: 'advertiser'; nick: string };

function parse(hash: string): Route {
  const [, a, b] = hash.replace(/^#/, '').split('/');
  if (a === 'order' && b) return { page: 'order', id: b };
  if (a === 'ad' && b) return { page: 'ad', id: b };
  if (a === 'advertiser' && b) return { page: 'advertiser', nick: decodeURIComponent(b) };
  if (a === 'orders' || a === 'ads' || a === 'profile') return { page: a };
  return { page: 'market' };
}
const go = (path: string) => (window.location.hash = `#/${path}`);

export default function P2PApp() {
  const [lang, setLang] = useLang();
  return (
    <LangProvider value={lang}>
      <Shell lang={lang} setLang={setLang} />
      <SecondFactorDialog language={lang} />
    </LangProvider>
  );
}

function Shell({ lang, setLang }: { lang: Language; setLang: (l: Language) => void }) {
  const { L } = useL();
  const { user, ready } = useUser();
  const [route, setRoute] = useState<Route>(() => parse(window.location.hash));
  const [me, setMe] = useState<Me | null>(null);
  const [meError, setMeError] = useState('');

  useEffect(() => {
    const on = () => {
      setRoute(parse(window.location.hash));
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const [toast, setToast] = useState<Alert | null>(null);
  const closeToast = useCallback(() => setToast(null), []);
  const trading = Boolean(user && me?.profile && me.enabled);
  // lets the exchange header show P2P alerts only to people who use P2P
  useEffect(() => {
    if (trading) localStorage.setItem('p2p_trader', '1');
  }, [trading]);
  const { alerts, reload: reloadAlerts, markAllRead } = useAlerts({
    enabled: trading,
    everyMs: 20_000,
    // merchants wait on this page for orders
    idleMs: 30 * 60_000,
    currentOrder: route.page === 'order' ? route.id : null,
    openOrder: (id) => go(`order/${id}`),
    onNew: setToast,
  });
  // opening an order reads its alerts on the server; refresh the bell soon after
  useEffect(() => {
    if (route.page === 'order' && trading) {
      const t = window.setTimeout(() => void reloadAlerts(), 1500);
      return () => window.clearTimeout(t);
    }
  }, [route, trading, reloadAlerts]);
  useEffect(() => {
    document.title = alerts?.unread ? `(${alerts.unread}) Sepex P2P` : 'Sepex P2P';
  }, [alerts?.unread]);

  const loadMe = useCallback(async () => {
    if (!auth.currentUser) return setMe(null);
    try {
      setMe(await api<Me>('/api/p2p/me'));
      setMeError('');
    } catch (e) {
      setMeError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    if (ready) void loadMe();
  }, [ready, user, loadMe]);

  const signIn = () => signInWithPopup(auth, new GoogleAuthProvider()).catch(() => {});
  const tabs: Array<{ id: Route['page']; label: string; icon: React.ComponentType<{ className?: string }>; need?: boolean; badge?: number }> = [
    { id: 'market', label: L('Market', 'بازار'), icon: ArrowLeftRight },
    { id: 'orders', label: L('Orders', 'سفارش‌ها'), icon: ClipboardList, need: true, badge: alerts?.unread || 0 },
    { id: 'ads', label: L('My ads', 'آگهی‌های من'), icon: Megaphone, need: true },
    { id: 'profile', label: L('Profile', 'پروفایل'), icon: UserRound, need: true },
  ];
  const active = route.page === 'order' ? 'orders' : route.page === 'advertiser' || route.page === 'ad' ? 'market' : route.page;

  /** What a signed-in user must do before trading, or null when ready. */
  const blocker = (() => {
    if (!user) return 'signin';
    if (!me) return meError ? 'error' : 'loading';
    if (!me.enabled) return 'off';
    if (me.kycRequired && me.kyc.status !== 'verified') return 'kyc';
    if (!me.profile) return 'setup';
    if (me.profile.status === 'banned') return 'banned';
    if (!me.countryOpen) return 'country';
    return null;
  })();

  const gate = (() => {
    switch (blocker) {
      case 'signin':
        return (
          <Card className="mx-auto max-w-md p-6 text-center">
            <h2 className="text-lg font-bold">{L('Sign in to trade P2P', 'برای معامله پی‌تو‌پی وارد شوید')}</h2>
            <p className="mt-2 text-sm text-slate-400">{L('Use the same account as on Sepex.', 'با همان حساب سیپیکس وارد شوید.')}</p>
            <Btn className="mt-4 w-full" onClick={signIn}>
              {L('Sign in with Google', 'ورود با گوگل')}
            </Btn>
            <a href="/" className="mt-3 block text-sm text-brand-300 hover:underline">
              {L('Other sign-in options on Sepex', 'روش‌های دیگر ورود در سیپیکس')}
            </a>
          </Card>
        );
      case 'loading':
        return <div className="py-16 text-center text-slate-500">{L('Loading…', 'در حال بارگذاری…')}</div>;
      case 'error':
        return <Notice tone="red">{meError}</Notice>;
      case 'off':
        return <Notice>{L('P2P trading is switched off at the moment. Please check back later.', 'معاملات پی‌تو‌پی فعلاً خاموش است. بعداً دوباره سر بزنید.')}</Notice>;
      case 'kyc':
        return (
          <Card className="mx-auto max-w-md p-6 text-center">
            <h2 className="text-lg font-bold">{L('Verify your identity first', 'اول هویت خود را تأیید کنید')}</h2>
            <p className="mt-2 text-sm leading-7 text-slate-400">
              {L('P2P trades happen between real people, so everyone must be verified. Your payment accounts must be in your verified name.', 'معاملات پی‌تو‌پی بین افراد واقعی است، پس همه باید احراز هویت شوند. حساب‌های پرداخت شما باید به نام احراز شده باشد.')}
            </p>
            {me?.kyc.status === 'submitted' ? (
              <Notice tone="blue" className="mt-4">{L('Your verification is being reviewed.', 'احراز هویت شما در حال بررسی است.')}</Notice>
            ) : (
              <a href="/?section=profile" className="mt-4 inline-block rounded-xl bg-brand-600 px-5 py-2.5 text-sm font-bold text-white">
                {L('Verify in my Sepex profile', 'تأیید در پروفایل سیپیکس')}
              </a>
            )}
          </Card>
        );
      case 'setup':
        return <SetupProfile me={me!} onDone={loadMe} />;
      case 'banned':
        return (
          <Notice tone="red">
            {L('Your P2P account is restricted.', 'حساب پی‌تو‌پی شما محدود شده است.')} {me?.profile?.banReason}
          </Notice>
        );
      case 'country':
        return <CountryClosed me={me!} onDone={loadMe} />;
      default:
        return null;
    }
  })();

  let page: React.ReactNode;
  if (route.page === 'market') page = <Market me={me} signedIn={Boolean(user)} onOpenOrder={(id) => go(`order/${id}`)} onNeedSetup={() => go('profile')} />;
  else if (route.page === 'ad') page = <AdPage key={route.id} id={route.id} user={user?.uid ?? null} gate={gate} onOpenOrder={(id) => go(`order/${id}`)} />;
  else if (route.page === 'advertiser') page = <AdvertiserPage nickname={route.nick} />;
  else if (blocker) page = gate;
  else if (route.page === 'orders') page = <OrdersList onOpen={(id) => go(`order/${id}`)} unread={alerts?.byOrder || {}} />;
  else if (route.page === 'order') page = <OrderPage id={route.id} onBack={() => go('orders')} />;
  else if (route.page === 'ads') page = <MyAds me={me!} onChanged={loadMe} />;
  else page = <ProfilePage me={me!} onChanged={loadMe} />;

  return (
    <div className="min-h-screen bg-[#0B0F19] pb-20 text-slate-100 md:pb-0">
      <header className="sticky top-0 z-30 border-b border-[#1c2742] bg-[#0B0F19]/95 backdrop-blur">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-4 px-4 md:px-7">
          <Logo suffix="P2P" />
          <nav className="hidden gap-1 md:flex">
            {tabs.map((t) => (
              <button
                key={t.id}
                onClick={() => go(t.id)}
                className={cx('relative rounded-lg px-3.5 py-2 text-[15px]', active === t.id ? 'bg-[#111a2e] text-brand-300' : 'text-slate-400 hover:text-slate-100')}
              >
                {t.label}
                {Boolean(t.badge) && <span className="absolute -end-0.5 top-0.5 h-2 w-2 rounded-full bg-rose-500" />}
              </button>
            ))}
          </nav>
          <div className="flex items-center gap-2">
            <a href="/" className="hidden rounded-full border border-[#1c2742] px-3 py-1.5 text-sm text-slate-400 hover:text-white sm:block">
              {L('Exchange', 'صرافی')}
            </a>
            {trading && <AlertBell alerts={alerts} onOpen={(id) => go(`order/${id}`)} onReadAll={markAllRead} />}
            <LanguageMenu language={lang} onChange={setLang} />
            {user ? (
              <span className="hidden max-w-[140px] truncate rounded-full bg-[#111a2e] px-3 py-1.5 text-sm text-slate-300 sm:block">{me?.profile?.nickname || user.email || user.displayName}</span>
            ) : (
              <Btn className="py-1.5" onClick={signIn}>
                {L('Sign in', 'ورود')}
              </Btn>
            )}
          </div>
        </div>
      </header>

      <AlertToast alert={toast} onOpen={(id) => go(`order/${id}`)} onClose={closeToast} />
      <main className="mx-auto max-w-7xl px-3 py-5 md:px-7">
        {trading && (route.page === 'orders' || route.page === 'ads') && <NotifyPrompt />}
        {route.page === 'market' && blocker && blocker !== 'loading' && blocker !== 'signin' && blocker !== 'off' && (
          <div className="mb-4">{gate}</div>
        )}
        {page}
      </main>

      <nav className="fixed inset-x-0 bottom-0 z-30 flex justify-around border-t border-[#1c2742] bg-[#0a0e18] pb-3 pt-2 md:hidden">
        {tabs.map((t) => (
          <button key={t.id} onClick={() => go(t.id)} className={cx('relative flex flex-col items-center gap-0.5 text-[11px]', active === t.id ? 'text-brand-300' : 'text-slate-400')}>
            <t.icon className="h-5 w-5" />
            {Boolean(t.badge) && (
              <span className="absolute -top-1 start-1/2 ms-2 grid h-4 min-w-4 place-items-center rounded-full bg-rose-500 px-1 text-[10px] font-bold text-white">{t.badge}</span>
            )}
            {t.label}
          </button>
        ))}
      </nav>
    </div>
  );
}
