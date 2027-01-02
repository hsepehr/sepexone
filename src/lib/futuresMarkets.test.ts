import assert from 'node:assert/strict';
import { test } from 'node:test';
import { marketPrice, withMarks, type FuturesMarket } from './futuresMarkets.ts';

const market = (symbol: string, open: number, price: number): FuturesMarket => ({
  symbol, open, price, change: open ? (price / open - 1) * 100 : 0, ticker: symbol, logo: '', group: null, community: false, volume: 1,
});

test('a new mark price moves the price and its 24h change', () => {
  const list = [market('BTC', 100, 100), market('ETH', 50, 55)];
  const next = withMarks(list, new Map([['BTC', 110]]));
  assert.equal(next[0].price, 110);
  assert.ok(Math.abs(next[0].change - 10) < 1e-9);
  assert.equal(next[1], list[1]);
});

test('nothing moved: the same list, so the page does not draw again', () => {
  const list = [market('BTC', 100, 100)];
  assert.equal(withMarks(list, new Map([['BTC', 100], ['NEW', 5]])), list);
  assert.equal(withMarks(list, new Map([['BTC', 0]])), list);
});

test('a market without trades in 24 hours has a price but no change', () => {
  const [m] = withMarks([market('WOO', 0, 1)], new Map([['WOO', 2]]));
  assert.equal(m.price, 2);
  assert.equal(m.change, 0);
});

test('prices are readable at every size', () => {
  assert.equal(marketPrice(47166.94), '47,166.9');
  assert.equal(marketPrice(47116), '47,116.0'); // always one decimal, so the bar does not jump
  assert.equal(marketPrice(0.028291), '0.028291');
});
