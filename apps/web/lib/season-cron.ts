import { nextCache } from './next-cache';
import { invalidateLocalJolpicaSeason, jolpica, JolpicaRelay, mapRace, isProviderUnavailable, type FetchOpts, type UiRace } from '@apex/api-client/jolpica';
import { synchronizeActiveSeasons } from '../../workers/src/lib/season-sync-plan';
import { currentSeasonOperations } from '../../workers/src/lib/current-season-sync';
import { JobBudgetError, type JobContext } from '../../workers/src/lib/job-control';
import { PARTIAL_ON_BUDGET_HEADER, type LeasedCronOptions } from './leased-cron';
import { buildReport, logReport } from './cron-auth';
import { providerUnavailableResponse } from './cron-outcome';
import { CronRelayRequestError, readCronRelay, relayReportFields, relayRequestRejected } from './cron-relay';
import { currentSubrequestMeter, type SubrequestMeter } from './subrequest-budget';

/** Next cache hooks and persistence, injectable so the outage matrix runs without Next or a database. */
export interface SeasonCronDependencies {
  operations: typeof currentSeasonOperations;
  invalidateSeason: typeof invalidateLocalJolpicaSeason;
  revalidateTag(tag: string): void;
  revalidatePath(path: string): void;
}
const defaults: SeasonCronDependencies = {
  operations: currentSeasonOperations,
  invalidateSeason: invalidateLocalJolpicaSeason,
  revalidateTag: (tag) => nextCache.revalidateTag(tag, { expire: 0 }),
  revalidatePath: (path) => nextCache.revalidatePath(path),
};

/**
 * The season operations with every Jolpica read able to use documents the job
 * runner relayed (packages/api-client/src/jolpica/relay.ts). Persistence is unchanged.
 */
export function relayedSeasonOperations(relay: JolpicaRelay, base: typeof currentSeasonOperations = currentSeasonOperations): typeof currentSeasonOperations {
  const withRelay = (opts?: FetchOpts): FetchOpts => ({ ...opts, relay });
  return {
    ...base,
    schedule: (season, opts) => base.schedule(season, withRelay(opts)),
    drivers: (season, opts) => base.drivers(season, withRelay(opts)),
    teams: (season, opts) => base.teams(season, withRelay(opts)),
    results: (season, round, opts) => base.results(season, round, withRelay(opts)),
    qualifying: (season, round, opts) => base.qualifying(season, round, withRelay(opts)),
    sprint: (season, round, opts) => base.sprint(season, round, withRelay(opts)),
  };
}

/**
 * A job context that also ends at the subrequest budget (lib/subrequest-budget.ts):
 * before each Jolpica read, if the most expensive read measured so far no longer
 * fits, the context is aborted as "budget exhausted", so the season sync stops
 * between reads, keeps what it committed, and reports the rest as deferred
 * (the workflow runner continues it: --until-complete). Without a meter
 * (not on Workers) the job and operations are unchanged.
 */
export function subrequestBudgetedSync(job: JobContext, operations: typeof currentSeasonOperations, meter: SubrequestMeter | undefined = currentSubrequestMeter()): { job: JobContext; operations: typeof currentSeasonOperations; dispose(): void } {
  if (!meter) return { job, operations, dispose: () => {} };
  const controller = new AbortController();
  const forward = () => controller.abort(job.signal.reason);
  job.signal.addEventListener('abort', forward, { once: true });
  if (job.signal.aborted) forward();
  const child: JobContext = {
    ...job,
    signal: controller.signal,
    remainingMs: () => (controller.signal.aborted ? 0 : job.remainingMs()),
    assertActive() { controller.signal.throwIfAborted(); job.assertActive(); },
  };
  const guard = <A extends unknown[], R>(read: (...args: A) => Promise<R>) => (...args: A): Promise<R> => {
    const attempt = (async () => {
      // Admitted reads hold their worst case at once, so siblings started together cannot overspend.
      const outcome = await meter.runRead(() => read(...args));
      if (outcome.admitted) return outcome.value;
      if (!controller.signal.aborted) controller.abort(new JobBudgetError());
      throw controller.signal.reason;
    })();
    // The sync builds sibling reads eagerly; when the budget stops a later sibling before
    // Promise.all exists, this read's rejection must not surface as an unhandled rejection.
    attempt.catch(() => undefined);
    return attempt;
  };
  return {
    job: child,
    operations: {
      ...operations,
      schedule: guard(operations.schedule), drivers: guard(operations.drivers), teams: guard(operations.teams),
      results: guard(operations.results), qualifying: guard(operations.qualifying), sprint: guard(operations.sprint),
    },
    dispose: () => job.signal.removeEventListener('abort', forward),
  };
}

