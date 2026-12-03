/**
 * Build-time fetch-cache shards (scripts/cf-fetch-shards.mjs), read safely on Cloudflare Workers.
 *
 * Workers forbid one request from awaiting I/O that another request started: once the first
 * request ends, the second waits forever ("This promise was created by a request that has since
 * ended", seen hundreds of times in `wrangler tail`, 2026-12-03). So:
 * - only settled shard contents are shared across requests (plain values, no I/O),
 * - an in-flight read is shared only inside the request that started it (keyed by that request's
 *   execution context), which also keeps one subrequest per shard per request,
 * - a failed read is never remembered, so one bad moment cannot hide the build copy for the
 *   isolate's whole lifetime.
 */
export type Shard = Record<string, unknown>;

export function createShardReader(fetchShard: (name: string) => Promise<Shard | null>) {
  const settled = new Map<string, Shard>();
  const inFlight = new WeakMap<object, Map<string, Promise<Shard>>>();

  return function read(requestScope: object, key: string): Promise<Shard> {
    const name = key[0]?.toLowerCase() ?? '_';
    const done = settled.get(name);
    if (done) return Promise.resolve(done);
    let mine = inFlight.get(requestScope);
    if (!mine) inFlight.set(requestScope, (mine = new Map()));
    const pending = mine.get(name);
    if (pending) return pending;
    const started = fetchShard(name)
      .catch(() => null)
      .then((shard) => {
        mine!.delete(name);
        if (shard) settled.set(name, shard);
        return shard ?? {};
      });
    mine.set(name, started);
    return started;
  };
}
