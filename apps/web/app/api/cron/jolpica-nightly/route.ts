import { runLeasedCron } from '@/lib/leased-cron';
import { seasonCronJob, seasonCronLeaseOptions } from '@/lib/season-cron';
import { runMetered, subrequestMeterFor } from '@/lib/subrequest-budget';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Daily season sync (hosting cron) and its catch-up runs; the work is in lib/season-cron.ts. */
export async function GET(request: Request) {
  const run = () => runLeasedCron(request, 'jolpica-nightly', seasonCronJob(request), seasonCronLeaseOptions());
  // On Workers every fetch of this invocation is counted (Free plan: 50 subrequests, lib/subrequest-budget.ts).
  const meter = subrequestMeterFor();
  return meter ? runMetered(meter, run) : run();
}
/** The job runner's follow-up call, carrying the Jolpica documents it relayed (lib/cron-relay.ts). */
export const POST = GET;
