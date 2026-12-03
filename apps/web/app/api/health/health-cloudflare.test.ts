import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runHealthChecks } from '../../../lib/health';

const healthy = { redis: async () => undefined, provider: async () => undefined };

test('on the Cloudflare production Worker (APEX_ENV=production, no VERCEL_ENV) a missing database is down, as on Vercel production', async () => {
  const cloudflare = await runHealthChecks({ env: { APEX_ENV: 'production', APEX_HOST: 'cloudflare' }, database: async () => undefined, ...healthy });
  assert.equal(cloudflare.body.checks.database.status, 'not-configured');
  assert.equal(cloudflare.body.status, 'down');
  assert.equal(cloudflare.httpStatus, 503);
  const vercel = await runHealthChecks({ env: { VERCEL_ENV: 'production' }, database: async () => undefined, ...healthy });
  assert.equal(vercel.httpStatus, 503);
});

test('outside production a missing database stays degraded (local dev, previews)', async () => {
  const local = await runHealthChecks({ env: {}, database: async () => undefined, ...healthy });
  assert.equal(local.body.status, 'degraded');
  assert.equal(local.httpStatus, 200);
  const preview = await runHealthChecks({ env: { APEX_ENV: 'preview' }, database: async () => undefined, ...healthy });
  assert.equal(preview.httpStatus, 200);
});

test('a database configured through Hyperdrive (cf-worker marker) is probed for real', async () => {
  let probed = 0;
  const result = await runHealthChecks({ env: { APEX_ENV: 'production', DATABASE_URL: 'cloudflare-hyperdrive-binding:HYPERDRIVE_RUNTIME' }, database: async () => { probed++; }, ...healthy });
  assert.equal(probed, 1);
  assert.equal(result.body.checks.database.status, 'ok');
  assert.equal(result.httpStatus, 200);
});
