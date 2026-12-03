import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { cachedProviderProbe, cachedRedisProbe, forgetProviderProbes, forgetRedisProbe } from './health';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; forgetProviderProbes(); forgetRedisProbe(); });

/** A fetch whose answers the test releases by hand, like slow I/O owned by another request. */
function heldFetch(status = 200, body: unknown = {}) {
  const release: Array<() => void> = [];
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    await new Promise<void>((resolve) => release.push(resolve));
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { calls: () => calls, releaseAll: () => release.splice(0).forEach((r) => r()) };
}

test('a provider probe still in flight is never handed to another request (Workers cross-request hang)', async () => {
  const f = heldFetch(200);
  const first = cachedProviderProbe('openmeteo');
  const second = cachedProviderProbe('openmeteo');
  assert.equal(f.calls(), 2, 'the second request must make its own probe');
  f.releaseAll();
  await Promise.all([first, second]);
});

test('a settled provider probe is reused inside its 60 s window without another request', async () => {
  const f = heldFetch(200);
  const first = cachedProviderProbe('openf1');
  f.releaseAll();
  await first;
  await cachedProviderProbe('openf1');
  assert.equal(f.calls(), 1);
});

test('HTTP 429 counts as unavailable for this site, not as ok', async () => {
  const f = heldFetch(429);
  const probe = cachedProviderProbe('jolpica');
  f.releaseAll();
  await assert.rejects(probe, /rate-limited/);
});

test('a Redis probe still in flight is never handed to another request', async () => {
  const f = heldFetch(200, { result: 0 });
  const env = { UPSTASH_REDIS_REST_URL: 'https://example.upstash.io', UPSTASH_REDIS_REST_TOKEN: 't' };
  const first = cachedRedisProbe(env, 1_000);
  const second = cachedRedisProbe(env, 1_001);
  assert.equal(f.calls(), 2);
  f.releaseAll();
  await Promise.all([first, second]);
  await cachedRedisProbe(env, 2_000);
  assert.equal(f.calls(), 2, 'the settled result is reused within 5 minutes');
});
