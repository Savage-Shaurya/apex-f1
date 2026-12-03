/**
 * Season sync inside the Workers Free plan subrequest limit (dec03-cron-data).
 *
 * The Free plan allows 50 subrequests per invocation; the 51st fetch throws
 * "Too many subrequests". The season sync was written for Vercel: with a
 * database that still lacks most rounds it reads up to 24 rounds x 2-3
 * documents in one invocation, each read costing about 3 subrequests on
 * Workers (admission, Jolpica, release). It must stop before the limit, keep
 * what it stored, and finish over several invocations (--until-complete).
 *
 * Every read below is a stub that spends subrequests through the same
 * counter the Workers fetch shim feeds; fixtures are test data shaped like
 * Jolpica rows and never reach a page.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runLeasedCron } from '../lib/leased-cron';
import { seasonCronTask } from '../lib/season-cron';
import { SubrequestMeter, SUBREQUEST_RESERVE, WORKERS_FREE_SUBREQUEST_LIMIT, noteSubrequest, runMetered } from '../lib/subrequest-budget';
import { currentSeasonOperations } from '../../workers/src/lib/current-season-sync';
import type { LeaseStore } from '../../workers/src/lib/job-control';

const SECRET = 'disposable-budget-secret';
const DAY = 86_400_000;
const NOW = Date.now();
const YEAR = new Date(NOW).getUTCFullYear();
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** 24 rounds: 23 finished (weekly, the last five days ago) and the finale in two days, as on 3 Dec 2026. */
const RAW_RACES = Array.from({ length: 24 }, (_, index) => ({
  season: String(YEAR), round: String(index + 1), raceName: `Fixture ${index + 1} Grand Prix`, url: `https://example.invalid/${index + 1}`,
  date: isoDay(index === 23 ? NOW + 2 * DAY : NOW - (5 + (22 - index) * 7) * DAY), time: '13:00:00Z',
  Circuit: { circuitId: `fixture_${index + 1}`, circuitName: 'Fixture Circuit', url: 'https://example.invalid/c', Location: { lat: '24.47', long: '54.6', locality: 'Fixture', country: 'Fixture' } },
}));
/** One physical read on Workers: shared admission, Jolpica, admission release. */
const READ_COST = 3;
const spend = () => { for (let i = 0; i < READ_COST; i++) noteSubrequest(); };

function fixtureDatabase() {
  const stored = new Set<number>();
  const operations: typeof currentSeasonOperations = {
    ...currentSeasonOperations,
    async begin(input) { return { ...input, generation: '1', observationId: '00000000-0000-0000-0000-000000000001' }; },
    async calendar(_year, rows) { return { racesPersisted: rows.length, sessionsScheduled: 0, withdrawnRaces: 0, withdrawnSessions: 0 }; },
    async standings() { return { drivers: 0, teams: 0 }; },
    async races() { return []; },
    async classified() { return [...stored]; },
    async classification(input) { stored.add(input.round); return { results: input.results.length } as Awaited<ReturnType<typeof currentSeasonOperations.classification>>; },
    async grade() { return { graded: 0, conflicted: 0, pending: 0, complete: true, nextCursor: null } as Awaited<ReturnType<typeof currentSeasonOperations.grade>>; },
    schedule: (async (season: number | 'current') => { spend(); return season === 'current' || season === YEAR ? RAW_RACES : []; }) as unknown as typeof currentSeasonOperations.schedule,
    drivers: (async (year: number | 'current') => { spend(); return { season: String(year === 'current' ? YEAR : year), round: null, standings: [] }; }) as unknown as typeof currentSeasonOperations.drivers,
    teams: (async (year: number | 'current') => { spend(); return { season: String(year === 'current' ? YEAR : year), round: null, standings: [] }; }) as unknown as typeof currentSeasonOperations.teams,
    results: (async (season: number, round: number) => {
      spend();
      const race = RAW_RACES[round - 1]!;
      return { race: { ...race }, results: [{ number: '1', position: '1', positionText: '1', points: '25', Driver: { driverId: 'fixture_driver', givenName: 'Fixture', familyName: 'Driver' }, Constructor: { constructorId: 'fixture_team', name: 'Fixture Team' }, grid: '1', laps: '50', status: 'Finished' }] };
    }) as unknown as typeof currentSeasonOperations.results,
    qualifying: (async () => { spend(); return []; }) as unknown as typeof currentSeasonOperations.qualifying,
    sprint: (async () => { spend(); return []; }) as unknown as typeof currentSeasonOperations.sprint,
  };
  return { stored, operations };
}
const fakeLease: LeaseStore = {
  claim: async ({ key }) => ({ key, token: 'budget-lease', expiresAt: new Date(Date.now() + 120_000).toISOString() }),
  renew: async (lease) => lease, release: async () => true,
};
async function invocation(operations: typeof currentSeasonOperations) {
  const meter = new SubrequestMeter();
  const previous = process.env.CRON_SECRET;
  process.env.CRON_SECRET = SECRET;
  try {
    const request = new Request('https://apex.test/api/cron/jolpica-nightly', { headers: { authorization: `Bearer ${SECRET}` } });
    const response = await runMetered(meter, () => runLeasedCron(request, 'jolpica-nightly', (job) => seasonCronTask(job, { operations, invalidateSeason: async () => {}, revalidateTag: () => {}, revalidatePath: () => {} }), { store: fakeLease, partialOnBudget: true, statusStore: null }));
    return { meter, status: response.status, headers: response.headers, body: await response.json() as Record<string, unknown> };
  } finally {
    if (previous === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = previous;
  }
}

test('one invocation stays inside the 50-subrequest limit (minus the database reserve) and reports the rest as deferred', async () => {
  const { stored, operations } = fixtureDatabase();
  const first = await invocation(operations);
  assert.ok(first.meter.used <= WORKERS_FREE_SUBREQUEST_LIMIT - SUBREQUEST_RESERVE, `spent ${first.meter.used} subrequests`);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.ok, true);
  assert.equal(first.body.continuation, true, 'the runner continues the deferred rounds');
  assert.equal(first.headers.get('x-apex-job-partial'), 'budget');
  assert.equal((first.body.results as { counts: Record<string, number> }).counts.budget_exhausted, 1);
  assert.ok(stored.size > 0 && stored.size < 23, `stored ${stored.size} rounds before stopping`);
});

