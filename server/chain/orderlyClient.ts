/**
 * The futures exchange (Orderly) as seen by Sepex's own account there. Accounts are keyed by (wallet, broker).
 *
 * Two keys are involved: the wallet key signs every transfer (EIP-712), and an ed25519 key signs the API requests.
 * The second one is derived from the first by the signer, so there is no extra secret to keep.
 * Only the signer builds an OrderlyAccount; the website uses publicAccount() and futuresAccountId().
 */
import crypto from 'node:crypto';
import { getPublicKeyAsync, signAsync } from '@noble/ed25519';
import { encodeAbiParameters, keccak256, toBytes, type Hex } from 'viem';
import type { PrivateKeyAccount } from 'viem/accounts';

const API = 'https://api.orderly.org';
/** The same broker as the Futures page (src/lib/orderlyPoints.ts). */
export const FUTURES_BROKER = (process.env.ORDERLY_FUTURES_BROKER_ID || 'paisa').trim();
/** Any chain the exchange supports: it only says which chain id the signatures name. */
const CHAIN_ID = 56;
/** Off-chain messages (registration, keys) name this contract; transfers name the exchange's ledger. */
const OFFCHAIN_CONTRACT = '0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC';
const LEDGER_CONTRACT = '0x6F7a338F2aA472838dEFD3283eB360d4Dff5D203';
const ACCOUNT_NOT_FOUND = -1607;
const KEY_NOT_FOUND = -1617;
const DAY = 86_400_000;
const KEY_PERIOD = 180 * DAY;

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** The exchange understood the request and refused it. Anything else (network, 5xx, 429) may or may not have worked. */
export class OrderlyRefused extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** The account number a wallet has (or would have) at our broker. */
export function futuresAccountId(address: string, broker = FUTURES_BROKER): string {
  return keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'bytes32' }], [address.toLowerCase() as Hex, keccak256(toBytes(broker))]));
}

