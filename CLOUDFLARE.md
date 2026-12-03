# Apex on Cloudflare Workers (since 11 Nov 2026)

Vercel disabled the apex-f1 project (HTTP 402). Apex now runs at **https://apex.snappycrew.com**
(Worker `apex-f1`, Cloudflare account of snappycrew.com, Workers Free plan). The old
apex-f1-self.vercel.app link cannot be redirected.

## Deploy

```bash
cd apps/web
NEXT_PUBLIC_SITE_URL=https://apex.snappycrew.com APEX_HOST=cloudflare pnpm cf:deploy
```

`cf:deploy` = `opennextjs-cloudflare build` + `scripts/cf-fetch-shards.mjs` + `opennextjs-cloudflare deploy`.
Rollback: `npx wrangler versions list` then `npx wrangler rollback <id>`. Logs: `npx wrangler tail apex-f1`.

A build reads Jolpica hard; if it answers 429 the affected prerenders ship their honest
"unavailable" state and regenerate at runtime. Avoid two builds within an hour.

## What runs where

| Piece | Cloudflare |
|---|---|
| Next.js 16.4.6 app | OpenNext 1.20.16, entry `apps/web/cf-worker.ts` |
| ISR pages + fetch data cache | `open-next.config.ts`: isolate memory, then Cache API (pages), then the build copy in static assets (fetch entries in 16 shards). No KV: the Free plan allows 1,000 KV writes a day for the whole account |
| Tag cache | none (each lookup would cost a subrequest; Free plan = 50 per request). `revalidateTag` only clears the local isolate; pages refresh on their own `revalidate` times |
| Time-based ISR refresh | Durable Object `DOQueueHandler` |
| Vercel crons (jolpica-nightly 03:00, youtube-sync 04:00, newsletter-blast Fri 06:00 UTC) | Cron Triggers in `wrangler.jsonc`, run by `cf-worker.ts` with `Bearer CRON_SECRET` |
| Other refresh jobs | GitHub Actions as before; repo variable `APEX_SITE_URL=https://apex.snappycrew.com`, secret `CRON_SECRET` (same value as the Worker) |
| `redirect: 'error'` fetches | `cf-fetch-shim.ts` (Workers only accept follow/manual) |
| Client IP for rate limits | `CF-Connecting-IP` when `APEX_HOST=cloudflare` (`lib/rate-limit.ts`) |
| Redis key scope | `APEX_ENV=production` (no `VERCEL_ENV` on Cloudflare) |
| Framing | unchanged `next.config.ts`: public pages `frame-ancestors 'self' https://snappycrew.com https://www.snappycrew.com`; `/admin*`, `/api/admin/*` DENY + `'none'` |
| `*.workers.dev` copy | `X-Robots-Tag: noindex` |

## Worker secrets (names only)

Set 11 Nov: `CRON_SECRET` (new), `PREDICTION_COOKIE_SECRET` (new), `ADMIN_SESSION_SECRET` (new),
`UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`.

