import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHandOverGate } from './hand-over-gate';

const START = '2026-11-22T04:00:00Z';
const HAND_OVER_AT = Date.parse(START) + 3 * 3_600_000 + 30_000;

test('no refresh before the race focus window has closed', () => {
  const gate = createHandOverGate();
  assert.equal(gate.claim(START, HAND_OVER_AT - 1, HAND_OVER_AT), false);
});

test('a stale calendar refreshes once, not once per remount (404 reload loop, live-qa 2026-12-03)', () => {
  const gate = createHandOverGate();
  const later = HAND_OVER_AT + 10 * 86_400_000; // the server still answers with the old race days later
  const mounts = Array.from({ length: 50 }, () => gate.claim(START, later, HAND_OVER_AT));
  assert.equal(mounts.filter(Boolean).length, 1);
});

test('the next race still gets its own hand-over', () => {
  const gate = createHandOverGate();
  assert.equal(gate.claim(START, HAND_OVER_AT, HAND_OVER_AT), true);
  const next = '2026-12-06T13:00:00Z';
  const nextAt = Date.parse(next) + 3 * 3_600_000 + 30_000;
  assert.equal(gate.claim(next, nextAt - 1, nextAt), false);
  assert.equal(gate.claim(next, nextAt, nextAt), true);
});
