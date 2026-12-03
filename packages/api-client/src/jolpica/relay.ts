/**
 * Jolpica relay for scheduled jobs (2026-12-03).
 *
 * Why: on Cloudflare Workers every subrequest to another Cloudflare site
 * reaches it with the fixed client address 2a06:98c0:3600::103
 * (developers.cloudflare.com/fundamentals/reference/http-headers, CF-Connecting-IP).
 * Jolpica (api.jolpi.ca, itself on Cloudflare) rate-limits per client
 * address (django-ratelimit "user_or_ip": 500 an hour, 4 a second), so every
 * Worker on the internet that calls Jolpica shares ONE bucket and our reads
 * are answered HTTP 429 almost all the time. Our own pacing cannot fix that.
 *
 * The scheduled jobs are started by GitHub Actions (scripts/invoke-cron.mjs),
 * which reaches Jolpica from its own address. When a cron route could not
 * read a Jolpica document from the Worker it lists the exact URL in its
 * report (`relay.urls`); the runner fetches those documents itself, politely
 * (identifying User-Agent, paced, Retry-After honoured), and calls the route
 * again with them. The route treats each relayed document exactly like a
 * network response: same URL key, same JSON parsing, same schema and
 * identity checks (client.ts `get`). Only a caller holding CRON_SECRET can
 * send documents, only Jolpica F1 URLs are accepted, and only documents the
 * route itself asks for are ever used. Nothing is invented or edited: a
 * relayed document is Jolpica's own answer, fetched seconds earlier.
 */

/** Jolpica F1 API root; relayed URLs must sit under it. */
export const JOLPICA_RELAY_ORIGIN = 'https://api.jolpi.ca';
export const JOLPICA_RELAY_PATH_PREFIX = '/ergast/f1/';
/** Documents one request may carry, and URLs one report may ask for. */
export const JOLPICA_RELAY_MAX_DOCUMENTS = 16;
/** Largest relayed document (the last-good store refuses larger values anyway). */
export const JOLPICA_RELAY_MAX_DOCUMENT_BYTES = 900_000;
/** A relayed document older than this is refused: it must be a fresh observation. */
export const JOLPICA_RELAY_MAX_AGE_MS = 15 * 60_000;
/** Clock skew allowed between the runner and the Worker. */
export const JOLPICA_RELAY_FUTURE_TOLERANCE_MS = 60_000;

export interface JolpicaRelayDocument {
  /** The exact request URL (the client's cache key), e.g. https://api.jolpi.ca/ergast/f1/current.json?limit=100&offset=0 */
  url: string;
  /** Jolpica's response body, unmodified. */
  body: string;
  /** When the runner received it (epoch ms). */
  fetchedAt: number;
}

export class JolpicaRelayInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JolpicaRelayInputError';
  }
}

/**
 * A Jolpica F1 request URL the relay may carry: https://api.jolpi.ca/ergast/f1/<path>.json
 * with only `limit` (1-100) and `offset` (0-100000) as query parameters.
 */
export function isJolpicaRelayUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 300) return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.origin !== JOLPICA_RELAY_ORIGIN || url.username || url.password || url.hash) return false;
  if (!url.pathname.startsWith(JOLPICA_RELAY_PATH_PREFIX)) return false;
  const path = url.pathname.slice(JOLPICA_RELAY_PATH_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\.json$/.test(path)) return false;
  const keys = [...url.searchParams.keys()];
  if (keys.some((key) => key !== 'limit' && key !== 'offset') || new Set(keys).size !== keys.length) return false;
  const limit = url.searchParams.get('limit');
  const offset = url.searchParams.get('offset');
  if (limit !== null && (!/^\d{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 100)) return false;
  if (offset !== null && (!/^\d{1,6}$/.test(offset) || Number(offset) > 100_000)) return false;
  // Exactly what the client builds: the string form must round-trip unchanged.
  return url.toString() === value;
}

/**
 * The documents relayed to one cron invocation and the URLs it still wants.
 * One instance per request; never shared between requests.
 */
export class JolpicaRelay {
  private readonly documents = new Map<string, JolpicaRelayDocument>();
  private readonly wantedUrls = new Set<string>();
  private readonly usedUrls = new Set<string>();
  /** Used documents that could not be stored as the shared last-good copy (pages cannot fall back to them). */
  private readonly unsharedUrls = new Set<string>();

