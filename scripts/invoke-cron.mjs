import { appendFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { lastVerifiedSuccess } from "./ops/scheduled-job.mjs";

// newsletter-blast is deliberately absent: it sends real email and only the hosting cron may call it.
const ROUTES = new Set(["rss-sync", "weather-sync", "jolpica-nightly", "weekend-watch", "youtube-sync"]);
/** Upper bound for `--until-complete=N` (each run is one bounded cron request). */
const MAX_CONTINUATIONS = 12;
const REQUEST_TIMEOUT_MS = 65_000;
const MAX_RESPONSE_BYTES = 64 * 1024;

class CronInvocationError extends Error {}
/** Gateway errors and dropped connections: retried, but never green on their own. */
class TransientCronError extends CronInvocationError {}
/**
 * The route's documented outage report (apps/web/lib/cron-outcome.ts): HTTP 503
 * { ok:false, retryable:true, reason:"provider-unavailable", provider, lastSuccessAt }.
 */
class ProviderUnavailableError extends CronInvocationError {
  constructor(route, provider, lastSuccessAt, relayUrls = []) {
    super(`Cron returned HTTP 503: ${route}: provider unavailable (${provider}).`);
    this.route = route;
    this.provider = provider;
    /** Epoch ms of the route's last successful run, or null when unknown. */
    this.lastSuccessAt = lastSuccessAt;
    /** Jolpica documents the route could not read itself and could use relayed. */
    this.relayUrls = relayUrls;
  }
}

const HOUR_MS = 3_600_000;
/**
 * How long a route may go without a successful run before an outage is no
 * longer "temporary" and the workflow fails red (DEPLOY.md, cron resilience).
 */
export const STALE_AFTER_HOURS = {
  "weather-sync": 48,
  // Runs Friday 00:04 to Monday 06:54 UTC only: the Monday-to-Friday gap is 89 h, so 48 h
  // would turn the first failing Friday run red after a healthy weekend (review F-05).
  // scripts/cron-coverage.test.mjs checks every limit is at least the schedule gap + 24 h.
  "weekend-watch": 120,
  "jolpica-nightly": 72,
  "rss-sync": 48,
  "youtube-sync": 48,
};
/** Waits before the 2nd and 3rd attempt: three tries in all, inside the run budget. */
export const RETRY_DELAYS_MS = [30_000, 90_000];
/**
 * Retries and continuations stop when the next wait plus a full request would
 * pass this, so a run lasts at most RUN_BUDGET_MS + one request (about 8 min),
 * inside every refresh workflow's timeout (scripts/cron-coverage.test.mjs checks).
 */
export const RUN_BUDGET_MS = 7 * 60_000;
export { REQUEST_TIMEOUT_MS };
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
/** A clock-skew allowance; a lastSuccessAt further in the future is invalid. */
const FUTURE_TOLERANCE_MS = 5 * 60_000;

/*
 * Jolpica relay (apps/web/lib/cron-relay.ts, packages/api-client/src/jolpica/relay.ts).
 * On Cloudflare Workers, Jolpica sees every Worker as one client address and
 * answers HTTP 429 to almost every read. A route that was refused lists the
 * exact Jolpica URLs in its report (`relay.urls`); this runner, which reaches
 * Jolpica from its own address, fetches them politely and calls the route
 * again (POST) with the documents. The route validates each document exactly
 * like a network answer. Bounded: rounds per request, documents per run,
 * bytes per document, one Jolpica request at a time, Retry-After honoured.
 */
const JOLPICA_RELAY_ORIGIN = "https://api.jolpi.ca";
const JOLPICA_RELAY_PREFIX = "/ergast/f1/";
/** Relay rounds before one route request counts as answered (calendar, then classifications, then rounds). */
export const MAX_RELAY_ROUNDS = 4;
/** Jolpica documents one workflow run may fetch (Jolpica asks for restraint: 500 an hour per address). */
export const MAX_RELAY_DOCUMENTS_PER_RUN = 48;
/** Documents one route request may carry (the route refuses more). */
export const MAX_RELAY_DOCUMENTS_PER_REQUEST = 16;
const MAX_RELAY_DOCUMENT_BYTES = 900_000;
const MAX_RELAY_BODY_BYTES = 3_500_000;
/**
 * Documents are re-sent for at most 5 minutes (the route refuses them after 15), so a
 * retry after a backoff never re-plants a copy older than a correction seen since.
 */
const RELAY_DOCUMENT_MAX_AGE_MS = 5 * 60_000;
/** Gap between two Jolpica requests (Jolpica's burst limit is 4 a second). */
export const RELAY_GAP_MS = 400;
const RELAY_REQUEST_TIMEOUT_MS = 15_000;
/** Longest Retry-After this runner waits once for a 429 from Jolpica. */
const RELAY_MAX_RETRY_AFTER_MS = 30_000;

/** Same rule as the route (isJolpicaRelayUrl): a Jolpica F1 request URL with only limit/offset. */
export function isJolpicaRelayUrl(value) {
  if (typeof value !== "string" || value.length > 300) return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.origin !== JOLPICA_RELAY_ORIGIN || url.username || url.password || url.hash) return false;
  if (!url.pathname.startsWith(JOLPICA_RELAY_PREFIX)) return false;
  if (!/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\.json$/.test(url.pathname.slice(JOLPICA_RELAY_PREFIX.length))) return false;
  const keys = [...url.searchParams.keys()];
  if (keys.some((key) => key !== "limit" && key !== "offset") || new Set(keys).size !== keys.length) return false;
  const limit = url.searchParams.get("limit");
  const offset = url.searchParams.get("offset");
  if (limit !== null && (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 100)) return false;
  if (offset !== null && (!/^\d{1,6}$/.test(offset) || Number(offset) > 100_000)) return false;
  return url.toString() === value;
}

