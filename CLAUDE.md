# CLAUDE.md — Utir (repo: small-software-cloud)

Read this whole file before doing anything. It is the source of truth for how to work in this repo.
Update the "Current state" section at the end of every piece of work (see "Keeping this file current").

## What this is

Utir turns an app built by you or your AI into a live, private web app. Users deploy with the CLI
(`npx @utir/ssc deploy .`) or the MCP server; each app runs on Fly Machines behind our auth proxy, and
only people the owner shared it with can open it. Product name in all user-facing text is **Utir**
(never "Small Software Cloud", never invented names or domains).

- Dashboard: https://app.utir.dev  ·  API: https://api.utir.dev  ·  login hop: https://app.utir.dev/access
- Customer apps live on `*.fly.dev` (later `utir.si`). NEVER host customer apps under `utir.dev` (Clerk cookies live there).
- Planning and status: Notion "Handoff - read this first (Small Software Cloud)" and its "Utir — Work Board".

## Repo layout (absolute root: /Users/fenilpatel/dev/small-software-cloud)

| Path | What | Notes |
|---|---|---|
| `apps/api` | Express API (TypeScript) | **npm** + `apps/api/package-lock.json`; Docker build on Railway |
| `apps/api/src/routes` | HTTP routes | apps, appAccess, apiKeys, proxy, me, workspace, admin, activityAdmin, webhooks, intake, deployments, deployStream, health |
| `apps/api/src/lib` | core logic | appUrl (ONE app-URL normalizer), clerkSync, workspaceDelete, userDelete, reconcile, activityLog, watchdog, reaper, flyMetrics, flyNetwork, githubUrl, zipValidate, childEnv, safeErr, dbGuard, email/ |
| `apps/api/migrations` | SQL migrations 001…016 | run automatically on deploy (preDeployCommand) |
| `apps/api/scripts` | `run-suite.sh`, `run-tests.ts`, `test-server.ts`, `fixtures/` | test-only code lives ONLY here |
| `apps/api/src/scripts` | one-off ops scripts (e.g. `reconcile-deleted-orgs.ts`) | dry run by default |
| `apps/web` | Next.js 16 dashboard | **pnpm**; read `apps/web/AGENTS.md` (Next 16 differs from training data) |
| `apps/web/app/(auth)` | custom sign-in / sign-up / sso-callback / accept-invite | built on Clerk APIs, not Clerk UI |
| `apps/web/app/(dashboard)` | apps, app detail, keys, settings, admin | |
| `apps/web/app/(onboarding)` | create first workspace | `?new=1` for additional ones |
| `apps/web/lib` | api client + type guards, theme, safe-redirect, navigate (navigateHard), app-url, activity-events | |
| `apps/web/components` | dashboard, auth, brand, theme | reuse these; do not add a UI library |
| `apps/site` | utir.dev marketing site (Next.js 16, static export) | **pnpm**; no Clerk, no server code; `output:"export"` → `apps/site/out/` |
| `apps/proxy` | per-app auth proxy (no runtime deps) | image published with `apps/proxy/scripts/publish.sh <tag>`; never reuse a tag |
| `packages/cli` | `@utir/ssc` (command `ssc`) | publish ONLY via `scripts/publish-npm.sh` |
| `packages/mcp` | `@utir/ssc-mcp` | same |
| `packages/client` | shared client | |
| `docs/design/*/*.dc.html` | approved screen designs (dark + light) | match exactly; no new designs |
| `docs/security/dependency-decisions.md` | accepted dependency findings | |

## Environments

| | Local | Staging | Production |
|---|---|---|---|
| Git branch | feature branch | `staging` | `main` |
| Web / API | localhost | https://staging-app.utir.dev / https://staging-api.utir.dev | https://app.utir.dev / https://api.utir.dev |
| Database | Docker Postgres 18.6 `ssc-pg18-test` on 127.0.0.1:5433, db `ssc_test` | Railway env "staging" Postgres | Railway env "production" Postgres |
| Clerk | development instance | development instance | production instance |
| Fly org | — | `utir-staging` (proxy image copy: `ssc-proxy-image-staging`) | `personal` (proxy image: `ssc-proxy-image`) |
| Email (Resend) | off | off (no RESEND_API_KEY) | on, from notifications@mail.utir.dev |
| Alerts | — | Discord #staging | Discord alerts channel |

Railway: no config files (Config as Code ended 2026-12-01; `railway.toml` was removed 2026-11-23). Settings live in each
environment's service settings and must match in staging and production (only the branch differs): api Root Directory
`/apps/api`, Dockerfile builder, start `node dist/index.js`, pre-deploy `node dist/db/migrate.js` (migrations), health
check `/health` timeout 120 (checks the DB and gates deploys), restart on failure max 3; branch `staging` / `main`.
Change a setting in staging first, then production. Check with `railway config migrate status`. Web service has no root directory,
builds from repo root with Railpack (Node 20, pnpm 12.6.0 via packageManager, `pnpm install --frozen-lockfile`, `pnpm --filter web build`).

