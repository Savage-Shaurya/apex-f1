/**
 * jolpica-nightly on a deployment without a database (dec03-cron-data).
 *
 * Live evidence (wrangler tail, 2026-12-02 21:02 UTC): every run answered
 *   503 "Job ownership, storage or time budget unavailable ... Cause: Error"
 * in 0 ms, because the route demanded a database lease and DATABASE_URL is not
 * set on the Cloudflare Worker. The job never reached Jolpica. Without a
 * database it now refreshes the shared validated season copies instead, says
 * plainly that nothing is persisted, and asks for relayed documents when
 * Jolpica refuses the Worker (HTTP 429 for every Worker: relay.ts).
 *
 * Fixtures are test data shaped like Jolpica responses; nothing reaches a page.
 */
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { jolpicaRequestControl } from '../../../packages/api-client/src/jolpica/request-control';
import { forgetCronSuccessesInProcess } from '../lib/cron-outcome';
import { nextCache } from '../lib/next-cache';
import { GET, POST } from '../app/api/cron/jolpica-nightly/route';

const SECRET = 'disposable-season-secret';
const DAY = 86_400_000;
const NOW = Date.now();
const YEAR = new Date(NOW).getUTCFullYear();
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const circuit = { circuitId: 'fixture', circuitName: 'Fixture Circuit', url: 'https://example.invalid/c', Location: { lat: '24.47', long: '54.6', locality: 'Fixture', country: 'Fixture' } };
const races = [
  { season: String(YEAR), round: '1', raceName: 'Fixture One Grand Prix', url: 'https://example.invalid/1', date: isoDay(NOW - 2 * DAY), time: '13:00:00Z', Circuit: circuit },
  { season: String(YEAR), round: '2', raceName: 'Fixture Two Grand Prix', url: 'https://example.invalid/2', date: isoDay(NOW + 5 * DAY), time: '13:00:00Z', Circuit: circuit },
];
const mrdata = (total: number, table: Record<string, unknown>) => ({ MRData: { xmlns: '', series: 'f1', url: 'https://api.jolpi.ca/ergast/f1/', limit: '100', offset: '0', total: String(total), ...table } });
/** Jolpica's answer for a path (calendar with one finished round; nothing classified yet). */
function jolpicaDocument(url: URL): unknown {
  const path = url.pathname.replace('/ergast/f1/', '');
  if (path === 'current.json' || path === `${YEAR}.json`) return mrdata(races.length, { RaceTable: { season: String(YEAR), Races: races } });
  if (/(?:current|\d{4})\/(?:driver|constructor)Standings\.json$/.test(path)) return mrdata(0, { StandingsTable: { season: String(YEAR), StandingsLists: [] } });
  const round = path.match(/^(\d{4})\/(\d+)\/(?:results|qualifying|sprint)\.json$/);
  if (round) return mrdata(0, { RaceTable: { season: round[1], round: round[2], Races: [] } });
  return null;
}

let refused = false;
const workerReads: string[] = [];
const originalFetch = globalThis.fetch;
const originalEnv = { CRON_SECRET: process.env.CRON_SECRET, DATABASE_URL: process.env.DATABASE_URL, UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL };
before(() => {
  process.env.CRON_SECRET = SECRET;
  delete process.env.DATABASE_URL;
  delete process.env.UPSTASH_REDIS_REST_URL;
  nextCache.revalidateTag = () => {};
  nextCache.revalidatePath = () => {};
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== 'api.jolpi.ca') throw new Error(`unexpected request to ${url.hostname}`);
    workerReads.push(url.toString());
    if (refused) return new Response('{"detail":"Request was throttled."}', { status: 429, headers: { 'content-type': 'application/json' } });
    const document = jolpicaDocument(url);
    return document ? Response.json(document) : Response.json({ detail: 'Not found.' }, { status: 404 });
  }) as typeof fetch;
});
after(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(originalEnv)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
});
beforeEach(() => { jolpicaRequestControl.reset(); forgetCronSuccessesInProcess(); refused = false; workerReads.length = 0; });
afterEach(() => { jolpicaRequestControl.reset(); });

const get = () => GET(new Request('https://apex.test/api/cron/jolpica-nightly', { headers: { authorization: `Bearer ${SECRET}` } }));
const post = (documents: Array<{ url: string; body: string; fetchedAt: number }>) => POST(new Request('https://apex.test/api/cron/jolpica-nightly', {
  method: 'POST',
  headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
  body: JSON.stringify({ relay: { jolpica: documents } }),
}));
const relayed = (urls: string[]) => urls.map((url) => ({ url, body: JSON.stringify(jolpicaDocument(new URL(url))), fetchedAt: Date.now() - 1_000 }));

