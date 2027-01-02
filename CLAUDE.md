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
| `apps/api/src/lib` | core logic | appUrl (ONE app-URL normalizer), clerkSync, workspaceDelete, userDelete, reconcile, activityLog, watchdog, reaper, flyMetrics, flyNetwork, betaAccess, githubUrl, zipValidate, childEnv, safeErr, dbGuard, email/ |
| `apps/api/migrations` | SQL migrations 001…031 | run automatically on deploy (preDeployCommand) |
| `apps/api/scripts` | `run-suite.sh`, `run-tests.ts`, `test-server.ts`, `fixtures/` | test-only code lives ONLY here |
| `apps/api/src/scripts` | one-off ops scripts (e.g. `reconcile-deleted-orgs.ts`) | dry run by default |
| `apps/web` | Next.js 16 dashboard | **pnpm**; read `apps/web/AGENTS.md` (Next 16 differs from training data) |
| `apps/web/app/(auth)` | custom sign-in / sign-up / sso-callback / accept-invite | built on Clerk APIs, not Clerk UI |
| `apps/web/app/(dashboard)` | apps, app detail, keys, settings, admin | |
| `apps/web/app/(onboarding)` | create first workspace | `?new=1` for additional ones |
| `apps/web/lib` | api client + type guards, theme, safe-redirect, navigate (navigateHard), app-url, activity-events | |
| `apps/web/components` | dashboard, auth, brand, theme | reuse these; do not add a UI library |
| `apps/site` | utir.dev marketing site (Next.js 16, static export) | **pnpm**; no Clerk, no server code; consent-based analytics; `output:"export"` → `apps/site/out/`; home page in `components/home` |
| `apps/proxy` | per-app auth proxy (no runtime deps) | image published with `apps/proxy/scripts/publish.sh <tag>`; never reuse a tag |
| `packages/cli` | `@utir/ssc` (command `ssc`) | publish ONLY via `scripts/publish-npm.sh` |
| `packages/mcp` | `@utir/ssc-mcp` | same |
| `packages/client` | shared client | |
| `packages/analytics` | posthog-js behind our consent check and allowlist, for web and site | private, TypeScript source (`transpilePackages`) |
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
builds from repo root with Railpack (Node 20, pnpm 12.10.0 via packageManager, `pnpm install --frozen-lockfile`, `pnpm --filter web build`).

## How every change ships (no exceptions)

1. Claude Code works on a feature branch (`fix/...`, `feat/...`) created from up-to-date `staging`.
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
(cd apps/proxy && npm test)
pnpm --filter @utir/ssc test ; pnpm --filter @ssc/client test ; pnpm --filter @ssc/analytics test
pnpm --filter site build                    # plus test, tsc and lint, when apps/site changes
bash scripts/security-check.sh              # semgrep, pnpm audit, gitleaks: 3/3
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
- The proxy fails closed. It checks open connections again every 10 s (answers are cached 60 s) and closes those of
  removed people; signing out closes that session's. Apps without the proxy signature get suspended by the watchdog. Egress policy is set before the first Machine: DNS, 80, 443, plus the database ports 5432, 6543, 3306, 27017, 6379 for apps created since 2026-11-12 (own network per workspace).
- Never print, log, commit or paste secrets (keys, tokens, webhook URLs, DATABASE_URL). Do not read `.env` files. Logs carry error codes, not emails or names.
- Secret files are never uploaded, whatever `.gitignore` says (`SECRET_FILES` in `packages/client/src/zip.ts`), nor served by
  static sites (same list in `dockerfileGen.ts`).
- Do not invent URLs, domains or package names. Shipped URLs are limited to api.utir.dev and app.utir.dev (tests enforce this).
- App URLs: `apps.subdomain` stores the full URL; always go through `apps/api/src/lib/appUrl.ts` (API) or `apps/web/lib/app-url.ts` (web). Never prefix `https://` yourself.
- Destructive decisions based on Clerk: only Clerk's explicit 404 `resource_not_found` means "deleted". Any other status, timeout or network error is an error; never delete on it.
- Test-only endpoints and shims exist ONLY in `apps/api/scripts/test-server.ts`, never under `apps/api/src`.
- Activity log (`activity_events`) is append-only and kept forever; only the erase-a-person path may remove data.

**Frontend**
- Match `docs/design` exactly, in dark, light and system modes (cookie `utir-theme`, CSS variables, Geist font). No new designs, no UI libraries.
  The utir.dev home page is its own approved design (`apps/site/components/home`).