## How every change ships (no exceptions)

1. Claude Code works on a feature branch (`fix/...`, `feat/...`) created from up-to-date `main`.
2. Claude Code runs the full gate and reports it with counts. **Claude Code never commits, pushes, deploys or calls production.**
3. Fenil reviews, commits, pushes the feature branch, merges it into `staging`; Railway deploys staging.
4. Fenil tests on staging. Bugs go back to the same feature branch → staging again.
5. Only when staging is clean: merge `staging` into `main` (fast-forward). Railway deploys production.

## The gate (run all, report each with counts)

GitHub Actions runs the full gate automatically on push to `main`, `staging`, and `ci/**` branches, and on PRs to `main`/`staging` (`.github/workflows/ci.yml`). Still run it locally before marking work done.
CI secrets rule: the Clerk keys (`NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`) are passed ONLY to the web build step, never to typecheck, lint or tests (tests use fakes). They must be the Clerk development instance keys (the test keys), never the production (live) keys. The API job gets no secrets.
CI setup (api job): pnpm install --frozen-lockfile at root (workspace packages + apps/api deps), then pnpm --filter @ssc/client build (section J needs dist/zip.js), then flyctl 0.5.1 installed to ~/.local/bin with SHA-256 verification (section P + AF startup check at src/index.ts:38).

```
pnpm --filter web build
pnpm --filter web exec vitest run          # web tests (count must go up when web code changes)
bash apps/api/scripts/run-suite.sh         # API suite on Postgres 18.6 in Docker, must print Failed: 0
pnpm --filter web exec tsc --noEmit --incremental false
cd apps/api && npx tsc --noEmit --incremental false
pnpm --filter web lint                      # --max-warnings 0
ls **/*.bak                                 # must be none
git status                                  # only files for this task
```

- Run ONE suite at a time, in the foreground. Never start suites in the background or in parallel (they fight over port 4099).
- If the suite hangs, check `docker info` first; a hung Docker Desktop stalls everything.
- Local `tsc` with incremental can hide errors; always use `--incremental false`. The production web build also type-checks test files.
- **Always verify CI changes in a fresh clone**: `git clone ~/dev/small-software-cloud /tmp/ssc-ci-repro && cd /tmp/ssc-ci-repro && git switch ci/run-tests` then run the exact CI steps. Never commit or push from /tmp/ssc-ci-repro; delete it when done.

## Strict rules

**Git and deploys**
- Never commit, push, merge, deploy, publish to npm, or call production/staging APIs. Fenil does all of that.
- Never run `git checkout`, `git restore`, `git stash` or `git reset` on uncommitted work. To undo a temporary change, use the `.bak` copy.
- Confirm the branch with `git branch --show-current` before editing.
- Never edit or rename a migration that has run. New migration = next number. Say in the report if it rewrites data or takes long locks.
- After any `package.json` change run `pnpm install --lockfile-only` at the repo root (Railway uses a frozen lockfile).

