import { revalidateTag } from 'next/cache';
import { VIDEO_CACHE_TAG } from '@apex/api-client/youtube';
import { beginSourceObservation, getYoutubeVideoIdsForVerification, persistVideoDetailsSnapshot, type SourceObservation } from '@apex/db';
import { syncRecentYouTubeUploads, youtubeSyncReaders } from '@/lib/youtube-sync';
import { handleYouTubeSync, youtubeSyncMissingConfiguration, youtubeSyncNotConfigured } from '@/lib/youtube-cron';
import { isAuthorizedCronRequest } from '@/lib/cron-auth';
import { runLeasedCron } from '@/lib/leased-cron';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET(request: Request) {
  const configurationOnly = {
    refresh: () => {}, sync: async () => { throw new Error('No provider reads before complete job configuration.'); },
  };
  if (!isAuthorizedCronRequest(request)) return handleYouTubeSync(request, configurationOnly);
  // Key and database are both required: the job stores what it reads and pages show the stored
  // snapshot. Any gap is a "not-configured" report (503), never a green run (lib/youtube-cron.ts).
  const missing = youtubeSyncMissingConfiguration();
  if (missing.length) return youtubeSyncNotConfigured(Date.now(), missing);
  return runLeasedCron(request, 'youtube-sync', async (job) => {
    let observation: SourceObservation | undefined;
    return handleYouTubeSync(request, {
      refresh: () => revalidateTag(VIDEO_CACHE_TAG, { expire: 0 }),
      sync: () => syncRecentYouTubeUploads({
        ...youtubeSyncReaders, signal: job.signal,
        begin: async () => { observation = await beginSourceObservation({ source: 'youtube', scope: 'details', ttlSeconds: 120, jobLease: job.lease }); },
        verifyStored: (excludeVideoIds) => getYoutubeVideoIdsForVerification({ excludeVideoIds, limit: 100 }),
        reconcile: async (snapshot) => {
          job.assertActive();
          if (!observation) throw new Error('No video source observation was reserved.');
          return persistVideoDetailsSnapshot({ ...snapshot, observation });
        },
        persist: async () => { throw new Error('Unfenced video writes are disabled for scheduled ingestion.'); },
      }),
    });
  });
}
