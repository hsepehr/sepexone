/** Shared helpers for the standalone P2P app (/p2p) and its admin console (/p2p/admin). */
import { useEffect, useState } from 'react';
import { signInWithCustomToken } from 'firebase/auth';
import { auth } from '../firebase';
import { telegramInitData } from '../lib/telegram';
import { securePost } from '../components/security/securePost';
import { formatUnits, parseUnits } from '../lib/units';
import world from './countries.json';
import { activateLanguage, currentLanguage, dateLocale, regionName, rememberLanguage, type Language } from '../i18n';

export { formatUnits, parseUnits };

/* ---------------- countries / currencies ---------------- */
export interface Country {
  code: string;
  name: string;
  nameFa: string;
  flag: string;
  currency: string;
}
export interface Currency {
  code: string;
  name: string;
  nameFa: string;
  symbol: string;
  decimals: number;
}
export const COUNTRIES = world.countries as Country[];
export const CURRENCIES = world.currencies as Currency[];
const countryByCode = new Map(COUNTRIES.map((c) => [c.code, c]));
const currencyByCode = new Map(CURRENCIES.map((c) => [c.code, c]));
export const country = (code?: string | null) => (code ? countryByCode.get(code) : undefined);
export const currency = (code?: string | null) => (code ? currencyByCode.get(code) : undefined);
const FLAG_OVERRIDE: Record<string, string> = { USD: '🇺🇸', EUR: '🇪🇺', GBP: '🇬🇧', AUD: '🇦🇺', CHF: '🇨🇭', XOF: '🌍', XAF: '🌍', XCD: '🌎', NZD: '🇳🇿', ANG: '🇨🇼' };
export function currencyFlag(code: string): string {
  return FLAG_OVERRIDE[code] || COUNTRIES.find((c) => c.currency === code)?.flag || '🏳️';
}
export const countriesForCurrency = (code: string) => COUNTRIES.filter((c) => c.currency === code).map((c) => c.code);
export const fiatDec = (code: string) => currency(code)?.decimals ?? 2;
export const countryName = (code: string | null | undefined, _fa?: boolean) => {
  const c = country(code);
  return c ? regionName('region', c) : code || '—';
};

/* ---------------- language ---------------- */
export type Lang = Language;
export function useLang(): [Lang, (l: Lang) => void] {
  const [lang, setLang] = useState<Lang>(currentLanguage);
  const change = (l: Lang) => {
    rememberLanguage(l);
    void activateLanguage(l).then(() => setLang(l));
  };
  return [lang, change];
}

/* ---------------- auth + API ---------------- */
/** A message of the bot can open an order here directly, so this page signs in by itself in the Mini App, like the home page. */
let telegramTried = false;
async function telegramSignIn() {
  const initData = telegramInitData();
  if (telegramTried || !initData) return;
  telegramTried = true;
  try {
    const res = await fetch('/api/auth/telegram', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData }),
      signal: AbortSignal.timeout(15_000),
    });
    const { customToken } = (await res.json()) as { customToken?: string };
    if (res.ok && customToken) await signInWithCustomToken(auth, customToken);
  } catch {
    /* the page shows its sign-in button */
  }
}

