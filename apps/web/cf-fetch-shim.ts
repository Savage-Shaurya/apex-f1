// Cloudflare Workers fetch only accepts redirect "follow" or "manual"; "error" throws a TypeError
// before any request is made. The app uses redirect: 'error' on every provider, Redis and health
// call (a redirect is never followed to a host we did not choose). This keeps that meaning on
// Workers: the call is made with "manual" and a 3xx answer fails the same way undici does.
// It also counts every fetch against the subrequest meter of the cron job it belongs to, if any
// (lib/subrequest-budget.ts: the Workers Free plan allows 50 subrequests per invocation).
// Imported by cf-worker.ts BEFORE the OpenNext worker, so Next's patched fetch wraps this one.
import { installWorkersFetchShim } from './lib/workers-fetch-shim';

installWorkersFetchShim(globalThis);

export {};
