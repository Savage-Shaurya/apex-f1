import { resolveProviderBase } from '../../../packages/api-client/src/provider-base';
import { guardedRedisFetch, redisBreakerOpen, redisBreakerState, type RedisFailureKind } from '../../../packages/api-client/src/redis-guard';
import { scopedRedisKey } from '../../../packages/api-client/src/redis-scope';

/**
 * Health checks behind /api/health. Each probe is bounded (2.5 s), runs in
 * parallel, and reports only a status word and a latency: no hostnames,
 * connection strings, tokens or upstream error text ever leave this module.
 *
 * - the database is required: down makes the service "down" (503); on a
 *   production deployment (Vercel VERCEL_ENV=production, Cloudflare APEX_ENV=production)
 *   a missing database counts as down. On Cloudflare "configured" means the
 *   Hyperdrive binding exists (cf-worker.ts sets DATABASE_URL to its marker).
 * - Redis is optional (2026-10-31): down (including a spent Upstash quota,
 *   which this process's breaker remembers) makes it "degraded" (200), and
 *   "not-configured" is reported honestly without degrading anything, because
 *   every Redis consumer falls back to process-local behaviour.
 * - providers (Jolpica, OpenF1, Open-Meteo) are best effort: one down makes it
 *   "degraded" (200), because pages fall back to their last good cache.
 */
export type CheckStatus = 'ok' | 'down' | 'not-configured';
export interface CheckResult { status: CheckStatus; latencyMs?: number }
export type ProviderName = 'jolpica' | 'openf1' | 'openmeteo';
export interface HealthBody {
  status: 'ok' | 'degraded' | 'down';
  checkedAt: string;
  version: string | null;
  region: string | null;
  checks: { database: CheckResult; redis: CheckResult; providers: Record<ProviderName, CheckResult> };
}
export interface HealthDeps {
  env: Readonly<Record<string, string | undefined>>;
  database: () => Promise<void>;
  redis: () => Promise<void>;
  provider: (name: ProviderName) => Promise<void>;
  timeoutMs?: number;
}

const PROVIDERS: ProviderName[] = ['jolpica', 'openf1', 'openmeteo'];

