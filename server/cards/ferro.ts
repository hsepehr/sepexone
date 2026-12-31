/**
 * Ferro's API (https://ferro.cards/#api). Amounts are in US cents.
 *
 * An answer of `fetchCard` holds the card number, CVV and expiry. Never log or store it: whoever needs the numbers asks
 * for them again.
 */
import crypto from 'node:crypto';

export class CardError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface FerroDeposit {
  reference: string;
  address: string;
  asset: string;
  /** what must arrive, Ferro's fee included */
  cents: number;
  note: string;
}
export interface FerroCard {
  number: string;
  cvv: string;
  expiry: string;
  address: string | null;
  network: string | null;
  status: string;
  /** null = Ferro did not say */
  balanceCents: number | null;
}
export interface Ferro {
  /** A new card, or a top-up when `cardRef` is given. Nothing is charged until the address is paid. */
  create(input: { cents: number; cardRef: string | null; asset: string; callbackUrl: string }): Promise<FerroDeposit>;
  fetchCard(ref: string): Promise<FerroCard>;
}

const apiKey = () => (process.env.FERRO_API_KEY || '').trim();
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const num = (v: unknown) => (v === null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

export const keyMode = (): 'live' | 'sandbox' | 'missing' => (!apiKey() ? 'missing' : apiKey().startsWith('ferro_sandbox_') ? 'sandbox' : 'live');

async function call(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  if (!apiKey()) throw new CardError(503, 'Virtual cards are not configured (FERRO_API_KEY)');
  let res: Response;
  try {
    res = await fetch(`https://api.ferro.cards${path}`, {
      ...init,
      headers: { 'x-api-key': apiKey(), ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new CardError(503, 'The card provider did not answer. Please try again.');
  }
  const body = obj(await res.json().catch(() => null));
  if (!res.ok || body.success === false) throw new CardError(503, `Ferro: ${str(body.message).slice(0, 200) || `HTTP ${res.status}`}`);
  return obj(body.data);
}

export const ferro: Ferro = {
  async create({ cents, cardRef, asset, callbackUrl }) {
    const d = await call('/card/create', {
      method: 'POST',
      // a top-up names the card and nothing about its kind, as in Ferro's docs
      body: JSON.stringify({ ...(cardRef ? { card_reference: cardRef } : { disposable: false }), amount_usd: cents, callback_url: callbackUrl, deposit: { method: 'blockchain', asset } }),
    });
    const dep = obj(d.deposit);
    const out = { reference: str(d.reference), address: str(dep.wallet_address), asset: str(dep.asset), cents: num(dep.amount) ?? 0, note: str(dep.note).slice(0, 300) };
    if (!out.reference || !out.address || out.cents <= 0) throw new CardError(503, 'Ferro gave no payment address');
    if (out.asset !== asset) throw new CardError(503, `Ferro asks for ${out.asset || 'another asset'} instead of ${asset}`);
    return out;
  },
  async fetchCard(ref) {
    const d = await call(`/card/fetch?card_reference=${encodeURIComponent(ref)}`);
    // `amount` is the balance in cents. `wallet.balance` belongs to the payment address, not to the card.
    return {
      number: str(d.number).replace(/\s+/g, ''),
      cvv: str(d.cvv),
      expiry: str(d.expiry),
      address: str(d.address) || null,
      network: str(d.network).toLowerCase().slice(0, 30) || null,
      status: str(d.status).toLowerCase().slice(0, 30) || 'active',
      balanceCents: num(d.amount) ?? num(d.balance),
    };
  },
};

/** x-ferro-signature = HMAC-SHA256 of the raw body with the live key. */
export function isFromFerro(raw: Buffer | undefined, signature: unknown): boolean {
  const secret = (process.env.FERRO_WEBHOOK_SECRET || '').trim() || apiKey();
  const given = String(signature || '').trim().toLowerCase();
  if (!secret || !raw || !/^[0-9a-f]{64}$/.test(given)) return false;
  return crypto.timingSafeEqual(Buffer.from(given, 'hex'), crypto.createHmac('sha256', secret).update(raw).digest());
}
