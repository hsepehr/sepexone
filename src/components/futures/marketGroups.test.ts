import assert from 'node:assert/strict';
import { test } from 'node:test';
import { marketGroup } from './marketGroups.ts';

const rwa = (symbol: string, market_session = 'US_STOCK_EXT') => marketGroup({ symbol, market_session, isRwa: true });

test('TradFi markets fall into their group, whoever listed them', () => {
  assert.equal(rwa('PERP_TSLA_USDC', 'US_STOCK'), 'stocks');
  assert.equal(rwa('PERP_KIOXIA_USDC_mythos', 'HK_STOCK'), 'stocks');
  assert.equal(rwa('PERP_XAU_USDC', 'US_FUTURES'), 'metals');
  assert.equal(rwa('PERP_COPPER_USDC_mythos', 'US_FUTURES'), 'metals');
  assert.equal(rwa('PERP_NAS100_USDC', 'US_FUTURES'), 'indices');
  assert.equal(rwa('PERP_CL_USDC', 'US_FUTURES'), 'commodities');
  assert.equal(rwa('PERP_DRAM_USDC_mythos', 'US_FUTURES'), 'etfs');
  assert.equal(rwa('PERP_EURUSD_USDC', 'FX'), 'forex');
});

test('crypto has no group, also with the ticker of a TradFi market', () => {
  assert.equal(marketGroup({ symbol: 'PERP_BTC_USDC' }), null);
  assert.equal(marketGroup({ symbol: 'PERP_SPX_USDC', isRwa: false }), null);
  assert.equal(marketGroup({ symbol: 'PERP_CL_USDC', isRwa: false }), null);
});
