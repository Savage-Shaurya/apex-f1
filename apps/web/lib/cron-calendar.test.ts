/**
 * Cron calendar freshness (dec03-cron-data, live evidence 2026-12-02 21:06 UTC):
 * weather-sync reported `calendar.source: "last-good"` with a copy validated
 * 35 s earlier, so every run since the move to Cloudflare was "degraded" and
 * the last FULL success never moved (red after 48 h) although the data was
 * fresh. A validated copy younger than the caller's own freshness window is as
 * good as a cache hit; only an older copy is a degraded fallback.
 *
 * Fixtures are test data shaped like Jolpica responses; nothing reaches a page.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { jolpicaRequestControl } from '../../../packages/api-client/src/jolpica/request-control';
import { JolpicaRelay } from '../../../packages/api-client/src/jolpica/relay';
import { calendarReport, readCronCalendar } from './cron-outcome';

const YEAR = new Date().getUTCFullYear();
const DAY = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const calendarBody = () => JSON.stringify({
  MRData: {
    xmlns: '', series: 'f1', url: 'https://api.jolpi.ca/ergast/f1/current.json', limit: '100', offset: '0', total: '1',
    RaceTable: {
      season: String(YEAR),
      Races: [{
        season: String(YEAR), round: '1', raceName: 'Fixture Grand Prix', url: 'https://example.invalid/1', date: isoDay(Date.now() + 3 * DAY), time: '13:00:00Z',
        Circuit: { circuitId: 'fixture', circuitName: 'Fixture Circuit', url: 'https://example.invalid/c', Location: { lat: '24.47', long: '54.6', locality: 'Fixture', country: 'Fixture' } },
      }],
    },
  },
});
const CALENDAR_URL = 'https://api.jolpi.ca/ergast/f1/current.json?limit=100&offset=0';

const originalFetch = globalThis.fetch;
let jolpicaAnswers: 'ok' | '429' = 'ok';
let jolpicaCalls = 0;
beforeEach(() => {
  jolpicaRequestControl.reset();
  jolpicaAnswers = 'ok';
  jolpicaCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== 'api.jolpi.ca') throw new Error(`unexpected request to ${url.hostname}`);
    jolpicaCalls++;
    if (jolpicaAnswers === '429') return new Response('{"detail":"Request was throttled."}', { status: 429, headers: { 'content-type': 'application/json' } });
    return new Response(calendarBody(), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = originalFetch; jolpicaRequestControl.reset(); });

/** A page read validated the calendar (its own 1 s lifetime), then Jolpica refuses the Worker (429). */
async function copyValidatedThenRefused(): Promise<void> {
  const { jolpica } = await import('@apex/api-client/jolpica');
  await jolpica.getSchedule('current', { revalidate: 1, strict: true });
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  jolpicaAnswers = '429';
}

test('a calendar copy validated seconds ago is not a degraded run when the Worker is refused (429)', async () => {
  await copyValidatedThenRefused();
  const calendar = await readCronCalendar({ revalidate: 3600, timeoutMs: 2_000 });
  const report = calendarReport(calendar);
  assert.equal(report.degraded, undefined, `a ${Math.round((Date.now() - Date.parse(String(calendar.storedAt))) / 1000)} s old copy must not make the run degraded`);
  assert.equal(report.calendar.source, 'recent-copy');
  assert.ok(report.calendar.storedAt, 'the copy says when it was validated');
  assert.equal(calendar.races.length, 1);
});

test('a calendar copy older than the caller freshness window is still reported degraded (last-good)', async () => {
  await copyValidatedThenRefused();
  // Weekend-watch style window of 1 s: the copy is older than that.
  const calendar = await readCronCalendar({ revalidate: 1, timeoutMs: 2_000 });
  const report = calendarReport(calendar);
  assert.equal(report.degraded, true);
  assert.equal(report.calendar.source, 'last-good');
});

test('relay: a refused calendar read asks for the exact URL; the relayed copy then answers as a fresh provider read', async () => {
  jolpicaAnswers = '429';
  const ask = new JolpicaRelay();
  await assert.rejects(readCronCalendar({ revalidate: 3600, timeoutMs: 2_000, relay: ask }));
  assert.deepEqual(ask.wanted(), [CALENDAR_URL]);

  const callsBefore = jolpicaCalls;
  const relay = new JolpicaRelay([{ url: CALENDAR_URL, body: calendarBody(), fetchedAt: Date.now() - 2_000 }]);
  const calendar = await readCronCalendar({ revalidate: 3600, timeoutMs: 2_000, relay });
  assert.equal(calendar.source, 'provider');
  assert.equal(calendar.races.length, 1);
  assert.equal(relay.used, 1);
  assert.deepEqual(relay.wanted(), []);
  assert.equal(jolpicaCalls, callsBefore, 'a relayed document is not fetched again from the Worker');
});

test('relay: an invalid relayed document is rejected like an invalid network answer (never used)', async () => {
  const relay = new JolpicaRelay([{ url: CALENDAR_URL, body: JSON.stringify({ hello: 'world' }), fetchedAt: Date.now() }]);
  await assert.rejects(readCronCalendar({ revalidate: 3600, timeoutMs: 2_000, relay }), /invalid-response/);
  assert.equal(relay.used, 0);
});
