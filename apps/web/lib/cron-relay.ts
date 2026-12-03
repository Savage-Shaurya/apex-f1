import { JolpicaRelay, JolpicaRelayInputError, parseJolpicaRelay } from '@apex/api-client/jolpica';
import { buildReport, logReport } from './cron-auth';

/**
 * Jolpica documents relayed by the scheduled-job runner (scripts/invoke-cron.mjs)
 * to a cron route; why and how: packages/api-client/src/jolpica/relay.ts.
 *
 * GET (hosting cron, first runner call) carries none. POST carries
 * `{ "relay": { "jolpica": [ { url, body, fetchedAt } ] } }`. Read only after
 * the route authenticated the caller (runLeasedCron does that first).
 */
export const CRON_RELAY_MAX_BODY_BYTES = 4_000_000;

export class CronRelayRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CronRelayRequestError';
  }
}

async function readBoundedText(request: Request, maxBytes: number): Promise<string> {
  const declared = request.headers.get('content-length');
  if (declared && /^\d+$/.test(declared) && Number(declared) > maxBytes) throw new CronRelayRequestError('Relay body exceeds the size limit.');
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) { await reader.cancel().catch(() => undefined); throw new CronRelayRequestError('Relay body exceeds the size limit.'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const body = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(body); }
  catch { throw new CronRelayRequestError('Relay body is not UTF-8.'); }
}

/** The relay a cron request carries (empty for GET). Malformed input throws CronRelayRequestError. */
export async function readCronRelay(request: Request, now: number = Date.now()): Promise<JolpicaRelay> {
  if (request.method === 'GET' || request.method === 'HEAD') return new JolpicaRelay([], now);
  if (request.method !== 'POST') throw new CronRelayRequestError('Only GET or POST may start a cron job.');
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')) throw new CronRelayRequestError('Relay body must be application/json.');
  const text = await readBoundedText(request, CRON_RELAY_MAX_BODY_BYTES);
  if (!text.trim()) return new JolpicaRelay([], now);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new CronRelayRequestError('Relay body is not valid JSON.'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).some((key) => key !== 'relay'))
    throw new CronRelayRequestError('Relay body must be { "relay": { "jolpica": [...] } }.');
  try { return parseJolpicaRelay((parsed as { relay?: unknown }).relay, now); }
  catch (error) {
    if (error instanceof JolpicaRelayInputError) throw new CronRelayRequestError(error.message);
    throw error;
  }
}

/** HTTP 400: the runner sent a malformed relay (our own caller's bug: red at once, never retried). */
export function relayRequestRejected(start: number, route: string, error: CronRelayRequestError): Response {
  const report = buildReport(start, { ok: false, route, error: `relay: ${error.message}` });
  logReport(report);
  return Response.json(report, { status: 400, headers: { 'cache-control': 'no-store' } });
}

/** Report member `relay` (what was relayed and used, which URLs the next call should carry), when there is anything to say. */
export function relayReportFields(relay: JolpicaRelay): { relay?: { received: number; used: number; notShared: number; urls: string[] } } {
  const report = relay.report();
  return report ? { relay: report } : {};
}