/**
 * /api/cron/jolpica-nightly. With a database (DATABASE_URL) the season is
 * synchronised into it under a durable lease (seasonCronTask). Without one
 * (the Cloudflare deployment until its database is connected) there is
 * nothing to persist: the job instead keeps the shared validated copies of
 * the season fresh (seasonCacheRefreshTask), which every page falls back to
 * while Jolpica refuses the Worker's own reads. Before 2026-12-03 the route
 * demanded a database lease unconditionally and answered every run with an
 * opaque 503 ("Job ownership ... unavailable. Cause: Error").
 */
export function seasonCronJob(request: Request, deps: SeasonCronDependencies = defaults): (job: JobContext) => Promise<Response> {
  return async (job) => {
    const start = Date.now();
    let relay: JolpicaRelay;
    try { relay = await readCronRelay(request); }
    catch (error) {
      if (error instanceof CronRelayRequestError) return relayRequestRejected(start, 'jolpica-nightly', error);
      throw error;
    }
    return job.unleased ? seasonCacheRefreshTask(job, relay) : seasonCronTask(job, deps, relay);
  };
}

/** Lease policy: a durable lease when a database is configured; without one the cache-only run needs none. */
export function seasonCronLeaseOptions(env: Readonly<Record<string, string | undefined>> = process.env): LeasedCronOptions {
  return { partialOnBudget: true, ...(env.DATABASE_URL ? {} : { lease: 'optional' as const }) };
}

/**
 * The season sync behind /api/cron/jolpica-nightly. Seasons come from the real
 * calendar: the active season, plus the previous one until 30 days after its
 * final race. Never the clock year. The 45 s budget (Vercel's 60 s limit)
 * bounds the work, not a fixed round count: each round is attempted only while
 * 15 s remain, missing rounds are filled first, and anything left is reported
 * as deferred for the catch-up runs (.github/workflows/refresh-season.yml).
 * A sync that failed only because Jolpica was unavailable answers the
 * provider-unavailable contract (503, lib/cron-outcome.ts), listing the URLs
 * the job runner can relay.
 */
