import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createShardReader, type Shard } from './cf-shard-reader';

function deferredFetcher() {
  const calls: Array<{ name: string; resolve: (s: Shard | null) => void; reject: (e: Error) => void }> = [];
  const fetchShard = (name: string) => new Promise<Shard | null>((resolve, reject) => calls.push({ name, resolve, reject }));
  return { fetchShard, calls };
}

test('a request never awaits a shard read that another request started (Workers cross-request I/O hang)', async () => {
  const f = deferredFetcher();
  const read = createShardReader(f.fetchShard);
  const requestA = {}; const requestB = {};
  const a = read(requestA, 'apex-key');
  const b = read(requestB, 'apex-other'); // same shard "a", while A's read is still in flight
  assert.equal(f.calls.length, 2, 'request B must start its own read');
  f.calls[0]!.resolve({ 'apex-key': 1 });
  f.calls[1]!.resolve({ 'apex-other': 2 });
  assert.deepEqual(await a, { 'apex-key': 1 });
  assert.deepEqual(await b, { 'apex-other': 2 });
});

test('inside one request, lookups in the same shard share one subrequest', async () => {
  const f = deferredFetcher();
  const read = createShardReader(f.fetchShard);
  const request = {};
  const first = read(request, 'alpha'); const second = read(request, 'apex');
  assert.equal(f.calls.length, 1);
  f.calls[0]!.resolve({ alpha: 1, apex: 2 });
  assert.equal(await first, await second);
});

test('a settled shard is reused by later requests without another subrequest', async () => {
  const f = deferredFetcher();
  const read = createShardReader(f.fetchShard);
  const p = read({}, 'zeta'); f.calls[0]!.resolve({ zeta: 1 }); await p;
  assert.deepEqual(await read({}, 'zebra'), { zeta: 1 });
  assert.equal(f.calls.length, 1);
});

test('a failed read is not remembered: the next request tries again', async () => {
  const f = deferredFetcher();
  const read = createShardReader(f.fetchShard);
  const p = read({}, 'q1'); f.calls[0]!.reject(new Error('asset fetch failed'));
  assert.deepEqual(await p, {});
  const again = read({}, 'q2');
  assert.equal(f.calls.length, 2);
  f.calls[1]!.resolve({ q2: true });
  assert.deepEqual(await again, { q2: true });
});
