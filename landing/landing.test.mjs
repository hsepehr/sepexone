import test from 'node:test';
import assert from 'node:assert/strict';
import { belongsToExchange, pickLanguage } from './server.mjs';

test('a language picked before wins over the browser', () => assert.equal(pickLanguage('a=1; lang=ps', 'en-US,en'), 'ps'));
test('else the first browser language we have', () => assert.equal(pickLanguage('', 'de-DE, fa-AF;q=0.9, en;q=0.8'), 'fa'));
test('else English, also for an unknown saved language', () => assert.equal(pickLanguage('lang=xx', 'de'), 'en'));

test('old exchange links go on to the exchange, the front page does not', () => {
  for (const [p, q] of [['/', 'ref=ABC'], ['/', 'gift=X'], ['/', 'section=futures'], ['/p2p'], ['/api/health']]) assert.equal(belongsToExchange(p, q), true);
  assert.equal(belongsToExchange('/'), false);
  assert.equal(belongsToExchange('/', 'utm_source=x'), false);
});
