import { noteSubrequest } from './subrequest-budget';

/**
 * The Workers fetch replacement (installed by cf-fetch-shim.ts; separate so it is testable):
 *  - redirect: 'error' becomes 'manual', and a 3xx answer fails like undici's
 *    "unexpected redirect" (Workers reject redirect: 'error' outright);
 *  - every call is counted against the current cron job's subrequest meter.
 */
export function workersFetch(nativeFetch: typeof fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    noteSubrequest();
    if (init?.redirect !== 'error') return nativeFetch(input, init);
    const response = await nativeFetch(input, { ...init, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
    }
    return response;
  }) as typeof fetch;
}

/** Replaces `scope.fetch` once (idempotent). */
export function installWorkersFetchShim(scope: { fetch: typeof fetch }): void {
  const marked = scope.fetch as typeof fetch & { __apexWorkersShim?: true };
  if (marked.__apexWorkersShim) return;
  const shim = workersFetch(scope.fetch.bind(scope)) as typeof fetch & { __apexWorkersShim?: true };
  shim.__apexWorkersShim = true;
  scope.fetch = shim;
}