async function probe(run: () => Promise<void>, timeoutMs: number): Promise<CheckResult> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      run(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); }),
    ]);
    return { status: 'ok', latencyMs: Date.now() - started };
  } catch {
    return { status: 'down', latencyMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

export async function runHealthChecks(deps: HealthDeps): Promise<{ httpStatus: number; body: HealthBody }> {
  const timeoutMs = deps.timeoutMs ?? 2_500;
  const env = deps.env;
  // Vercel marks production with VERCEL_ENV; the Cloudflare Worker with APEX_ENV (wrangler.jsonc vars,
  // the same flag packages/api-client/src/redis-scope.ts uses for the production Redis scope).
  const production = env.VERCEL_ENV === 'production' || env.APEX_ENV === 'production';
  const dbConfigured = Boolean(env.DATABASE_URL);
  const redisConfigured = Boolean(env.UPSTASH_REDIS_REST_URL && env.UPSTASH_REDIS_REST_TOKEN);
  const [database, redis, ...providerResults] = await Promise.all([
    dbConfigured ? probe(deps.database, timeoutMs) : Promise.resolve<CheckResult>({ status: 'not-configured' }),
    redisConfigured ? probe(deps.redis, timeoutMs) : Promise.resolve<CheckResult>({ status: 'not-configured' }),
    ...PROVIDERS.map((name) => probe(() => deps.provider(name), timeoutMs)),
  ]);
  const providers = Object.fromEntries(PROVIDERS.map((name, i) => [name, providerResults[i]!])) as Record<ProviderName, CheckResult>;
  const requiredDown = database!.status === 'down' || (production && database!.status === 'not-configured');
  const anyDegraded = Object.values(providers).some((check) => check.status !== 'ok') || database!.status !== 'ok' || redis!.status === 'down';
  const status: HealthBody['status'] = requiredDown ? 'down' : anyDegraded ? 'degraded' : 'ok';
  const sha = env.VERCEL_GIT_COMMIT_SHA;
  return {
    httpStatus: status === 'down' ? 503 : 200,
    body: {
      status,
      checkedAt: new Date().toISOString(),
      version: sha && /^[0-9a-f]{7,40}$/i.test(sha) ? sha.slice(0, 7) : null,
      region: env.VERCEL_REGION && /^[a-z0-9]{2,8}$/.test(env.VERCEL_REGION) ? env.VERCEL_REGION : null,
      checks: { database: database!, redis: redis!, providers },
    },
  };
}

/**
 * Upstash probe: one cheap DATA command (EXISTS on a fixed, environment-scoped
 * key). PING still answers 200 on a spent quota (review R-05); a data command
 * gets the quota-exceeded 400, so a spent quota reads as down.
 */
export async function pingRedis(env: Readonly<Record<string, string | undefined>> = process.env, signal?: AbortSignal): Promise<void> {
  const url = new URL(env.UPSTASH_REDIS_REST_URL ?? '');
  if (url.protocol !== 'https:') throw new Error('invalid');
  const response = await guardedRedisFetch('health')(url.origin, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.UPSTASH_REDIS_REST_TOKEN ?? ''}`, 'content-type': 'application/json' },
    body: JSON.stringify(['EXISTS', scopedRedisKey('apex:health:v1:probe', env)]),
    cache: 'no-store',
    redirect: 'error',
    signal,
  });
  const body = (await response.json().catch(() => null)) as { result?: unknown } | null;
  if (!response.ok || (body?.result !== 0 && body?.result !== 1)) throw new Error('unhealthy');
}

/** The smallest real request each provider answers; the local dev cache is honoured exactly as the clients do. */
export function providerProbeUrl(name: ProviderName, env: Readonly<Record<string, string | undefined>> = process.env): string {
  if (name === 'jolpica') return `${resolveProviderBase('JOLPICA_BASE_URL', 'https://api.jolpi.ca/ergast/f1', env, () => undefined).base}/seasons.json?limit=1`;
  if (name === 'openf1') return `${resolveProviderBase('OPENF1_BASE_URL', 'https://api.openf1.org/v1', env, () => undefined).base}/meetings?meeting_key=latest`;
  return 'https://api.open-meteo.com/v1/forecast?latitude=0&longitude=0&current=temperature_2m';
}

// One Redis data command per instance per 5 minutes at most (uptime monitors check every
// minute); an open breaker reports down without a call.
const REDIS_PROBE_TTL_MS = 5 * 60_000;
// Only SETTLED outcomes are shared: on Cloudflare Workers a request that awaits a probe another
// request started hangs once that request ends ("promise ... created by a request that has since
// ended", wrangler tail 2026-12-03). An unsettled probe stays private to the request that made it.
type SettledProbe = { at: number; ok: boolean };
const replay = (hit: SettledProbe) => (hit.ok ? Promise.resolve() : Promise.reject(new Error('unhealthy')));
let redisProbe: SettledProbe | null = null;
export function cachedRedisProbe(env: Readonly<Record<string, string | undefined>> = process.env, now = Date.now()): Promise<void> {
  if (redisBreakerOpen()) return Promise.reject(new Error('unhealthy'));
  if (redisProbe && now - redisProbe.at < REDIS_PROBE_TTL_MS) return replay(redisProbe);
  const result = pingRedis(env, AbortSignal.timeout(2_500));
  result.then(() => { redisProbe = { at: now, ok: true }; }, () => { redisProbe = { at: now, ok: false }; });
  return result;
}
/** Test isolation: forget the cached Redis probe. */
export function forgetRedisProbe(): void { redisProbe = null; }
/** Test isolation: forget the settled provider probes. */
export function forgetProviderProbes(): void { providerCache.clear(); }

// Provider probes are shared per instance for 60 s so a burst of health checks
// never turns into a burst of upstream requests.
const PROVIDER_TTL_MS = 60_000;
const providerCache = new Map<ProviderName, SettledProbe>();

export function cachedProviderProbe(name: ProviderName, env: Readonly<Record<string, string | undefined>> = process.env): Promise<void> {
  const hit = providerCache.get(name);
  if (hit && Date.now() - hit.at < PROVIDER_TTL_MS) return replay(hit);
  const at = Date.now();
  const result = (async () => {
    const response = await fetch(providerProbeUrl(name, env), {
      headers: { accept: 'application/json', 'user-agent': 'apex-f1-health/1.0' },
      cache: 'no-store',
      redirect: 'follow',
      signal: AbortSignal.timeout(2_500),
    });
    await response.body?.cancel().catch(() => undefined);
    // 429 means the provider refuses THIS site (on Workers every Worker shares one client IP at
    // Jolpica, 2026-12-03): pages cannot read it, so it is not "ok" for us.
    if (!response.ok) throw new Error(response.status === 429 ? 'rate-limited' : 'unhealthy');
  })();
  result.then(() => { providerCache.set(name, { at, ok: true }); }, () => { providerCache.set(name, { at, ok: false }); });
  return result;
}

/**
 * What this instance knows about the shared store right now (review R-08):
 * 'shared' (configured, no recent failure), 'unavailable' (configured, but the
 * breaker is open: quota, auth, outage or an invalid reply), 'not-configured'.
 */
export function redisAvailability(env: Readonly<Record<string, string | undefined>> = process.env): { state: 'shared' | 'unavailable' | 'not-configured'; kind: RedisFailureKind | null } {
  if (!env.UPSTASH_REDIS_REST_URL || !env.UPSTASH_REDIS_REST_TOKEN) return { state: 'not-configured', kind: null };
  const breaker = redisBreakerState();
  return breaker.open ? { state: 'unavailable', kind: breaker.kind } : { state: 'shared', kind: null };
}