- No Clerk prebuilt components except `AuthenticateWithRedirectCallback`. Use Clerk v7 APIs (`signIn.emailCode`, `signIn.sso`, `finalize`, reverification for sensitive actions). Check exact APIs in `node_modules` type definitions; never guess.
- After `setActive` that changes or loses the active workspace, navigate with `navigateHard` (Clerk's `redirectUrl` path can hang or get cancelled).
- Text contrast is at least 4.5 (`contrast.test.ts` in web and site). On a filled red, green or blue background use `--btn-fg`, never white;
  on `--surface-3`/`-4` use `--fg-2`, never `--fg-3`. No inline `outline: "none"` on anything reachable by keyboard.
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
- Convert remaining kind='clerk' invitations to Utir-managed (own-kind) flow: `railway ssh --service api --environment staging` then `node dist/scripts/convert-clerk-invitations.js` (dry run), then `node dist/scripts/convert-clerk-invitations.js --apply`. Do staging first, then production. Idempotent — safe to run twice. Script skips rows where the invitee is already a current workspace member (marks them revoked instead of sending email).
- Clean up stale users (our users table has a clerk_user_id that Clerk returns 404 for): `railway ssh --service api --environment staging` then `node dist/scripts/cleanup-stale-members.js` (dry run shows counts including apps owned per user), then `node dist/scripts/cleanup-stale-members.js --apply`. Do staging first, then production. Idempotent. The script is DB-only: it NEVER calls any Clerk write endpoint (DELETE/POST/PATCH). Only an HTTP 404 with resource_not_found makes a user stale — any other Clerk error skips the user and blocks --apply so a live user is never accidentally removed. Apps owned by a stale user are KEPT: owner_id is set to NULL so the app continues running. Workspaces are not deleted even when the stale user was the sole member.
- Staging test deploy without touching the production CLI login: `read -s "SSC_API_KEY?key: "; export SSC_API_KEY; export SSC_API_URL=https://staging-api.utir.dev; npx @utir/ssc deploy . --name <name>; unset SSC_API_KEY SSC_API_URL`
- New proxy image: publish with `apps/proxy/scripts/publish.sh <tag>`, then copy the same digest to staging with `crane copy registry.fly.io/ssc-proxy-image@sha256:<d> registry.fly.io/ssc-proxy-image-staging:<tag>`; update `PROXY_IMAGE` in both Railway environments (staging env → `ssc-proxy-image-staging` digest; production env → `ssc-proxy-image` digest — the API startup guard rejects a cross-org mismatch).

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

**Tests and tooling**
- The suite runs the compiled client: run `pnpm --filter @ssc/client build` after changing `packages/client/src`.
- `pnpm install` at the root also changes `apps/api/node_modules`; run `npm ci` in `apps/api` afterwards, like CI does.
- The suite mutates source files itself. Never run another check on them at the same time, compare a checksum of the
  sources before and after, and make sure no `.bak` is left. Mutated code must compile, or the result proves nothing.
- Z5 (static guard) also matches comments in `src/`: never write `createFlyApp(` there with fewer than 2 commas; write
  `createFlyApp (3-arg form)`. U2 checks every `child_process` call for `gitEnv()`/`flyctlEnv()` and also matches a regex
  `.exec(` in `deployRunner.ts`; use `.match()` there.
- Semgrep reads test text like `X_KEY === "..."` as a hardcoded secret; reword it, or add `// nosemgrep: <rule-id>` for a
  proven false positive. In SQL, push the parameter first and then use `params.length`, never a push inside the template.
- `apps` has a PARTIAL unique index on `(org_id, slug) WHERE deleted_at IS NULL`, so `ON CONFLICT (org_id, slug)` fails.
- Test overrides go through `testOverride()` (needs `SSC_TEST=1`), so they can never work in production.
- A new CLI/MCP version is also asserted in AK2b/AK4b. The MCP README tool table and the site docs page are checked by MT-8.

**API**
- `/internal/logs/ingest` and `/v1/webhooks` are mounted BEFORE `express.json()` in `index.ts` and `test-server.ts`.
- `trust proxy` is 1 (Railway). The API never reads `Fly-Client-IP`; the proxy uses only that header, never `x-forwarded-for`.
- Required in production: `EMAIL_OTP_SECRET` (the API does not start without it). `LOG_INGEST_TOKEN` empty = log ingest off (503).
- The API must accept both proxy login redirects (`/access?app=` and `/__ssc/login?`): use `isProxyLoginRedirect`.
- `PROXY_IMAGE` must belong to the environment's Fly org; the startup guard stops the API otherwise.
- `flyctl` reads our generated config through `--config`; customer `fly.toml` files are dropped and must never reach it.
- New apps start in iad (`DEFAULT_REGION`). Existing apps stay in their region.
- Egress: apps created since 2026-11-12 (own network per workspace) also get database ports 5432, 6543, 3306, 27017, 6379;
  older apps only DNS, 80 and 443. When replacing a policy, create the new one before deleting the old one.
- Fly's `fly_instance_cpu` counts centiseconds: divide the rate by 100 to get cores.
- The startup watch counts from the new version's first `start` event after this deploy's `launch`/`update` (`newVersionStart`),
  per machine, never from the deploy start: the old version keeps running, and crashing, during the build.
- A crash inside the machine shows only as the platform line `app container exited with code N`, not as a machine event.
- Runtime log lines are `app` or `platform` (`PLATFORM_PATTERNS` in `logIngest.ts`, anchored). Only `app` lines go in messages.
- The end of a startup failure message (`startupEnvHint`) and the utir.json advice are matched word for word by the MCP
  (`splitAdvice`): change both sides together.
- Published CLI/MCP versions stay in use: do not change the meaning of an existing API value, add a new one.
- `ensureOrg` is the only place that inserts into `orgs`, and it holds the beta lock (403 `beta_access_required`). Test orgs
  that do not exist yet need `/test/set-clerk-org-creator`. `POLICY_VERSION` must equal the date on the site's terms and privacy;
  a new value makes every user accept again in the dashboard (`TermsScreen`, never the API, CLI or MCP).
- A change to what we store, log, send to a provider or delete also needs a change on the privacy page.
- Invitations: never redeem a Clerk ticket for an email that already has an account. Never tell a visitor whether an email is
  on an app's access list. Email addresses are ASCII only, length-checked before any regex.
- Build-time public variables (`VITE_`, `REACT_APP_`, `NEXT_PUBLIC_`, `PUBLIC_`) are the only values we store. Never add an
  `env_set` MCP tool: the value would go through the AI provider.
- `/data` belongs to the app; the proxy runs as uid 10001 so it cannot read it. Deleting an app only stops it, the reaper
  destroys it after 7 days. Restore: `node dist/scripts/restore-deleted-app.js` (lists, then `--app <id> --apply`).
- `next.config.ts` apps skip the dev-dependency prune, because `next start` needs TypeScript to read it.

**Web and site**
- `apps/web/lib/buildCsp.ts` builds the CSP; `CSP_MODE=enforce` turns it from report-only to enforced. Proxy pages use
  nonces: no inline `style=""` or handlers.
- Sentry 11 ignores `beforeSendTransaction` unless `traceLifecycle: "static"` is set. The API must not set `tracesSampleRate`,
  not even to 0: a caller's `sentry-trace` header would then make it send speed data.
- Dates in server-rendered dashboard components go through `components/dashboard/LocalTime.tsx`, never `toLocaleDateString`.
- `apps/site` is a static export without Clerk. Analytics and its cookies start only after Accept in the banner.
- The home page is always dark (`.always-dark`). `door-scene.ts` (three, loaded after the page) follows the scroll. Without motion,
  scripts or WebGL the page shows `public/home/door-N.webp` and `door-N-tall.webp`, screenshots of the scene at step N: replace them
  when the scene changes. Only facts on that page: no users, uptime, prices or dates.
- Analytics (PostHog US, `NEXT_PUBLIC_POSTHOG_KEY` at build time for web and site, `POSTHOG_KEY` for the API; empty = off).
  A new event or property goes on the allowlist (`packages/analytics/src/allowlist.ts`, `apps/api/src/lib/analytics.ts`) and
  on the privacy page. A new dashboard page goes in `ROUTES` (`apps/web/lib/analytics.ts`). Never use posthog-js cookie
  persistence: it stores the full landing URL, Clerk ticket included. API events come from `recordActivity*`, never from routes.
- Staging and production both live under `.utir.dev`: cookies there need an environment suffix (`utir-consent-staging`).

## Current state (update at the end of every task)

- Last updated: 2027-01-01. Tests: API 2535, web 663, proxy 99, CLI 7, client 18, analytics 14, site 23. CLI and MCP 0.3.7.
- Live: auth (Google, GitHub, email code), workspaces with members, roles and Utir-only invitations, apps (Node, Python,
  static, Vite/CRA builds, Dockerfile, `utir.json`), sharing by email with a code sign-in at the proxy, API keys with
  scopes, account settings, environment variables with "apply now", build and runtime logs, 1 GB storage at `/data`,
  7-day soft delete, admin, kill switch, watchdog, Sentry, MCP with 11 tools, utir.dev site.
- Latest branch: `fix/secret-files` (2027-01-01): secret files are never uploaded; CLI and MCP name them.
- Next (see Notion Work Board): weeks 5-6 security (internal red team) -> closed beta. Check that the current proxy image
  includes the newest `apps/proxy/src` before shipping.
- Open: book the external pen test; Fly org token
  expires 2027-02-09; parse5 (high, tests only) needs jsdom 31, see `docs/security/dependency-decisions.md`.
- Older per-branch notes: `docs/history/claude-md-history.md`.

## Keeping this file current

At the end of every task, in the same feature branch, update "Current state" (date, what changed, test counts, what is next) and any section the task made wrong (new paths, new rules, new gotchas). Keep it short; history belongs in Notion and `docs/history/claude-md-history.md`, not here. Replace the "Latest branch" line instead of adding one, and keep this file under 25k characters.