/** The relay URLs a report asks for, validated; anything malformed is ignored. */
function relayUrlsFrom(report) {
  const urls = report && typeof report === "object" && report.relay && typeof report.relay === "object" ? report.relay.urls : undefined;
  if (!Array.isArray(urls)) return [];
  return [...new Set(urls.filter(isJolpicaRelayUrl))].slice(0, MAX_RELAY_DOCUMENTS_PER_REQUEST);
}

/**
 * Cloudflare Workers error pages (plain text "error code: NNNN"). 1102 = the
 * invocation exceeded its CPU or memory limit (Workers Free plan: about 10 ms
 * CPU); seen live on 2026-12-02. It is retried like a gateway error, and never
 * ends green on its own. 1101 = the Worker threw (our bug); 1027 = the daily
 * request limit of the Free plan; both are final.
 */
const CLOUDFLARE_ERRORS = {
  "1102": { transient: true, meaning: "the Worker exceeded its CPU or memory limit" },
  "1101": { transient: false, meaning: "the Worker threw an exception" },
  "1027": { transient: false, meaning: "the Workers daily request limit was reached" },
};
async function cloudflareErrorCode(response, signal) {
  try {
    const text = await readText(response, signal, 2_048);
    return /^\s*error code: (\d{4})\s*$/.exec(text)?.[1] ?? null;
  } catch {
    return null;
  }
}

/** One line of route text for a failure annotation: no URLs, no long tokens, no control characters. */
function routeErrorText(report) {
  const error = report && typeof report === "object" && !Array.isArray(report) ? report.error : undefined;
  if (typeof error !== "string" || !error.trim()) return "";
  return error
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .replace(/[A-Za-z0-9+/_=-]{32,}/g, "<redacted>")
    .trim()
    .slice(0, 240);
}

/** The runner's own User-Agent for Jolpica (Jolpica blocks default agents). */
function relayUserAgent(siteUrl) {
  let site = "";
  try { site = new URL(siteUrl).origin; } catch { site = ""; }
  return `Apex/0.1 (unofficial Formula 1 fan project${site.startsWith("https://") ? `; +${site}` : ""}) scheduled-job relay`;
}

/**
 * Fetches each wanted Jolpica document once (sequential, RELAY_GAP_MS apart),
 * waiting once for a 429's Retry-After (at most 30 s) and once after a 5xx.
 * A document that cannot be fetched is skipped; the route then reports the
 * outage as before. Returns how many new documents were added.
 */