export async function seasonCronTask(job: JobContext, deps: SeasonCronDependencies = defaults, relay: JolpicaRelay = new JolpicaRelay()): Promise<Response> {
  const start = Date.now();
  const budgeted = subrequestBudgetedSync(job, relayedSeasonOperations(relay, deps.operations));
  const result = await synchronizeActiveSeasons(budgeted.job, {
    maximumRounds: 24,
    operations: budgeted.operations,
    beforeSeason: async (year, plan) => {
      await deps.invalidateSeason(year, { current: year === plan.currentAlias, finished: plan.finished.includes(year) });
      deps.revalidateTag(`jolpica:season:${year}`);
    },
    afterSeason: (year, plan) => {
      for (const path of ['/', '/schedule', `/schedule/${year}`, `/results/${year}/drivers`, `/results/${year}/teams`, '/drivers', '/teams', '/predict']) deps.revalidatePath(path);
      if (plan.finished.includes(year)) for (const path of ['/drivers/champions', '/teams/champions']) deps.revalidatePath(path);
    },
  }).finally(() => budgeted.dispose());
  const results = { seasons: result.seasons, counts: result.counts, bySeason: result.bySeason, errors: result.errors, warnings: result.warnings };
  // Failed only because Jolpica was unavailable: committed work stays, the rest is retried.
  if (!result.ok && result.providerUnavailable)
    return providerUnavailableResponse(start, { route: 'jolpica-nightly', provider: 'jolpica', error: 'Season data could not be read while Jolpica F1 is unavailable; previous verified data was kept and the next run retries.', results, extra: relayReportFields(relay) });
  const report = {
    ...buildReport(start, { ok: result.ok, route: 'jolpica-nightly', results }),
    complete: result.complete,
    // Deferred work is resumable, not a failure: the next run continues it.
    continuation: result.ok && !result.complete,
    ...relayReportFields(relay),
  };
  logReport(report);
  const headers: Record<string, string> = { 'cache-control': 'no-store' };
  if (result.counts.budget_exhausted) headers[PARTIAL_ON_BUDGET_HEADER] = 'budget';
  return Response.json(report, { status: result.ok ? 200 : 500, headers });
}

/** How fresh a shared copy must be to count as refreshed (seconds; the pages' own windows are shorter or equal). */
export const SEASON_CACHE_FRESHNESS_S = 300;
/** A finished round's classification is re-read until this long after the race start (corrections, penalties). */
const LATEST_ROUND_SETTLE_MS = 3 * 3_600_000;

type ReadOutcome = 'fresh' | 'old-copy' | 'unavailable' | 'failed' | 'deferred';

/**
 * Database-free season job: refreshes the shared validated copies (this
 * process and the Upstash last-good store) of what the season pages read:
 * the calendar, both championships ('current' and the season number), and
 * the most recent finished round's race, qualifying and sprint results. A
 * read Jolpica refused is listed in `relay.urls`; the runner relays those
 * documents and calls again. The report says plainly that nothing is
 * persisted (`persistence: "not-configured"`).
 */
