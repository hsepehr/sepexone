import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanQuantity, floorToStep, quantityFor } from './fastOrderQuantity.ts';

test('amounts are rounded down to the step of the market', () => {
  assert.equal(floorToStep(0.51569, 0.0001), 0.5156);
  assert.equal(floorToStep(0.3, 0.1), 0.3);
  assert.equal(floorToStep(1234, 100), 1200);
  assert.equal(floorToStep(0.00000123, 1e-7), 0.0000012);
  assert.equal(floorToStep(0.00009, 0.0001), 0);
  for (const bad of [0, -1, NaN, Infinity]) assert.equal(floorToStep(bad, 0.1), 0);
  assert.equal(floorToStep(1, 0), 0);
});

test('a percent is taken from the largest order of its own side', () => {
  assert.equal(quantityFor({ percent: 25 }, 0.5156, 0.0001), 0.1289);
  assert.equal(quantityFor({ percent: 25 }, 2, 0.0001), 0.5);
  assert.equal(quantityFor({ percent: 100 }, 0, 0.0001), 0);
  assert.equal(quantityFor({ typed: '0.25' }, 0.1, 0.0001), 0.25);
  assert.equal(quantityFor({ typed: '' }, 1, 0.0001), 0);
  assert.equal(quantityFor({ typed: '.' }, 1, 0.0001), 0);
});

test('typed amounts', () => {
  assert.equal(cleanQuantity('1.23456', 4), '1.2345');
  assert.equal(cleanQuantity('۱۲٫۵', 4), '12.5');
  assert.equal(cleanQuantity('٣', 4), '3');
  assert.equal(cleanQuantity('.5', 2), '0.5');
  assert.equal(cleanQuantity('12.5', 0), '12');
  assert.equal(cleanQuantity('1e5', 4), null);
  assert.equal(cleanQuantity('-1', 4), null);
  assert.equal(cleanQuantity('1,5', 4), null);
});
