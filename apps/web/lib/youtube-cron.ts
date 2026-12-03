import { NextResponse } from "next/server";
import { isAuthorizedCronRequest, buildReport, logReport } from "./cron-auth";
import { safeErrorMessage } from "./api-input";
import type { syncRecentYouTubeUploads } from "./youtube-sync";
import { providerUnavailableResponse } from "./cron-outcome";

type Env = Readonly<Record<string, string | undefined>>;

/**
 * What a real video refresh needs (2026-12-03). The job reads the YouTube Data
 * API and STORES the result: /videos and the home page read the stored
 * snapshot. Without the key or the database the run cannot do its job, so it
 * is "not-configured", never green. (A cache-tag refresh alone did nothing on
 * Cloudflare, which has no tag cache.) On the Cloudflare Worker the database
 * is the Hyperdrive bindings; cf-worker.ts turns each into DATABASE_URL /
 * DATABASE_WORKER_URL, so the names reported are the ones to configure.
 */
export function youtubeSyncMissingConfiguration(env: Env = process.env): string[] {
  const cloudflare = env.APEX_HOST === "cloudflare";
  const deployed = env.NODE_ENV === "production" || Boolean(env.VERCEL || env.VERCEL_ENV) || cloudflare;
  const missing: string[] = [];
  if (!env.YOUTUBE_API_KEY) missing.push("YOUTUBE_API_KEY");
  if (!env.DATABASE_URL) missing.push(cloudflare ? "HYPERDRIVE_RUNTIME" : "DATABASE_URL");
  // Deployed jobs never fall back to the web runtime role (packages/db getWorkerDb).
  if (!env.DATABASE_WORKER_URL && deployed) missing.push(cloudflare ? "HYPERDRIVE_WORKER" : "DATABASE_WORKER_URL");
  return missing;
}

/**
 * The configuration-gap report: HTTP 503 { ok:false, reason:"not-configured",
 * retryable:false, missing:[names] }. Distinct from the provider-unavailable
 * outage contract (cron-outcome.ts): nothing is retried and no grace period
 * applies, because waiting does not fix configuration. No provider is read.
 */
export function youtubeSyncNotConfigured(start: number, missing: string[], env: Env = process.env) {
  const hyperdrive = missing.some((name) => name.startsWith("HYPERDRIVE_"));
  const report = {
    ...buildReport(start, {
      ok: false,
      route: "youtube-sync",
      error: `Video sync is not configured on this deployment: ${missing.map((name) => `${name} missing`).join(", ")}. Nothing was read from YouTube or stored.${hyperdrive ? " On Cloudflare the database is reached through Hyperdrive bindings (CLOUDFLARE.md, Database)." : ""}`,
      results: { quotaUnitsAttemptedEstimate: 0 },
    }),
    reason: "not-configured" as const,
    retryable: false as const,
    missing,
    ...(env.APEX_HOST === "cloudflare" ? { host: "cloudflare" } : {}),
  };
  logReport(report);
  return NextResponse.json(report, { status: 503, headers: { "cache-control": "no-store" } });
}

/** Injection keeps scheduler/cache failure behavior testable without Next or DB writes. */
export async function handleYouTubeSync(
  req: Request,
  operations: {
    refresh(): void;
    sync(): ReturnType<typeof syncRecentYouTubeUploads>;
  },
) {
  const start = Date.now();
  if (!isAuthorizedCronRequest(req))
    return NextResponse.json(
      { ok: false, error: "unauthorized" },
      { status: 401 },
    );
  if (!process.env.YOUTUBE_API_KEY)
    return youtubeSyncNotConfigured(start, youtubeSyncMissingConfiguration());
  try {
    operations.refresh();
    const result = await operations.sync();
    if (!result.ok && result.providerUnavailable)
      return providerUnavailableResponse(start, {
        route: "youtube-sync",
        provider: "youtube",
        error: "YouTube is unavailable (timeouts, quota or server errors); stored videos were kept. The next run retries.",
        extra: { channels: result.channels, totals: result.totals },
      });
    const report = {
      ...buildReport(start, {
        ok: result.ok,
        route: "youtube-sync",
        ...(result.errors.length ? { error: result.errors.join("; ") } : {}),
      }),
      channels: result.channels,
      totals: result.totals,
    };
    logReport(report);
    return NextResponse.json(report, { status: result.ok ? 200 : 500 });
  } catch (error) {
    const report = buildReport(start, {
      ok: false,
      route: "youtube-sync",
      error: safeErrorMessage(error),
    });
    logReport(report);
    return NextResponse.json(report, { status: 500 });
  }
}
