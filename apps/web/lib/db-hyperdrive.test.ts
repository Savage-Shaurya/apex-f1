import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getCloudflareContext } from '@opennextjs/cloudflare';
import { currentWorkersRequest } from '@apex/db';

/**
 * packages/db finds the current Workers request (and its Hyperdrive bindings)
 * through the symbol OpenNext's worker sets per request. This pins that
 * contract to the installed @opennextjs/cloudflare: if a release renames the
 * symbol, this fails instead of every page silently losing its database.
 */
test('the database client sees exactly the request context getCloudflareContext() returns', () => {
  const symbol = Symbol.for('__cloudflare-context__');
  const store = { env: { HYPERDRIVE_RUNTIME: { connectionString: 'postgresql://u:p@x.hyperdrive.local:5432/db?sslmode=disable' } }, ctx: { waitUntil() {} }, cf: undefined };
  Object.defineProperty(globalThis, symbol, { configurable: true, get: () => store });
  try {
    assert.equal(getCloudflareContext(), store as unknown);
    assert.equal(currentWorkersRequest(), store);
  } finally {
    delete (globalThis as Record<symbol, unknown>)[symbol];
  }
  assert.equal(currentWorkersRequest(), undefined);
});
