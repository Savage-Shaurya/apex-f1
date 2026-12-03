import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currentSeasonRaceParams } from './race-page-params';

const race = (round: number, circuitId: string, date: string) => ({
  season: '2026', round: String(round), url: '', raceName: `Race ${round}`, date, time: '13:00:00Z',
  Circuit: { circuitId, url: '', circuitName: circuitId, Location: { lat: '0', long: '0', locality: 'x', country: 'y' } },
});
const noWait = { attempts: 3, sleep: async () => undefined };

test('every race of the current season is prebuilt, the finale included (Abu Dhabi answered 500 on Workers)', async () => {
  const provider = { getSchedule: async () => [race(22, 'losail', '2026-11-29'), race(23, 'yas_marina', '2026-12-06')] };
  const params = await currentSeasonRaceParams(new Date('2026-12-03T00:00:00Z'), provider as never, noWait);
  assert.deepEqual(params, [{ season: '2026', race: 'losail-round-22' }, { season: '2026', race: 'yas_marina-round-23' }]);
});

test('a transient calendar failure is retried before anything is dropped', async () => {
  let calls = 0;
  const provider = { getSchedule: async () => { calls += 1; if (calls < 3) throw new Error('429'); return [race(23, 'yas_marina', '2026-12-06')]; } };
  const params = await currentSeasonRaceParams(new Date('2026-12-03T00:00:00Z'), provider as never, noWait);
  assert.equal(calls, 3);
  assert.deepEqual(params, [{ season: '2026', race: 'yas_marina-round-23' }]);
});

test('an unreadable calendar prebuilds nothing instead of failing the build', async () => {
  const provider = { getSchedule: async () => { throw new Error('down'); } };
  assert.deepEqual(await currentSeasonRaceParams(new Date('2026-12-03T00:00:00Z'), provider as never, noWait), []);
  const wrongSeason = { getSchedule: async () => [{ ...race(1, 'bahrain', '2025-03-01'), season: '2025' }] };
  assert.deepEqual(await currentSeasonRaceParams(new Date('2026-12-03T00:00:00Z'), wrongSeason as never, noWait), []);
});