test('without DATABASE_URL the season job refreshes the shared season copies and reports 200 (was: opaque 503 lease failure)', async () => {
  const response = await get();
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const body = JSON.parse(text);
  assert.equal(body.ok, true);
  assert.equal(body.route, 'jolpica-nightly');
  assert.equal(body.results.mode, 'cache-only');
  assert.equal(body.results.persistence, 'not-configured');
  assert.match(body.results.note, /nothing is persisted/);
  assert.deepEqual(body.results.counts, { fresh: 8, oldCopy: 0, unavailable: 0, failed: 0 });
  assert.equal(body.results.reads[`results:${YEAR}/1`], 'fresh', 'the latest finished round is re-read');
  assert.equal(body.results.reads[`results:${YEAR}/2`], undefined, 'a future round is not read');
  assert.doesNotMatch(text, /Job ownership/);
});

test('without DATABASE_URL and Jolpica refusing the Worker (429): 503 provider-unavailable listing the URLs to relay; relayed documents complete it', async () => {
  refused = true;
  const first = await get();
  const firstBody = await first.json();
  assert.equal(first.status, 503);
  assert.equal(firstBody.reason, 'provider-unavailable');
  assert.equal(firstBody.retryable, true);
  assert.deepEqual(firstBody.relay.urls, ['https://api.jolpi.ca/ergast/f1/current.json?limit=100&offset=0']);

  let documents = relayed(firstBody.relay.urls);
  const second = await post(documents);
  const secondBody = await second.json();
  assert.equal(second.status, 503, JSON.stringify(secondBody));
  assert.equal(secondBody.relay.used, 1);
  assert.equal(secondBody.relay.urls.length, 7, JSON.stringify(secondBody.relay.urls));

  documents = [...documents, ...relayed(secondBody.relay.urls)];
  const readsBefore = workerReads.length;
  const third = await post(documents);
  const thirdBody = await third.json();
  assert.equal(third.status, 200, JSON.stringify(thirdBody));
  assert.equal(thirdBody.ok, true);
  assert.deepEqual(thirdBody.results.counts, { fresh: 8, oldCopy: 0, unavailable: 0, failed: 0 });
  assert.equal(thirdBody.relay.used, 8);
  assert.deepEqual(thirdBody.relay.urls, []);
  assert.equal(workerReads.length, readsBefore, 'nothing relayed is read again from the Worker');
  // Review finding: no shared store here (Upstash unset), so the pages cannot fall back to these
  // copies. The job's purpose was not met: degraded, never a full success.
  assert.equal(thirdBody.relay.notShared, 8);
  assert.equal(thirdBody.degraded, true);
  assert.match(thirdBody.results.sharedCopies, /could not be stored/);
});

test('a malformed relay (URL outside Jolpica F1) is our caller bug: 400, nothing read', async () => {
  const response = await post([{ url: 'https://example.invalid/ergast/f1/current.json?limit=100&offset=0', body: '{}', fetchedAt: Date.now() }]);
  const body = await response.json();
  assert.equal(response.status, 400);
  assert.match(body.error, /relay: .*Jolpica F1/);
  assert.equal(workerReads.length, 0);
});

test('a relayed document older than 15 minutes is refused (fresh observations only)', async () => {
  const response = await post([{ url: 'https://api.jolpi.ca/ergast/f1/current.json?limit=100&offset=0', body: JSON.stringify(jolpicaDocument(new URL('https://api.jolpi.ca/ergast/f1/current.json'))), fetchedAt: Date.now() - 20 * 60_000 }]);
  assert.equal(response.status, 400);
});

test('an unauthenticated POST never reads its body or Jolpica', async () => {
  const response = await POST(new Request('https://apex.test/api/cron/jolpica-nightly', { method: 'POST', headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' }, body: '{"relay":{"jolpica":[]}}' }));
  assert.equal(response.status, 401);
  assert.equal(workerReads.length, 0);
});

test('between seasons (Jolpica current calendar has no races yet) the job is a healthy no-op, not an outage', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    workerReads.push(url.toString());
    return Response.json(mrdata(0, { RaceTable: { season: String(YEAR + 1), Races: [] } }));
  }) as typeof fetch;
  try {
    const response = await get();
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.ok, true);
    assert.match(body.results.calendar, /no races for the current season yet/);
    assert.equal(workerReads.length, 1);
  } finally { globalThis.fetch = savedFetch; }
});
