/**
 * Cloudflare Cron Triggers → /api/cron routes (cf-worker.ts `scheduled`).
 *
 * Cloudflare numbers weekdays 1 = Sunday … 7 = Saturday, unlike Vercel and standard cron
 * (5 = Friday): the copied "0 6 * * 5" fired on Thursdays. Named days avoid the trap.
 */
export const CRONS: Readonly<Record<string, string>> = {
  '0 3 * * *': '/api/cron/jolpica-nightly',
  '0 4 * * *': '/api/cron/youtube-sync',
  '0 6 * * FRI': '/api/cron/newsletter-blast',
};

export type CronOutcome =
  | { kind: 'ok'; status: number }
  | { kind: 'not-configured'; status: number; missing: string[] }
  | { kind: 'failed'; status: number; reason: string };

/**
 * What a cron route's answer means. Cloudflare marks a scheduled run "success" unless the handler
 * throws, so every non-2xx answer must be told apart: a deliberate configuration gap
 * (`reason: "not-configured"`) is logged, anything else is a failure the handler rethrows.
 */
export function cronOutcome(status: number, bodyText: string): CronOutcome {
  if (status >= 200 && status < 300) return { kind: 'ok', status };
  type Body = { reason?: unknown; missing?: unknown; error?: unknown };
  let body: Body | null;
  try { body = JSON.parse(bodyText) as Body | null; } catch { body = null; }
  if (body?.reason === 'not-configured') {
    const missing = Array.isArray(body.missing) ? body.missing.filter((m): m is string => typeof m === 'string') : [];
    return { kind: 'not-configured', status, missing };
  }
  const reason = typeof body?.error === 'string' ? body.error : typeof body?.reason === 'string' ? body.reason : bodyText.slice(0, 200) || `HTTP ${status}`;
  return { kind: 'failed', status, reason };
}
