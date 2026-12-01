/**
 * TON Connect `ton_proof` verification: proves the signed-in user controls a TON wallet.
 * Spec: https://docs.ton.org/develop/dapps/ton-connect/sign
 */
import crypto from 'node:crypto';
import { Address, Cell, contractAddress, loadStateInit } from '@ton/core';
import { signVerify } from '@ton/crypto';
import { WalletContractV3R1, WalletContractV3R2, WalletContractV4, WalletContractV5R1 } from '@ton/ton';

const PAYLOAD_TTL_SECONDS = 15 * 60;
const PROOF_MAX_AGE_SECONDS = 15 * 60;

export interface TonProofInput {
  address: string;
  network?: string;
  public_key?: string;
  proof: {
    timestamp: number;
    domain: { lengthBytes: number; value: string };
    payload: string;
    signature: string; // base64
    state_init?: string; // base64 BOC
  };
}

/* ---------------- payload: stateless, bound to the user, short-lived ---------------- */

function payloadMac(secret: string, uid: string, body: Buffer): Buffer {
  return crypto.createHmac('sha256', secret).update(uid).update('\0').update(body).digest().subarray(0, 16);
}

/** 48-byte hex payload = 16 random + 8 expiry + 16 HMAC(uid). */
export function createProofPayload(secret: string, uid: string, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const body = Buffer.alloc(24);
  crypto.randomBytes(16).copy(body, 0);
  body.writeBigUInt64BE(BigInt(nowSeconds + PAYLOAD_TTL_SECONDS), 16);
  return Buffer.concat([body, payloadMac(secret, uid, body)]).toString('hex');
}

export function checkProofPayload(secret: string, uid: string, payloadHex: string, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
  if (!/^[0-9a-f]{80}$/.test(payloadHex)) return false;
  const raw = Buffer.from(payloadHex, 'hex');
  const body = raw.subarray(0, 24);
  const mac = raw.subarray(24);
  const expected = payloadMac(secret, uid, body);
  if (!crypto.timingSafeEqual(mac, expected)) return false;
  return Number(body.readBigUInt64BE(16)) >= nowSeconds;
}

/* ---------------- public key from state_init (known wallet contracts) ---------------- */

const ZERO_KEY = Buffer.alloc(32);
const KNOWN_WALLETS: Array<{ code: Cell; keyFromData: (data: Cell) => Buffer }> = [
  {
    code: WalletContractV3R1.create({ workchain: 0, publicKey: ZERO_KEY }).init.code,
    keyFromData: (d) => {
      const s = d.beginParse();
      s.skip(64);
      return s.loadBuffer(32);
    },
  },
  {
    code: WalletContractV3R2.create({ workchain: 0, publicKey: ZERO_KEY }).init.code,
    keyFromData: (d) => {
      const s = d.beginParse();
      s.skip(64);
      return s.loadBuffer(32);
    },
  },
  {
    code: WalletContractV4.create({ workchain: 0, publicKey: ZERO_KEY }).init.code,
    keyFromData: (d) => {
      const s = d.beginParse();
      s.skip(64);
      return s.loadBuffer(32);
    },
  },
  {
    code: WalletContractV5R1.create({ workchain: 0, publicKey: ZERO_KEY }).init.code,
    keyFromData: (d) => {
      const s = d.beginParse();
      s.skip(1 + 32 + 32); // is_signature_allowed, seqno, wallet_id
      return s.loadBuffer(32);
    },
  },
];

function publicKeyFromStateInit(stateInitB64: string, address: Address): Buffer | null {
  const init = loadStateInit(Cell.fromBase64(stateInitB64).beginParse());
  if (!init.code || !init.data) return null;
  // The state_init must really produce the claimed address.
  if (!contractAddress(address.workChain, init).equals(address)) return null;
  const known = KNOWN_WALLETS.find((w) => w.code.equals(init.code!));
  return known ? known.keyFromData(init.data) : null;
}

/* ---------------- verification ---------------- */

export interface VerifyOptions {
  secret: string;
  uid: string;
  allowedDomains: string[];
  /** Fallback for wallets whose state_init we don't recognise: ask the chain (get_public_key). */
  fetchPublicKey?: (address: Address) => Promise<Buffer | null>;
  nowSeconds?: number;
}

export type VerifyResult = { ok: true; address: Address; publicKey: string } | { ok: false; reason: string };

export async function verifyTonProof(input: TonProofInput, opts: VerifyOptions): Promise<VerifyResult> {
  const now = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  let address: Address;
  try {
    address = Address.parse(input.address);
  } catch {
    return { ok: false, reason: 'Invalid address' };
  }
  if (input.network && input.network !== '-239') return { ok: false, reason: 'Only TON mainnet wallets are accepted' };
  const p = input.proof;
  if (!p || typeof p.timestamp !== 'number' || !p.domain || typeof p.signature !== 'string') {
    return { ok: false, reason: 'Malformed proof' };
  }
  if (!checkProofPayload(opts.secret, opts.uid, p.payload, now)) return { ok: false, reason: 'Proof payload expired or not issued for this account' };
  if (Math.abs(now - p.timestamp) > PROOF_MAX_AGE_SECONDS) return { ok: false, reason: 'Proof is too old' };
  const domain = String(p.domain.value || '');
  if (!opts.allowedDomains.includes(domain)) return { ok: false, reason: `Domain ${domain} is not allowed` };
  if (Buffer.byteLength(domain) !== p.domain.lengthBytes) return { ok: false, reason: 'Domain length mismatch' };

  let publicKey: Buffer | null = null;
  try {
    if (p.state_init) publicKey = publicKeyFromStateInit(p.state_init, address);
  } catch {
    publicKey = null;
  }
  if (!publicKey && opts.fetchPublicKey) publicKey = await opts.fetchPublicKey(address);
  if (!publicKey) return { ok: false, reason: 'Could not determine the wallet public key' };
  if (input.public_key && input.public_key.toLowerCase() !== publicKey.toString('hex')) {
    return { ok: false, reason: 'Public key mismatch' };
  }

  // message = "ton-proof-item-v2/" ++ wc(be32) ++ hash ++ domainLen(le32) ++ domain ++ ts(le64) ++ payload
  const wc = Buffer.alloc(4);
  wc.writeInt32BE(address.workChain);
  const dl = Buffer.alloc(4);
  dl.writeUInt32LE(p.domain.lengthBytes);
  const ts = Buffer.alloc(8);
  ts.writeBigUInt64LE(BigInt(p.timestamp));
  const message = Buffer.concat([
    Buffer.from('ton-proof-item-v2/'),
    wc,
    address.hash,
    dl,
    Buffer.from(domain),
    ts,
    Buffer.from(p.payload),
  ]);
  const full = Buffer.concat([
    Buffer.from([0xff, 0xff]),
    Buffer.from('ton-connect'),
    crypto.createHash('sha256').update(message).digest(),
  ]);
  const digest = crypto.createHash('sha256').update(full).digest();
  const signature = Buffer.from(p.signature, 'base64');
  if (signature.length !== 64 || !signVerify(digest, signature, publicKey)) {
    return { ok: false, reason: 'Invalid signature' };
  }
  return { ok: true, address, publicKey: publicKey.toString('hex') };
}
