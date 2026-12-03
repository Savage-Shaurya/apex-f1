/**
 * rss-sync must not report a full success from old news (dec03-cron-data).
 *
 * On Cloudflare the job's feed reads go through Next's fetch data cache
 * (isolate memory, then the copy shipped with the build): the live run on
 * 2026-12-02 answered "ok" in 26 ms, i.e. from a cached copy. Every source then
 * reads as healthy even if the copy is days old (a fresh isolate starts from
 * the 10 Nov build). The report now carries the newest article's time and is
 * degraded when even the newest article is over 48 hours old.
 *
 * Fixtures are test data shaped like RSS feeds; nothing reaches a page.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { F1_RSS_SOURCES } from '@apex/api-client/rss';
import { forgetCronSuccessesInProcess } from '../lib/cron-outcome';
import { nextCache } from '../lib/next-cache';
import { GET as rssSync } from '../app/api/cron/rss-sync/route';

const SECRET = 'disposable-news-secret';
const HOUR = 3_600_000;
let ageHours = 2;
const feed = (source: (typeof F1_RSS_SOURCES)[number]) => {
  const origin = new URL(source.homepage).origin;
  const items = [0, 1, 2].map((n) => `<item><title>Fixture story ${n} from ${source.name}</title><link>${origin}/f1/news/fixture-${n}/</link><pubDate>${new Date(Date.now() - (ageHours + n) * HOUR).toUTCString()}</pubDate><description>Fixture.</description></item>`).join('');
  return `<?xml version="1.0"?><rss version="2.0"><channel><title>${source.name}</title>${items}</channel></rss>`;
};

const originalFetch = globalThis.fetch;
const originalNextCache = { ...nextCache };
const saved = { CRON_SECRET: process.env.CRON_SECRET, DATABASE_URL: process.env.DATABASE_URL };
before(() => {
  process.env.CRON_SECRET = SECRET;
  delete process.env.DATABASE_URL;
  nextCache.revalidateTag = () => {};
  nextCache.revalidatePath = () => {};
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const source = F1_RSS_SOURCES.find((candidate) => new URL(candidate.url).hostname === url.hostname);
    if (!source) throw new Error(`unexpected request to ${url.hostname}`);
    return new Response(feed(source), { headers: { 'content-type': 'application/rss+xml' } });
  }) as typeof fetch;
});
after(() => {
  globalThis.fetch = originalFetch;
  Object.assign(nextCache, originalNextCache);
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
});
beforeEach(() => { forgetCronSuccessesInProcess(); });

async function run() {
  const response = await rssSync(new Request('https://apex.test/api/cron/rss-sync', { headers: { authorization: `Bearer ${SECRET}` } }));
  return { status: response.status, body: await response.json() as Record<string, unknown> & { results: Record<string, unknown> } };
}

test('news whose newest article is five days old is a degraded run, not a full success', async () => {
  ageHours = 5 * 24;
  const { status, body } = await run();
  assert.equal(status, 200);
  assert.equal(body.ok, true, 'the sources answered');
  assert.equal(body.degraded, true, 'but nothing newer than five days: not a full success');
  assert.ok(Math.abs(Date.parse(String(body.results.newestItemAt)) - (Date.now() - 120 * HOUR)) < 60_000);
});

test('fresh news (newest article two hours old) is a full success and says how fresh it is', async () => {
  ageHours = 2;
  const { status, body } = await run();
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.degraded, false);
  assert.ok(Math.abs(Date.parse(String(body.results.newestItemAt)) - (Date.now() - 2 * HOUR)) < 60_000);
});