test('continuations fill the whole season, each one inside the limit', async () => {
  const { stored, operations } = fixtureDatabase();
  let last: Awaited<ReturnType<typeof invocation>> | undefined;
  // The two latest rounds are re-read every run (corrections), so each run adds the rest of its budget.
  for (let run = 0; run < 30 && stored.size < 23; run++) {
    last = await invocation(operations);
    assert.ok(last.meter.used <= WORKERS_FREE_SUBREQUEST_LIMIT - SUBREQUEST_RESERVE, `run ${run + 1} spent ${last.meter.used}`);
    assert.equal(last.status, 200, JSON.stringify(last.body));
  }
  assert.equal(stored.size, 23, 'every finished round stored');
  const final = await invocation(operations);
  assert.equal(final.body.complete, true, JSON.stringify(final.body));
  assert.equal(final.body.continuation, false);
});

test('without a meter (not on Workers) the sync is unchanged: one invocation does every finished round', async () => {
  const { stored, operations } = fixtureDatabase();
  process.env.CRON_SECRET = SECRET;
  try {
    const request = new Request('https://apex.test/api/cron/jolpica-nightly', { headers: { authorization: `Bearer ${SECRET}` } });
    const response = await runLeasedCron(request, 'jolpica-nightly', (job) => seasonCronTask(job, { operations, invalidateSeason: async () => {}, revalidateTag: () => {}, revalidatePath: () => {} }), { store: fakeLease, partialOnBudget: true, statusStore: null });
    const debugBody = await response.clone().text();
    assert.equal(response.status, 200, debugBody);
    assert.equal(stored.size, 23);
  } finally { delete process.env.CRON_SECRET; }
});

test('sibling reads started together (results, qualifying, sprint) cannot overspend: each reserves its cost when admitted', async () => {
  const { subrequestBudgetedSync } = await import('../lib/season-cron');
  const meter = new SubrequestMeter();
  meter.used = WORKERS_FREE_SUBREQUEST_LIMIT - SUBREQUEST_RESERVE - 8; // room for two reads of the default cost, not three
  const controller = new AbortController();
  const job = { signal: controller.signal, lease: { key: 'k', token: 't', expiresAt: new Date(Date.now() + 60_000).toISOString() }, expiresAt: Date.now() + 60_000, remainingMs: () => 60_000, assertActive() {} };
  // Like the real transport: each read spends its subrequests after its first await (slot, admission).
  const read = async () => { await new Promise((resolve) => setTimeout(resolve, 5)); for (let i = 0; i < 4; i++) noteSubrequest(); return []; };
  const operations = { ...currentSeasonOperations, schedule: read, drivers: read, teams: read, results: read, qualifying: read, sprint: read } as unknown as typeof currentSeasonOperations;
  const outcomes = await runMetered(meter, async () => {
    const budgeted = subrequestBudgetedSync(job, operations, meter);
    return Promise.allSettled([budgeted.operations.results(YEAR, 23), budgeted.operations.qualifying(YEAR, 23), budgeted.operations.sprint(YEAR, 23)]);
  });
  assert.ok(meter.used <= WORKERS_FREE_SUBREQUEST_LIMIT - SUBREQUEST_RESERVE, `spent ${meter.used}`);
  assert.deepEqual(outcomes.map((outcome) => outcome.status), ['fulfilled', 'fulfilled', 'rejected'], 'the third read waits for the next invocation');
});
