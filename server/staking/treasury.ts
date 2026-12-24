import { Address } from '@ton/core';

/**
 * Staking needs a wallet of its own. The exchange deposit wallet is scanned separately, and one
 * payment must never be booked in two places.
 */
export function isSharedWithExchangeDeposits(treasury: Address, depositAddress = process.env.DEPOSIT_TON_ADDRESS): boolean {
  const text = (depositAddress || '').trim();
  if (!text) return false;
  try {
    return Address.parse(text).equals(treasury);
  } catch {
    return false; // not a TON address: the exchange scans nothing there
  }
}
