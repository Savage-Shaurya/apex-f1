/**
 * The database-free season job with a shared store (Upstash) configured
 * (dec03-cron-data): relayed Jolpica documents are stored as the shared
 * last-good copies every page instance falls back to while Jolpica refuses the
 * Worker, and only then is the run a full success. The store and Jolpica are
 * fakes; the fixtures never reach a page.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

const SECRET = 'disposable-shared-secret';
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
function jolpicaDocument(url: URL): unknown {
  const path = url.pathname.replace('/ergast/f1/', '');
  if (path === 'current.json' || path === `${YEAR}.json`) return mrdata(races.length, { RaceTable: { season: String(YEAR), Races: races } });
  if (/(?:current|\d{4})\/(?:driver|constructor)Standings\.json$/.test(path)) return mrdata(0, { StandingsTable: { season: String(YEAR), StandingsLists: [] } });
  const round = path.match(/^(\d{4})\/(\d+)\/(?:results|qualifying|sprint)\.json$/);
  if (round) return mrdata(0, { RaceTable: { season: round[1], round: round[2], Races: [] } });
  return null;
}

const stored = new Map<string, string>();
const originalFetch = globalThis.fetch;
const saved = { CRON_SECRET: process.env.CRON_SECRET, DATABASE_URL: process.env.DATABASE_URL, UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN, APEX_REDIS_SCOPE: process.env.APEX_REDIS_SCOPE };
let route: typeof import('../app/api/cron/jolpica-nightly/route');
before(async () => {
  process.env.CRON_SECRET = SECRET;
  delete process.env.DATABASE_URL;
  process.env.UPSTASH_REDIS_REST_URL = 'https://fixture-shared.upstash.io';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'fixture-token';
  process.env.APEX_REDIS_SCOPE = 'sharedcopies';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === 'fixture-shared.upstash.io') {
      const command = JSON.parse(String(init?.body)) as string[];
      if (command[0] === 'EVAL') return Response.json({ result: command[1]!.includes("redis.call('TIME')") ? [1, 0, 35_000] : 1 });
      if (command[0] === 'SET') { stored.set(command[1]!, command[2]!); return Response.json({ result: 'OK' }); }
      if (command[0] === 'GET') return Response.json({ result: stored.get(command[1]!) ?? null });
      return Response.json({ result: 1 });
    }
    if (url.hostname === 'api.jolpi.ca') return new Response('{"detail":"Request was throttled."}', { status: 429, headers: { 'content-type': 'application/json' } });
    throw new Error(`unexpected request to ${url.hostname}`);
  }) as typeof fetch;
  const { nextCache } = await import('../lib/next-cache');
  nextCache.revalidateTag = () => {};
  nextCache.revalidatePath = () => {};
  route = await import('../app/api/cron/jolpica-nightly/route');
});
after(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
});

const post = (urls: string[]) => route.POST(new Request('https://apex.test/api/cron/jolpica-nightly', {
  method: 'POST',
  headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
  body: JSON.stringify({ relay: { jolpica: urls.map((url) => ({ url, body: JSON.stringify(jolpicaDocument(new URL(url))), fetchedAt: Date.now() - 1_000 })) } }),
}));

test('relayed season documents become shared last-good copies, and only then is the run a full success', async () => {
  const first = await route.GET(new Request('https://apex.test/api/cron/jolpica-nightly', { headers: { authorization: `Bearer ${SECRET}` } }));
  const firstBody = await first.json();
  assert.equal(first.status, 503);
  const second = await (await post(firstBody.relay.urls)).json();
  const urls = [...firstBody.relay.urls, ...second.relay.urls];
  assert.equal(urls.length, 8);
  const lastGoodBefore = [...stored.keys()].filter((key) => key.includes(':last-good:')).length;
  const final = await post(urls);
  const body = await final.json();
  assert.equal(final.status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.equal(body.degraded, undefined, 'shared copies stored: a full success');
  assert.equal(body.relay.notShared, 0);
  const lastGood = [...stored.entries()].filter(([key]) => key.includes(':last-good:'));
  assert.ok(lastGood.length >= 8 && lastGood.length >= lastGoodBefore, `${lastGood.length} shared copies`);
  const calendarCopy = lastGood.map(([, value]) => JSON.parse(value) as { key: string; storedAt: number }).find((entry) => entry.key === 'https://api.jolpi.ca/ergast/f1/current.json?limit=100&offset=0');
  assert.ok(calendarCopy, 'the calendar copy is stored under its exact URL');
  assert.ok(Date.now() - calendarCopy!.storedAt < 60_000, 'stamped with when the runner observed it');
});