Missing (checked 2026-12-03; every value exists in the owner's `.secrets/production.env`):

| Name | Powers | Free? | How to set |
|---|---|---|---|
| `DATABASE_URL`, `DATABASE_WORKER_URL` | predictions, articles, admin desk, stored race facts and videos, cron leases/history | Supabase Free | **Not as secrets.** Hyperdrive bindings `HYPERDRIVE_RUNTIME` / `HYPERDRIVE_WORKER` (section "Database"); a direct URL on the Worker is refused on purpose |
| `YOUTUBE_API_KEY` | video sync (`youtube-sync`: Refresh videos workflow + 04:00 trigger), live channel names | yes (Data API, 10,000 units/day; a run uses about 11) | secret |
| `ADMIN_USERS_JSON`, `ADMIN_MFA_SECRETS_JSON` | `/admin` sign-in (named admin + TOTP; also needs Redis) | yes | secret (values are literal JSON) |
| `GUARDIAN_API_KEY` | news: The Guardian | yes (developer key, non-commercial) | secret |
| `NEWSDATA_API_KEY` | news: NewsData.io | yes (200 requests/day) | secret |
| `GNEWS_API_KEY` | news: GNews | yes (100/day, 12 h delay) | secret |
| `CURRENTS_API_KEY` | news: Currents | yes (free tier) | secret |
| `NEWSAPI_KEY` | news: NewsAPI.org | free, but the developer plan **forbids production use** (`packages/api-client/src/newsapi/client.ts`) | owner decision; leave unset to stay within its licence |

Set each from `apps/web` without the value ever reaching the screen or shell history:

```bash
S="$HOME/Documents/Formula 1/.secrets"
envval() { node -e 'const [f,k]=process.argv.slice(1);for(const l of require("fs").readFileSync(f,"utf8").split("\n")){const m=/^\s*(?:export\s+)?([A-Za-z_]\w*)=(.*)$/.exec(l);if(m&&m[1]===k){let v=m[2].trim();if(/^(["\x27]).*\1$/.test(v))v=v.slice(1,-1);process.stdout.write(v);process.exit(0)}}process.exit(3)' "$S/production.env" "$1"; }
for name in YOUTUBE_API_KEY ADMIN_USERS_JSON ADMIN_MFA_SECRETS_JSON GUARDIAN_API_KEY NEWSDATA_API_KEY GNEWS_API_KEY CURRENTS_API_KEY; do
  envval "$name" | npx wrangler secret put "$name"
done
```

## Database (Supabase Postgres through Hyperdrive)

Why (measured 2026-12-03 with `wrangler dev --local` against the production pooler, read-only `SELECT 1`):

| Route from the Worker | Result |
|---|---|
| Direct socket, postgres.js Cloudflare build | TLS refused: `startTls()` takes no CA, Supabase Root 2021 CA is not publicly trusted |
| Direct socket, postgres.js Node build (what Next bundles into the Worker) | hangs, `CONNECT_TIMEOUT` after 15 s |
| Hyperdrive binding, `sslmode=verify-full` + Supabase CA (local mode) | `SELECT 1` OK in about 1.3 s; app code (`pingDatabase`, jobs role) OK on successive requests |
| Same binding without the CA | refused (verification is real) |
| Old design: one client kept across requests | second request hangs (Workers sockets cannot cross requests) |

So: two Hyperdrive configs (Free plan: 10 configs, about 20 origin connections each, queries per day limited),
`sslmode verify-full` with the uploaded CA, **caching disabled** (read-after-write for predictions, leases),
origin = Supavisor **session** pooler (port 5432, IPv4; Cloudflare recommends a non-transaction-pooled origin).
`packages/db/src/client.ts` opens one client per role per request from the binding (named statements, no TLS on
the in-runtime hop), `cf-worker.ts` exposes a present binding as `DATABASE_URL` / `DATABASE_WORKER_URL` markers
so every "is the database configured?" check stays truthful. Without the bindings everything shows its honest
unavailable state and `/api/health` reports `database: not-configured` (production: `down`, 503).

Phase 2, from `apps/web` (uses `envval` and `S` from above):

```bash
urlpart() { envval "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const u=new URL(s);process.stdout.write({host:u.hostname,user:decodeURIComponent(u.username),password:decodeURIComponent(u.password),database:u.pathname.slice(1)}[process.argv[1]])})' "$2"; }
npx wrangler cert upload certificate-authority --ca-cert "$S/supabase-prod-ca-2021.crt" --name supabase-root-2021-ca
CA_ID=<certificate id printed above>
for role in RUNTIME WORKER; do
  var=$([ $role = RUNTIME ] && echo DATABASE_URL || echo DATABASE_WORKER_URL)
  npx wrangler hyperdrive create "apex-$(echo $role | tr A-Z a-z)" \
    --origin-host "$(urlpart $var host)" --origin-port 5432 --database "$(urlpart $var database)" \
    --origin-user "$(urlpart $var user)" --origin-password "$(urlpart $var password)" \
    --ca-certificate-id "$CA_ID" --sslmode verify-full --caching-disabled --origin-connection-limit 5
done
```

Then put the two printed ids into the commented `hyperdrive` block of `wrangler.jsonc`, uncomment it, build and deploy.
Check: `/api/health` shows `database: ok`; Refresh videos runs green. Local `wrangler dev` / `opennextjs-cloudflare preview`
with the block uncommented needs `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_RUNTIME` and `..._WORKER`
(the pooler URL on port 5432 with `?sslmode=verify-full&sslrootcert=<absolute path of the CA file>`).

Known limits: every page request that reads the database opens one socket per role (Free plan: 50 subrequests,
6 open connections); the Free plan's 10 ms CPU limit already rejects some page renders (`exceededCpu` in
`wrangler tail`), and a database connection adds CPU. Production role timeouts (`packages/db/security/0006`)
are not applied yet (`statement_timeout` reads `2min`); transactions still set their own limits.

## Video sync and "not configured"

`/api/cron/youtube-sync` needs the YouTube key **and** the database (it stores what it reads; pages show the stored
snapshot). Missing either, it answers HTTP 503 `{ ok:false, reason:"not-configured", retryable:false, missing:[...] }`
and reads nothing. The Refresh videos workflow therefore stays red until both are configured, on purpose. To switch
video sync off deliberately, disable the workflow (`gh workflow disable refresh-videos.yml`) so runs show as
skipped rather than green or red.

Unused resources made during the move (kept): KV namespace `apex-cache` (ee608fa7...), D1 `apex-tag-cache`.
