import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newsCoverageDegraded } from './news-coverage';

const ok = (source: string, items = 10) => ({ source, ok: true, items });
const down = (source: string) => ({ source, ok: false, items: 0, error: 'rss: http (HTTP 403)', unavailable: true });

// 2026-10-31: one blocked feed (RaceFans answered 403 to the server) marked the whole news job degraded
// with 31 stories from 7 healthy sources, which turned the scheduled workflow red.
test('one failing source out of many, with plenty of stories, is a healthy news run', () => {
  const health = [ok('A'), ok('B'), ok('C'), ok('D'), ok('E'), ok('F'), ok('G'), down('H')];
  assert.equal(newsCoverageDegraded(health), false);
});

test('losing most sources is degraded; healthy empty feeds are not', () => {
  assert.equal(newsCoverageDegraded([ok('A'), down('B'), down('C'), down('D')]), true, 'under half the sources');
  assert.equal(newsCoverageDegraded([ok('A', 0), ok('B', 0), ok('C', 0), down('D')]), false, 'healthy empty feeds are not a failure');
  assert.equal(newsCoverageDegraded([]), true, 'no sources at all');
});

// dec03-cron-data: "every source answered" can be a cached copy on Cloudflare; the newest article's age is the proof.
test('freshness: the newest real article decides; future-dated items prove nothing; empty feeds are judged by coverage', async () => {
  const { newestItemAt, newsIsStale, NEWS_NEWEST_MAX_AGE_HOURS } = await import('./news-coverage');
  const now = Date.parse('2026-12-04T09:00:00Z');
  const hour = 3_600_000;
  assert.equal(newestItemAt([{ pubDateMs: now - 5 * hour }, { pubDateMs: now - 2 * hour }, { pubDateMs: now + 30 * 24 * hour }], now), now - 2 * hour);
  assert.equal(newestItemAt([{}, { pubDateMs: Number.NaN }], now), null);
  assert.equal(newsIsStale(now - (NEWS_NEWEST_MAX_AGE_HOURS - 1) * hour, 10, now), false);
  assert.equal(newsIsStale(now - (NEWS_NEWEST_MAX_AGE_HOURS + 1) * hour, 10, now), true);
  assert.equal(newsIsStale(null, 10, now), true, 'items without any usable date prove nothing');
  assert.equal(newsIsStale(null, 0, now), false);
});
