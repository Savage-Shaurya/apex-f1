/**
 * Cloudflare Workers: no read may depend on a promise owned by another request
 * (dec03-cron-data). Live tail, 2026-12-02 20:58 UTC, 306 page errors in a few
 * minutes: "This promise was created by a request that has since ended, so it
 * can never settle." A request that ends (its response sent, or the visitor
 * gone) takes its pending promises with it; another request that waits on one
 * either gets that error at once or waits until its own deadline and reports
 * "Jolpica timeout", our own queue misreported as a provider outage.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JolpicaRequestControl } from './request-control';
import type { JolpicaSharedAdmission } from './shared-admission';

const CROSS_REQUEST = 'This promise was created by a request that has since ended, so it can never settle. With the handle_cross_request_promise_resolution compatibility flag, a promise can only settle in the request that created it, and settling it after that request ends is dropped.';

test('a read queued behind a read whose request ended mid-admission still starts on its own (no shared lane promise)', async () => {
  let reserves = 0;
  const sharedAdmission: JolpicaSharedAdmission = {
    // The first read's Redis call belongs to a request that ended: it never answers.
    reserve: async () => (++reserves === 1 ? new Promise<never>(() => {}) : { admitted: true, retryMs: 0, remainingMs: 35_000 }),
    complete: async () => {},
  };
  const control = new JolpicaRequestControl({ sharedAdmission, buildPhase: () => false });
  const first = control.readThrough('https://api.jolpi.ca/ergast/f1/a.json', 60, { timeoutMs: 2_500 }, async () => 'A');
  first.catch(() => undefined);
  const started = Date.now();
  const second = await control.readThrough('https://api.jolpi.ca/ergast/f1/b.json', 60, { timeoutMs: 1_200 }, async () => 'B');
  assert.equal(second, 'B');
  assert.ok(Date.now() - started < 1_000, `started on its own slot (${Date.now() - started} ms)`);
  await assert.rejects(first);
});

test('a read that joined another request\'s in-flight read, which can never settle, makes its own read instead of failing', async () => {
  const control = new JolpicaRequestControl({});
  const key = 'https://api.jolpi.ca/ergast/f1/current.json?limit=100&offset=0';
  let own = 0;
  const first = control.readThrough(key, 60, { timeoutMs: 2_000 }, async () => { throw new Error(CROSS_REQUEST); });
  first.catch(() => undefined);
  const second = control.readThrough(key, 60, { timeoutMs: 2_000 }, async () => { own++; return { calendar: 'fresh' }; });
  assert.deepEqual(await second, { calendar: 'fresh' });
  assert.equal(own, 1, 'exactly one read of its own');
  await assert.rejects(first);
});

test('an ordinary failure of a joined read is shared, not retried (no extra upstream reads)', async () => {
  const control = new JolpicaRequestControl({});
  const key = 'https://api.jolpi.ca/ergast/f1/current.json?limit=100&offset=0';
  let own = 0;
  const first = control.readThrough(key, 60, { timeoutMs: 2_000 }, async () => { throw new Error('our parser bug'); });
  first.catch(() => undefined);
  const second = control.readThrough(key, 60, { timeoutMs: 2_000 }, async () => { own++; return 'x'; });
  await assert.rejects(second, /our parser bug/);
  assert.equal(own, 0);
});

test('a relayed copy older than a copy this process validated since never replaces it (process or shared store)', async () => {
  let clock = 1_000_000;
  const writes: Array<{ key: string; storedAt: number; value: unknown }> = [];
  const lastGood = { read: async () => null, write: async (key: string, entry: { storedAt: number; value: unknown }) => { writes.push({ key, ...entry }); } };
  const control = new JolpicaRequestControl({ now: () => clock, sleep: async (ms) => { clock += ms; }, lastGood, buildPhase: () => false });
  const key = 'https://api.jolpi.ca/ergast/f1/2026/23/results.json?limit=100&offset=0';
  // A page validated the corrected classification at t=1 000 000.
  await control.readThrough(key, 60, { timeoutMs: 5_000 }, async () => ({ winner: 'after penalty' }));
  clock += 1_000;
  // The runner re-sends a copy it fetched before the correction.
  const shared = await control.adopt(key, { winner: 'before penalty' }, 60, 1_000_000 - 120_000);
  assert.equal(shared, true);
  assert.deepEqual(writes.at(-1)?.value, { winner: 'after penalty' }, 'the shared store gets the newer copy');
  assert.deepEqual(await control.readThrough(key, 60, { timeoutMs: 5_000 }, async () => assert.fail('cached')), { winner: 'after penalty' });
});

test('in-flight reads that can never settle (their request ended) do not accumulate without bound', async () => {
  const control = new JolpicaRequestControl({ now: () => 0, sleep: async () => {} });
  for (let i = 0; i < 600; i++) void control.readThrough(`https://api.jolpi.ca/ergast/f1/k${i}.json`, 0, { timeoutMs: 50 }, () => new Promise(() => {})).catch(() => undefined);
  const pending = (control as unknown as { pending: Map<string, unknown> }).pending;
  assert.ok(pending.size <= 256, `${pending.size} in-flight entries kept`);
});