export function useUser() {
  const [user, setUser] = useState(auth.currentUser);
  const [ready, setReady] = useState(false);
  useEffect(
    () =>
      auth.onAuthStateChanged((u) => {
        setUser(u);
        if (u) telegramTried = true; // signing out later stays signed out
        else if (!telegramTried) return void telegramSignIn().finally(() => setReady(true));
        setReady(true);
      }),
    [],
  );
  return { user, ready };
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T = Record<string, unknown>>(path: string, body?: unknown): Promise<T> {
  if (body !== undefined && auth.currentUser) {
    // a release may need the seller's code or a tap in Telegram
    const r = await securePost<T>(path, body as Record<string, unknown>);
    if (!r.ok) throw new ApiError(r.status, r.data.error || `Request failed (${r.status})`);
    return r.data;
  }
  const headers: Record<string, string> = {};
  const u = auth.currentUser;
  if (u) headers.Authorization = `Bearer ${await u.getIdToken()}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let data: unknown = {};
  try {
    data = await res.json();
  } catch {
    /* empty */
  }
  if (!res.ok) throw new ApiError(res.status, (data as { error?: string }).error || `Request failed (${res.status})`);
  return data as T;
}

/** Loads an authorised image (chat receipts) as an object URL. */
export async function authedImage(path: string): Promise<string> {
  const u = auth.currentUser;
  const res = await fetch(path, { headers: u ? { Authorization: `Bearer ${await u.getIdToken()}` } : {} });
  if (!res.ok) throw new Error('Image not available');
  return URL.createObjectURL(await res.blob());
}

/** Shrinks a photo in the browser (max 1400 px, JPEG) so receipts stay small and storage stays cheap. */
export async function compressImage(file: File): Promise<string> {
  const bmp = await createImageBitmap(file);
  let scale = Math.min(1, 1400 / Math.max(bmp.width, bmp.height));
  for (let q = 0.8; ; q -= 0.15) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL('image/jpeg', Math.max(q, 0.4));
    if (url.length * 0.75 < 420_000 || (q <= 0.4 && scale < 0.4)) return url;
    if (q <= 0.4) {
      scale *= 0.7;
      q = 0.95;
    }
  }
}

/* ---------------- formatting ---------------- */
export const fmtFiat = (minor: string | bigint, code: string) => formatUnits(minor, fiatDec(code));
export const fmtAsset = (units: string | bigint, decimals: number, max = 4) => formatUnits(units, decimals, max);
export function fmtPrice(p: string) {
  const [i, f = ''] = p.split('.');
  const frac = f.replace(/0+$/, '');
  const int = i.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return frac ? `${int}.${frac.length < 2 ? frac.padEnd(2, '0') : frac}` : `${int}.00`;
}
export function timeLeft(ms: number) {
  if (ms <= 0) return '00:00';
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}
export function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}
export function when(d: string | Date | null | undefined, _fa?: boolean) {
  if (!d) return '—';
  return new Date(d).toLocaleString(dateLocale('fa-AF', 'en-GB'), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/* ---------------- shared types ---------------- */
export interface Me {
  enabled: boolean;
  kycRequired: boolean;
  advertisersNeedApproval: boolean;
  appealAfterMinutes: number;
  floatingPrices?: boolean;
  kyc: { status: string; name: string | null; country: string | null };
  suggested: { country: string | null; fiat: string };
  countryOpen: boolean;
  profile: null | {
    nickname: string;
    country: string;
    fiat: string;
    status: 'active' | 'banned';
    banReason: string | null;
    advertiser: 'none' | 'requested' | 'approved' | 'rejected';
    advertiserNote: string | null;
    merchant: boolean;
    createdAt: string;
  };
  countryRequests: Array<{ country: string; status: string; created_at: string }>;
  assets: Array<{ code: string; decimals: number; minAmount: string }>;
  countries: Array<{ code: string; feeBps: number }>;
}
export interface Stats {
  trades30d: number;
  completion30d: number | null;
  avgReleaseMin: number | null;
  avgPayMin: number | null;
  positive: number | null;
  feedbackCount: number;
  totalTrades: number;
}
export interface MethodTag {
  id: string;
  name: string;
  color: string;
}
export interface MarketAd {
  id: string;
  side: 'buy' | 'sell';
  asset: string;
  fiat: string;
  country: string;
  price: string;
  available: string;
  decimals: number;
  fiatDecimals: number;
  minFiat: string;
  maxFiat: string;
  payWindow: number;
  terms: string | null;
  mine: boolean;
  methods: MethodTag[];
  advertiser: Stats & { nickname: string; merchant: boolean; online: boolean; lastSeen?: string | null };
  priceKind?: 'fixed' | 'floating';
  floatPct?: number | null;
}
export interface PayAccount {
  name: string;
  color: string;
  accountLabel?: string;
  accountName?: string;
  accountNumber?: string;
  extra?: string | null;
}
export interface Order {
  id: string;
  role: 'buyer' | 'seller' | 'admin';
  side: 'buy' | 'sell' | null;
  adSide: 'buy' | 'sell';
  asset: string;
  decimals: number;
  fiat: string;
  fiatDecimals: number;
  price: string;
  amount: string;
  fee: string;
  escrow: string;
  receive: string;
  fiatAmount: string;
  payMethods: PayAccount[];
  paidMethod: string | null;
  status: 'pending_payment' | 'paid' | 'appeal' | 'completed' | 'cancelled';
  cancelReason: string | null;
  resolution: string | null;
  payDeadline: string;
  paidAt: string | null;
  appealAt: string | null;
  appealBy: 'buyer' | 'seller' | null;
  appealReason: string | null;
  resolveNote: string | null;
  finishedAt: string | null;
  createdAt: string;
  counterparty: null | { nickname: string; merchant: boolean; online: boolean; lastSeen?: string | null };
  buyer: string;
  seller: string;
  buyerVerifiedName?: string | null;
  sellerVerifiedName?: string | null;
  appealOpensAt?: string | null;
  myFeedback?: { positive: boolean; comment: string | null } | null;
  feedback?: Array<{ from: string; positive: boolean; comment: string | null }>;
}
export interface Message {
  id: string;
  sender: 'buyer' | 'seller' | 'admin' | 'system';
  body: string | null;
  image: boolean;
  createdAt: string;
}