export async function seasonCacheRefreshTask(job: JobContext, relay: JolpicaRelay): Promise<Response> {
  const start = Date.now();
  const outcomes: Record<string, ReadOutcome> = {};
  const meter = currentSubrequestMeter();
  const read = async <T>(label: string, run: (opts: FetchOpts) => Promise<T>): Promise<T | undefined> => {
    let oldCopy = false;
    const opts: FetchOpts = {
      strict: true, revalidate: SEASON_CACHE_FRESHNESS_S, relay, signal: job.signal,
      timeoutMs: Math.max(1, Math.min(8_000, job.remainingMs() - 5_000)),
      // Told when an older validated copy answered instead of Jolpica (no older copy is accepted than usual).
      staleFallback: { maxAgeMs: 1, onServed: (storedAt) => { if (Date.now() - storedAt > SEASON_CACHE_FRESHNESS_S * 1000) oldCopy = true; } },
    };
    try {
      // Out of subrequests (Workers Free plan): left for the next call, never attempted half-way.
      const outcome = meter ? await meter.runRead(() => run(opts)) : { admitted: true as const, value: await run(opts) };
      if (!outcome.admitted) { outcomes[label] = 'deferred'; return undefined; }
      outcomes[label] = oldCopy ? 'old-copy' : 'fresh';
      return outcome.value;
    } catch (error) {
      outcomes[label] = isProviderUnavailable(error) ? 'unavailable' : 'failed';
      return undefined;
    }
  };

  const races = (await read('calendar:current', (opts) => jolpica.getSchedule('current', opts)))?.map(mapRace) ?? [];
  const season = races[0]?.season;
  if (season !== undefined) {
    await read(`calendar:${season}`, (opts) => jolpica.getSchedule(season, opts));
    await read('drivers:current', (opts) => jolpica.getDriverStandingsSnapshot('current', opts));
    await read('constructors:current', (opts) => jolpica.getConstructorStandingsSnapshot('current', opts));
    await read(`drivers:${season}`, (opts) => jolpica.getDriverStandingsSnapshot(season, opts));
    await read(`constructors:${season}`, (opts) => jolpica.getConstructorStandingsSnapshot(season, opts));
    const latest = latestFinishedRound(races, Date.now());
    if (latest) {
      await read(`results:${season}/${latest.round}`, (opts) => jolpica.getRaceResults(season, latest.round, opts));
      await read(`qualifying:${season}/${latest.round}`, (opts) => jolpica.getQualifyingFull(season, latest.round, opts));
      if (latest.sessions.some((session) => session.kind === 'S')) await read(`sprint:${season}/${latest.round}`, (opts) => jolpica.getSprint(season, latest.round, opts));
    }
  }

  const values = Object.values(outcomes);
  const count = (outcome: ReadOutcome) => values.filter((value) => value === outcome).length;
  const results = {
    mode: 'cache-only',
    persistence: 'not-configured',
    note: 'No database is configured on this deployment (DATABASE_URL unset): nothing is persisted and no predictions are graded. The shared validated copies the pages fall back to were refreshed.',
    season: season ?? null,
    // Between seasons Jolpica's `current` alias can roll over before the new calendar exists.
    ...(season === undefined && outcomes['calendar:current'] === 'fresh' ? { calendar: 'Jolpica has published no races for the current season yet; there is nothing else to refresh.' } : {}),
    reads: outcomes,
    counts: { fresh: count('fresh'), oldCopy: count('old-copy'), unavailable: count('unavailable'), failed: count('failed'), ...(count('deferred') ? { deferred: count('deferred') } : {}) },
  };
  // Our bug or invalid data: red at once, never an outage.
  if (count('failed') > 0) {
    const report = { ...buildReport(start, { ok: false, route: 'jolpica-nightly', results, error: 'Season copies could not be refreshed: a Jolpica answer failed validation or the job failed; previous verified copies were kept.' }), ...relayReportFields(relay) };
    logReport(report);
    return Response.json(report, { status: 500, headers: { 'cache-control': 'no-store' } });
  }
  // Refused by Jolpica (or only an old copy answered): the runner relays the listed URLs and calls again.
  if (count('unavailable') > 0 || count('old-copy') > 0)
    return providerUnavailableResponse(start, {
      route: 'jolpica-nightly', provider: 'jolpica',
      error: 'Season copies could not all be refreshed while Jolpica F1 refuses this server; previous verified copies were kept and the listed documents can be relayed.',
      results, extra: relayReportFields(relay),
    });
  // Reads left for the next call (subrequest budget) are resumable, not a failure.
  const deferred = count('deferred') > 0;
  // Relayed copies that could not be stored as shared copies help no page: not a full success.
  const unshared = relay.notShared > 0;
  const report = {
    ...buildReport(start, { ok: true, route: 'jolpica-nightly', results: unshared ? { ...results, sharedCopies: `${relay.notShared} relayed cop${relay.notShared === 1 ? 'y' : 'ies'} could not be stored in the shared store (Upstash unavailable or not configured); pages cannot fall back to them.` } : results }),
    complete: !deferred, continuation: deferred,
    ...(unshared ? { degraded: true } : {}),
    ...relayReportFields(relay),
  };
  logReport(report);
  return Response.json(report, { headers: { 'cache-control': 'no-store', ...(deferred ? { [PARTIAL_ON_BUDGET_HEADER]: 'budget' } : {}) } });
}

/** The most recent round whose race started more than three hours ago, or null before the first. */
export function latestFinishedRound(races: readonly UiRace[], now: number): UiRace | null {
  let latest: UiRace | null = null;
  for (const race of races) {
    const started = Date.parse(race.raceStartIso);
    if (Number.isFinite(started) && started + LATEST_ROUND_SETTLE_MS < now && (!latest || race.round > latest.round)) latest = race;
  }
  return latest;
}