async function relayDocuments(urls, store, { fetchImpl, sleep, now, siteUrl, budgetLeft }) {
  let added = 0;
  let lastStart = -Infinity;
  for (const url of urls) {
    if (store.fetched >= MAX_RELAY_DOCUMENTS_PER_RUN || budgetLeft() < RELAY_REQUEST_TIMEOUT_MS * 2) break;
    const existing = store.documents.get(url);
    if (existing && now() - existing.fetchedAt <= RELAY_DOCUMENT_MAX_AGE_MS) continue;
    for (let attempt = 0; attempt < 2; attempt++) {
      const gap = lastStart + RELAY_GAP_MS - now();
      if (gap > 0) await sleep(gap);
      lastStart = now();
      store.fetched++;
      let response;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), RELAY_REQUEST_TIMEOUT_MS);
      try {
        response = await fetchImpl(url, {
          method: "GET",
          headers: { Accept: "application/json", "User-Agent": relayUserAgent(siteUrl) },
          redirect: "error",
          cache: "no-store",
          signal: controller.signal,
        });
        if (response.status === 200 && /^application\/(?:[a-z0-9.+-]+\+)?json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
          const body = await readText(response, controller.signal, MAX_RELAY_DOCUMENT_BYTES);
          let parsed = null;
          try { parsed = JSON.parse(body); } catch { parsed = null; }
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.MRData && typeof parsed.MRData === "object") {
            store.documents.set(url, { url, body, fetchedAt: now() });
            added++;
          }
          break;
        }
        void response.body?.cancel().catch(() => {});
        const retryable = response.status === 429 || response.status >= 500;
        if (!retryable || attempt === 1 || store.fetched >= MAX_RELAY_DOCUMENTS_PER_RUN) break;
        const wait = response.status === 429 ? Math.min(RELAY_MAX_RETRY_AFTER_MS, retryAfterMs(response.headers.get("retry-after")) ?? 5_000) : 2_000;
        if (budgetLeft() < wait + RELAY_REQUEST_TIMEOUT_MS * 2) break;
        await sleep(wait);
      } catch {
        // A transport failure skips this document; never print the error (it may carry the URL or payload).
        break;
      } finally {
        clearTimeout(timer);
      }
    }
  }
  return added;
}

/** HTTP Retry-After in ms (delta-seconds only), or undefined. */
function retryAfterMs(value) {
  if (typeof value !== "string" || !/^\d{1,5}$/.test(value.trim())) return undefined;
  return Number(value.trim()) * 1000;
}

async function readText(response, signal, maxBytes) {
  const length = response.headers.get("content-length");
  if (length && /^\d+$/.test(length) && Number(length) > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new CronInvocationError("Relayed document exceeds the size limit.");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      if (signal.aborted) throw new CronInvocationError("Relayed document read timed out.");
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new CronInvocationError("Relayed document exceeds the size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder("utf-8", { fatal: true }).decode(body);
}

/**
 * The documents to send: fresh ones only, those the latest report asked for
 * first (so more than 16 wanted documents keep progressing), then the newest,
 * inside the per-request limits.
 */
function relayPayload(store, now, priority = []) {
  const first = new Set(priority);
  const fresh = [...store.documents.values()]
    .filter((document) => now() - document.fetchedAt <= RELAY_DOCUMENT_MAX_AGE_MS)
    .sort((a, b) => Number(first.has(b.url)) - Number(first.has(a.url)) || b.fetchedAt - a.fetchedAt);
  const chosen = [];
  let bytes = 0;
  for (const document of fresh) {
    if (chosen.length >= MAX_RELAY_DOCUMENTS_PER_REQUEST || bytes + document.body.length > MAX_RELAY_BODY_BYTES) continue;
    chosen.push(document);
    bytes += document.body.length;
  }
  return chosen;
}

function endpointFor(siteUrl, route, secret) {
  if (!ROUTES.has(route))
    throw new CronInvocationError("Choose rss-sync, weather-sync, jolpica-nightly, weekend-watch or youtube-sync.");
  if (typeof secret !== "string" || !secret.trim() || /[\r\n]/.test(secret)) {
    throw new CronInvocationError("CRON_SECRET is missing or invalid.");
  }
  let origin;
  try {
    origin = new URL(typeof siteUrl === "string" ? siteUrl.trim() : "");
  } catch {
    throw new CronInvocationError("APEX_SITE_URL must be an HTTPS origin.");
  }
  // Plain http only for a local server on this machine (outage simulations, local checks).
  const loopback = origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  if (
    (origin.protocol !== "https:" && !loopback) ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  ) {
    throw new CronInvocationError(
      "APEX_SITE_URL must be an HTTPS origin without credentials, path, query, or fragment.",
    );
  }
  return new URL(`/api/cron/${route}`, origin);
}

async function readReport(response, signal, maxBytes) {
  const length = response.headers.get("content-length");
  if (length && /^\d+$/.test(length) && Number(length) > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new CronInvocationError("Cron response exceeds the size limit.");
  }
  if (!response.body)
    throw new CronInvocationError("Cron response has no JSON report.");
  const reader = response.body.getReader();
  const abortRead = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", abortRead, { once: true });
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      if (signal.aborted)
        throw new CronInvocationError("Cron request exceeded its deadline.");
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new CronInvocationError("Cron response exceeds the size limit.");
      }
      chunks.push(value);
    }
    const body = new Uint8Array(bytes);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      throw new CronInvocationError(
        "Cron response is not a valid JSON report.",
      );
    }
  } finally {
    signal.removeEventListener("abort", abortRead);
    reader.releaseLock();
  }
}

