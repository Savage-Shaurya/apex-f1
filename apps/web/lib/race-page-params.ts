import { jolpica, mapRace } from '@apex/api-client/jolpica';
import { retryUnavailable, type RetryOptions } from './public-sport';

type ScheduleProvider = Pick<typeof jolpica, 'getSchedule'>;

/**
 * The current season's race pages, prebuilt at `next build`.
 *
 * On Cloudflare Workers every Worker reaches Jolpica through one shared client IP that Jolpica
 * rate-limits (HTTP 429, 2026-12-03), so a race page first rendered at runtime had no good copy to
 * fall back to and answered 500 on every visit, the Abu Dhabi finale page included. A build runs
 * where Jolpica answers; each prebuilt page then keeps its last good render while ISR retries.
 * A calendar that cannot be read at build time prebuilds nothing (the earlier behaviour) instead
 * of failing the build.
 */
export async function currentSeasonRaceParams(
  now = new Date(),
  provider: ScheduleProvider = jolpica,
  retry: RetryOptions = { attempts: 3 },
): Promise<Array<{ season: string; race: string }>> {
  const season = now.getUTCFullYear();
  const read = await retryUnavailable(async () => {
    try {
      const raw = await provider.getSchedule(season, { revalidate: 3600, strict: true });
      // A response for another season says nothing about this one.
      if (!raw.length || raw.some((race) => Number(race.season) !== season)) return { state: 'unavailable' as const, races: [] };
      return { state: 'available' as const, races: raw.map(mapRace) };
    } catch {
      return { state: 'unavailable' as const, races: [] };
    }
  }, retry);
  if (read.state !== 'available') return [];
  return read.races.map((race) => ({ season: String(race.season), race: race.routeSlug ?? race.slug }));
}
