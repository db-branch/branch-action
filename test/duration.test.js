import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseDurationMs } from '../src/duration.js';

describe('parseDurationMs', () => {
  it('parses standard Go duration strings', () => {
    assert.equal(parseDurationMs('500ms'), 500);
    assert.equal(parseDurationMs('30s'), 30_000);
    assert.equal(parseDurationMs('5m'), 300_000);
    assert.equal(parseDurationMs('24h'), 86_400_000);
    assert.equal(parseDurationMs('1h30m15s'), 5_415_000);
    assert.equal(parseDurationMs('1.5m'), 90_000);
    assert.equal(parseDurationMs('1000us'), 1);
    assert.equal(parseDurationMs('1000µs'), 1);
  });

  it('rejects empty, zero, negative, or invalid durations', () => {
    assert.throws(() => parseDurationMs(''), /duration/i);
    assert.throws(() => parseDurationMs('0s'), /positive/i);
    assert.throws(() => parseDurationMs('-5m'), /positive|invalid/i);
    assert.throws(() => parseDurationMs('1d'), /invalid/i);
    assert.throws(() => parseDurationMs('5m extra'), /invalid/i);
    assert.throws(() => parseDurationMs('abc'), /invalid/i);
    assert.throws(() => parseDurationMs('100ns'), /at least 1ms|positive/i);
  });
});
