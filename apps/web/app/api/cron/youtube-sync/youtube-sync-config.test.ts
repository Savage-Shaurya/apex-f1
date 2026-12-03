import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { GET as youtubeSync } from './route';

/**
 * Refresh videos failed red every 3 h since the Cloudflare move (2026-11-10) with a bare
 * "Cron returned HTTP 503." (live tail 2026-12-03: report error "YOUTUBE_API_KEY missing").
 * A run that cannot do its job must never be green, and the report must say exactly why.
 */
const names = ['CRON_SECRET', 'YOUTUBE_API_KEY', 'DATABASE_URL', 'DATABASE_WORKER_URL', 'APEX_HOST', 'NODE_ENV', 'VERCEL', 'VERCEL_ENV'] as const;
// process.env typed as writable (Next types NODE_ENV as read-only).
const env = process.env as Record<string, string | undefined>;
const saved = Object.fromEntries(names.map((name) => [name, env[name]]));
const originalFetch = globalThis.fetch;
let providerCalls = 0;

beforeEach(() => {
  for (const name of names) delete process.env[name];
  process.env.CRON_SECRET = 'config-test-secret';
  providerCalls = 0;
  globalThis.fetch = (async () => { providerCalls++; throw new Error('no provider read may happen without complete configuration'); }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const name of names) { if (saved[name] === undefined) delete env[name]; else env[name] = saved[name]; }
});

const authorized = () => new Request('https://apex.test/api/cron/youtube-sync', { headers: { authorization: 'Bearer config-test-secret' } });

async function report(response: Response) {
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

test('without YOUTUBE_API_KEY the video cron says "not-configured" and what is missing, and reads nothing', async () => {
  process.env.DATABASE_URL = 'postgresql://apex_runtime@db.invalid/x';
  const { status, body } = await report(await youtubeSync(authorized()));
  assert.equal(status, 503);
  assert.equal(body.ok, false);
  assert.equal(body.reason, 'not-configured');
  assert.equal(body.retryable, false, 'a configuration gap is not an outage: no retries, no grace period');
  assert.deepEqual(body.missing, ['YOUTUBE_API_KEY']);
  assert.match(String(body.error), /YOUTUBE_API_KEY missing/);
  assert.equal(providerCalls, 0);
});

test('with the key but no database the video cron is not green: nothing could be stored, so it is not-configured', async () => {
  process.env.YOUTUBE_API_KEY = 'config-test-key';
  const { status, body } = await report(await youtubeSync(authorized()));
  assert.equal(status, 503, 'a tag refresh alone is not a video refresh (no tag cache on Workers; pages read the stored snapshot)');
  assert.equal(body.ok, false);
  assert.equal(body.reason, 'not-configured');
  assert.deepEqual(body.missing, ['DATABASE_URL']);
  assert.equal(providerCalls, 0, 'no YouTube quota is spent on a run that cannot store its result');
});

test('on the Cloudflare Worker the missing database is named by its Hyperdrive bindings', async () => {
  process.env.APEX_HOST = 'cloudflare';
  env.NODE_ENV = 'production';
  const { status, body } = await report(await youtubeSync(authorized()));
  assert.equal(status, 503);
  assert.deepEqual(body.missing, ['YOUTUBE_API_KEY', 'HYPERDRIVE_RUNTIME', 'HYPERDRIVE_WORKER']);
  assert.match(String(body.error), /Hyperdrive/);
});

test('a deployment with the runtime database but no jobs database names the missing jobs connection', async () => {
  process.env.YOUTUBE_API_KEY = 'config-test-key';
  process.env.APEX_HOST = 'cloudflare';
  env.NODE_ENV = 'production';
  process.env.DATABASE_URL = 'cloudflare-hyperdrive-binding:HYPERDRIVE_RUNTIME';
  const { status, body } = await report(await youtubeSync(authorized()));
  assert.equal(status, 503);
  assert.deepEqual(body.missing, ['HYPERDRIVE_WORKER']);
});

test('an unauthenticated caller learns nothing about configuration', async () => {
  const response = await youtubeSync(new Request('https://apex.test/api/cron/youtube-sync'));
  assert.equal(response.status, 401);
  assert.equal(JSON.stringify(await response.json()).includes('missing'), false);
});
