/**
 * Thin Toncenter client. Every call goes through one fetch function so tests can replace it.
 * Only finalized (masterchain-referenced) data is returned by Toncenter v3 indexer endpoints.
 */
import { Address, beginCell, Cell } from '@ton/core';

export type JsonFetch = (url: string, init?: RequestInit) => Promise<unknown>;

export interface TonClientOptions {
  apiKey?: string;
  baseV3?: string;
  baseV2?: string;
  fetchJson?: JsonFetch;
}

export interface V3Message {
  hash?: string;
  source?: string | null;
  destination?: string | null;
  value?: string | null;
  bounced?: boolean | null;
  opcode?: string | null;
  message_content?: { body?: string | null } | null;
}

export interface V3Transaction {
  hash: string;
  lt: string;
  now: number;
  account: string;
  in_msg?: V3Message | null;
  out_msgs?: V3Message[];
  description?: {
    aborted?: boolean;
    compute_ph?: { success?: boolean; skipped?: boolean };
    action?: { success?: boolean };
  };
}

// Toncenter allows ~1 request/second without an API key and ~10/second with a free one.
// Requests are spaced accordingly, and a 429 "Ratelimit exceed" is retried with backoff.
let nextSlot = 0;
async function waitForSlot(hasKey: boolean): Promise<void> {
  const gap = hasKey ? 110 : 1100;
  const now = Date.now();
  const at = Math.max(now, nextSlot);
  nextSlot = at + gap;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

async function defaultFetchJson(url: string, init?: RequestInit): Promise<unknown> {
  const hasKey = Boolean((init?.headers as Record<string, string> | undefined)?.['X-API-Key']);
  for (let attempt = 0; ; attempt++) {
    await waitForSlot(hasKey);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const res = await fetch(url, { ...init, signal: controller.signal });
      const text = await res.text();
      if (res.status === 429 && attempt < 4) {
        await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        continue;
      }
      if (!res.ok) throw new Error(`Toncenter ${res.status}: ${text.slice(0, 200)}`);
      return text ? JSON.parse(text) : {};
    } finally {
      clearTimeout(timer);
    }
  }
}

export class TonClient {
  private readonly v3: string;
  private readonly v2: string;
  private readonly headers: Record<string, string>;
  private readonly fetchJson: JsonFetch;

  constructor(opts: TonClientOptions = {}) {
    this.v3 = opts.baseV3 || 'https://toncenter.com/api/v3';
    this.v2 = opts.baseV2 || 'https://toncenter.com/api/v2';
    this.headers = opts.apiKey ? { 'X-API-Key': opts.apiKey } : {};
    this.fetchJson = opts.fetchJson || defaultFetchJson;
  }

  /** Transactions of `account` with lt > afterLt, oldest first. */
  async getTransactionsAfter(account: Address, afterLt: bigint, limit = 100): Promise<V3Transaction[]> {
    const url =
      `${this.v3}/transactions?account=${encodeURIComponent(account.toRawString())}` +
      `&start_lt=${(afterLt + 1n).toString()}&limit=${limit}&sort=asc`;
    const res = (await this.fetchJson(url, { headers: this.headers })) as { transactions?: V3Transaction[] };
    return res.transactions || [];
  }

  async findTransactionByMessageHash(msgHashHex: string): Promise<V3Transaction | null> {
    const url = `${this.v3}/transactionsByMessage?msg_hash=${encodeURIComponent(msgHashHex)}&direction=in&limit=1`;
    const res = (await this.fetchJson(url, { headers: this.headers })) as { transactions?: V3Transaction[] };
    return res.transactions?.[0] || null;
  }

