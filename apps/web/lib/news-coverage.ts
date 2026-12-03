/**
 * Whether a news refresh lost real coverage. One source failing (a feed that blocks
 * servers, a provider's bad hour) is reported per source in sourceHealth, but is not a
 * degraded run while at least half the sources answer. A source that answers with an
 * empty feed is healthy (nothing new), not a failure.
 */
export function newsCoverageDegraded(sourceHealth: ReadonlyArray<{ ok: boolean }>): boolean {
  if (sourceHealth.length === 0) return true;
  const healthy = sourceHealth.filter((source) => source.ok).length;
  return healthy < Math.ceil(sourceHealth.length / 2);
}

/** Newest article older than this means the run proved nothing fresh (F1 outlets publish daily). */
export const NEWS_NEWEST_MAX_AGE_HOURS = 48;

/**
 * The newest article's time (epoch ms) among the items a run read, or null.
 * On Cloudflare the feed reads may be answered from Next's fetch cache (isolate
 * memory or the copy shipped with the build), so "every source answered" alone
 * does not prove the news is current (dec03-cron-data).
 */
export function newestItemAt(items: ReadonlyArray<{ pubDateMs?: number }>, now: number = Date.now()): number | null {
  let newest: number | null = null;
  for (const item of items) {
    const at = item.pubDateMs;
    // A date in the future (a feed's clock or time-zone error) proves nothing about freshness.
    if (typeof at === 'number' && Number.isFinite(at) && at <= now + 3_600_000 && (newest === null || at > newest)) newest = at;
  }
  return newest;
}

/** True when items were read but even the newest is older than NEWS_NEWEST_MAX_AGE_HOURS. */
export function newsIsStale(newest: number | null, itemCount: number, now: number = Date.now()): boolean {
  if (itemCount === 0) return false; // healthy empty feeds: judged by coverage, not age
  return newest === null || now - newest > NEWS_NEWEST_MAX_AGE_HOURS * 3_600_000;
}
