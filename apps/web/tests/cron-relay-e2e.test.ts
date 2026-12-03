/**
 * Jolpica relay end to end (dec03-cron-data): the REAL workflow runner
 * (scripts/invoke-cron.mjs) against the REAL route handlers, with Jolpica
 * refusing every read made by the site (HTTP 429, as it does for every
 * Cloudflare Worker: one shared client address) and answering the runner.
 *
 * Before the relay, weekend-watch answered 503 provider-unavailable on every
 * attempt and the run went red ("no successful run on record"); weather-sync
 * could only report a degraded fallback calendar or a 503.
 *
 * Fixtures are test data shaped like provider responses; nothing reaches a page.
 */
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { jolpicaRequestControl } from '../../../packages/api-client/src/jolpica/request-control';
import { forgetCronSuccessesInProcess } from '../lib/cron-outcome';
import { forgetWeekendWatchFingerprints } from '../lib/weekend-watch';
import { nextCache } from '../lib/next-cache';
import * as weekendWatch from '../app/api/cron/weekend-watch/route';
import * as weatherSync from '../app/api/cron/weather-sync/route';

type RunCron = (args: string[], env: Record<string, string>, options: Record<string, unknown>) => Promise<number>;
let runCronCommand: RunCron;

const SECRET = 'disposable-relay-secret';
const SITE = 'https://apex.test';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.now();
const YEAR = new Date(NOW).getUTCFullYear();
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const isoTime = (ms: number) => `${new Date(ms).toISOString().slice(11, 19)}Z`;
const circuit = { circuitId: 'fixture_two', circuitName: 'Fixture Circuit', url: 'https://example.invalid/c', Location: { lat: '24.47', long: '54.6', locality: 'Fixture', country: 'Fixture' } };
// Race in two days; qualifying ended two hours ago, so its classification is due.
const race = { season: String(YEAR), round: '23', raceName: 'Fixture Finale Grand Prix', url: 'https://example.invalid/23', date: isoDay(NOW + 2 * DAY), time: isoTime(NOW + 2 * DAY), Qualifying: { date: isoDay(NOW - 2 * HOUR), time: isoTime(NOW - 2 * HOUR) }, Circuit: circuit };
const mrdata = (total: number, table: Record<string, unknown>) => ({ MRData: { xmlns: '', series: 'f1', url: 'https://api.jolpi.ca/ergast/f1/', limit: '100', offset: '0', total: String(total), ...table } });
const qualifying = [{ number: '1', position: '1', Driver: { driverId: 'fixture_driver', givenName: 'Fixture', familyName: 'Driver' }, Constructor: { constructorId: 'fixture_team', name: 'Fixture Team' }, Q1: '1:23.456' }];
function jolpicaAnswer(url: URL): Response {
  const path = url.pathname.replace('/ergast/f1/', '');
  if (path === 'current.json') return Response.json(mrdata(1, { RaceTable: { season: String(YEAR), Races: [race] } }));
  if (path === `${YEAR}/23/qualifying.json`) return Response.json(mrdata(1, { RaceTable: { season: String(YEAR), round: '23', Races: [{ ...race, QualifyingResults: qualifying }] } }));
  if (/^\d{4}\/\d+\/(?:sprint|results)\.json$/.test(path)) return Response.json(mrdata(0, { RaceTable: { season: String(YEAR), round: '23', Races: [] } }));
  return Response.json({ detail: 'Not found.' }, { status: 404 });
}
function openMeteoAnswer(url: URL): Response {
  const start = Date.parse(`${url.searchParams.get('start_date')}T00:00:00Z`);
  const end = Date.parse(`${url.searchParams.get('end_date')}T00:00:00Z`);
  const days: string[] = [];
  for (let at = start; at <= end; at += DAY) days.push(isoDay(at));
  return Response.json({ utc_offset_seconds: 0, hourly: { time: [] }, daily: { time: days, temperature_2m_max: days.map(() => 27), temperature_2m_min: days.map(() => 21), precipitation_sum: days.map(() => 0), wind_speed_10m_max: days.map(() => 12), weathercode: days.map(() => 1), precipitation_probability_max: days.map(() => 5) } });
}

