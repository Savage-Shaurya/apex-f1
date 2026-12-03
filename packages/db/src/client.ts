import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { SUPABASE_ROOT_CA } from './supabase-ca';
import { DATABASE_URL_VARIABLES, HYPERDRIVE_BINDINGS, hyperdriveConnectionString, isHyperdriveUrlMarker, type DatabaseRole } from './hyperdrive';
import * as schema from './schema';

type Database = ReturnType<typeof drizzle<typeof schema>>;
type Sql = ReturnType<typeof postgres>;

/** Node (CLI workers, tests, `next dev`): one bounded client per role for the process. */
let _db: Database | null = null;
let _client: Sql | null = null;
let _workerDb: Database | null = null;
let _workerClient: Sql | null = null;

/** A database is configured wrongly for this runtime (never a transient outage). */
export class DatabaseConfigurationError extends Error {
  override name = 'DatabaseConfigurationError';
}

/** TLS is verified per connection; custom CAs never modify system trust. */
export function databaseConnectionOptions(url: string) {
  let hostname: string;
  try { hostname = new URL(url).hostname; } catch { throw new Error('Invalid database connection URL.'); }
  const caPath = process.env.DATABASE_SSL_CA_PATH;
  if (caPath && !isAbsolute(caPath)) throw new Error('DATABASE_SSL_CA_PATH must be an absolute path.');
  const ca = caPath ? readFileSync(caPath, 'utf8') : /(?:^|\.)supabase\.(?:com|co)$/.test(hostname) ? SUPABASE_ROOT_CA : undefined;
  return { max: 1, prepare: false, connect_timeout: 10, idle_timeout: 20, max_lifetime: 1800,
    connection: { statement_timeout: 15_000, lock_timeout: 5_000, idle_in_transaction_session_timeout: 15_000 },
    ssl: { rejectUnauthorized: true, ...(ca ? { ca } : {}) } };
}

/**
 * Driver options for a Hyperdrive binding (hyperdrive.ts explains the choice).
 * - ssl false: the Worker-to-Hyperdrive hop stays inside the Workers runtime (the
 *   binding's own string says sslmode=disable); Hyperdrive connects to Supabase
 *   with sslmode=verify-full and the uploaded Supabase Root 2021 CA.
 * - max 1: one socket per role per request (a Worker may hold 6 open connections
 *   and every socket can count toward the Free plan's 50 subrequests).
 * - prepare true + named statements (withNamedStatements): Cloudflare documents
 *   that postgres.js with prepare:false "can cause queries to hang or fail
 *   intermittently" on Hyperdrive's transaction pooling.
 * - fetch_types false: saves a round trip per connection; Apex has no array columns.
 * - no startup `connection` parameters: Hyperdrive pools in transaction mode and
 *   does not keep per-session state; bounded-transaction.ts sets the limits
 *   transaction-locally and Hyperdrive caps any statement at 60 s.
 */
export function hyperdriveConnectionOptions() {
  // No idle timeout: the socket lives exactly as long as its request (the runtime closes it then), so a
  // long cron run never reconnects (each new socket would cost another subrequest).
  return { max: 1, prepare: true, fetch_types: false, connect_timeout: 10, ssl: false as const };
}

/**
 * postgres.js `unsafe()` (which Drizzle uses for every query) defaults to
 * prepare:false whatever the client option says, so the option alone would not
 * reach Hyperdrive. This view of the client forces named statements on every
 * `unsafe()` call, including inside `begin()` and `savepoint()` scopes.
 */
