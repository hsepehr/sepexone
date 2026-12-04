import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backgroundIntervalMs, msUntilNextSlot } from './schedule.ts';

test('slots are wall-clock aligned so separate loops wake the database together', () => {
  const half = 30 * 60_000;
  const t = Date.UTC(2026, 11, 4, 10, 7, 30);
  assert.equal(msUntilNextSlot(half, t), 22 * 60_000 + 30_000); // next is 10:30:00
  assert.equal(msUntilNextSlot(half, Date.UTC(2026, 11, 4, 10, 30, 0)), half); // on a boundary: the next one
  assert.equal(t + msUntilNextSlot(half, t), t + 1 + msUntilNextSlot(half, t + 1)); // same target a moment later
});

test('background interval defaults to 30 minutes and ignores bad values', () => {
  const old = process.env.SIGNER_INTERVAL_MS;
  try {
    delete process.env.SIGNER_INTERVAL_MS;
    assert.equal(backgroundIntervalMs(), 30 * 60_000);
    process.env.SIGNER_INTERVAL_MS = '3600000';
    assert.equal(backgroundIntervalMs(), 3_600_000);
    process.env.SIGNER_INTERVAL_MS = '500';
    assert.equal(backgroundIntervalMs(), 30 * 60_000);
    process.env.SIGNER_INTERVAL_MS = 'abc';
    assert.equal(backgroundIntervalMs(), 30 * 60_000);
  } finally {
    if (old === undefined) delete process.env.SIGNER_INTERVAL_MS;
    else process.env.SIGNER_INTERVAL_MS = old;
  }
});