async function call<T>(fetchImpl: Fetch, method: string, path: string, body?: string, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetchImpl(`${API}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body,
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json().catch(() => null)) as { success?: boolean; code?: number; message?: string; data?: T } | null;
  if (json?.success) return json.data as T;
  const text = json?.message || `HTTP ${res.status}`;
  if (json && json.success === false && typeof json.code === 'number' && res.status < 500 && res.status !== 429) throw new OrderlyRefused(json.code, text);
  throw new Error(`Futures: ${text}`);
}

const orNull = async <T>(p: Promise<T>, code: number): Promise<T | null> => {
  try {
    return await p;
  } catch (err) {
    if (err instanceof OrderlyRefused && err.code === code) return null;
    throw err;
  }
};

/** Whether this wallet has opened a Futures account at our broker. */
export async function hasFuturesAccount(address: string, fetchImpl: Fetch = fetch): Promise<boolean> {
  const r = await orNull(call<{ account_id: string }>(fetchImpl, 'GET', `/v1/get_account?address=${address}&broker_id=${FUTURES_BROKER}`), ACCOUNT_NOT_FOUND);
  return Boolean(r?.account_id);
}

/** The wallet behind an account number, checked by computing the number again; null for anything but a main account of our broker. */
export async function walletOfAccount(accountId: string, fetchImpl: Fetch = fetch): Promise<string | null> {
  const r = await orNull(call<{ address?: string; broker_id?: string }>(fetchImpl, 'GET', `/v1/public/account?account_id=${accountId}`), ACCOUNT_NOT_FOUND);
  if (!r?.address || !/^0x[0-9a-fA-F]{40}$/.test(r.address)) return null;
  return futuresAccountId(r.address) === accountId.toLowerCase() ? r.address.toLowerCase() : null;
}

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function base58(bytes: Uint8Array): string {
  let n = bytes.length ? BigInt(`0x${Buffer.from(bytes).toString('hex')}`) : 0n;
  let out = '';
  for (; n > 0n; n /= 58n) out = BASE58[Number(n % 58n)] + out;
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}

export interface TransferRow {
  internal_transfer_request_id: number | string;
  id: number | string;
  token: string;
  amount: number | string;
  from_account_id: string;
  to_account_id: string;
  status: 'CREATED' | 'PENDING' | 'COMPLETED' | 'FAILED';
  created_time: number;
}

/** An amount in the exchange's JSON (a number with at most 6 decimals) -> smallest units, never rounded up. */
export function toUnits(amount: number | string): bigint {
  const s = typeof amount === 'number' ? amount.toFixed(8) : amount;
  const m = /^(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new Error(`Futures: unexpected amount ${amount}`);
  return BigInt(m[1]) * 1_000_000n + BigInt((m[2] || '').slice(0, 6).padEnd(6, '0'));
}

export interface Refill {
  address: string;
  minimum: string;
}

const DOMAIN_FIELDS = [
  { name: 'name', type: 'string' },
  { name: 'version', type: 'string' },
  { name: 'chainId', type: 'uint256' },
  { name: 'verifyingContract', type: 'address' },
];

export class OrderlyAccount {
  readonly address: string;
  readonly accountId: string;
  private ready = '';
  private wallet: Pick<PrivateKeyAccount, 'address' | 'signTypedData'>;
  private apiSeed: Uint8Array;
  private fetchImpl: Fetch;

  /** `apiSeed`: secret bytes the API keys are derived from, see apiSeedOf(). */
  constructor(wallet: Pick<PrivateKeyAccount, 'address' | 'signTypedData'>, apiSeed: Uint8Array, fetchImpl: Fetch = fetch) {
    this.wallet = wallet;
    this.apiSeed = apiSeed;
    this.fetchImpl = fetchImpl;
    this.address = wallet.address.toLowerCase();
    this.accountId = futuresAccountId(wallet.address);
  }

  static apiSeedOf(privateKey: Hex): Uint8Array {
    return crypto.createHmac('sha256', Buffer.from(privateKey.slice(2), 'hex')).update('sepex:futures:api-seed:v1').digest();
  }

  /** A key lives a year and a new one is used every 180 days, so the one in use never expires. */
  private async key(): Promise<{ secret: Uint8Array; id: string }> {
    const secret = crypto.createHmac('sha256', this.apiSeed).update(`key:${Math.floor(Date.now() / KEY_PERIOD)}`).digest();
    return { secret, id: `ed25519:${base58(await getPublicKeyAsync(secret))}` };
  }

  private sign(primaryType: string, fields: Array<{ name: string; type: string }>, message: Record<string, unknown>, contract: string): Promise<Hex> {
    return this.wallet.signTypedData({
      domain: { name: 'Orderly', version: '1', chainId: CHAIN_ID, verifyingContract: contract as Hex },
      types: { EIP712Domain: DOMAIN_FIELDS, [primaryType]: fields },
      primaryType,
      message,
    } as Parameters<PrivateKeyAccount['signTypedData']>[0]);
  }

  /** Opens the account and adds this period's API key where they are missing. */
  private async ensureReady(): Promise<{ secret: Uint8Array; id: string }> {
    const key = await this.key();
    if (this.ready === key.id) return key;
    if (!(await hasFuturesAccount(this.address, this.fetchImpl))) {
      const { registration_nonce: nonce } = await call<{ registration_nonce: string }>(this.fetchImpl, 'GET', `/v1/registration_nonce?address=${this.wallet.address}`);
      const message = { brokerId: FUTURES_BROKER, chainId: CHAIN_ID, timestamp: Date.now(), registrationNonce: nonce };
      const signature = await this.sign(
        'Registration',
        [{ name: 'brokerId', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'timestamp', type: 'uint64' }, { name: 'registrationNonce', type: 'uint256' }],
        message,
        OFFCHAIN_CONTRACT,
      );
      await call(this.fetchImpl, 'POST', '/v1/register_account', JSON.stringify({ message: { ...message, chainType: 'EVM' }, signature, userAddress: this.wallet.address }));
    }
    const known = await orNull(
      call<{ key_status: string; expiration: number }>(this.fetchImpl, 'GET', `/v1/get_orderly_key?account_id=${this.accountId}&orderly_key=${encodeURIComponent(key.id)}`),
      KEY_NOT_FOUND,
    );
    if (!known || known.key_status !== 'ACTIVE' || known.expiration <= Date.now()) {
      const timestamp = Date.now();
      // the scope the Futures page itself uses; a transfer needs the wallet's signature on top
      const message = { brokerId: FUTURES_BROKER, chainId: CHAIN_ID, orderlyKey: key.id, scope: 'read,trading', timestamp, expiration: timestamp + 365 * DAY };
      const signature = await this.sign(
        'AddOrderlyKey',
        [
          { name: 'brokerId', type: 'string' }, { name: 'chainId', type: 'uint256' }, { name: 'orderlyKey', type: 'string' },
          { name: 'scope', type: 'string' }, { name: 'timestamp', type: 'uint64' }, { name: 'expiration', type: 'uint64' },
        ],
        message,
        OFFCHAIN_CONTRACT,
      );
      await call(this.fetchImpl, 'POST', '/v1/orderly_key', JSON.stringify({ message: { ...message, chainType: 'EVM' }, signature, userAddress: this.wallet.address }));
    }
    this.ready = key.id;
    return key;
  }

  private async request<T>(method: string, path: string, body?: string): Promise<T> {
    const key = await this.ensureReady();
    const timestamp = String(Date.now());
    const signature = await signAsync(Buffer.from(`${timestamp}${method}${path}${body ?? ''}`), key.secret);
    return call<T>(this.fetchImpl, method, path, body, {
      'orderly-account-id': this.accountId,
      'orderly-key': key.id,
      'orderly-timestamp': timestamp,
      'orderly-signature': Buffer.from(signature).toString('base64url'),
    });
  }

  /** What can be sent now, per token, in units of 6 decimals. */
  async holdings(): Promise<Map<string, bigint>> {
    const r = await this.request<{ holding?: Array<{ token: string; holding: number; frozen: number }> }>('GET', '/v1/client/holding');
    const units = (n: number) => (n > 0 ? toUnits(n) : 0n);
    return new Map((r.holding ?? []).map((h) => [h.token, units(h.holding) > units(h.frozen) ? units(h.holding) - units(h.frozen) : 0n]));
  }

  /** Where tokens sent on BNB Chain become balance of this account. Less than `minimum` is lost. */
  async refillAddress(token: string): Promise<Refill> {
    const r = await this.request<{ receiver_address: string; minimum_deposit: number | string }>('GET', `/v1/client/asset/receiver_address?chain_id=${CHAIN_ID}&token=${token}`);
    return { address: r.receiver_address, minimum: String(r.minimum_deposit) };
  }

  /** Transfers in or out since `from` (ms; the exchange refuses anything before 2001, so never 0), every page. */
  async transfers(side: 'IN' | 'OUT', from: number): Promise<TransferRow[]> {
    const out: TransferRow[] = [];
    const until = Date.now() + 60_000;
    for (let page = 1; ; page++) {
      const r = await this.request<{ rows: TransferRow[]; meta?: { total: number } }>(
        'GET',
        `/v1/internal_transfer_history?page=${page}&size=100&side=${side}&start_t=${Math.floor(from)}&end_t=${until}`,
      );
      const rows = r.rows ?? [];
      out.push(...rows);
      if (!rows.length || (r.meta && out.length >= r.meta.total)) return out;
      // never carry on as if everything had been read
      if (page >= 200) throw new Error('Futures: too many transfers to read at once');
    }
  }

  /** Signs one transfer. The returned body can be sent again as it is: its nonce is used up by the first time. */
  async signTransfer(to: string, token: string, amount: bigint): Promise<{ nonce: string; body: string }> {
    const nonce = String((await this.request<{ transfer_nonce: string | number }>('GET', '/v1/transfer_nonce')).transfer_nonce);
    const message = { receiver: to, token, amount: amount.toString(), transferNonce: nonce };
    const signature = await this.sign(
      'InternalTransfer',
      [{ name: 'receiver', type: 'bytes32' }, { name: 'token', type: 'string' }, { name: 'amount', type: 'uint256' }, { name: 'transferNonce', type: 'uint64' }],
      message,
      LEDGER_CONTRACT,
    );
    return {
      nonce,
      body: JSON.stringify({ signature, message: { ...message, chainId: CHAIN_ID, chainType: 'EVM' }, userAddress: this.wallet.address, verifyingContract: LEDGER_CONTRACT }),
    };
  }

  /** Sends a signed transfer; returns its request id. */
  async sendTransfer(body: string): Promise<string> {
    return String((await this.request<{ internal_transfer_request_id: number | string }>('POST', '/v2/internal_transfer', body)).internal_transfer_request_id);
  }
}