  constructor(documents: readonly JolpicaRelayDocument[] = [], now: number = Date.now()) {
    if (documents.length > JOLPICA_RELAY_MAX_DOCUMENTS) throw new JolpicaRelayInputError('Too many relayed documents.');
    for (const document of documents) {
      if (!document || typeof document !== 'object') throw new JolpicaRelayInputError('Relayed document must be an object.');
      if (!isJolpicaRelayUrl(document.url)) throw new JolpicaRelayInputError('Relayed document URL is not a Jolpica F1 request URL.');
      if (typeof document.body !== 'string' || !document.body.length || new TextEncoder().encode(document.body).byteLength > JOLPICA_RELAY_MAX_DOCUMENT_BYTES)
        throw new JolpicaRelayInputError('Relayed document body is missing or too large.');
      if (typeof document.fetchedAt !== 'number' || !Number.isSafeInteger(document.fetchedAt) || document.fetchedAt > now + JOLPICA_RELAY_FUTURE_TOLERANCE_MS || now - document.fetchedAt > JOLPICA_RELAY_MAX_AGE_MS)
        throw new JolpicaRelayInputError('Relayed document is not a fresh observation.');
      if (this.documents.has(document.url)) throw new JolpicaRelayInputError('Relayed document URL appears twice.');
      this.documents.set(document.url, { url: document.url, body: document.body, fetchedAt: document.fetchedAt });
    }
  }

  /** The relayed document for this exact request URL, if the runner sent one. */
  document(url: string): JolpicaRelayDocument | undefined {
    return this.documents.get(url);
  }

  /**
   * Records that the relayed document answered a read (it passed validation), and
   * whether it was stored as the shared copy every instance can fall back to.
   */
  markUsed(url: string, shared = true): void {
    if (!this.documents.has(url)) return;
    this.usedUrls.add(url);
    if (shared) this.unsharedUrls.delete(url); else this.unsharedUrls.add(url);
  }

  /** A read of this URL was refused from here; ask the runner to relay it (bounded). */
  want(url: string): void {
    if (this.documents.has(url) || this.wantedUrls.size >= JOLPICA_RELAY_MAX_DOCUMENTS || !isJolpicaRelayUrl(url)) return;
    this.wantedUrls.add(url);
  }

  /** URLs this run could not read and could use relayed (report field `relay.urls`). */
  wanted(): string[] {
    return [...this.wantedUrls];
  }

  get received(): number { return this.documents.size; }
  get used(): number { return this.usedUrls.size; }
  /** Used documents not stored in the shared store (Upstash missing, out of quota or failing). */
  get notShared(): number { return this.unsharedUrls.size; }

  /** The report field: what was relayed and used, what could not be shared, and what the next call should carry. */
  report(): { received: number; used: number; notShared: number; urls: string[] } | undefined {
    if (!this.documents.size && !this.wantedUrls.size) return undefined;
    return { received: this.documents.size, used: this.usedUrls.size, notShared: this.unsharedUrls.size, urls: this.wanted() };
  }
}

/**
 * Parses the `relay` member of a cron POST body:
 *   { "relay": { "jolpica": [ { "url": "...", "body": "...", "fetchedAt": 1764000000000 } ] } }
 * An absent member is an empty relay; anything malformed throws JolpicaRelayInputError.
 */
export function parseJolpicaRelay(input: unknown, now: number = Date.now()): JolpicaRelay {
  if (input === undefined || input === null) return new JolpicaRelay([], now);
  if (typeof input !== 'object' || Array.isArray(input)) throw new JolpicaRelayInputError('Relay must be an object.');
  const keys = Object.keys(input);
  if (keys.some((key) => key !== 'jolpica')) throw new JolpicaRelayInputError('Only Jolpica documents can be relayed.');
  const documents = (input as { jolpica?: unknown }).jolpica;
  if (documents === undefined) return new JolpicaRelay([], now);
  if (!Array.isArray(documents)) throw new JolpicaRelayInputError('Relay jolpica must be a list.');
  return new JolpicaRelay(documents as JolpicaRelayDocument[], now);
}