**Security (Utir runs other people's code; a mistake is a breach)**
- Every security guard gets a test that fails when the guard is removed. Prove it with a mutation using the `.bak` method: copy the file to `.bak`, apply the mutation, run the suite once and SHOW the failing output, restore from `.bak`, delete the `.bak`. A mutation that leaves the suite green means a missing test.
- Org isolation: another org's resource returns 404, never 403 or data. Destructive and sharing actions need `org:admin` (Clerk session) or the `manage` key scope.
- Platform admin = Clerk ids in `PLATFORM_ADMIN_CLERK_IDS`; Clerk sessions only, API keys are never admin; admin routes return 404 to everyone else.
- The proxy fails closed. Apps without the proxy signature get suspended by the watchdog. Egress policy (DNS, 80, 443) is set before the first Machine.
- Never print, log, commit or paste secrets (keys, tokens, webhook URLs, DATABASE_URL). Do not read `.env` files. Logs carry error codes, not emails or names.
- Do not invent URLs, domains or package names. Shipped URLs are limited to api.utir.dev and app.utir.dev (tests enforce this).
- App URLs: `apps.subdomain` stores the full URL; always go through `apps/api/src/lib/appUrl.ts` (API) or `apps/web/lib/app-url.ts` (web). Never prefix `https://` yourself.
- Destructive decisions based on Clerk: only Clerk's explicit 404 `resource_not_found` means "deleted". Any other status, timeout or network error is an error; never delete on it.
- Test-only endpoints and shims exist ONLY in `apps/api/scripts/test-server.ts`, never under `apps/api/src`.
- Activity log (`activity_events`) is append-only and kept forever; only the erase-a-person path may remove data.

**Frontend**
- Match `docs/design` exactly, in dark, light and system modes (cookie `utir-theme`, CSS variables, Geist font). No new designs, no UI libraries.
- No Clerk prebuilt components except `AuthenticateWithRedirectCallback`. Use Clerk v7 APIs (`signIn.emailCode`, `signIn.sso`, `finalize`, reverification for sensitive actions). Check exact APIs in `node_modules` type definitions; never guess.
- After `setActive` that changes or loses the active workspace, navigate with `navigateHard` (Clerk's `redirectUrl` path can hang or get cancelled).
- Show plain error messages, never raw Clerk or server text. Guard API responses with the type guards in `apps/web/lib/api.ts`; contract fixtures come from the API suite.

**Reporting**
- Report root cause first, then the fix, then the gate table with counts, then each mutation with its failing output.
- Never claim tests passed that you did not run in this session. If something was not done, say so.
- Do not touch files unrelated to the task (see Working principles).

## Working principles (adapted from forrestchang/andrej-karpathy-skills, MIT, inspired by Andrej Karpathy)

1. **Think before coding.** State assumptions. If something is ambiguous, list the interpretations and ask instead of picking silently. If a simpler approach exists, say so. When confused, stop and name what is unclear.
2. **Simplicity first.** Minimum code that solves the asked problem. No speculative features, no abstractions for single use, no configurability nobody asked for. If 200 lines could be 50, rewrite it.
3. **Surgical changes.** Touch only what the task needs. Match existing style. Do not "improve" or refactor neighbouring code; mention unrelated problems instead of fixing them. Remove only what your own change made unused. Every changed line should trace back to the request.
4. **Goal-driven execution.** Turn the task into checkable goals ("fix the bug" → "write a test that reproduces it, make it pass"). State a short plan with a check for each step, and loop until every check passes.

## Useful commands

- Free port 4099: `for p in $(lsof -nP -tiTCP:4099 -sTCP:LISTEN); do ps -p $p -o command= | grep -q test-server && kill $p; done`
- Ops scripts run inside the Railway container (no secrets on the Mac): `railway ssh --service api --environment <staging|production>` then `node dist/scripts/<script>.js` (dry run first). The image has no curl; use `node -e` with fetch.
- Staging test deploy without touching the production CLI login: `read -s "SSC_API_KEY?key: "; export SSC_API_KEY; export SSC_API_URL=https://staging-api.utir.dev; npx @utir/ssc deploy . --name <name>; unset SSC_API_KEY SSC_API_URL`
- New proxy image: publish with `apps/proxy/scripts/publish.sh <tag>`, then copy the same digest to staging with `crane copy registry.fly.io/ssc-proxy-image@sha256:<d> registry.fly.io/ssc-proxy-image-staging:<tag>`; update `PROXY_IMAGE` in both Railway environments.

## Known gotchas

- Next.js 16: `proxy.ts` replaces `middleware.ts`; `cookies()` is async.
- Clerk's ClerkProvider calls `router.refresh()` after every `setActive`. If the current URL has Clerk ticket params, that re-fetch triggers a Clerk handshake redirect → RSC fetch fails → full reload → loop. Always call `history.replaceState` to strip ticket params BEFORE calling `setActive`. Use `setActive({ organization, redirectUrl: "/apps" })` for normal switches and `navigateHard` after deletions.
- Clerk membership lists are paginated (default 10); always page. `getOrganizationMemberships` uses `pageSize`/`initialPage` (ClerkPaginationParams) and returns `total_count` (not `totalCount`).
- A used invitation link arrives at `/accept-invite` as `?__clerk_status=sign_in&org=<orgId>` with NO `__clerk_ticket` — FAPI consumed the ticket and redirected back. `TicketStatus` values are `sign_in | sign_up | complete`. The `!ticket + clerkStatus` branch in `page.tsx` handles this.
- `DashboardShell` reads `?org=` on mount to verify/switch the active org after a fresh accept-invite flow. Guard: `org-activate-v1:<orgId>` sessionStorage key prevents loops when `navigateHard("/apps")` re-renders the shell.
- flyctl in the API image is pinned (0.5.1); deploy args stay `deploy --remote-only --ha=false --depot=false --app <name> --yes` with CI=true. `--depot=false` forces Fly's own remote builder (Depot caused a 757 s layer-push stall).
- Fly images are private per org (that is why staging has its own proxy image copy).
- Watchdog Discord alert `metrics_unavailable ETIMEDOUT` = Fly Prometheus was slow; act only if it persists.
- Railway deploy settings are in the dashboard, not the repo. If migrations stop running, check the api pre-deploy command first.
- Fly org token for Railway expires 2027-02-09: renew before then.
- Fly Machine Update API is `POST /v1/apps/{app}/machines/{id}` — not PUT. PUT returns 404.
- Fly test stubs must mirror Fly's documented methods and paths; a stub that accepts anything hides real 404s. Use `FLY_API_BASE=http://localhost:${_testPort}` in test-server.ts and add HTTP routes for each Fly path so the wrong method is rejected by the stub, not silently accepted.

## Current state (update at the end of every task)

- Last updated: 2026-11-29. Tests: API 1465 + SR stall tests (CI on staging gives the combined count), web 466, proxy 50.
- Last updated: 2026-11-30. Tests: API 1484, web 471.
- Live: auth (Google, GitHub, email code), workspaces (create, switch, delete with full cleanup), apps, sharing with invite emails, API keys with scopes, account settings (profile, emails, connected accounts, sessions, reverification, delete account), admin overview and activity, kill switch, watchdog, staging environment. Workspace members and roles (feat/workspace-members, merged to staging). UI polish (feat/ui-polish, merged to staging). Build logs (feat/app-logs, merged to staging). Environment variables (feat/app-env, merged to staging).
- Branch feat/runtime-logs (PHASE A): migration 019 `app_runtime_logs` table (bigserial PK, app_id FK, ts, instance, region, level, line, bytes). `POST /internal/logs/ingest` (bearer token constant-time compare, LOG_INGEST_TOKEN env var, 5 MB limit, JSON array + NDJSON, proxy-line drop, scrub+truncate, batch INSERT, 6000 lines/min per-app rate limit). Reaper: `reapOldRuntimeLogs()` (30 days) + `reapRuntimeLogsBySize()` (100 MB per-app cap, delete oldest to fit). `GET /v1/apps/:id/runtime-logs` (cursor pagination, newest first). `GET /v1/apps/:id/runtime-logs/stream` (SSE fetch-based tail, backfill 100, 1 s poll, 15 s heartbeat, 30 min timeout, 5-concurrent cap per user/key → 429). Web: `LogsSection` component on app detail page with Build | Runtime tabs; Runtime tab shows live tail with pause/resume, load older, status indicator; Build tab shows latest deployment's build log inline. SSE ping/poll/concurrent intervals configurable via env overrides (`RUNTIME_LOG_STREAM_PING_MS_OVERRIDE`, `RUNTIME_LOG_STREAM_POLL_MS_OVERRIDE`, `RUNTIME_LOG_STREAM_MAX_CONCURRENT_OVERRIDE`); rate limit configurable via `RATE_LIMIT_MAX_LINES_OVERRIDE`. All four overrides gated by `testOverride()` helper (`apps/api/src/lib/testOverride.ts`): honours override only when `SSC_TEST=1` AND value parses to finite int ≥ 1 — NaN-safe, prod-safe. Test endpoints: `/test/set-stream-ping-ms`, `/test/set-stream-poll-ms`, `/test/set-stream-max-concurrent`, `/test/set-rate-limit-max-lines`. RL tests: RL-8a backfill, RL-8b live row, RL-8c heartbeat, RL-8d 429 cap, RL-8e slot freed; RL-11 rate limit excess; RL-12 NDJSON; RL-13 unknown app; RL-14 malformed; RL-15 truncation; RL-16 413; RL-17 access matrix (7 cases); RL-TG1 prod-start (spawns dist/index.js without SSC_TEST, override=100 ignored, 6th stream still 429); RL-TG2 non-numeric override → default; RL-TG-M mutation (remove SSC_TEST guard → RL-TG1 fails). Mutations: (a) RL-M1 remove token check → wrong token accepted; (b) RL-M2 remove proxy filter → proxy line accepted; (c) RL-M3 remove scrubbing → token leaks; (d) RL-M4 remove org check on read → cross-org access; (e) RL-M5 remove stream cap → 6th stream not 429; (f) RL-TG-M remove SSC_TEST guard in testOverride.ts → override leaks to prod. Gate: API 1464/0, web 466/0, typecheck clean, lint clean.
- Gotcha: `POST /internal/logs/ingest` MUST be mounted BEFORE `app.use(express.json())` in both `index.ts` and `test-server.ts` — it handles its own raw body accumulation. Same rule as `/v1/webhooks`.
- LOG_INGEST_TOKEN env var added to `.env.example`; set to a random secret (openssl rand -hex 32) in Railway. Leave empty to disable ingestion (returns 503).
- Branch feat/runtime-logs (PHASE B): Proxy now routes all output through `apps/proxy/src/logger.ts`; every stdout/stderr line is prefixed with `[ssc-proxy] `. `infra/log-shipper/` added (fly.toml, utir.toml Vector HTTP sink, README). RL-18: Vector json-codec batch shape accepted. Proxy tests: 50/0. API: 1465/0, web 466/0, typecheck clean, lint clean.
- Branch feat/runtime-logs (PHASE C — fix parseEvent): Vector sends nested JSON (`ev.fly.app.name`, `ev.fly.region`, `ev.log.level`) not flat dotted keys — every real event was counted malformed and accepted=0. Fix: `getNestedStr()` helper (nested path → flat dotted fallback) in `logIngest.ts`; `fly.region` is at `ev.fly.region` not `ev.fly.app.region`. Fixture: `apps/api/scripts/fixtures/vector-event.json` (captured from `vector tap` on staging shipper 2026-11-30). RL-18 replaced: 18a nested real event → accepted=1, stored line/instance/region/level correct; 18b builder event (fly-builder-*) dropped=1, malformed=0; 18c flat-key fallback accepted=1. RL-M9: revert to flat-only → 18a fails (malformed=1). Gate: API 1484/0, web 471/0, typecheck clean, lint clean.
- Branch ci/run-tests: `.github/workflows/ci.yml` (fourth pass). Gate: API 1391/0, web 437/0, typecheck clean, lint clean.
- Branch fix/unique-workspace-names: duplicate workspace name guard. Gate: API 1412/0, web 459/0.
- Branch fix/workspace-limits: per-workspace limits on apps and deploys. `deployLimits.ts`: `parseEnvInt(envVar, default)` helper (returns default when env var missing/empty/non-numeric/< 1 — never lets a bad value disable a limit); `checkDeployLimits(orgId)` (concurrent 3/429, hourly 10/429 via `d.created_at`, daily configurable/429 via `d.created_at` — queued rows have `started_at=NULL` but `created_at` is always set); `checkAppCount(orgId, client)` — counts apps where `deleted_at IS NULL AND (NOT EXISTS deployments OR EXISTS non-failed deployment)` — apps whose every deploy failed do NOT occupy a slot; `withOrgAppLock<T>(orgId, fn)` (`SELECT … FOR UPDATE` on orgs row serialises concurrent new-app creates). `intake.ts`: new apps go through `withOrgAppLock` → `checkAppCount` → `createAppAndDeployment`; redeployments skip the lock. SAVEPOINTs in INSERT retry loop prevent aborted-transaction state on slug collision. `MAX_APPS_PER_WORKSPACE` (default 3), `MAX_DEPLOYS_PER_WORKSPACE_PER_DAY` (default 30), `UNLIMITED_WORKSPACE_IDS` added to `.env.example`. Test endpoints: `/test/set-workspace-limits`, `/test/set-app-count-delay-ms`, `/test/get-workspace-limits`, `/test/set-raw-env` (sets any env var to a raw string — used by WL-7). Tests: F2 (3 no-deploy apps at cap → 403), F3 (3 all-failed apps → 202; do not count), WL-1…WL-5 with try/finally limit resets, WL-6 (queued deploys count toward daily), WL-7 (empty/non-numeric env → default=3 still blocks), WL-8 (all-failed app → free slot), WL-9 (no-deploy app → occupies slot). Final app-count SQL: `WHERE org_id=$1 AND deleted_at IS NULL AND (NOT EXISTS (SELECT 1 FROM deployments WHERE app_id=apps.id) OR EXISTS (SELECT 1 FROM deployments WHERE app_id=apps.id AND status != 'failed'))`. Gate: API 1606/0, web 479/0, typecheck clean, lint clean.
- Branch feat/static-build: `static-build` app kind (Vite, CRA, etc.). `appDetector.ts`: new `AppType` variant `{ kind:"static-build"; packageManager; outputDir }`. Detection rule (checked before "no start script" error): package.json has `build` script AND no `start`/`start:prod`/`main` → static-build; outputDir=`dist` if vite in deps or `vite.config.*` present, `build` if react-scripts in deps, else `dist`. Error message updated to mention build option. `dockerfileGen.ts`: `staticBuildDockerfile(pm, outputDir)` — two-stage Dockerfile: stage 1 node:20-alpine (install with lockfile/fallback, `npm/pnpm/yarn run build`), stage 2 nginx:alpine with `COPY --from=build /app/<outputDir>` and SPA fallback nginx conf; `spaNginxConfig()` uses `try_files $uri $uri/ /index.html`; `NGINX_SPA_CONF_FILE="ssc-nginx-spa.conf"`; `STATIC_BUILD_DOCKERIGNORE=.git\nnode_modules\n`; RUN test checks output dir exists and prints "Build finished but <dir>/ was not found. Set the output folder..." on failure. Static kind unchanged. Tests: L8 (vite devDep → dist), L9 (vite.config.ts → dist), L10 (react-scripts → build), L11 (pnpm lock → pm=pnpm), L12 (build+start → node), L13 (no start/no build → error mentions build), L14 (npm two-stage snapshot + SPA fallback), L15 (pnpm frozen-lockfile), L16 (yarn frozen-lockfile), L17 (static kind unchanged), L18 (unknown bundler → dist default). Gate: API 1629/0, web 479/0, typecheck clean, lint clean.
- Branch feat/admin-lists: admin list endpoints + web. Gate: API 1412/0, web 459/0.
- Branch chore/npm-0.2.0: bumped @utir/ssc and @utir/ssc-mcp to 0.2.0. Gate: API 1391/0, web 437/0.
- Branch fix/deploy-stall-retry: `runFlyctlDeploy` in `deployRunner.ts` now tracks last output time; a stall watcher fires after `DEPLOY_STALL_SILENCE_MS` (default 180 s), sends SIGINT to the process group and schedules SIGKILL after 20 s, resolves "stalled". First stall → SSE "Fly's image registry stalled. Retrying the build once…" + retry via second `runOnce()`; second stall → `DeployError("timeout", "Fly's image registry did not respond. Please deploy again.")`. Normal failure (non-zero exit) → no retry, stage=deploy. `stallCheckMs` = 50 ms in tests (SSC_TEST=1). `getDeployStallSilenceMs()` reads `DEPLOY_STALL_SILENCE_MS`. `test-server.ts`: stall/stall_once flyctl modes, `stallSilenceMs` in `set-deploy-timeouts`, `GET /test/flyctl-deploy-spawn-count`, `POST /test/reset-flyctl-spawn-log`. Tests: 27 new (SR-1 … SR-4 + SR-M1/M2/M3). Added `--depot=false` to `flyArgs` (Depot caused 757 s layer-push stall in staging; plain Fly remote builder is ~15 s). Section P adds `--depot` to required-flags check; AE4 asserts `--depot=false` in deploy argv; AE-M1 mutation drops it → AE4 fails. flyctl 0.5.1 recognises `--depot` (verified). Gate: API 1442/0, web 459/0, typecheck clean, lint clean.
- Branch feat/runtime-logs: runtime log streaming (SSE). Server: "newest wins" eviction + double-release guard + heartbeat failure slot release. Client: single stream per tab, exponential backoff (1s→30s+jitter), abort on hidden, reconnect on visible, 429 error message. Root cause of server crash: `const pingTimer/pollTimer/timeoutTimer` declared after `await pool.query(backfill)` had TDZ; fixed by declaring as `let` before `cleanup()`. cleanup() body wrapped in try/catch (logs via safeErr, never rethrows). Backfill delay test hook (`RUNTIME_LOG_STREAM_BACKFILL_DELAY_MS_OVERRIDE`) forces the race; RL-TDZ regression test verifies server survives. RL-M8 mutation removes "newest wins" → RL-9b fails. Gate: API 1477/0, web 471/0, web build clean, typecheck clean, lint clean. Mutations all pass.
- Last updated: 2026-11-30. Tests: API 1565, web 479.
- Live: auth (Google, GitHub, email code), workspaces (create, switch, delete with full cleanup), apps, sharing with invite emails, API keys with scopes, account settings (profile, emails, connected accounts, sessions, reverification, delete account), admin overview and activity, kill switch, watchdog, staging environment. Workspace members and roles (feat/workspace-members, merged to staging). UI polish (feat/ui-polish, merged to staging). Build logs (feat/app-logs, merged to staging). Environment variables (feat/app-env, merged to staging).
- Branch ci/run-tests: `.github/workflows/ci.yml` (fourth pass). `api` job: pnpm workspace install + `npm ci` in apps/api + `pnpm --filter @ssc/client build` + flyctl 0.5.1 SHA-256 → typecheck → `run-suite.sh`. `run-tests.ts` `callMcpTool` crash guard (`crashed: true`). Two fresh-clone fixes: (1) `withCliNodePath()` helper adds `node_modules/.pnpm/node_modules` to `NODE_PATH` ONLY in CLI/MCP child process envs (Y2, AA5, AD `run()`, AH `runCli`, AH `callMcpTool`) — `npm ci` overwrites pnpm's tsx shim (which set NODE_PATH) with a plain symlink, breaking `@ssc/client` resolution; NODE_PATH is NOT exported globally so the API under test cannot load pnpm-store-only packages; (2) `makeProdEnv`/`makeAjEnv` now set `CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsubG9jYWxob3N0JA"` — without it clerkMiddleware throws 500 on /health, causing AF0/AF1b/AJ5c to timeout. Mutation proof: `require("commander")` inside health.ts handler (pnpm-store-only) → suite fails with "Cannot find module 'commander'" from test-server.ts (which imports healthRouter), confirming no NODE_PATH leak to API. `spawnAndPollHealth` and AJ5c inline spawn capture stdout+stderr and print last 40 lines on failure. Fresh-clone gate: API 1391/0, web 437/0, typecheck clean, lint clean.
- Branch fix/unique-workspace-names: `OnboardingClient.handleCreate` calls `checkDuplicateName` (paged `getOrganizationMemberships`, `pageSize`/`initialPage`/`total_count`) before `createOrganization`. Duplicate (trimmed, case-insensitive) → "You already have a workspace with this name." error; membership load failure → "Could not load your workspaces." error. No other create/rename path exists in app code (confirmed: `createOrganization` only in `OnboardingClient`; `updateOrganization` only in Clerk node_modules). Tests: 5 new (exact match, different case + spaces, page-2 duplicate, unique name proceeds, membership fail). Mutation: remove duplicate check → 4 tests fail.
- Repo search: `createOrganization` in app source: only `apps/web/app/(onboarding)/onboarding/OnboardingClient.tsx`. `updateOrganization`/rename: not present in app source.
- Branch feat/admin-lists: `GET /v1/admin/users` (search by email, page+limit, max 100, C7 404 guard) and `GET /v1/admin/workspaces` (search by name, includes deleted workspaces with `deleted=true` flag, C7 404 guard) added as `adminUsersRouter` / `adminWorkspacesRouter` exported from `admin.ts`, mounted in `index.ts` and `test-server.ts` BEFORE `adminRouter`. `GET /v1/admin/apps` extended with optional `?search`+`?page`+`?limit`; without `page` returns existing flat array (backwards compat). LIKE wildcards escaped. Web: `/admin/users` (UsersClient), `/admin/workspaces` (WorkspacesClient with Deleted badge), `/admin/apps` (AppsClient with suspend dialog requiring reason 1-500 chars, Unsuspend with two-click confirm). Sidebar: added Users/Workspaces/Apps links. Mutations: (a) AU-M1 remove adminOnly on users endpoint → non-admin gets 200; (b) remove empty-reason guard → "Suspend app button is disabled" test fails. Gate: API 1412/0, web 459/0, typecheck clean, lint clean. apps table uses a PARTIAL unique index on `(org_id, slug) WHERE deleted_at IS NULL` — `ON CONFLICT (org_id, slug)` fails; use timestamp slug or plain INSERT in tests.
- Branch fix/deploy-stall-retry: `runFlyctlDeploy` in `deployRunner.ts` now tracks last output time; a stall watcher fires after `DEPLOY_STALL_SILENCE_MS` (default 180 s), sends SIGINT to the process group and schedules SIGKILL after 20 s, resolves "stalled". First stall → SSE "Fly's image registry stalled. Retrying the build once…" + retry via second `runOnce()`; second stall → `DeployError("timeout", "Fly's image registry did not respond. Please deploy again.")`. Normal failure (non-zero exit) → no retry, stage=deploy. `stallCheckMs` = 50 ms in tests (SSC_TEST=1). `getDeployStallSilenceMs()` reads `DEPLOY_STALL_SILENCE_MS`. `test-server.ts`: stall/stall_once flyctl modes, `stallSilenceMs` in `set-deploy-timeouts`, `GET /test/flyctl-deploy-spawn-count`, `POST /test/reset-flyctl-spawn-log`. Tests: 27 new (SR-1 … SR-4 + SR-M1/M2/M3). Added `--depot=false` to `flyArgs` (Depot caused 757 s layer-push stall in staging; plain Fly remote builder is ~15 s). Section P adds `--depot` to required-flags check; AE4 asserts `--depot=false` in deploy argv; AE-M1 mutation drops it → AE4 fails. flyctl 0.5.1 recognises `--depot` (verified). Three more fixes: (1) Dockerfile: `RUN mkdir -p /home/app/.fly && printf 'wire_guard_websockets: true\n' > /home/app/.fly/config.yml && chown -R app:app /home/app/.fly` — config key verified from `flyctl wireguard websockets enable` writing `wire_guard_websockets: true` to `~/.fly/config.yml`; X5 test asserts it; SR-M5 mutation removes the line → X5 fails. (2) `deployRunner.ts`: stall watcher guards with `if (!buildOutputStarted) return;` — `buildOutputStarted` is set in `handleChunk` when a line starts with `#` or contains "building image with"/"pushing layer" (case-insensitive) via `isBuildStartLine()`; prevents silent builder wake-up from being misclassified as stall; SR-5 test: silent 2 s then build line → succeeds; SR-M4 mutation removes guard → SR-5 fails. (3) `extractBuildFailureLine`: added `remote builder` and `WireGuard` patterns so those error lines appear in failure messages. `test-server.ts` stall/stall_once modes updated to output "==> Building image with Docker" (matches `isBuildStartLine`). Gate: API 1448/0, web 459/0, typecheck clean, lint clean.
- Branch chore/npm-0.2.0: bumped `@utir/ssc` and `@utir/ssc-mcp` from 0.1.1 → 0.2.0. Changed: `packages/cli/package.json`, `packages/mcp/package.json`, `packages/cli/src/index.ts` (`.version()`), `packages/cli/dist/index.js` (rebuilt), AK2b/AK4b assertions in `run-tests.ts`. Gate: API 1391/0, web 437/0, typecheck clean, lint clean.
- Branch fix/runtime-logs-platform: Migration 020 adds `source TEXT NOT NULL DEFAULT 'app'` to `app_runtime_logs`. Ingest: `stripAnsi()` strips ANSI escapes before classifying/storing; `classifySource(provider, stripped)` returns 'platform' if `provider != "app"` OR message matches 20 anchored PLATFORM_PATTERNS built from real captured events + production start list (incl. `/^ERROR pidfd_send_signal failed/i` added from staging feedback — arrives with ANSI colour codes like INFO/WARN lines); `fdaa:` does NOT classify — `replacePrivateIpv6` masks it only inside already-platform lines. Read API + SSE: default returns `source='app'` only; `?include_platform=1` returns all; both include `source` field; read API orders `ts DESC, id DESC`. Web Runtime tab: "Fly events" toggle (default off) clears lines + reconnects with `include_platform=1`; platform lines dimmed (opacity 0.5) + small "Fly" badge; lines sorted by ts (then id) on insertion. Scroll: `atBottomRef` (init true) + `containerRef` replace `bottomRef`; `useEffect` sets `container.scrollTop = container.scrollHeight` (no smooth) only when `atBottomRef.current`; `handleScroll` updates `atBottomRef` and clears `newLinesCount` on near-bottom; stream handler increments `newLinesCount` only when not at bottom; "↓ N new lines" sticky button clears count and jumps; toggle/clear resets `atBottomRef=true + newLinesCount=0`. Tests: 5 new scroll tests (initial backfill, follow, scrolled-up count, button jump, toggle both URLs + platform render). Mutations: (a) remove `atBottomRef.current` check → always-follow → scrolled-up test fails; (b) `el.scrollTo({ behavior:"smooth" })` → `TypeError: el.scrollTo is not a function` in jsdom → initial-backfill test fails. Gate: API 1558/0, web 479/0, web build clean, typecheck clean, lint clean.
- Branch feat/cli-runtime-logs (Phase C): `packages/client` — `RuntimeLogEntry` type + `getRuntimeLogs(appId, {before, limit, includePlatform})` (returns `{ logs, next_before }` from API) + `streamRuntimeLogs(appId, {after, includePlatform, signal, onLine})` (SSE named-event parser, reconnect with backoff 1s→30s+jitter, reset after 60s, `SSC_TEST=1 + STREAM_RECONNECT_DELAY_MS` override, never duplicates via `after=` on reconnect). `packages/cli` — `logs` gains `--runtime/-n/--follow/-f/--platform/--timestamps`; `-f` SIGINT exits 0; version bumped to 0.3.0. `packages/mcp` — `get_runtime_logs {app_id, lines(100), include_platform(false)}`; output wrapped in `=== BEGIN/END UNTRUSTED APP LOG OUTPUT ===` with notice; version bumped to 0.3.0. `apps/api/src/routes/apps.ts` — adds `testOverride("RUNTIME_LOG_STREAM_TIMEOUT_MS_OVERRIDE")` to stream timeout. `test-server.ts` — adds `POST /test/set-stream-timeout-ms`. `run-tests.ts` — AK2b/AK4b updated to 0.3.0; new section ARL (ARL-1…ARL-11b + ARL-M1/M2/M3). ARL-M2 mutation targets `packages/client/dist/client.js` (tsx uses compiled dist for `@ssc/client`). Gate: API 1594/0, web 479/0, typecheck clean, lint clean.
- Last updated: 2026-11-30. Tests: API 1594, web 479.
- Branch feat/site: `apps/site` added — Next.js 16 static export (`output:"export"`) marketing site. Stack: same as apps/web (Next.js 16.4.5, React 19.2.8, Tailwind v4 via `@tailwindcss/postcss`, Geist via `next/font/google`). No Clerk, no server code, no analytics, no cookies. Pages: `/` (landing), `/security`, `/docs`, `/privacy`, `/terms`. `NEXT_PUBLIC_APP_URL` env var for dashboard links. Security page claims backed by file:line code references. Privacy/Terms drafts with "Draft — pending legal review" banner and `[PLACEHOLDER]` fields. Build: `pnpm --filter site build` → `apps/site/out/` clean. Typecheck clean. Lint clean. No secrets or internal URLs in output.
- Branch fix/deps-archiver: archiver replaced by yazl (1 runtime dep: buffer-crc32) in packages/client/src/zip.ts and apps/api/scripts/run-tests.ts. archiver + @types/archiver removed from packages/client, packages/cli, packages/mcp, apps/api. esbuild --external flags updated (archiver→yazl). packages/cli and packages/mcp bumped to 0.3.1; AK2b/AK4b assertions updated. zip round-trip test added (packages/client/src/zip.test.ts, vitest). pnpm overrides in pnpm-workspace.yaml: cross-spawn >=7.1.1, minimatch >=11.0.8 (dev-only eslint chains). pnpm audit --prod: 0 vulns. pnpm audit: 0 vulns. API 1594/0.
- Branch fix/ci-pnpm: CI and local both use pnpm 12.6.0 via `"packageManager": "pnpm@12.6.0"` in root package.json; `pnpm/action-setup@v4` `with: version: 9` removed from both CI jobs so the action reads packageManager automatically; pnpm-lock.yaml regenerated with `--lockfile-only`; scoped minimatch override (`@typescript-eslint/typescript-estree>minimatch`) and cross-spawn `^7.1.1` override carried over from fix/deps-archiver. Gate: API 1594/0, web 479/0, typecheck clean, lint clean.
- Next (see Notion Work Board): weeks 5-6 security (CI scans, integration suite in CI, internal red team) → closed beta.
- Open: book the external pen test.

## Keeping this file current

At the end of every task, in the same feature branch, update "Current state" (date, what changed, test counts, what is next) and any section the task made wrong (new paths, new rules, new gotchas). Keep it short; history belongs in Notion, not here.
