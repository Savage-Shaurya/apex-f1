import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Subrequest budget for scheduled jobs on Cloudflare Workers (dec03-cron-data).
 *
 * The Workers Free plan allows 50 subrequests per invocation: every fetch()
 * (Jolpica, Open-Meteo, each Upstash command) and every outbound TCP socket
 * (a database connection) counts; the 51st throws "Too many subrequests".
 * Several crons were written for Vercel (no such limit): the season sync
 * alone may read 24 rounds x 3 documents, each read costing 3-4 subrequests
 * (admission, Jolpica, release or backoff, last-good copy).
 *
 * The fetch shim (cf-fetch-shim.ts) counts every fetch made inside a metered
 * job; database sockets are covered by a fixed reserve. Before each Jolpica
 * read the job checks that the most expensive read so far still fits
 * (measured, not assumed: it starts from the documented worst case) and
 * otherwise stops cleanly as "budget exhausted", which the workflow runner
 * continues in the next invocation (--until-complete).
 */
export const WORKERS_FREE_SUBREQUEST_LIMIT = 50;
/** Kept back for what the fetch shim cannot see: database sockets (runtime + worker pool) and slack. */
export const SUBREQUEST_RESERVE = 6;
/** Worst case for one Jolpica read before any is measured: admission, Jolpica, backoff, last-good. */
export const DEFAULT_READ_COST = 4;

export class SubrequestMeter {
  used = 0;
  /** Held by reads admitted but not finished (sibling reads start together, then spend). */
  private held = 0;
  private maxReadCost = DEFAULT_READ_COST;
  constructor(readonly limit: number = WORKERS_FREE_SUBREQUEST_LIMIT, readonly reserve: number = SUBREQUEST_RESERVE, readonly parent?: SubrequestMeter) {}
  /** Subrequests still available to this invocation's metered work (reads in flight hold their worst case). */
  remaining(): number { return this.limit - this.reserve - this.used - this.held; }
  /** The most expensive read measured so far (at least the documented worst case). */
  readCost(): number { return this.maxReadCost; }
  /** Records what one read actually cost. */
  observeRead(cost: number): void { if (Number.isFinite(cost) && cost > this.maxReadCost) this.maxReadCost = cost; }
  /** True while another read of the measured worst cost still fits. */
  fitsRead(): boolean { return this.remaining() >= this.maxReadCost; }
  /**
   * Runs one read if its worst case fits: that much is held while it runs (sibling reads
   * start together, then spend), and its own fetches are measured in a child meter so
   * overlapping reads do not inflate each other's cost. Returns `{ admitted: false }`
   * when the read must wait for the next invocation.
   */
  async runRead<T>(read: () => Promise<T>): Promise<{ admitted: true; value: T } | { admitted: false }> {
    if (!this.fitsRead()) return { admitted: false };
    const hold = this.maxReadCost;
    this.held += hold;
    const own = new SubrequestMeter(this.limit, this.reserve, this);
    try { return { admitted: true, value: await runMetered(own, read) }; }
    finally {
      this.held -= hold;
      this.observeRead(own.used);
    }
  }
  /** Counts one subrequest here and in every enclosing meter. */
  note(): void {
    this.used++;
    this.parent?.note();
  }
}

// One storage per process even when the shim and the app are bundled separately.
const key = Symbol.for('apex.subrequest-meter');
const holder = globalThis as typeof globalThis & { [key]?: AsyncLocalStorage<SubrequestMeter> };
const storage = (holder[key] ??= new AsyncLocalStorage<SubrequestMeter>());

/** Runs `work` with every fetch inside it counted against `meter`. */
export function runMetered<T>(meter: SubrequestMeter, work: () => T): T {
  return storage.run(meter, work);
}

/** The meter of the job this code runs in, if any. */
export function currentSubrequestMeter(): SubrequestMeter | undefined {
  return storage.getStore();
}

/** Called by the fetch shim for every outbound fetch. */
export function noteSubrequest(): void {
  storage.getStore()?.note();
}

/** A fetch that counts itself (the Workers shim; tests use it around a fake transport). */
export function meteredFetch(base: typeof fetch): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => { noteSubrequest(); return base(input, init); }) as typeof fetch;
}

/** The meter a cron invocation should run under: the Free plan limit on Cloudflare, none elsewhere. */
export function subrequestMeterFor(env: Readonly<Record<string, string | undefined>> = process.env): SubrequestMeter | null {
  return env.APEX_HOST === 'cloudflare' ? new SubrequestMeter() : null;
}
