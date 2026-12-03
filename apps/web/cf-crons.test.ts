import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CRONS, cronOutcome } from './cf-crons';

/** Cloudflare's cron weekday numbering: 1 = Sunday … 7 = Saturday (developers.cloudflare.com/workers/configuration/cron-triggers). */
function cloudflareWeekday(field: string): string {
  const names = ['', 'SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
  return /^\d$/.test(field) ? names[Number(field)]! : field.toUpperCase();
}

test('the newsletter trigger fires on Friday under Cloudflare weekday numbering (it fired on Thursdays)', () => {
  const [schedule] = Object.entries(CRONS).find(([, path]) => path.endsWith('/newsletter-blast'))!;
  assert.equal(cloudflareWeekday(schedule.split(' ')[4]!), 'FRI');
});

test('wrangler.jsonc registers exactly the schedules the Worker handles', () => {
  const config = readFileSync(new URL('./wrangler.jsonc', import.meta.url), 'utf8');
  const crons = JSON.parse(config.match(/"crons":\s*(\[[^\]]*\])/)![1]!) as string[];
  assert.deepEqual([...crons].sort(), Object.keys(CRONS).sort());
});

test('a failing cron route is reported as failed, so Cloudflare does not log it as success', () => {
  const outcome = cronOutcome(503, JSON.stringify({ ok: false, error: 'Job ownership, storage or time budget unavailable' }));
  assert.equal(outcome.kind, 'failed');
  assert.match((outcome as { reason: string }).reason, /Job ownership/);
  assert.equal(cronOutcome(500, 'Internal Server Error').kind, 'failed');
});

test('a deliberate configuration gap is told apart from a failure', () => {
  const outcome = cronOutcome(503, JSON.stringify({ ok: false, reason: 'not-configured', retryable: false, missing: ['RESEND_API_KEY'] }));
  assert.deepEqual(outcome, { kind: 'not-configured', status: 503, missing: ['RESEND_API_KEY'] });
  assert.deepEqual(cronOutcome(200, '{"ok":true}'), { kind: 'ok', status: 200 });
});
