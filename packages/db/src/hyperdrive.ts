/**
 * Database access on Cloudflare Workers (apex.snappycrew.com, since 11 Nov 2026).
 *
 * Why Hyperdrive and not a direct socket (measured 2026-12-03 under workerd with
 * `wrangler dev --local` against the production pooler, SELECT 1 only):
 *   - postgres.js's Cloudflare build calls `startTls({ servername })` only; the
 *     `ca` option is dropped, so the Supabase Root 2021 CA (not in any public
 *     trust store) cannot be trusted: "TLS handshake failed: invalid peer
 *     certificate".
 *   - the Node build that Next bundles into the Worker (node:net/node:tls shims)
 *     never completes the Postgres STARTTLS upgrade: CONNECT_TIMEOUT after 15 s.
 *   - a Hyperdrive binding (local mode: sslmode=verify-full + sslrootcert=the
 *     Supabase CA) answered SELECT 1 in about 1.3 s; the same binding without
 *     the CA was refused, so the verification is real.
 * In production Hyperdrive verifies the origin with `--sslmode verify-full` and
 * the uploaded Supabase CA (`wrangler cert upload certificate-authority`); the
 * Worker reaches Hyperdrive through its binding, whose connection string is
 * `postgresql://…@<id>.hyperdrive.local:5432/…?sslmode=disable` by design (the
 * hop never leaves the Workers runtime). TLS to the database is never disabled.
 *
 * One Hyperdrive config per database role (CLOUDFLARE.md):
 *   HYPERDRIVE_RUNTIME = apex_runtime (web reads/writes), HYPERDRIVE_WORKER = apex_worker (cron jobs).
 *
 * This module has no runtime dependencies so `cf-worker.ts` can import it.
 */
export type DatabaseRole = 'runtime' | 'worker';

/** Hyperdrive binding names (wrangler.jsonc `hyperdrive`). */
export const HYPERDRIVE_BINDINGS = { runtime: 'HYPERDRIVE_RUNTIME', worker: 'HYPERDRIVE_WORKER' } as const satisfies Record<DatabaseRole, string>;

/** The connection-string variables each role reads everywhere else (Node, CLI workers, tests). */
export const DATABASE_URL_VARIABLES = { runtime: 'DATABASE_URL', worker: 'DATABASE_WORKER_URL' } as const satisfies Record<DatabaseRole, string>;

/**
 * Value cf-worker.ts gives DATABASE_URL / DATABASE_WORKER_URL when the role's
 * Hyperdrive binding exists, so every `process.env.DATABASE_URL` "is the
 * database configured?" check in the app stays truthful on Workers. It is a
 * marker, not a URL anyone can connect to: the connection itself always comes
 * from the binding of the current request (client.ts).
 */
export const HYPERDRIVE_URL_MARKER_PREFIX = 'cloudflare-hyperdrive-binding:';

export function hyperdriveUrlMarker(role: DatabaseRole): string {
  return `${HYPERDRIVE_URL_MARKER_PREFIX}${HYPERDRIVE_BINDINGS[role]}`;
}

export function isHyperdriveUrlMarker(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(HYPERDRIVE_URL_MARKER_PREFIX);
}

/** The binding's connection string, or null when the value is not a usable Hyperdrive binding. */
export function hyperdriveConnectionString(binding: unknown): string | null {
  if (!binding || typeof binding !== 'object') return null;
  const value = (binding as { connectionString?: unknown }).connectionString;
  return typeof value === 'string' && /^postgres(?:ql)?:\/\//.test(value) ? value : null;
}

/**
 * cf-worker.ts: the env handed to OpenNext, with DATABASE_URL / DATABASE_WORKER_URL
 * set to the marker for each role whose Hyperdrive binding exists. A binding
 * always wins over a direct URL secret (a direct connection cannot work on
 * Workers, see above). Without bindings the env is returned unchanged, so a
 * missing database stays "not configured". The input is never mutated.
 */
export function withHyperdriveDatabaseUrls<E extends Record<string, unknown>>(env: E): E {
  const additions: Record<string, string> = {};
  for (const role of ['runtime', 'worker'] as const) {
    if (hyperdriveConnectionString(env[HYPERDRIVE_BINDINGS[role]])) additions[DATABASE_URL_VARIABLES[role]] = hyperdriveUrlMarker(role);
  }
  return Object.keys(additions).length ? { ...env, ...additions } : env;
}