const siteJolpicaReads: string[] = [];
const runnerJolpicaReads: string[] = [];
const revalidated: string[] = [];
const originalFetch = globalThis.fetch;
const originalNextCache = { ...nextCache };
const originalEnv = { CRON_SECRET: process.env.CRON_SECRET, DATABASE_URL: process.env.DATABASE_URL, UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL };
before(async () => {
  ({ runCronCommand } = (await import('../../../scripts/invoke-cron.mjs' as string)) as { runCronCommand: RunCron });
  process.env.CRON_SECRET = SECRET;
  delete process.env.DATABASE_URL;
  delete process.env.UPSTASH_REDIS_REST_URL;
  nextCache.revalidateTag = () => {};
  nextCache.revalidatePath = (path: string) => { revalidated.push(path); };
  // The site (Worker): Jolpica refuses every read, as it does for Cloudflare Workers.
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === 'api.jolpi.ca') {
      siteJolpicaReads.push(url.toString());
      return new Response('{"detail":"Request was throttled."}', { status: 429, headers: { 'content-type': 'application/json' } });
    }
    if (url.hostname.endsWith('open-meteo.com')) return openMeteoAnswer(url);
    throw new Error(`unexpected request to ${url.hostname}`);
  }) as typeof fetch;
});
after(() => {
  globalThis.fetch = originalFetch;
  Object.assign(nextCache, originalNextCache);
  for (const [key, value] of Object.entries(originalEnv)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
});
beforeEach(() => { jolpicaRequestControl.reset(); forgetCronSuccessesInProcess(); forgetWeekendWatchFingerprints(); siteJolpicaReads.length = 0; runnerJolpicaReads.length = 0; revalidated.length = 0; });
afterEach(() => { jolpicaRequestControl.reset(); });

async function runRoute(route: string, handlers: { GET: (request: Request) => Promise<Response>; POST: (request: Request) => Promise<Response> }) {
  const output: string[] = [];
  const sleeps: number[] = [];
  const methods: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const code = await runCronCommand([route], { APEX_SITE_URL: SITE, CRON_SECRET: SECRET }, {
    // The runner's calls reach the real route handler.
    fetchImpl: async (url: URL, init: RequestInit) => {
      methods.push(String(init.method));
      const request = new Request(url, { method: init.method, headers: init.headers, body: init.body });
      const response = await (init.method === 'POST' ? handlers.POST : handlers.GET)(request);
      bodies.push(await response.clone().json() as Record<string, unknown>);
      return response;
    },
    // The runner's own Jolpica reads (its own address): answered.
    relayFetchImpl: async (url: string) => { runnerJolpicaReads.push(url); return jolpicaAnswer(new URL(url)); },
    log: (line: string) => output.push(line), errorLog: (line: string) => output.push(line), appendSummary: () => {},
    sleep: async (ms: number) => { sleeps.push(ms); },
  });
  return { code, text: output.join('\n'), sleeps, methods, bodies };
}

test('weekend-watch with Jolpica refusing the site: the runner relays the calendar, then the due qualifying; green, results revalidated', async () => {
  const run = await runRoute('weekend-watch', weekendWatch);
  assert.equal(run.code, 0, run.text);
  assert.doesNotMatch(run.text, /::error::|::warning::/);
  assert.deepEqual(run.methods, ['GET', 'POST', 'POST']);
  assert.deepEqual(runnerJolpicaReads, [
    'https://api.jolpi.ca/ergast/f1/current.json?limit=100&offset=0',
    `https://api.jolpi.ca/ergast/f1/${YEAR}/23/qualifying.json?limit=100&offset=0`,
  ]);
  const final = run.bodies.at(-1)!;
  assert.equal(final.ok, true);
  assert.deepEqual((final.results as { changed: string[] }).changed, [`${YEAR}/23/Q`]);
  assert.deepEqual(revalidated, ['/', `/schedule/${YEAR}/fixture_two-round-23`, '/predict'], 'the pages showing a qualifying classification');
  assert.ok(sleeps0(run.sleeps), 'no outage backoff');
});

test('weather-sync with Jolpica refusing the site: relayed calendar, forecast refreshed, a full (not degraded) success', async () => {
  const run = await runRoute('weather-sync', weatherSync);
  assert.equal(run.code, 0, run.text);
  assert.doesNotMatch(run.text, /::error::|::warning::|degraded/);
  const final = run.bodies.at(-1)!;
  assert.equal(final.ok, true);
  assert.equal(final.degraded, undefined);
  assert.deepEqual((final.results as { calendar: unknown }).calendar, { source: 'provider' });
  assert.equal(((final.results as { races: Array<{ ok: boolean }> }).races)[0]?.ok, true);
});

function sleeps0(sleeps: number[]): boolean { return !sleeps.some((ms) => ms >= 30_000); }