/** The outage report, validated field by field; anything else is an ordinary failure. */
function outageFrom(report, route, now) {
  if (
    !report ||
    typeof report !== "object" ||
    Array.isArray(report) ||
    report.ok !== false ||
    report.route !== route ||
    report.retryable !== true ||
    report.reason !== "provider-unavailable"
  )
    return null;
  const provider =
    typeof report.provider === "string" && /^[a-z0-9-]{1,32}$/.test(report.provider)
      ? report.provider
      : "unknown provider";
  return new ProviderUnavailableError(route, provider, instantFrom(report.lastSuccessAt, now), relayUrlsFrom(report));
}

/** A valid ISO instant not further than the clock-skew allowance in the future, else null. */
function instantFrom(value, now) {
  if (typeof value !== "string" || !ISO_INSTANT.test(value)) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) && at <= now + FUTURE_TOLERANCE_MS ? at : null;
}

/**
 * One bounded invocation (the caller decides about retries). A 503 carrying
 * the provider-unavailable report throws ProviderUnavailableError; 502/504
 * and transport failures throw TransientCronError; anything else is final.
 */
export async function invokeCron({
  siteUrl,
  secret,
  route,
  fetchImpl = fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
  maxResponseBytes = MAX_RESPONSE_BYTES,
  now = Date.now,
  relay = [],
}) {
  const endpoint = endpointFor(siteUrl, route, secret);
  if (
    !Number.isFinite(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > REQUEST_TIMEOUT_MS ||
    !Number.isInteger(maxResponseBytes) ||
    maxResponseBytes < 1 ||
    maxResponseBytes > MAX_RESPONSE_BYTES
  ) {
    throw new CronInvocationError("Cron transport limits are invalid.");
  }
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new CronInvocationError("Cron request exceeded its deadline."));
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      deadline,
      (async () => {
        // Relayed Jolpica documents travel in a POST body (apps/web/lib/cron-relay.ts).
        const response = await fetchImpl(endpoint, {
          method: relay.length ? "POST" : "GET",
          headers: {
            Authorization: `Bearer ${secret}`,
            Accept: "application/json",
            ...(relay.length ? { "Content-Type": "application/json" } : {}),
          },
          ...(relay.length ? { body: JSON.stringify({ relay: { jolpica: relay } }) } : {}),
          redirect: "manual",
          cache: "no-store",
          signal: controller.signal,
        });
        const json = /^application\/(?:[a-z0-9.+-]+\+)?json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "");
        if (response.status === 503 && json) {
          let report = null;
          try {
            report = await readReport(response, controller.signal, maxResponseBytes);
          } catch {
            report = null;
          }
          const outage = outageFrom(report, route, now());
          if (outage) throw outage;
          const said = routeErrorText(report);
          throw new CronInvocationError(`Cron returned HTTP 503.${said ? ` Route said: ${said}` : ""}`);
        }
        if (response.status !== 200) {
          // Cloudflare's own error page ("error code: 1102") names a platform limit, not the route's answer.
          if (!json && response.status >= 500) {
            const platform = await cloudflareErrorCode(response, controller.signal);
            const known = platform ? CLOUDFLARE_ERRORS[platform] : undefined;
            if (known) {
              const Failure = known.transient ? TransientCronError : CronInvocationError;
              throw new Failure(`Cron returned HTTP ${response.status} (Cloudflare error ${platform}: ${known.meaning}; a platform limit or our bug, not a provider outage).`);
            }
          }
          // The route's own (redacted) error text says what failed; GitHub logs used to show only the status.
          let said = "";
          if (json && response.status >= 400 && response.status !== 502 && response.status !== 504) {
            try { said = routeErrorText(await readReport(response, controller.signal, maxResponseBytes)); } catch { said = ""; }
          } else void response.body?.cancel().catch(() => {});
          const Failure = response.status === 502 || response.status === 504 ? TransientCronError : CronInvocationError;
          throw new Failure(`Cron returned HTTP ${response.status}.${said ? ` Route said: ${said}` : ""}`);
        }
        if (
          !/^application\/(?:[a-z0-9.+-]+\+)?json(?:\s*;|$)/i.test(
            response.headers.get("content-type") ?? "",
          )
        ) {
          void response.body?.cancel().catch(() => {});
          throw new CronInvocationError(
            "Cron response must have a JSON content type.",
          );
        }
        const report = await readReport(
          response,
          controller.signal,
          maxResponseBytes,
        );
        if (
          !report ||
          typeof report !== "object" ||
          Array.isArray(report) ||
          report.ok !== true ||
          report.route !== route
        ) {
          throw new CronInvocationError(
            "Cron report must confirm ok:true and the expected route.",
          );
        }
        return {
          route,
          degraded:
            report.degraded === true || report.results?.degraded === true,
          // The last FULL success, stamped on degraded reports (review F-02).
          lastSuccessAt: instantFrom(report.lastSuccessAt, now()),
          // jolpica-nightly: deferred rounds remain for the next run (not a failure).
          continuation: report.continuation === true,
          // Jolpica documents the route could use relayed (degraded runs only act on them).
          relayUrls: relayUrlsFrom(report),
          durationMs:
            typeof report.durationMs === "number" &&
            Number.isFinite(report.durationMs) &&
            report.durationMs >= 0 &&
            report.durationMs <= 86_400_000
              ? report.durationMs
              : null,
        };
      })(),
    ]);
  } catch (error) {
    if (error instanceof ProviderUnavailableError) throw error;
    if (controller.signal.aborted)
      throw new TransientCronError("Cron request exceeded its deadline.");
    if (error instanceof CronInvocationError) throw error;
    // Fetch exceptions can include a URL, token or upstream payload. Never print them.
    throw new TransientCronError(
      "Cron transport failed before a valid report was received.",
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Optional local override, e.g. "5,10" for an outage simulation; bounded to 1-300 s each, at most two waits. */
function retryDelaysFrom(env) {
  const raw = env.APEX_CRON_RETRY_DELAYS_SECONDS;
  if (raw === undefined || raw === "") return RETRY_DELAYS_MS;
  if (!/^\d{1,3}(?:,\d{1,3})?$/.test(raw)) throw new CronInvocationError("APEX_CRON_RETRY_DELAYS_SECONDS must be one or two whole seconds, e.g. 30,90.");
  const delays = raw.split(",").map(Number);
  if (delays.some((value) => value < 1 || value > 300)) throw new CronInvocationError("APEX_CRON_RETRY_DELAYS_SECONDS must be between 1 and 300 seconds.");
  return delays.map((value) => value * 1000);
}

function defaultSetOutput(env) {
  return (name, value) => {
    if (!env.GITHUB_OUTPUT) return;
    try {
      appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
    } catch {
      // Checked by the "Record verified success" step's condition: no output, no record.
    }
  };
}

function defaultAppendSummary(env) {
  return (text) => {
    if (!env.GITHUB_STEP_SUMMARY) return;
    try {
      appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);
    } catch {
      // The job summary is a convenience; the annotation already carries the message.
    }
  };
}

export async function runCronCommand(
  args,
  env,
  {
    fetchImpl: injectedFetch,
    relayFetchImpl,
    lastVerified,
    setOutput = defaultSetOutput(env),
    log = console.log,
    errorLog = console.error,
    appendSummary = defaultAppendSummary(env),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
    budgetMs = RUN_BUDGET_MS,
    timeoutMs,
    maxResponseBytes,
  } = {},
) {
  const route = args[0];
  const fetchImpl = injectedFetch ?? fetch;
  /*
   * The last FULL success, from two independent records: the route's own
   * (Upstash, which was out of quota all of November 2026 so every Worker
   * answered "no successful run on record") and this workflow's history: the
   * newest run whose "Record verified success" step ran (GitHub API, the same
   * rule as scripts/ops/scheduled-job.mjs). Asked only when an outage or a
   * degraded run needs it; tests that inject a transport inject this too.
   */
  const readVerified = lastVerified ?? (injectedFetch ? async () => null : (runEnv) => lastVerifiedSuccess(runEnv));
  let verified;
  const lastFullSuccess = async (fromRoute) => {
    if (verified === undefined) {
      try { verified = await readVerified(env); } catch { verified = null; }
      if (!Number.isFinite(verified) || verified > now() + FUTURE_TOLERANCE_MS) verified = null;
    }
    return fromRoute === null ? verified : verified === null ? fromRoute : Math.max(fromRoute, verified);
  };
  let fullSuccess = true;
  try {
    // `<route>` or `<route> --until-complete=N`: a report with continuation:true
    // (work deferred at the time budget, e.g. a fresh season fill) is followed by
    // another request, at most N in all.
    if (args.length < 1 || args.length > 2)
      throw new CronInvocationError("Pass exactly one cron route.");
    let runs = 1;
    if (args.length === 2) {
      const match = /^--until-complete=(\d{1,2})$/.exec(args[1]);
      if (!match || Number(match[1]) < 1 || Number(match[1]) > MAX_CONTINUATIONS)
        throw new CronInvocationError("Pass exactly one cron route.");
      runs = Number(match[1]);
    }
    const delays = retryDelaysFrom(env);
    const started = now();
    // Jolpica relay: on by default against the real network; a caller that injects its own
    // transport (tests) must inject a relay transport too, so tests never reach Jolpica.
    const relayFetch = relayFetchImpl ?? (injectedFetch ? null : fetch);
    const relayStore = { documents: new Map(), fetched: 0 };
    /** URLs the latest report asked for (sent first), and the URLs the last request carried. */
    let relayPriority = [];
    let lastSent = new Set();
    const budgetLeft = () => budgetMs - (now() - started) - (timeoutMs ?? REQUEST_TIMEOUT_MS);
    /** Fetches what the route asked for; true when the next request carries something it did not have. */
    const relayFor = async (urls, round) => {
      if (urls.length) relayPriority = urls;
      if (!relayFetch || !urls.length || round >= MAX_RELAY_ROUNDS) return false;
      const added = await relayDocuments(urls, relayStore, { fetchImpl: relayFetch, sleep, now, siteUrl: env.APEX_SITE_URL, budgetLeft });
      log(`[cron] ${route}: Jolpica refused ${urls.length} read${urls.length === 1 ? "" : "s"} on the site; relayed ${added} document${added === 1 ? "" : "s"} from this runner (round ${round + 1} of at most ${MAX_RELAY_ROUNDS}).`);
      // A document fetched earlier but left out of the last request (16 per request) also counts.
      return urls.some((url) => relayStore.documents.has(url) && !lastSent.has(url));
    };
    const send = () => {
      const payload = relayPayload(relayStore, now, relayPriority);
      lastSent = new Set(payload.map((document) => document.url));
      return payload;
    };
    for (let run = 1; run <= runs; run++) {
      // Transient failures (the provider-unavailable report, 502/504, a dropped
      // connection or a stalled request) are retried with backoff while the run
      // budget allows: the jobs are leased and idempotent. Everything else is final.
      // A report that lists Jolpica URLs to relay is first answered with those
      // documents, at once (no backoff: the route was refused, Jolpica is up).
      let result;
      let relayRound = 0;
      /** The tolerable outcome seen before a relay follow-up (a degraded 200 or an outage report). */
      let beforeRelay = null;
      for (let attempt = 0; ; ) {
        try {
          result = await invokeCron({
            siteUrl: env.APEX_SITE_URL,
            secret: env.CRON_SECRET,
            route,
            fetchImpl,
            timeoutMs,
            maxResponseBytes,
            now,
            relay: send(),
          });
          if (result.degraded && result.relayUrls.length && await relayFor(result.relayUrls, relayRound)) { beforeRelay = { result }; relayRound++; continue; }
          break;
        } catch (caught) {
          let error = caught;
          if (error instanceof ProviderUnavailableError && error.relayUrls.length && await relayFor(error.relayUrls, relayRound)) { beforeRelay = { error }; relayRound++; continue; }
          // A relay follow-up stopped by a platform or transport error (e.g. Cloudflare 1102)
          // never makes the outcome worse than it was before the relay; a route that
          // rejects the relay (4xx, our bug) stays red.
          if (beforeRelay && error instanceof TransientCronError) {
            log(`::warning::${route}: relay call failed (${error.message}); keeping the earlier outcome.`);
            relayStore.documents.clear();
            relayPriority = [];
            const earlier = beforeRelay;
            beforeRelay = null;
            if (earlier.result) { result = earlier.result; break; }
            error = earlier.error;
          }
          const delay = delays[attempt];
          const retryable = error instanceof ProviderUnavailableError || error instanceof TransientCronError;
          if (!retryable || delay === undefined || now() - started + delay + (timeoutMs ?? REQUEST_TIMEOUT_MS) > budgetMs)
            throw error;
          log(`[cron] ${route}: ${error.message} Retrying in ${Math.round(delay / 1000)} s (attempt ${attempt + 2} of ${delays.length + 1}).`);
          await sleep(delay);
          attempt++;
          relayRound = 0;
          beforeRelay = null;
        }
      }
      log(
        `[cron] ${result.route} -> HTTP 200; report ok${result.durationMs === null ? "" : `; duration ${result.durationMs}ms`}${runs > 1 ? `; run ${run} of at most ${runs}` : ""}`,
      );
      if (result.degraded) {
        // A degraded run (last-good calendar, some sources down) is not a full success:
        // green with a warning only while the last FULL success is recent (review F-02).
        fullSuccess = false;
        const limitHours = STALE_AFTER_HOURS[route] ?? 48;
        const last = await lastFullSuccess(result.lastSuccessAt);
        const ageHours = last === null ? null : Math.max(0, now() - last) / HOUR_MS;
        if (ageHours === null || ageHours > limitHours) {
          const message = last === null
            ? `${result.route}: completed degraded (fallback data) and no full success on record; failing so a prolonged breakage is noticed.`
            : `${result.route}: completed degraded (fallback data); last full success ${new Date(last).toISOString()} is ${ageHours.toFixed(1)} h old, over the ${limitHours} h limit.`;
          errorLog(`::error::${message}`);
          appendSummary(`- ❌ ${message} The run failed.`);
          return 1;
        }
        log(
          `::warning::${result.route} completed with degraded provider availability (last full success ${ageHours.toFixed(1)} h ago).`,
        );
        appendSummary(`- ⚠️ \`${result.route}\` completed with degraded provider availability (for example, it used the last validated calendar).`);
      }
      if (!result.continuation) break;
      if (run < runs && now() - started + (timeoutMs ?? REQUEST_TIMEOUT_MS) > budgetMs) {
        log(`::notice::${result.route} deferred some work; the run budget is spent and the next scheduled run continues it.`);
        break;
      }
      if (run === runs)
        log(
          `::notice::${result.route} deferred some work within its time budget; the next scheduled run continues it.`,
        );
    }
    // Only a full success (no fallback data) is recorded for the outage policy.
    if (fullSuccess) setOutput("outcome", "ok");
    return 0;
  } catch (error) {
    if (error instanceof ProviderUnavailableError) {
      // Still unavailable after the retries: a temporary outage ends green with a
      // warning, unless the route has had no success for too long (then red).
      const limitHours = STALE_AFTER_HOURS[route] ?? 48;
      const last = await lastFullSuccess(error.lastSuccessAt);
      const ageHours = last === null ? null : Math.max(0, now() - last) / HOUR_MS;
      if (ageHours !== null && ageHours <= limitHours) {
        const message = `${route}: provider unavailable (${error.provider}) after retries; work deferred to the next scheduled run. Last successful run ${new Date(last).toISOString()} (${ageHours.toFixed(1)} h ago, limit ${limitHours} h).`;
        log(`::warning::${message}`);
        appendSummary(`- ⚠️ ${message}`);
        return 0;
      }
      const message = last === null
        ? `${route}: provider unavailable (${error.provider}) and no successful run on record; failing so a prolonged breakage is noticed.`
        : `${route}: provider unavailable (${error.provider}); last successful run ${new Date(last).toISOString()} is ${ageHours.toFixed(1)} h old, over the ${limitHours} h limit.`;
      errorLog(`::error::${message}`);
      appendSummary(`- ❌ ${message} The run failed.`);
      return 1;
    }
    const message = error instanceof CronInvocationError ? error.message : "Cron invocation failed.";
    errorLog(`::error::${message}`);
    appendSummary(`- ❌ \`${typeof route === "string" && ROUTES.has(route) ? route : "cron"}\` failed: ${message}`);
    return 1;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = await runCronCommand(process.argv.slice(2), process.env);
}
