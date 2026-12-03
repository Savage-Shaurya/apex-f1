/**
 * One calendar hand-over refresh per race per page session.
 *
 * The header asks the server for fresh shell data once a race's focus window
 * has closed. When the server's calendar is itself stale (a provider outage,
 * a cached page from before the race), the refreshed page carries the same
 * past start time. Pages whose layout remounts on `router.refresh()` (the
 * 404 boundary) then refreshed again on every mount: 46 reloads and 579 link
 * prefetches in 25 s on the live site (live-qa, 2026-12-03). The gate lives
 * at module level, so it survives remounts: each start time gets one try.
 */
export function createHandOverGate() {
  const claimed = new Set<string>();
  return {
    /** True exactly once per start time, and only once its hand-over moment has passed. */
    claim(startIso: string, now: number, handOverAt: number): boolean {
      if (now < handOverAt || claimed.has(startIso)) return false;
      claimed.add(startIso);
      return true;
    },
  };
}

export const calendarHandOverGate = createHandOverGate();
