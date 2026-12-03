/**
 * The Workers fetch replacement (cf-fetch-shim.ts): keeps redirect:'error'
 * semantics on Workers, and counts every fetch of a metered cron job against
 * its subrequest budget (Free plan: 50 per invocation).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installWorkersFetchShim, workersFetch } from './workers-fetch-shim';
import { SubrequestMeter, runMetered } from './subrequest-budget';

test('redirect:"error" is sent as "manual" and a 3xx answer fails like undici ("unexpected redirect")', async () => {
  const seen: Array<RequestRedirect | undefined> = [];
  const shim = workersFetch((async (_input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(init?.redirect);
    return new Response(null, { status: 301, headers: { location: 'https://elsewhere.invalid/' } });
  }) as typeof fetch);
  await assert.rejects(shim('https://api.jolpi.ca/ergast/f1/current.json', { redirect: 'error' }), (error: unknown) =>
    error instanceof TypeError && (error.cause as Error).message === 'unexpected redirect');
  assert.deepEqual(seen, ['manual']);
  const plain = await shim('https://api.jolpi.ca/ergast/f1/current.json', { redirect: 'follow' });
  assert.equal(plain.status, 301, 'other redirect modes are passed through untouched');
});

test('every fetch inside a metered job is counted; fetches outside any job are not', async () => {
  const shim = workersFetch((async () => new Response('{}')) as typeof fetch);
  const meter = new SubrequestMeter();
  await shim('https://outside.invalid/');
  await runMetered(meter, async () => {
    await shim('https://api.jolpi.ca/a');
    await Promise.all([shim('https://api.jolpi.ca/b'), shim('https://fixture-db.upstash.io/', { method: 'POST' })]);
  });
  assert.equal(meter.used, 3);
  assert.equal(meter.remaining(), 50 - 6 - 3);
});

test('the shim installs once', () => {
  const scope = { fetch: (async () => new Response('')) as typeof fetch };
  installWorkersFetchShim(scope);
  const first = scope.fetch;
  installWorkersFetchShim(scope);
  assert.equal(scope.fetch, first);
});