export function withNamedStatements<T extends Sql>(client: T): T {
  return new Proxy(client, {
    get(target, property, receiver) {
      if (property === 'unsafe') {
        return (query: string, parameters?: unknown[], options?: Record<string, unknown>) =>
          (target.unsafe as (q: string, p?: unknown[], o?: Record<string, unknown>) => unknown)(query, parameters ?? [], { ...options, prepare: true });
      }
      if (property === 'begin' || property === 'savepoint') {
        const original = Reflect.get(target, property, receiver) as (...args: unknown[]) => unknown;
        return (...args: unknown[]) => {
          const last = args.length - 1;
          const callback = args[last];
          if (typeof callback === 'function') args[last] = (scoped: Sql) => (callback as (s: Sql) => unknown)(withNamedStatements(scoped));
          return original.apply(target, args);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

/** The per-request object OpenNext keeps behind this symbol ({ env, ctx, cf }; @opennextjs/cloudflare getCloudflareContext()). */
const CLOUDFLARE_CONTEXT = Symbol.for('__cloudflare-context__');
export interface WorkersRequestContext { env: Record<string, unknown>; ctx?: unknown }

/** The current Cloudflare Workers request, or undefined outside Workers (or outside a request). */
export function currentWorkersRequest(): WorkersRequestContext | undefined {
  let store: unknown;
  try { store = (globalThis as Record<symbol, unknown>)[CLOUDFLARE_CONTEXT]; } catch { return undefined; }
  if (!store || typeof store !== 'object') return undefined;
  const env = (store as { env?: unknown }).env;
  return env && typeof env === 'object' ? (store as WorkersRequestContext) : undefined;
}

function onCloudflareWorkers(): boolean {
  return typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
}

export type ConnectionPlan =
  | { via: 'hyperdrive'; role: DatabaseRole; binding: string; connectionString: string }
  | { via: 'direct'; role: DatabaseRole; url: string }
  | { via: 'none'; role: DatabaseRole };

/**
 * Where a role's connection comes from. Workers: only the role's Hyperdrive
 * binding of the current request (a direct URL can neither verify the Supabase
 * CA nor finish its TLS upgrade there, so it fails fast instead of hanging).
 * Elsewhere: the role's connection-string variable, with verified TLS.
 */
export function planDatabaseConnection(
  role: DatabaseRole,
  input: { env?: Readonly<Record<string, string | undefined>>; request?: WorkersRequestContext; workers?: boolean } = {},
): ConnectionPlan {
  const env = input.env ?? process.env;
  const request = 'request' in input ? input.request : currentWorkersRequest();
  const workers = input.workers ?? (Boolean(request) || onCloudflareWorkers());
  const variable = DATABASE_URL_VARIABLES[role];
  const binding = HYPERDRIVE_BINDINGS[role];
  const url = env[variable];
  if (workers) {
    if (!request) throw new DatabaseConfigurationError('On Cloudflare Workers the database can only be opened inside a request: sockets cannot be shared across requests.');
    const connectionString = hyperdriveConnectionString(request.env[binding]);
    if (connectionString) return { via: 'hyperdrive', role, binding, connectionString };
    if (url && !isHyperdriveUrlMarker(url)) {
      throw new DatabaseConfigurationError(`${variable} is set but the ${binding} Hyperdrive binding is missing. On Cloudflare Workers a direct Postgres connection cannot verify the Supabase CA; configure Hyperdrive (CLOUDFLARE.md).`);
    }
    return { via: 'none', role };
  }
  if (isHyperdriveUrlMarker(url)) throw new DatabaseConfigurationError(`${variable} names a Hyperdrive binding, which exists only on Cloudflare Workers.`);
  return url ? { via: 'direct', role, url } : { via: 'none', role };
}

/** Workers: one client per role per request, keyed by OpenNext's per-request context object. */
const requestDatabases = new WeakMap<object, Partial<Record<DatabaseRole, Database>>>();

function openRequestDatabase(request: WorkersRequestContext, role: DatabaseRole, connectionString: string): Database {
  let open = requestDatabases.get(request);
  if (!open) { open = {}; requestDatabases.set(request, open); }
  const existing = open[role];
  if (existing) return existing;
  const db = drizzle(withNamedStatements(postgres(connectionString, hyperdriveConnectionOptions())), { schema });
  open[role] = db;
  return db;
}

function deployed(): boolean {
  return process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL || process.env.VERCEL_ENV);
}

export function getDb(): Database {
  const plan = planDatabaseConnection('runtime');
  if (plan.via === 'hyperdrive') return openRequestDatabase(currentWorkersRequest()!, 'runtime', plan.connectionString);
  if (plan.via === 'none') {
    if (currentWorkersRequest()) throw new DatabaseConfigurationError(`${HYPERDRIVE_BINDINGS.runtime} Hyperdrive binding is not configured on this Worker (CLOUDFLARE.md).`);
    throw new Error('DATABASE_URL not set. Set it from your Supabase project connection string.');
  }
  if (_db) return _db;
  _client = postgres(plan.url, databaseConnectionOptions(plan.url));
  _db = drizzle(_client, { schema });
  return _db;
}

/** Privileged jobs choose their separately provisioned non-owner connection. */
export function getWorkerDb(): Database {
  const plan = planDatabaseConnection('worker');
  if (plan.via === 'hyperdrive') return openRequestDatabase(currentWorkersRequest()!, 'worker', plan.connectionString);
  if (plan.via === 'none') {
    // Never fall back to the web runtime role on a deployment (Workers always counts as one).
    if (currentWorkersRequest()) throw new DatabaseConfigurationError(`${HYPERDRIVE_BINDINGS.worker} Hyperdrive binding is required for deployed persistence jobs (CLOUDFLARE.md).`);
    if (deployed()) throw new Error('DATABASE_WORKER_URL is required for deployed persistence jobs.');
    return getDb();
  }
  if (_workerDb) return _workerDb;
  _workerClient = postgres(plan.url, databaseConnectionOptions(plan.url));
  _workerDb = drizzle(_workerClient, { schema });
  return _workerDb;
}

/**
 * CLI workers close their pool; request handlers keep the bounded singleton.
 * On Workers this closes the current request's clients (the runtime also
 * closes a request's sockets when the request ends).
 */
export async function closeDb(): Promise<void> {
  const client = _client;
  const workerClient = _workerClient;
  _client = null;
  _db = null;
  _workerClient = null;
  _workerDb = null;
  const request = currentWorkersRequest();
  const open = request ? requestDatabases.get(request) : undefined;
  if (request) requestDatabases.delete(request);
  if (client) await client.end({ timeout: 5 });
  if (workerClient) await workerClient.end({ timeout: 5 });
  for (const db of Object.values(open ?? {})) await db.$client.end({ timeout: 5 });
}

export type Db = ReturnType<typeof getDb>;
export { schema };
export { HYPERDRIVE_BINDINGS, DATABASE_URL_VARIABLES, hyperdriveUrlMarker, isHyperdriveUrlMarker, withHyperdriveDatabaseUrls, type DatabaseRole } from './hyperdrive';