  async runGetMethod(
    address: Address,
    method: string,
    stack: Array<{ type: string; value: string }> = [],
  ): Promise<Array<{ type?: string; value?: string }>> {
    const res = (await this.fetchJson(`${this.v3}/runGetMethod`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.headers },
      body: JSON.stringify({ address: address.toString(), method, stack }),
    })) as { exit_code?: number; stack?: Array<{ type?: string; value?: string }> };
    if (res.exit_code !== 0) throw new Error(`${method} exited with ${res.exit_code}`);
    return res.stack || [];
  }

  /** Authoritative jetton wallet address, asked from the jetton master contract itself. */
  async jettonWalletOf(master: Address, owner: Address): Promise<Address> {
    const ownerSlice = beginCell().storeAddress(owner).endCell().toBoc().toString('base64');
    const stack = await this.runGetMethod(master, 'get_wallet_address', [{ type: 'slice', value: ownerSlice }]);
    const value = stack[0]?.value;
    if (!value) throw new Error('get_wallet_address returned nothing');
    const addr = Cell.fromBase64(value).beginParse().loadAddress();
    if (!addr) throw new Error('get_wallet_address returned an empty address');
    return addr;
  }

  /** 'active' | 'uninitialized' | 'frozen' (Toncenter v2 getAddressInformation). */
  async getAccountState(account: Address): Promise<string> {
    const url = `${this.v2}/getAddressInformation?address=${encodeURIComponent(account.toString())}`;
    const res = (await this.fetchJson(url, { headers: this.headers })) as { ok?: boolean; result?: { state?: string } };
    const state = res.result?.state;
    if (res.ok === false || !state) throw new Error('getAddressInformation failed');
    return state;
  }

  async getSeqno(wallet: Address): Promise<number> {
    // A funded wallet that never sent anything is "uninitialized" (explorers show "Inactive"): seqno 0,
    // and the first payout carries the wallet code (state init) and deploys it.
    if ((await this.getAccountState(wallet)) !== 'active') return 0;
    try {
      const stack = await this.runGetMethod(wallet, 'seqno');
      return Number(BigInt(stack[0]?.value || '0'));
    } catch (err) {
      // Undeployed wallet: seqno 0 (first transfer deploys it).
      if (String(err).includes('exited with -13') || String(err).includes('exit_code')) return 0;
      throw err;
    }
  }

  /** TON balance in nanotons (0 for an account that does not exist yet). */
  async getTonBalance(account: Address): Promise<bigint> {
    const url = `${this.v2}/getAddressBalance?address=${encodeURIComponent(account.toString())}`;
    const res = (await this.fetchJson(url, { headers: this.headers })) as { ok?: boolean; result?: string | number };
    if (res.ok === false || res.result === undefined) throw new Error('getAddressBalance failed');
    return BigInt(res.result);
  }

  /** Jetton balance of `owner` in the jetton's smallest units (0 if its jetton wallet is not deployed). */
  async getJettonBalance(master: Address, owner: Address): Promise<bigint> {
    const jw = await this.jettonWalletOf(master, owner);
    try {
      const stack = await this.runGetMethod(jw, 'get_wallet_data');
      return BigInt(stack[0]?.value || '0');
    } catch (err) {
      if (String(err).includes('exited with') || String(err).includes('exit_code')) return 0n; // not deployed yet
      throw err;
    }
  }

  /**
   * All jetton balances of `owner` from the index, one request: raw master address -> smallest units.
   * For showing to people; a payout asks the contracts (getJettonBalance).
   */
  async getJettonBalances(owner: Address): Promise<Map<string, bigint>> {
    const limit = 1000;
    const url = `${this.v3}/jetton/wallets?owner_address=${encodeURIComponent(owner.toRawString())}&exclude_zero_balance=true&limit=${limit}`;
    const res = (await this.fetchJson(url, { headers: this.headers })) as { jetton_wallets?: Array<{ jetton?: string; balance?: string }> };
    if (!Array.isArray(res.jetton_wallets)) throw new Error('jetton/wallets failed');
    // anyone can send worthless tokens; a cut-off list could hide a real one
    if (res.jetton_wallets.length >= limit) throw new Error('This wallet holds too many different tokens to list');
    return new Map(res.jetton_wallets.filter((w) => w.jetton).map((w) => [Address.parse(w.jetton!).toRawString(), BigInt(w.balance || '0')]));
  }

  async sendBoc(bocBase64: string): Promise<void> {
    await this.fetchJson(`${this.v2}/sendBoc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...this.headers },
      body: JSON.stringify({ boc: bocBase64 }),
    });
  }
}

export function txSucceeded(tx: V3Transaction): boolean {
  const d = tx.description;
  if (!d) return false;
  if (d.aborted) return false;
  if (d.compute_ph && d.compute_ph.skipped !== true && d.compute_ph.success === false) return false;
  if (d.action && d.action.success === false) return false;
  return true;
}
