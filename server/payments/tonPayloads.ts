/** Pure (no I/O) helpers to read and build TON message bodies. Unit-tested. */
import { Address, beginCell, Cell, type Slice } from '@ton/core';

export const OP_JETTON_TRANSFER = 0x0f8a7ea5;
export const OP_JETTON_INTERNAL_TRANSFER = 0x178d4519;

function readComment(s: Slice): string | null {
  if (s.remainingBits < 32) return null;
  if (s.loadUint(32) !== 0) return null;
  try {
    return s.loadStringTail().trim();
  } catch {
    return null;
  }
}

/** First 32 bits of a body, or null when the body is shorter (empty body = plain transfer). */
export function bodyOpcode(bodyBase64: string): number | null {
  try {
    const s = Cell.fromBase64(bodyBase64).beginParse();
    return s.remainingBits >= 32 ? s.loadUint(32) : null;
  } catch {
    return null;
  }
}

/** Text comment of a plain TON transfer body (op 0 + UTF-8 text), or null. */
export function parseTextComment(bodyBase64: string | null | undefined): string | null {
  if (!bodyBase64) return null;
  try {
    return readComment(Cell.fromBase64(bodyBase64).beginParse());
  } catch {
    return null;
  }
}

export interface InternalTransfer {
  queryId: bigint;
  amount: bigint;
  from: Address | null;
  comment: string | null;
}

/**
 * Parses a jetton `internal_transfer` body as received by OUR jetton wallet.
 * A standard jetton wallet only accepts internal_transfer from the master or a sibling wallet,
 * so a successful transaction carrying this body is a genuine receipt of tokens.
 */
export function parseInternalTransfer(bodyBase64: string | null | undefined): InternalTransfer | null {
  if (!bodyBase64) return null;
  try {
    const s = Cell.fromBase64(bodyBase64).beginParse();
    if (s.loadUint(32) !== OP_JETTON_INTERNAL_TRANSFER) return null;
    const queryId = s.loadUintBig(64);
    const amount = s.loadCoins();
    const from = s.loadMaybeAddress();
    s.loadMaybeAddress(); // response_address
    s.loadCoins(); // forward_ton_amount
    let comment: string | null = null;
    if (s.remainingBits > 0) {
      const inRef = s.loadBit();
      const payload = inRef ? (s.remainingRefs ? s.loadRef().beginParse() : null) : s;
      if (payload) comment = readComment(payload);
    }
    return { queryId, amount, from, comment };
  } catch {
    return null;
  }
}

export function buildTextComment(text: string): Cell {
  return beginCell().storeUint(0, 32).storeStringTail(text).endCell();
}

/** Body for asking OUR jetton wallet to send `amount` to `destination` (TEP-74 transfer). */
export function buildJettonTransfer(args: {
  queryId: bigint;
  amount: bigint;
  destination: Address;
  responseAddress: Address;
  comment?: string;
}): Cell {
  const b = beginCell()
    .storeUint(OP_JETTON_TRANSFER, 32)
    .storeUint(args.queryId, 64)
    .storeCoins(args.amount)
    .storeAddress(args.destination)
    .storeAddress(args.responseAddress)
    .storeBit(0) // no custom payload
    .storeCoins(1n); // 1 nanoton so the receiver gets a transfer notification
  if (args.comment) {
    b.storeBit(1).storeRef(buildTextComment(args.comment));
  } else {
    b.storeBit(0);
  }
  return b.endCell();
}

/** Builds a test/genuine internal_transfer body (used by tests and by nothing on the hot path). */
export function buildInternalTransfer(args: { queryId: bigint; amount: bigint; from: Address; comment?: string }): Cell {
  const b = beginCell()
    .storeUint(OP_JETTON_INTERNAL_TRANSFER, 32)
    .storeUint(args.queryId, 64)
    .storeCoins(args.amount)
    .storeAddress(args.from)
    .storeAddress(args.from)
    .storeCoins(1n);
  if (args.comment) b.storeBit(1).storeRef(buildTextComment(args.comment));
  else b.storeBit(0);
  return b.endCell();
}
