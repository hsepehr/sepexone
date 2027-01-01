import assert from 'node:assert/strict';
import test from 'node:test';
import { pickTokenPair, tokenSide, type DexScreenerPair } from './evmTokenLookup.ts';

const USDC = '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d';
const COSA = '0x5F980533B994c93631A639dEdA7892fC49995839';
const CHAINS = ['bsc', 'ethereum'];
const usdc = { address: USDC, symbol: 'USDC', name: 'USD Coin' };
const cosa = { address: COSA, symbol: 'COSA', name: 'Cosa' };
const usdt = { address: '0x55d398326f99059fF775485246999027B3197955', symbol: 'USDT' };

const cosaUsdc: DexScreenerPair = {
  chainId: 'bsc', baseToken: cosa, quoteToken: usdc, priceUsd: '0.3834', priceNative: '0.3834',
  info: { imageUrl: 'https://x/cosa.png' }, liquidity: { usd: 3_452_886 },
};
const usdcUsdt: DexScreenerPair = {
  chainId: 'bsc', baseToken: usdc, quoteToken: usdt, priceUsd: '1.001', priceNative: '1.001',
  info: { imageUrl: 'https://x/usdc.png' }, liquidity: { usd: 590_829 },
};

test('USDC stays USDC although its deepest pair is COSA/USDC', () => {
  const pair = pickTokenPair([cosaUsdc, usdcUsdt], USDC.toLowerCase(), CHAINS, 'bsc');
  assert.equal(pair, usdcUsdt);
  assert.deepEqual(tokenSide(pair!, USDC.toLowerCase()), { token: usdc, logoUrl: 'https://x/usdc.png', priceUsd: 1.001 });
});

test('a token that is only ever the quote gets its own name and price, not the base token\'s', () => {
  const pair = pickTokenPair([cosaUsdc], USDC, CHAINS, 'bsc');
  assert.deepEqual(tokenSide(pair!, USDC), { token: usdc, logoUrl: '', priceUsd: 1 });
});

test('the preferred chain wins, then liquidity; unrelated and unsupported pairs are ignored', () => {
  const eth = { ...usdcUsdt, chainId: 'ethereum', liquidity: { usd: 9e9 } };
  const deeper = { ...usdcUsdt, liquidity: { usd: 700_000 } };
  assert.equal(pickTokenPair([eth, cosaUsdc], USDC, CHAINS, 'bsc'), cosaUsdc);
  assert.equal(pickTokenPair([usdcUsdt, deeper], USDC, CHAINS, 'bsc'), deeper);
  assert.equal(pickTokenPair([eth], USDC, CHAINS, 'bsc'), eth);
  assert.equal(pickTokenPair([{ ...usdcUsdt, chainId: 'solana' }], USDC, CHAINS), null);
  assert.equal(pickTokenPair([usdcUsdt], COSA, CHAINS), null);
  assert.equal(tokenSide(usdcUsdt, COSA), null);
});
