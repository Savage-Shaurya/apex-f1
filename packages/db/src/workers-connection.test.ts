import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { sql } from 'drizzle-orm';
import { closeDb, getDb, getWorkerDb } from './client';
import { hyperdriveUrlMarker, withHyperdriveDatabaseUrls } from './hyperdrive';

/**
 * Cloudflare Workers behaviour of the database client, simulated in Node:
 * OpenNext keeps one { env, ctx, cf } object per request behind
 * globalThis[Symbol.for('__cloudflare-context__')] (an AsyncLocalStorage
 * store); here a plain getter plays that role. No test opens a socket.
 */
const CONTEXT = Symbol.for('__cloudflare-context__');
const RUNTIME_HD = 'postgresql://hd-runtime:hd-secret@0123456789abcdef0123456789abcdef.hyperdrive.local:5432/postgres?sslmode=disable';
const WORKER_HD = 'postgresql://hd-worker:hd-secret@fedcba9876543210fedcba9876543210.hyperdrive.local:5432/postgres?sslmode=disable';
const bindings = { HYPERDRIVE_RUNTIME: { connectionString: RUNTIME_HD }, HYPERDRIVE_WORKER: { connectionString: WORKER_HD } };
const names = ['DATABASE_URL', 'DATABASE_WORKER_URL', 'DATABASE_SSL_CA_PATH', 'NODE_ENV', 'VERCEL', 'VERCEL_ENV'] as const;
const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
let current: { env: Record<string, unknown>; ctx: { waitUntil(promise: Promise<unknown>): void } } | undefined;

function inRequest<T>(env: Record<string, unknown>, run: () => T): T {
  current = { env, ctx: { waitUntil() {} } };
  try { return run(); } finally { current = undefined; }
}

before(() => {
  Object.defineProperty(globalThis, CONTEXT, { configurable: true, get: () => current });
});
afterEach(async () => {
  current = undefined;
  await closeDb();
  for (const name of names) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
});
after(() => { delete (globalThis as Record<symbol, unknown>)[CONTEXT]; });

function workersProcessEnv(env: Record<string, unknown>) {
  // What OpenNext copies into process.env from the env cf-worker.ts hands it.
  for (const name of names) delete process.env[name];
  process.env.NODE_ENV = 'production';
  for (const [key, value] of Object.entries(withHyperdriveDatabaseUrls(env))) if (typeof value === 'string') process.env[key] = value;
}

test('on Workers every request gets its own database client (a socket never crosses requests) and reuses it within the request', () => {
  workersProcessEnv(bindings);
  const first = inRequest(bindings, () => { const a = getDb(); assert.equal(getDb(), a, 'one client per role per request'); return a; });
  const second = inRequest(bindings, () => getDb());
  assert.notEqual(second, first);
  assert.notEqual(second.$client, first.$client);
});

test('a Hyperdrive client leaves TLS to Hyperdrive, opens one socket and sends named statements (also inside transactions)', async () => {
  workersProcessEnv(bindings);
  const db = inRequest(bindings, () => getDb());
  const options = db.$client.options as unknown as { ssl: unknown; max: number; prepare: boolean; fetch_types: boolean; host: string[] };
  assert.equal(options.ssl, false, 'the Worker-to-Hyperdrive hop is inside the runtime; Hyperdrive itself verifies Supabase (verify-full + CA)');
  assert.equal(options.max, 1);
  assert.deepEqual(options.host, ['0123456789abcdef0123456789abcdef.hyperdrive.local'], 'the connection comes from the request binding, never from process.env');
  const seen: { query: string; prepare: unknown }[] = [];
  const recorder = (query: string, _parameters?: unknown[], queryOptions?: { prepare?: unknown }) => {
    seen.push({ query, prepare: queryOptions?.prepare });
    return Object.assign(Promise.resolve([]), { values: () => Promise.resolve([]) });
  };
  Reflect.set(db.$client, 'unsafe', recorder);
  Reflect.set(db.$client, 'begin', async (callback: (tx: unknown) => Promise<unknown>) => callback(Object.assign(() => undefined, { unsafe: recorder, options: db.$client.options })));
  await db.execute(sql`select ${1}::int as one`);
  await db.transaction(async (tx) => { await tx.execute(sql`select ${2}::int as two`); });
  assert.equal(seen.length, 2);
  assert.ok(seen.every((entry) => entry.prepare === true), `Hyperdrive must get named statements (Cloudflare: prepare:false can hang); saw ${JSON.stringify(seen)}`);
});

test('on Workers a direct DATABASE_URL without the Hyperdrive binding fails fast with a configuration error instead of hanging', () => {
  workersProcessEnv({});
  process.env.DATABASE_URL = 'postgresql://apex_runtime.ref:secret@aws-0-ap-northeast-2.pooler.supabase.com:6543/postgres?sslmode=verify-full';
  assert.throws(() => inRequest({ DATABASE_URL: process.env.DATABASE_URL }, () => getDb()), /HYPERDRIVE_RUNTIME/);
});

test('on Workers the jobs role uses HYPERDRIVE_WORKER and never falls back to the runtime role', () => {
  const runtimeOnly = { HYPERDRIVE_RUNTIME: bindings.HYPERDRIVE_RUNTIME };
  workersProcessEnv(runtimeOnly);
  assert.throws(() => inRequest(runtimeOnly, () => getWorkerDb()), /HYPERDRIVE_WORKER/);
  workersProcessEnv(bindings);
  inRequest(bindings, () => {
    const worker = getWorkerDb();
    const options = worker.$client.options as unknown as { host: string[] };
    assert.deepEqual(options.host, ['fedcba9876543210fedcba9876543210.hyperdrive.local']);
    assert.notEqual(worker, getDb());
  });
});

test('outside any request on Workers the database is refused (no isolate-wide socket)', () => {
  workersProcessEnv(bindings);
  const userAgent = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'Cloudflare-Workers' } });
  try {
    assert.throws(() => getDb(), /inside a request/);
  } finally {
    if (userAgent) Object.defineProperty(globalThis, 'navigator', userAgent); else delete (globalThis as Record<string, unknown>).navigator;
  }
});

test('a Hyperdrive marker outside Workers is a configuration error, never a connection attempt', () => {
  for (const name of names) delete process.env[name];
  process.env.DATABASE_URL = hyperdriveUrlMarker('runtime');
  assert.throws(() => getDb(), /only on Cloudflare Workers/);
});

test('cf-worker marks a database configured only for the roles whose Hyperdrive binding exists, without mutating the env', () => {
  const env = { CRON_SECRET: 'x', DATABASE_URL: 'postgresql://direct@db.invalid/x', HYPERDRIVE_RUNTIME: bindings.HYPERDRIVE_RUNTIME };
  const bridged = withHyperdriveDatabaseUrls(env);
  assert.equal(bridged.DATABASE_URL, hyperdriveUrlMarker('runtime'), 'the binding wins over a direct URL secret');
  assert.equal('DATABASE_WORKER_URL' in bridged, false);
  assert.equal(bridged.HYPERDRIVE_RUNTIME, env.HYPERDRIVE_RUNTIME);
  assert.equal(env.DATABASE_URL, 'postgresql://direct@db.invalid/x', 'input untouched');
  const none = { CRON_SECRET: 'x' };
  assert.equal(withHyperdriveDatabaseUrls(none), none, 'no binding: nothing claims a database');
  assert.equal((withHyperdriveDatabaseUrls({ HYPERDRIVE_RUNTIME: { connectionString: 'not a url' } }) as Record<string, unknown>).DATABASE_URL, undefined, 'a binding without a Postgres connection string is not a database');
});
