import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Address } from '@ton/core';
import { isSharedWithExchangeDeposits } from './treasury.ts';

describe('staking treasury', () => {
  const wallet = new Address(0, Buffer.alloc(32, 1));
  const other = new Address(0, Buffer.alloc(32, 2));

  test('recognises the exchange deposit wallet in every address format', () => {
    for (const text of [wallet.toRawString(), wallet.toString(), ` ${wallet.toString({ bounceable: false, urlSafe: false })} `]) {
      assert.equal(isSharedWithExchangeDeposits(wallet, text), true);
    }
  });

  test('accepts a separate wallet, or no exchange deposit wallet', () => {
    for (const text of [other.toString(), '', 'not-an-address']) {
      assert.equal(isSharedWithExchangeDeposits(wallet, text), false);
    }
  });
});
