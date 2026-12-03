/**
 * Runner side of the Jolpica relay and failure messages (dec03-cron-data).
 *
 * - GitHub logs showed only "Cron returned HTTP 503." for the season job, so
 *   the failure was misread as a Jolpica outage; the real cause (route text
 *   "Job ownership ... unavailable") was only in the Worker logs.
 * - On Cloudflare Workers Jolpica answers 429 to the site; the route lists the
 *   refused URLs and this runner relays them (apps/web/lib/cron-relay.ts).
 * Every transport here is a fake: no network.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { runCronCommand, MAX_RELAY_ROUNDS, RELAY_GAP_MS } from "./invoke-cron.mjs";

const SITE = "https://fixture.invalid";
const env = { APEX_SITE_URL: SITE, CRON_SECRET: "synthetic-cron-secret" };
const NOW = Date.parse("2026-12-04T10:00:00Z");
const HOUR = 3_600_000;
const CALENDAR = "https://api.jolpi.ca/ergast/f1/current.json?limit=100&offset=0";
const QUALI = "https://api.jolpi.ca/ergast/f1/2026/23/qualifying.json?limit=100&offset=0";
const jolpicaBody = (url) => JSON.stringify({ MRData: { limit: "100", offset: "0", total: "0", url } });

function harness({ site, jolpica }) {
  const output = [];
  const summary = [];
  const sleeps = [];
  const siteCalls = [];
  const jolpicaCalls = [];
  let clock = NOW;
  const options = {
    log: (text) => output.push(text),
    errorLog: (text) => output.push(text),
    appendSummary: (text) => summary.push(text),
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
    now: () => clock,
    fetchImpl: async (url, init) => {
      const body = init.body ? JSON.parse(init.body) : null;
      siteCalls.push({ url: String(url), method: init.method, body, contentType: init.headers["Content-Type"], headers: init.headers });
      return site(siteCalls.length, body);
    },
    relayFetchImpl: async (url, init) => {
      jolpicaCalls.push({ url: String(url), at: clock, userAgent: init.headers["User-Agent"], redirect: init.redirect, headers: init.headers });
      return jolpica(String(url), jolpicaCalls.length);
    },
  };
  return { options, output, summary, sleeps, siteCalls, jolpicaCalls, text: () => output.join("\n") };
}
const outage = (route, urls, lastSuccessAt = null) => Response.json(
  { ok: false, route, retryable: true, reason: "provider-unavailable", provider: "jolpica", lastSuccessAt, error: "private upstream detail", relay: { received: 0, used: 0, urls } },
  { status: 503, headers: { "Retry-After": "120" } },
);
const jolpicaOk = (url) => new Response(jolpicaBody(url), { headers: { "content-type": "application/json" } });

test("a non-outage failure names the route's own error text (GitHub showed only 'HTTP 503' for the lease failure)", async () => {
  const run = harness({
    site: () => Response.json({ ok: false, route: "jolpica-nightly", error: "Job ownership, storage or time budget unavailable; inspect the ingestion report and explicitly rerun. Cause: Error" }, { status: 503 }),
    jolpica: () => assert.fail("no relay for an ordinary failure"),
  });
  assert.equal(await runCronCommand(["jolpica-nightly"], env, run.options), 1);
  assert.match(run.text(), /::error::Cron returned HTTP 503\. Route said: Job ownership, storage or time budget unavailable/);
  assert.equal(run.siteCalls.length, 1);
});

test("route error text is one redacted line: no URLs, no long tokens, no control characters, bounded", async () => {
  const run = harness({
    site: () => Response.json({ ok: false, route: "weather-sync", error: `schedule fetch failed: https://user:pw@example.invalid/x?token=abc\nnext line ${"A".repeat(40)} ${"x ".repeat(300)}` }, { status: 500 }),
    jolpica: () => assert.fail("no relay"),
  });
  assert.equal(await runCronCommand(["weather-sync"], env, run.options), 1);
  const line = run.output.find((text) => text.startsWith("::error::"));
  assert.match(line, /Route said: schedule fetch failed: <url> next line <redacted>/);
  assert.doesNotMatch(line, /example\.invalid|token=|\n/);
  assert.ok(line.length < 400, `bounded (${line.length})`);
});

test("relay: an outage report listing Jolpica URLs is answered at once with the relayed documents (POST), no backoff", async () => {
  const run = harness({
    site: (call, body) => {
      if (call === 1) return outage("weekend-watch", [CALENDAR]);
      if (call === 2) {
        assert.deepEqual(body.relay.jolpica.map((document) => document.url), [CALENDAR]);
        return outage("weekend-watch", [QUALI]);
      }
      assert.deepEqual(body.relay.jolpica.map((document) => document.url).sort(), [CALENDAR, QUALI].sort());
      return Response.json({ ok: true, route: "weekend-watch", relay: { received: 2, used: 2, urls: [] } });
    },
    jolpica: (url) => jolpicaOk(url),
  });
  assert.equal(await runCronCommand(["weekend-watch"], env, run.options), 0, run.text());
  assert.equal(run.siteCalls.length, 3);
  assert.deepEqual(run.siteCalls.map((call) => call.method), ["GET", "POST", "POST"]);
  assert.equal(run.siteCalls[1].contentType, "application/json");
  assert.deepEqual(run.jolpicaCalls.map((call) => call.url), [CALENDAR, QUALI]);
  assert.ok(run.jolpicaCalls.every((call) => /^Apex\/0\.1 \(unofficial Formula 1 fan project; \+https:\/\/fixture\.invalid\) scheduled-job relay$/.test(call.userAgent) && call.redirect === "error"));
  assert.ok(!run.sleeps.includes(30_000), "no outage backoff while relaying");
  const document = run.siteCalls[2].body.relay.jolpica.find((entry) => entry.url === CALENDAR);
  assert.equal(document.body, jolpicaBody(CALENDAR), "the document is Jolpica's body, unmodified");
  assert.equal(typeof document.fetchedAt, "number");
  assert.doesNotMatch(run.text(), /::error::|::warning::/);
});

test("relay: Jolpica requests from the runner are sequential and paced, and a 429 Retry-After is honoured once", async () => {
  const urls = [CALENDAR, QUALI, "https://api.jolpi.ca/ergast/f1/2026/23/results.json?limit=100&offset=0"];
  const run = harness({
    site: (call) => call === 1 ? outage("weekend-watch", urls) : Response.json({ ok: true, route: "weekend-watch" }),
    jolpica: (url, call) => call === 2 ? new Response("", { status: 429, headers: { "retry-after": "3" } }) : jolpicaOk(url),
  });
  assert.equal(await runCronCommand(["weekend-watch"], env, run.options), 0, run.text());
  assert.equal(run.jolpicaCalls.length, 4, "three documents, one retried after its 429");
  for (let i = 1; i < run.jolpicaCalls.length; i++) assert.ok(run.jolpicaCalls[i].at - run.jolpicaCalls[i - 1].at >= RELAY_GAP_MS);
  assert.ok(run.sleeps.includes(3_000), "Retry-After honoured");
  assert.equal(run.siteCalls[1].body.relay.jolpica.length, 3);
});

test("relay: when Jolpica also refuses the runner, the ordinary outage rules apply (retries, then red with no success on record)", async () => {
  const run = harness({
    site: () => outage("weekend-watch", [CALENDAR]),
    jolpica: () => new Response("", { status: 429, headers: { "retry-after": "1" } }),
  });
  assert.equal(await runCronCommand(["weekend-watch"], env, run.options), 1);
  assert.equal(run.siteCalls.length, 3, "three attempts, as without the relay");
  assert.ok(run.siteCalls.every((call) => call.method === "GET"), "nothing to relay");
  assert.match(run.text(), /::error::weekend-watch: provider unavailable \(jolpica\) and no successful run on record/);
});

test("relay: a degraded 200 that asks for a fresher calendar is relayed and the full success is green", async () => {
  const run = harness({
    site: (call) => call === 1
      ? Response.json({ ok: true, route: "weather-sync", degraded: true, lastSuccessAt: "2026-11-04T23:42:59.307Z", relay: { received: 0, used: 0, urls: [CALENDAR] } })
      : Response.json({ ok: true, route: "weather-sync", relay: { received: 1, used: 1, urls: [] } }),
    jolpica: (url) => jolpicaOk(url),
  });
  assert.equal(await runCronCommand(["weather-sync"], env, run.options), 0, run.text());
  assert.equal(run.siteCalls.length, 2);
  assert.doesNotMatch(run.text(), /::error::|degraded/);
});

test("relay: rounds per request are bounded and only Jolpica F1 URLs are ever fetched", async () => {
  let n = 0;
  const run = harness({
    site: () => outage("weekend-watch", [`https://api.jolpi.ca/ergast/f1/2026/${++n}/results.json?limit=100&offset=0`, "https://evil.invalid/ergast/f1/current.json", "https://api.jolpi.ca/ergast/f1/current.json?cache=1"], new Date(NOW - HOUR).toISOString()),
    jolpica: (url) => jolpicaOk(url),
  });
  assert.equal(await runCronCommand(["weekend-watch"], env, run.options), 0);
  assert.ok(run.jolpicaCalls.every((call) => /^https:\/\/api\.jolpi\.ca\/ergast\/f1\/2026\/\d+\/results\.json\?limit=100&offset=0$/.test(call.url)));
  // Each attempt allows MAX_RELAY_ROUNDS relays; three attempts in all.
  assert.equal(run.jolpicaCalls.length, 3 * MAX_RELAY_ROUNDS);
  assert.match(run.text(), /::warning::weekend-watch: provider unavailable/);
});

test("relay is off when a test injects only the site transport (no real network in tests)", async () => {
  const site = () => outage("weekend-watch", [CALENDAR], new Date(NOW - HOUR).toISOString());
  const injected = harness({ site, jolpica: () => assert.fail("never") });
  delete injected.options.relayFetchImpl;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => assert.fail("no real network in tests");
  try {
    assert.equal(await runCronCommand(["weekend-watch"], env, injected.options), 0);
  } finally { globalThis.fetch = originalFetch; }
  assert.ok(injected.siteCalls.every((call) => call.method === "GET"));
});

// ---------- last full success when the site's own record is gone (Upstash out of quota) ----------
test("outage with no success on record at the site, but a verified success in this workflow's history 5 h ago: green with a warning (was red)", async () => {
  const run = harness({ site: () => outage("weekend-watch", []), jolpica: () => assert.fail("nothing to relay") });
  run.options.lastVerified = async () => NOW - 5 * HOUR;
  assert.equal(await runCronCommand(["weekend-watch"], env, run.options), 0, run.text());
  assert.match(run.text(), /::warning::weekend-watch: provider unavailable \(jolpica\) after retries; .*Last successful run 2026-12-04T05:00:00\.000Z/);
  assert.doesNotMatch(run.text(), /::error::/);
});

test("the newer of the two records wins, and a stale history still fails red", async () => {
  const stale = harness({ site: () => outage("weekend-watch", [], new Date(NOW - 200 * HOUR).toISOString()), jolpica: () => assert.fail("never") });
  stale.options.lastVerified = async () => NOW - 130 * HOUR;
  assert.equal(await runCronCommand(["weekend-watch"], env, stale.options), 1);
  assert.match(stale.text(), /last successful run .* is 130\.0 h old, over the 120 h limit/);
  const fresher = harness({ site: () => outage("weekend-watch", [], new Date(NOW - 2 * HOUR).toISOString()), jolpica: () => assert.fail("never") });
  fresher.options.lastVerified = async () => NOW - 130 * HOUR;
  assert.equal(await runCronCommand(["weekend-watch"], env, fresher.options), 0);
  assert.match(fresher.text(), /2\.0 h ago/);
});

test("only a full success records outcome=ok for the 'Record verified success' step", async () => {
  const outputs = async (site) => {
    const run = harness({ site, jolpica: (url) => jolpicaOk(url) });
    const written = [];
    run.options.setOutput = (name, value) => written.push(`${name}=${value}`);
    run.options.lastVerified = async () => NOW - HOUR;
    const code = await runCronCommand(["weather-sync"], env, run.options);
    return { code, written };
  };
  assert.deepEqual(await outputs(() => Response.json({ ok: true, route: "weather-sync" })), { code: 0, written: ["outcome=ok"] });
  assert.deepEqual(await outputs(() => Response.json({ ok: true, route: "weather-sync", degraded: true, lastSuccessAt: new Date(NOW - HOUR).toISOString() })), { code: 0, written: [] });
  assert.deepEqual(await outputs(() => outage("weather-sync", [], new Date(NOW - HOUR).toISOString())), { code: 0, written: [] });
  assert.deepEqual(await outputs(() => Response.json({ ok: false, route: "weather-sync", error: "x" }, { status: 500 })), { code: 1, written: [] });
});

test("GITHUB_TOKEN goes only to api.github.com: the site and Jolpica never receive it", async () => {
  const { lastVerifiedSuccess } = await import("./ops/scheduled-job.mjs");
  const TOKEN = "synthetic-actions-read-token-for-tests";
  const githubCalls = [];
  const github = async (url, init) => {
    githubCalls.push({ url: String(url), auth: init.headers.Authorization });
    if (String(url).endsWith("/repos/Savage-Shaurya/apex-f1")) return Response.json({ default_branch: "main" });
    if (String(url).includes("/runs?")) return Response.json({ workflow_runs: [] });
    return Response.json({ jobs: [] });
  };
  const run = harness({ site: () => outage("weekend-watch", [CALENDAR]), jolpica: (url) => jolpicaOk(url) });
  run.options.lastVerified = (runEnv) => lastVerifiedSuccess(runEnv, github);
  const runEnv = { ...env, GITHUB_TOKEN: TOKEN, GITHUB_REPOSITORY: "Savage-Shaurya/apex-f1", GITHUB_WORKFLOW_REF: "Savage-Shaurya/apex-f1/.github/workflows/refresh-weekend.yml@refs/heads/main" };
  assert.equal(await runCronCommand(["weekend-watch"], runEnv, run.options), 1);
  assert.ok(githubCalls.length > 0 && githubCalls.every((call) => call.url.startsWith("https://api.github.com/") && call.auth === `Bearer ${TOKEN}`));
  const sent = JSON.stringify([run.siteCalls, run.jolpicaCalls]);
  assert.doesNotMatch(sent, new RegExp(TOKEN));
  assert.doesNotMatch(run.text(), new RegExp(TOKEN));
});

// ---------- Cloudflare platform limits are named, never mistaken for anything else ----------
test("Cloudflare error 1102 (Worker CPU limit, seen live) is retried and then red, naming the platform limit (was: red at once, 'HTTP 503.')", async () => {
  const limit = () => new Response("error code: 1102", { status: 503, headers: { "content-type": "text/plain; charset=UTF-8" } });
  const run = harness({ site: limit, jolpica: () => assert.fail("never") });
  assert.equal(await runCronCommand(["weather-sync"], env, run.options), 1);
  assert.equal(run.siteCalls.length, 3, "retried like a gateway error");
  assert.match(run.text(), /::error::Cron returned HTTP 503 \(Cloudflare error 1102: the Worker exceeded its CPU or memory limit; a platform limit or our bug, not a provider outage\)\./);
  assert.doesNotMatch(run.text(), /provider unavailable/);
  const recovered = harness({ site: (call) => call === 1 ? limit() : Response.json({ ok: true, route: "weather-sync" }), jolpica: () => assert.fail("never") });
  assert.equal(await runCronCommand(["weather-sync"], env, recovered.options), 0);
  const thrown = harness({ site: () => new Response("error code: 1101", { status: 500, headers: { "content-type": "text/plain" } }), jolpica: () => assert.fail("never") });
  assert.equal(await runCronCommand(["weather-sync"], env, thrown.options), 1);
  assert.equal(thrown.siteCalls.length, 1, "a thrown Worker exception is final");
  assert.match(thrown.text(), /Cloudflare error 1101: the Worker threw an exception/);
});

// ---------- review findings: a relay never makes the outcome worse, and never stalls ----------
test("a relay follow-up stopped by a platform error (1102) keeps the earlier tolerable outcome instead of turning it red", async () => {
  const limit = () => new Response("error code: 1102", { status: 503, headers: { "content-type": "text/plain" } });
  // Degraded 200 with a recent full success: amber before the relay; the relay POSTs hit the CPU limit.
  const degraded = harness({
    site: (call, body) => body ? limit() : Response.json({ ok: true, route: "weather-sync", degraded: true, lastSuccessAt: new Date(NOW - 3 * HOUR).toISOString(), relay: { received: 0, used: 0, urls: [CALENDAR] } }),
    jolpica: (url) => jolpicaOk(url),
  });
  assert.equal(await runCronCommand(["weather-sync"], env, degraded.options), 0, degraded.text());
  assert.match(degraded.text(), /::warning::.*relay call failed.*Cloudflare error 1102/);
  assert.match(degraded.text(), /::warning::weather-sync completed with degraded provider availability/);
  // Outage within its limit: the relay POSTs hit the CPU limit; the outage policy still applies (green with a warning).
  const outageRun = harness({
    site: (call, body) => body ? limit() : outage("weekend-watch", [CALENDAR], new Date(NOW - 2 * HOUR).toISOString()),
    jolpica: (url) => jolpicaOk(url),
  });
  assert.equal(await runCronCommand(["weekend-watch"], env, outageRun.options), 0, outageRun.text());
  assert.match(outageRun.text(), /::warning::weekend-watch: provider unavailable \(jolpica\) after retries/);
});

test("a relay the route rejects (400, our own bug) is still red: a broken relay is never hidden", async () => {
  const run = harness({
    site: (call, body) => body ? Response.json({ ok: false, route: "weather-sync", error: "relay: Relayed document is not a fresh observation." }, { status: 400 }) : outage("weather-sync", [CALENDAR], new Date(NOW - HOUR).toISOString()),
    jolpica: (url) => jolpicaOk(url),
  });
  assert.equal(await runCronCommand(["weather-sync"], env, run.options), 1);
  assert.match(run.text(), /::error::Cron returned HTTP 400\. Route said: relay: Relayed document is not a fresh observation\./);
});

test("more than 16 wanted documents: each call carries what the latest report asked for, so the relay keeps progressing", async () => {
  const url = (n) => `https://api.jolpi.ca/ergast/f1/2026/${n}/results.json?limit=100&offset=0`;
  const needed = Array.from({ length: 24 }, (_, i) => url(i + 1));
  const run = harness({
    site: (call, body) => {
      const sent = new Set((body?.relay.jolpica ?? []).map((document) => document.url));
      const missing = needed.filter((u) => !sent.has(u));
      // The route asks for at most 16 per report, and needs every document it asked for to be sent back.
      if (missing.length) return outage("jolpica-nightly", missing.slice(0, 16), new Date(NOW - HOUR).toISOString());
      return Response.json({ ok: true, route: "jolpica-nightly" });
    },
    jolpica: (u) => jolpicaOk(u),
  });
  await runCronCommand(["jolpica-nightly"], env, run.options);
  // Every POST carries all the URLs the previous report asked for.
  for (let i = 1; i < run.siteCalls.length; i++) {
    const previous = run.siteCalls[i - 1];
    if (!run.siteCalls[i].body) continue;
    const asked = needed.filter((u) => !new Set((previous.body?.relay.jolpica ?? []).map((d) => d.url)).has(u)).slice(0, 16);
    const sent = new Set(run.siteCalls[i].body.relay.jolpica.map((d) => d.url));
    assert.ok(asked.every((u) => sent.has(u)), `call ${i + 1} carries what call ${i} asked for`);
  }
  assert.ok(run.jolpicaCalls.length <= 24, `each document fetched once (${run.jolpicaCalls.length})`);
});
