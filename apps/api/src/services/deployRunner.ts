import path from "path";
import os from "os";
import fs from "fs";
import http from "http";
import https from "https";
import { execFile } from "child_process";
import { promisify } from "util";
import unzipper from "unzipper";
import { pool } from "../db";
import { eventBus } from "../lib/eventBus";
import { createFlyApp, destroyFlyApp, checkFlyAppExists, upsertEgressPolicy, EGRESS_POLICY_BODY, LEGACY_EGRESS_POLICY_BODY, listMachines, destroyMachine, getMachineEvents, type FlyMachineEvent } from "./flyClient";
import { isNetworkIsolated } from "../lib/egressIsolation";
import { networkForOrg } from "../lib/flyNetwork";
import { safeErr, scrubSecrets } from "../lib/safeErr";
import { captureException } from "../lib/sentry";
import { gitEnv, flyctlEnv } from "../lib/childEnv";
import { parseGithubUrl, buildCloneArgs, checkDirSize, GithubUrlError } from "../lib/githubUrl";
import { detectAppType } from "./appDetector";
import { generateDeployFiles, sniffExposePort } from "./dockerfileGen";
import { DATA_PATH, appNeedsVolume, ensureAppVolume } from "./appStorage";
import { stopDeletedApp } from "../lib/softDelete";
import { issueProxyTokenForFirstDeploy, issueProxyTokenForRedeploy, promotePendingToken, clearPendingToken } from "../lib/proxyCredentials";
import { type EnvSnapshot, clearEnvPending, resetEnvForNewFlyApp, takeEnvSnapshot } from "../lib/envPending";
import { ActivityEventType, recordActivity } from "../lib/activityLog";
import { saveBuildLog } from "../lib/buildLogs";
import { recordAlert } from "../lib/alerts";
import { registerDeploy, unregisterDeploy } from "../lib/shutdown";
import { isProxyLoginRedirect } from "../lib/watchdog";

const execFileP = promisify(execFile);

// ─── Customer fly config isolation ───────────────────────────────────────────
// Track files dropped from customer zips for test inspection (SSC_TEST=1 only).
const _droppedFlyConfigs: string[] = [];
/** Returns and clears the list of fly config paths dropped since the last call. */
export function _getAndClearDroppedFlyConfigs(): string[] {
  return _droppedFlyConfigs.splice(0);
}

/**
 * Recursively removes fly.toml, fly.*.toml, and .fly/ from the extracted
 * customer directory.  --config is the primary guard; this is defense-in-depth.
 * Logs one line per dropped path.
 */
function dropCustomerFlyConfigs(workDir: string, deploymentId: string): void {
  const dropped: string[] = [];

  function scan(dir: string, rel: string): void {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
      const lname = entry.name.toLowerCase();
      if (entry.isDirectory()) {
        if (lname === ".fly") {
          try { fs.rmSync(path.join(dir, entry.name), { recursive: true, force: true }); } catch { /* ignore */ }
          dropped.push(entryRel + "/");
        } else {
          scan(path.join(dir, entry.name), entryRel);
        }
      } else if (lname === "fly.toml" || /^fly\..+\.toml$/.test(lname)) {
        try { fs.unlinkSync(path.join(dir, entry.name)); } catch { /* ignore */ }
        dropped.push(entryRel);
      }
    }
  }
  scan(workDir, "");

  for (const name of dropped) {
    log(deploymentId, `Dropped customer fly config: ${name}`);
    if (process.env.SSC_TEST === "1") _droppedFlyConfigs.push(name);
  }
}

// ─── Per-step timeout configuration ──────────────────────────────────────────
// All limits are read from env at call time so tests can override them via
// process.env without restarting the server.

/** Timeout for the entire flyctl build + deploy command (image build, push, machine creation). */
function getDeployBuildTimeoutMs(): number {
  const v = parseInt(process.env.DEPLOY_BUILD_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(v) && v > 0 ? v : 10 * 60 * 1000; // 10 minutes
}

/** Hard cap for the entire deploy (all steps combined). */
function getDeployHardCapMs(): number {
  const v = parseInt(process.env.DEPLOY_HARD_CAP_MS ?? "", 10);
  return Number.isFinite(v) && v > 0 ? v : 15 * 60 * 1000; // 15 minutes
}

/** Stall timeout: if no stdout/stderr output is received for this long, treat it
 *  as a Fly registry stall and retry once. */
function getDeployStallSilenceMs(): number {
  const v = parseInt(process.env.DEPLOY_STALL_SILENCE_MS ?? "", 10);
  return Number.isFinite(v) && v > 0 ? v : 180_000; // 3 minutes default
}

/**
 * Returns the --depot flag to pass to flyctl deploy.
 * Only the exact string "true" (case-sensitive) enables Depot; anything else
 * (unset, empty, "1", "yes", "TRUE") keeps the classic remote builder.
 * Exported so unit tests can verify the mapping without spawning flyctl.
 */
export function flyDepotArg(): "--depot=true" | "--depot=false" {
  return process.env.FLY_USE_DEPOT === "true" ? "--depot=true" : "--depot=false";
}

// ─── Step logger ──────────────────────────────────────────────────────────────
// Logs to console (Railway logs), never to the SSE stream.
// No secrets — do not pass user tokens or env values as step names.

function stepLog(deploymentId: string, step: string, startMs?: number): void {
  const suffix = startMs !== undefined
    ? ` done duration=${Date.now() - startMs}ms`
    : " started";
  console.log(`[deploy] ${deploymentId} step=${step}${suffix}`);
}

// ─── Child process registry ────────────────────────────────────────────────────
// Maps deploymentId → function that kills the process group.
// Used by fail() (for timeout/abort) and by the reaper (for stalled deploys).

const _activeProcesses = new Map<string, () => void>();

function killProcessGroup(pid: number): void {
  try { process.kill(-pid, "SIGKILL"); } catch { /* already exited */ }
}

/**
 * Kill the flyctl process group registered for this deployment.
 * Returns true if a process was found; false if none was registered.
 * Safe to call multiple times — no-op if already removed.
 */
export function killDeployProcess(deploymentId: string): boolean {
  const kill = _activeProcesses.get(deploymentId);
  if (!kill) return false;
  _activeProcesses.delete(deploymentId);
  kill();
  return true;
}

interface RunDeployArgs {
  deploymentId: string;
  appId: string;
  zipBuffer?: Buffer;
  githubUrl?: string;
  actorUserId?: string | null;
  actorKeyId?: string | null;
  orgId?: string | null;
}

class DeployError extends Error {
  constructor(
    public stage: string,
    public userMessage: string,
    public errorCode?: string,
    public appStartupLogs?: string[],
  ) {
    super(userMessage);
  }
}

function log(deploymentId: string, message: string): void {
  eventBus.emit(deploymentId, { type: "log", message });
}

async function updateDeploymentStatus(
  deploymentId: string,
  status: string,
  extra: {
    fly_machine_id?: string;
    failure_stage?: string;
    failure_message?: string;
    error_code?: string;
    app_startup_logs?: string[];
    finished?: boolean;
  } = {},
): Promise<void> {
  const sets: string[] = ["status = $2"];
  const vals: unknown[] = [deploymentId, status];
  let i = 3;
  // Record when the deployment runner actually started work (not just queued).
  // The reaper uses started_at to find stuck deployments.
  if (status === "building") { sets.push("started_at = now()"); }
  if (extra.fly_machine_id) { sets.push(`fly_machine_id = $${i++}`); vals.push(extra.fly_machine_id); }
  if (extra.failure_stage) { sets.push(`failure_stage = $${i++}`); vals.push(extra.failure_stage); }
  if (extra.failure_message) { sets.push(`failure_message = $${i++}`); vals.push(extra.failure_message); }
  if (extra.error_code) { sets.push(`error_code = $${i++}`); vals.push(extra.error_code); }
  if (extra.app_startup_logs) { sets.push(`app_startup_logs = $${i++}`); vals.push(extra.app_startup_logs); }
  if (extra.finished) { sets.push(`finished_at = now()`); }
  await pool.query(`UPDATE deployments SET ${sets.join(", ")} WHERE id = $1`, vals);
}

async function getApp(appId: string): Promise<{
  fly_app_id: string | null;
  name: string;
  org_id: string;
  suspended_at: Date | null;
  created_at: Date;
}> {
  const { rows } = await pool.query<{
    fly_app_id: string | null;
    name: string;
    org_id: string;
    suspended_at: Date | null;
    created_at: Date;
  }>(
    "SELECT fly_app_id, name, org_id, suspended_at, created_at FROM apps WHERE id = $1",
    [appId],
  );
  if (!rows[0]) throw new DeployError("internal", "App record not found.");
  return rows[0];
}

/** Stops the deploy when the app was deleted meanwhile, so it does not come back online. */
async function assertNotDeleted(appId: string): Promise<void> {
  const { rows } = await pool.query("SELECT 1 FROM apps WHERE id = $1 AND deleted_at IS NOT NULL", [appId]);
  if (rows[0]) throw new DeployError("app_deleted", "The app was deleted.");
}

/** A new Fly app starts without the variables of an earlier one. Tells the user which to set again. */
async function forgetLostEnv(deploymentId: string, appId: string, flyAppName: string): Promise<void> {
  let lost: string[];
  try {
    lost = await resetEnvForNewFlyApp(appId, flyAppName);
  } catch (err) {
    console.error(`[deploy] resetting variables failed for ${flyAppName}:`, safeErr(err));
    throw new DeployError("provision", "Failed to prepare your app's variables. Please try again.");
  }
  if (lost.length > 0) {
    log(deploymentId, `These variables have no value any more. Set them again after this deploy: ${lost.join(", ")}`);
  }
}

/** The MCP server recognises this exact text (packages/mcp/src/tools.ts): change both together. */
export function startupEnvHint(appId: string): string {
  return `If your app needs environment variables (like DATABASE_URL), set them now with \`npx @utir/ssc env set ${appId} NAME\`, then deploy again.`;
}

/** Unknown (DB error) counts as yes. */
async function hasEverSucceeded(appId: string): Promise<boolean> {
  try {
    const { rowCount } = await pool.query("SELECT 1 FROM deployments WHERE app_id = $1 AND status = 'success' LIMIT 1", [appId]);
    return (rowCount ?? 0) > 0;
  } catch {
    return true;
  }
}

// ─── Destroy with retry + orphan recording ────────────────────────────────────

const DESTROY_MAX_ATTEMPTS = 3; // 1 initial + 2 retries
const DESTROY_BACKOFF_MS = [200, 600]; // waits between attempts 1→2 and 2→3

async function destroyWithRetry(flyAppName: string, orgId: string | null): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < DESTROY_MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      await new Promise<void>((r) =>
        setTimeout(r, DESTROY_BACKOFF_MS[attempt - 1] ?? 1000),
      );
    }
    try {
      await destroyFlyApp(flyAppName);
      return; // success — destroyFlyApp already treats 404 as success
    } catch (e) {
      lastErr = e;
    }
  }
  // All attempts exhausted — log and persist for reaper cleanup
  console.error(
    `[deploy] FAILED to destroy Fly app ${flyAppName} — it may still be running and billing:`,
    safeErr(lastErr),
  );
  try {
    await pool.query(
      `INSERT INTO orphaned_fly_apps (fly_app_name, org_id, last_error)
       VALUES ($1, $2, $3)
       ON CONFLICT (fly_app_name) DO UPDATE
         SET org_id     = COALESCE(EXCLUDED.org_id, orphaned_fly_apps.org_id),
             last_error = EXCLUDED.last_error`,
      [flyAppName, orgId, String(safeErr(lastErr))],
    );
  } catch (dbErr) {
    console.error("[deploy] failed to record orphaned Fly app in DB:", safeErr(dbErr));
  }
}

function generateFlyAppName(): string {
  return `ssc-${Math.random().toString(36).slice(2, 10)}`;
}

// ─── Proxy secret via stdin ───────────────────────────────────────────────────
// Writes "SSC_PROXY_TOKEN=<token>\n" to flyctl stdin; never passes the token
// as an argv argument so it never appears in process listings or log lines.

async function setProxySecret(appName: string, token: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const proc = require("child_process").spawn(
      "flyctl",
      ["secrets", "import", "--app", appName, "--stage"],
      { env: flyctlEnv(), stdio: ["pipe", "ignore", "ignore"] },
    );
    proc.stdin.write(`SSC_PROXY_TOKEN=${token}\n`);
    proc.stdin.end();
    proc.on("error", reject);
    proc.on("close", (code: number) => {
      if (code !== 0) {
        reject(new DeployError("provision", "Failed to set proxy credentials. Please try again."));
      } else {
        resolve();
      }
    });
  });
}

// ─── Post-deploy proxy verification ──────────────────────────────────────────
// Polls the app until the access proxy is confirmed running, or the deadline
// expires.  Uses raw http/https to avoid automatic redirect-following.

const VERIFY_TIMEOUT_MS = (() => {
  // Test-mode override via SSC_VERIFY_TIMEOUT_MS (set in test-server.ts before import).
  if (process.env.SSC_TEST === "1" && process.env.SSC_VERIFY_TIMEOUT_MS) {
    const v = parseInt(process.env.SSC_VERIFY_TIMEOUT_MS, 10);
    if (Number.isFinite(v) && v > 0) return v;
  }
  // Production limit via DEPLOY_VERIFY_TIMEOUT_MS, defaulting to 2 minutes.
  const v = parseInt(process.env.DEPLOY_VERIFY_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(v) && v > 0 ? v : 2 * 60 * 1000;
})();
const VERIFY_POLL_MS = process.env.SSC_TEST === "1" ? 100 : 3_000;

function fetchNoFollow(
  url: string,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const mod = parsed.protocol === "https:" ? https : http;
    const req = mod.get(
      {
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: parsed.pathname + parsed.search,
        headers: extraHeaders,
      },
      (res) => {
        res.resume(); // drain body — we only care about status + headers
        resolve({ status: res.statusCode ?? 0, headers: res.headers });
      },
    );
    req.setTimeout(10_000, () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

async function verifyProxy(appName: string, appId: string): Promise<void> {
  const baseUrl =
    process.env.SSC_TEST === "1" && process.env.SSC_VERIFY_BASE_URL
      ? process.env.SSC_VERIFY_BASE_URL
      : `https://${appName}.fly.dev`;
  const webUrl = process.env.WEB_URL ?? "";
  // In test mode pass an empty appId so isProxyLoginRedirect checks only the
  // prefix ("${webUrl}/access?app=") — the fake server doesn't know the real UUID.
  const effectiveAppId = process.env.SSC_TEST === "1" ? "" : appId;

  const deadline = Date.now() + VERIFY_TIMEOUT_MS;

  while (Date.now() < deadline) {
    try {
      const health = await fetchNoFollow(`${baseUrl}/__ssc/health`);
      if (health.status === 200 && health.headers["x-ssc-proxy"] === "1") {
        const root = await fetchNoFollow(`${baseUrl}/`, { Accept: "text/html" });
        const loc = (root.headers["location"] as string | undefined) ?? "";
        if (
          root.status === 302 &&
          root.headers["x-ssc-proxy"] === "1" &&
          isProxyLoginRedirect(loc, effectiveAppId, webUrl)
        ) {
          return; // proxy confirmed running
        }
      }
    } catch {
      // connection refused / timeout — keep polling
    }
    await new Promise<void>((r) => setTimeout(r, VERIFY_POLL_MS));
  }
  throw new Error("proxy_check_failed");
}

async function extractZip(zipBuffer: Buffer, deploymentId: string): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ssc-${deploymentId.slice(0, 8)}-`));
  const directory = await unzipper.Open.buffer(zipBuffer);
  const resolvedDir = path.resolve(dir);

  for (const file of directory.files) {
    if ((file.type as string) === "SymbolicLink") continue;
    const normalized = path.normalize(file.path.replace(/\\/g, "/"));
    const dest = path.resolve(dir, normalized);
    if (dest !== resolvedDir && !dest.startsWith(resolvedDir + path.sep)) continue;

    if ((file.type as string) === "Directory") {
      fs.mkdirSync(dest, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      await new Promise<void>((resolve, reject) => {
        const ws = fs.createWriteStream(dest);
        file.stream().pipe(ws);
        ws.on("finish", resolve);
        ws.on("error", reject);
      });
    }
  }
  return dir;
}

async function cloneRepo(githubUrl: string, deploymentId: string): Promise<string> {
  // Defence-in-depth: re-validate even if intake already validated.
  let cloneUrl: string;
  try {
    ({ cloneUrl } = parseGithubUrl(githubUrl));
  } catch (err) {
    throw new DeployError(
      "clone",
      err instanceof GithubUrlError ? err.message : "Invalid GitHub URL.",
    );
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ssc-${deploymentId.slice(0, 8)}-`));

  try {
    await execFileP("git", buildCloneArgs(cloneUrl, dir), { env: gitEnv(), timeout: 60000 });
  } catch (err: unknown) {
    fs.rm(dir, { recursive: true, force: true }, () => {});
    if ((err as { killed?: boolean }).killed === true) {
      throw new DeployError("clone", "Cloning took too long.");
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes("not found") ||
      msg.includes("Repository not found") ||
      msg.includes("128")
    ) {
      throw new DeployError(
        "clone",
        "Repository not found or is private. Make sure the URL is correct and the repo is public.",
      );
    }
    throw new DeployError(
      "clone",
      "Failed to clone repository. Check that the URL is a valid public GitHub repo.",
    );
  }

  // Size check — same 50 MB cap as zip uploads
  try {
    await checkDirSize(dir, 50 * 1024 * 1024);
  } catch (err) {
    fs.rm(dir, { recursive: true, force: true }, () => {});
    throw new DeployError(
      "clone",
      err instanceof Error ? err.message : "Repository is too large.",
    );
  }

  return dir;
}


/**
 * Scans already-scrubbed outputLines for the most actionable build-failure line.
 * Priority: "npm ERR!" > TypeScript error > "Error:" > "ERR_" > "failed to solve" >
 *   "remote builder" > "WireGuard" > "ERROR".
 * Returns the first matching line trimmed to 200 chars, or null if no pattern matches
 * (caller falls back to its own message).
 */
export function extractBuildFailureLine(lines: string[]): string | null {
  const patterns: RegExp[] = [
    /npm ERR!/,
    /error TS\d+/,
    /Error:/,
    /ERR_/,
    /failed to solve/i,
    /remote builder/i,
    /WireGuard/i,
    /ERROR/,
  ];
  for (const pat of patterns) {
    const hit = lines.find((l) => pat.test(l));
    if (hit) return hit.trim().slice(0, 200);
  }
  return null;
}

/**
 * Collapses consecutive identical lines into one + "(repeated N times)".
 * Exported for unit testing.
 */
export function deduplicateStartupLogs(lines: string[]): string[] {
  if (lines.length === 0) return [];
  const result: string[] = [];
  let prev = lines[0];
  let count = 1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === prev) {
      count++;
    } else {
      result.push(count > 1 ? `${prev} (repeated ${count} times)` : prev);
      prev = lines[i];
      count = 1;
    }
  }
  result.push(count > 1 ? `${prev} (repeated ${count} times)` : prev);
  return result;
}

/**
 * Returns true when a scrubbed flyctl output line signals that the actual
 * Docker/image build has begun.  The stall watcher is only armed after one
 * such line is seen, so a slow builder wake-up (silent before first build
 * output) is not misclassified as a stall.
 *
 * Patterns match real flyctl / BuildKit output:
 *   "#1 [internal] load build definition…"  (BuildKit step)
 *   "==> Building image with Docker"
 *   "==> Pushing image layers"
 */
export function isBuildStartLine(line: string): boolean {
  if (line.startsWith("#")) return true;
  const lc = line.toLowerCase();
  return lc.includes("building image with") || lc.includes("pushing layer");
}

/**
 * Returns true when a scrubbed flyctl output line indicates that the image has
 * been built and pushed, or that a Fly Machine has been created.
 * Once such a line is seen, any subsequent silence is a machine-start timeout
 * (the registry responded fine) — not a registry stall.  Do not retry the build.
 *
 * Patterns match real flyctl output:
 *   "==> Building image done"
 *   "image: registry.fly.io/app:deployment-..."
 *   "> Machine <id> [app] was created"
 */
export function isPostPushLine(line: string): boolean {
  if (/building image done/i.test(line)) return true;
  if (/^image:\s+/i.test(line)) return true;
  if (/machine\s+\S+\s+.*was created/i.test(line)) return true;
  return false;
}

/**
 * Spawns `cmd args` and collects up to `maxLines` lines from stdout+stderr,
 * killing the process after `timeoutMs`.  Never throws.
 */
function collectFlyctlLines(
  cmd: string,
  args: string[],
  maxLines: number,
  timeoutMs: number,
): Promise<string[]> {
  return new Promise<string[]>((resolveLines) => {
    const lines: string[] = [];
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const proc = require("child_process").spawn(cmd, args, {
      env: flyctlEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const addLine = (l: string) => { if (lines.length < maxLines) lines.push(l); };
    const onData = (chunk: Buffer) => {
      chunk.toString().split("\n").filter(Boolean).forEach(addLine);
    };
    proc.stdout.on("data", onData);
    proc.stderr.on("data", onData);
    const timer = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch { /* already exited */ }
    }, timeoutMs);
    const finish = () => { clearTimeout(timer); resolveLines(lines); };
    proc.on("close", finish);
    proc.on("error", finish);
  });
}

// ─── App startup watcher ──────────────────────────────────────────────────────
// After flyctl deploy + proxy verify succeed, watch the NEW version for 60 s:
//   Crash signal:  ≥2 machine "exit" events, or ≥2 app container exits in the logs,
//                  since the new version started (see newVersionStart) → app_crashed.
//   Up signal:     GET /__ssc/app-health through the Fly app URL. 2 consecutive "up"
//                  responses → healthy. Wins over crash lines in the logs.
//   Fallback:      If app-health returns 404 (old proxy image), skip up-signal and
//                  only report crashes, never return app_not_responding.
// In SSC_TEST=1, the mock bypasses all network calls so existing tests are unaffected.

interface StartupOutcome {
  outcome: "healthy" | "app_crashed" | "app_not_responding";
  firstCrashLine?: string;   // most recent meaningful app-source line (for app_crashed)
  appStartupLogs?: string[]; // last 20 app-source lines (included in failure), scrubbed
}

// Exported for test infrastructure; default null = use healthy immediately in SSC_TEST=1.
let _nextTestStartupResult: StartupOutcome | null = null;
export function _setNextTestStartupResult(r: StartupOutcome | null): void {
  _nextTestStartupResult = r;
}

// When true, SSC_TEST=1 guard is bypassed and watchAppStartup runs real logic.
// Used by DS-W tests that test real Fly stub polling.
let _disableTestStartupMock = false;
export function _setDisableTestStartupMock(v: boolean): void {
  _disableTestStartupMock = v;
}

function getAppStartupWatchMs(): number {
  const v = parseInt(process.env.SSC_APP_STARTUP_WATCH_MS ?? "", 10);
  return Number.isFinite(v) && v > 0 ? v : 60_000;
}
const APP_STARTUP_POLL_MS = process.env.SSC_TEST === "1" ? 100 : 2_000;

/**
 * What flyctl did, by our clock: when it said it was updating or had created each
 * machine, and when the deploy command began and ended.
 */
interface FlyctlTimes {
  begin: number;
  machines: Map<string, number>;
  end: number;
}

/**
 * The machine id when flyctl reports that it is replacing or has created a machine:
 *   "Updating <id> [app]", "Updating machine config for <id>",
 *   "Created machine <id>", "Machine <id> [app] was created"
 * Source: internal/command/deploy/{machines_deploymachinesapp,plan}.go, flyctl v0.5.1.
 * "Updating existing machines in …" and "Machine <id> update finished" do not match.
 */
export function machineStartingId(line: string): string | null {
  const m = line.match(/\b(?:Updating(?: machine config for)?|Created machine) ([0-9a-f]{12,})(?: \[[\w-]+\])?$/) ??
    line.match(/\bMachine ([0-9a-f]{12,})(?: \[[\w-]+\])? was created$/);
  return m ? m[1] : null;
}

/**
 * When the version from this deploy started on a machine, or null if it has not yet.
 *
 * An update keeps the machine id and its event history. It begins with a "launch" or
 * "update" event from the API ("user"); Fly's host ("flyd") may add its own "update"
 * event later, so that one is not a beginning. The first "start" after it is ours.
 * Sorted by time here: the order of the list is not documented.
 */
export function newVersionStart(events: FlyMachineEvent[], deployBegan: number): number | null {
  const began = Math.max(...events
    .filter((e) => (e.type === "launch" || e.type === "update") && e.source !== "flyd" && e.timestamp >= deployBegan)
    .map((e) => e.timestamp));
  const starts = events.filter((e) => e.type === "start" && e.timestamp >= began).map((e) => e.timestamp);
  return Number.isFinite(began) && starts.length > 0 ? Math.min(...starts) : null;
}

/** The new version on one machine. id null: the machine list could not be read. */
interface NewVersion { id: string | null; since: number; fromEvents: boolean }

const BOOT_BEFORE_START_MS = 5_000;
const BOOT_AFTER_START_MS = 30_000;
const LATE_LINES_MS = 5_000;

/** Lines of a machine; a line without an instance could be from any machine. */
const LOG_LINES = "FROM app_runtime_logs WHERE app_id = $1 AND ($2::text IS NULL OR instance IS NULL OR instance = $2)";

/**
 * The old version's last lines can carry a timestamp just after the anchor. The old
 * machine is gone once the new one boots, so count from the new machine's own boot
 * line. Without that line, count from 5 s after the anchor.
 * Lines that only ARRIVE late need nothing: `ts` is when they were written.
 */
async function afterOldLines(appId: string, v: NewVersion): Promise<{ from: Date; bootSeen: boolean }> {
  const since = new Date(v.since);
  // The boot line can come just before Fly records the start. Not so for the time
  // from flyctl, which is before the old machine stops.
  const from = new Date(v.since - (v.fromEvents ? BOOT_BEFORE_START_MS : 0));
  const { rows } = await pool.query<{ ts: Date }>(
    `SELECT ts ${LOG_LINES} AND source = 'platform' AND line ~ '^\\s*INFO Starting pilot' AND ts BETWEEN $3 AND $4
     ORDER BY ts < $5, abs(extract(epoch FROM ts - $5)) LIMIT 1`,
    [appId, v.id, from, new Date(v.since + BOOT_AFTER_START_MS), since],
  );
  return { from: rows[0]?.ts ?? new Date(v.since + LATE_LINES_MS), bootSeen: rows.length > 0 };
}

/**
 * The new version's last 20 app lines, scrubbed, oldest first, and the most recent
 * one that is not blank. Never throws — returns empty on DB error.
 */
async function fetchStartupOutput(
  appId: string,
  versions: NewVersion[],
): Promise<{ appLine: string | undefined; appLogs: string[] }> {
  const read = async (id: string | null, since: Date) =>
    (await pool.query<{ line: string }>(
      `SELECT line ${LOG_LINES} AND source = 'app' AND ts >= $3 ORDER BY ts DESC, id DESC LIMIT 20`,
      [appId, id, since],
    )).rows.map((r) => scrubSecrets(r.line));
  try {
    for (const v of versions) {
      const { from, bootSeen } = await afterOldLines(appId, v);
      let newestFirst = await read(v.id, from);
      // Nothing after those 5 s: rather show what came right after the start.
      if (newestFirst.length === 0 && !bootSeen) newestFirst = await read(v.id, new Date(v.since));
      if (newestFirst.length === 0) continue;
      // appLine is the plain line: the "(repeated N times)" suffix belongs only in appLogs.
      return {
        appLine: newestFirst.find((l) => l.trim())?.trim(),
        appLogs: deduplicateStartupLogs([...newestFirst].reverse()),
      };
    }
  } catch { /* the output is a help, not a requirement */ }
  return { appLine: undefined, appLogs: [] };
}

/**
 * Counts the new version's in-container restarts from platform log lines.
 *
 * In a multi-container Fly machine (proxy sidecar + app), Fly's init system
 * restarts the app container when it crashes — the machine itself stays alive
 * because the proxy sidecar keeps running.  Fly machine-level exit events
 * therefore never fire for in-container crashes.  The evidence is in
 * app_runtime_logs: "app container exited with code N" lines emitted by the init
 * system (source='platform').  "restart count is N/M" lines are NOT counted: they
 * can accompany the same crash, which would make one crash look like two.
 *
 * Returns 0 on DB error — non-fatal; callers fall back to app_not_responding.
 */
async function getInContainerRestartCount(appId: string, v: NewVersion): Promise<number> {
  try {
    const { rows } = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count ${LOG_LINES}
         AND source = 'platform' AND ts >= $3 AND line ~* '^app container exited with code [0-9]+'`,
      [appId, v.id, (await afterOldLines(appId, v)).from],
    );
    return parseInt(rows[0]?.count ?? "0", 10);
  } catch {
    return 0;
  }
}

/**
 * Probes GET https://{appName}.fly.dev/__ssc/app-health with the proxy bearer token.
 * Returns the HTTP status code (200=up, 503=down, 404=old proxy, 0=connection error).
 * Times out after 5 s. Never throws.
 */
function probeAppHealth(appHealthUrl: string, token: string): Promise<number> {
  return new Promise<number>((resolve) => {
    let parsed: URL;
    try { parsed = new URL(appHealthUrl); }
    catch { resolve(0); return; }

    const isHttps = parsed.protocol === "https:";
    const lib: typeof import("https") = isHttps
      ? (require("https") as typeof import("https")) // nosemgrep: javascript.lang.security.detect-non-literal-require
      : (require("http") as typeof import("https"));  // nosemgrep: javascript.lang.security.detect-non-literal-require
    const port = parsed.port
      ? parseInt(parsed.port, 10)
      : (isHttps ? 443 : 80);

    const req = lib.request(
      {
        hostname: parsed.hostname,
        port,
        path: parsed.pathname,
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.setTimeout(5000, () => { req.destroy(); resolve(0); });
    req.on("error", () => resolve(0));
    req.end();
  });
}

async function watchAppStartup(
  appId: string,
  appName: string,
  proxyToken: string,
  flyctl: FlyctlTimes,
): Promise<StartupOutcome> {
  // In test mode: use the mock result if set, otherwise return healthy immediately.
  // _disableTestStartupMock bypasses this for DS-W tests that exercise real logic.
  if (process.env.SSC_TEST === "1" && !_disableTestStartupMock) {
    if (_nextTestStartupResult !== null) {
      const r = _nextTestStartupResult;
      _nextTestStartupResult = null;
      return r;
    }
    return { outcome: "healthy" };
  }

  const appHealthUrl = (process.env.SSC_TEST === "1" && process.env.SSC_APP_HEALTH_BASE_URL)
    ? `${process.env.SSC_APP_HEALTH_BASE_URL}/__ssc/app-health`
    : `https://${appName}.fly.dev/__ssc/app-health`;
  const deadline = Date.now() + getAppStartupWatchMs();

  // proxyIsOld=true if app-health returns 404 (old proxy image lacking the endpoint).
  // In fallback mode we still report crashes but never return app_not_responding.
  let proxyIsOld = false;
  let consecutiveUp = 0;

  let machineIds: string[] = [];
  const started = new Map<string, number>(); // machine → start of the new version

  // The new version on every machine where it has started, and whether it exited
  // there at least twice by the machine's own events.
  const readMachines = async (): Promise<{ versions: NewVersion[]; exitedTwice: boolean }> => {
    if (machineIds.length === 0) {
      machineIds = await listMachines(appName).then((ms) => ms.map((m) => m.id), () => []);
    }
    // Without events: the time flyctl reported, never the start of the build.
    if (machineIds.length === 0) {
      return { versions: [{ id: null, since: Math.min(flyctl.end, ...flyctl.machines.values()), fromEvents: false }], exitedTwice: false };
    }
    const versions: NewVersion[] = [];
    let exitedTwice = false;
    for (const id of machineIds) {
      try {
        const events = await getMachineEvents(appName, id);
        const since = newVersionStart(events, flyctl.begin) ?? started.get(id);
        if (since === undefined) continue; // not started yet: nothing to count
        started.set(id, since);
        versions.push({ id, since, fromEvents: true });
        if (events.filter((e) => e.type === "exit" && e.timestamp > since).length >= 2) exitedTwice = true;
      } catch {
        const since = started.get(id);
        versions.push({ id, since: since ?? flyctl.machines.get(id) ?? flyctl.end, fromEvents: since !== undefined });
      }
    }
    return { versions, exitedTwice };
  };

  const restartedTwice = async (versions: NewVersion[]) => {
    for (const v of versions) if ((await getInContainerRestartCount(appId, v)) >= 2) return true;
    return false;
  };

  const failure = async (outcome: "app_crashed" | "app_not_responding", versions: NewVersion[]): Promise<StartupOutcome> => {
    const { appLine, appLogs } = await fetchStartupOutput(appId, versions);
    return { outcome, firstCrashLine: appLine, appStartupLogs: appLogs.length > 0 ? appLogs : undefined };
  };

  for (;;) {
    const last = Date.now() >= deadline; // one final crash check at the deadline
    const { versions, exitedTwice } = await readMachines();
    if (exitedTwice) return failure("app_crashed", versions);

    // Poll app-health (up signal) — skip if proxy is old.
    if (!proxyIsOld && (!last || consecutiveUp === 1)) {
      const status = await probeAppHealth(appHealthUrl, proxyToken);
      if (status === 404) proxyIsOld = true; // old proxy — never return not_responding
      consecutiveUp = status === 200 ? consecutiveUp + 1 : 0;
      if (consecutiveUp >= 2) return { outcome: "healthy" };
    }

    // Restarts inside the container, from the logs. While the app answers, look
    // again first: the lines may still be the old version's.
    if ((consecutiveUp === 0 || last) && (await restartedTwice(versions))) return failure("app_crashed", versions);

    if (last) {
      // Old proxy → healthy (can't distinguish up from silent without health check).
      return proxyIsOld ? { outcome: "healthy" } : failure("app_not_responding", versions);
    }
    await new Promise<void>((r) => setTimeout(r, APP_STARTUP_POLL_MS));
  }
}

/**
 * Best-effort diagnostics after a machine-start timeout.
 * Runs `flyctl machine list` + `flyctl logs`, logs a compact summary to the
 * deployment's SSE stream, and posts to Discord via recordAlert.
 * Never throws — all errors are swallowed.
 */
async function runFlyctlDiagnostics(
  appName: string,
  appId: string,
  deploymentId: string,
): Promise<void> {
  try {
    // ── flyctl machine list --json ──────────────────────────────────────────
    let machineSummary = "machine-list: unavailable";
    try {
      const { stdout: mlOut } = await execFileP(
        "flyctl",
        ["machine", "list", "--app", appName, "--json"],
        { env: flyctlEnv(), timeout: 10_000 },
      );
      const machines = JSON.parse(mlOut.trim() || "[]") as Array<{
        id?: string; state?: string;
        checks?: Array<{ name?: string; status?: string }>;
      }>;
      if (machines.length === 0) {
        machineSummary = "machine-list: empty (no machines)";
      } else {
        const parts = machines.slice(0, 5).map((m) => {
          const id = String(m.id ?? "?").slice(0, 14);
          const state = String(m.state ?? "?");
          const checks =
            (m.checks ?? []).map((c) => `${c.name ?? "?"}=${c.status ?? "?"}`).join(",") ||
            "no-checks";
          return `${id} state=${state} checks=[${checks}]`;
        });
        machineSummary = `machine-list: [${parts.join("; ")}]`;
      }
    } catch { /* unavailable */ }

    // ── flyctl logs --no-tail (last 40 lines) ───────────────────────────────
    let logSummary = "app-logs: unavailable";
    try {
      const rawLines = await collectFlyctlLines(
        "flyctl", ["logs", "--app", appName, "--no-tail"], 40, 15_000,
      );
      const scrubbed = rawLines.map(scrubSecrets);
      if (scrubbed.length > 0) {
        logSummary = `app-logs (${scrubbed.length} lines):\n${scrubbed.join("\n")}`;
      }
    } catch { /* unavailable */ }

    log(deploymentId, `[diagnostics] ${machineSummary}`);
    log(deploymentId, `[diagnostics] ${logSummary}`);

    // Best-effort Discord alert with machine list summary
    if (appId) {
      await recordAlert("machine_start_timeout", appId, { message: machineSummary });
    }
  } catch (err) {
    console.error("[deploy] diagnostics failed:", safeErr(err));
  }
}

// Exported for unit testing (fake flyctl binary on PATH).
export async function runFlyctlDeploy(
  dir: string,
  appName: string,
  deploymentId: string,
  buildArgs: { name: string; value: string }[] = [],
  appId = "",
  flyTomlPath = path.join(dir, "fly.toml"),
  imageCapture: { ref: string | null } = { ref: null },
  machineTimes: Map<string, number> = new Map(),
): Promise<void> {
  const depotArg = flyDepotArg();
  log(deploymentId, `Deploying to Fly app: ${appName} (builder: ${depotArg === "--depot=true" ? "depot" : "classic"})`);

  const buildTimeoutMs = getDeployBuildTimeoutMs();
  const stallSilenceMs = getDeployStallSilenceMs();
  // Pass `dir` as the positional [WORKING_DIRECTORY] argument so flyctl resolves
  // Dockerfile and build context from the customer's extracted directory regardless
  // of whatever cwd the process happens to have.  --config still points to our
  // generated fly.toml outside the customer tree.
  const flyArgs = ["deploy", dir, "--remote-only", "--ha=false", depotArg, "--app", appName, "--config", flyTomlPath, "--yes"];
  // Append --build-arg NAME=VALUE for each public build-time var
  for (const { name, value } of buildArgs) {
    flyArgs.push("--build-arg", `${name}=${value}`);
  }
  // Values that must be redacted from flyctl output lines (the value side of --build-arg).
  // All non-empty values are redacted; short values use word-boundary matching to avoid
  // replacing them inside unrelated words.
  const buildArgValues = buildArgs.map((a) => a.value).filter((v) => v.length >= 1);
  // Stall check interval: fast in tests (SSC_TEST=1), 1 s in production.
  const stallCheckMs = process.env.SSC_TEST === "1" ? 50 : 1_000;

  // outputLines is shared across both attempts for error message extraction.
  const outputLines: string[] = [];

  // Run one flyctl attempt.  Resolves "success" (exit 0) or "stalled" (output
  // silent for stallSilenceMs).  Throws DeployError for a non-stall failure.
  const runOnce = (): Promise<"success" | "stalled" | "machine_timeout"> =>
    new Promise<"success" | "stalled" | "machine_timeout">((resolve, reject) => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const proc = require("child_process").spawn(
        "flyctl",
        flyArgs,
        {
          cwd: dir,
          env: flyctlEnv(),
          // detached=true gives flyctl its own process group so SIGKILL reaches
          // all child processes (the remote builder, any background agents) at once.
          detached: true,
        },
      );

      // Register so fail() (timeout / shutdown abort) and the reaper can kill this.
      if (proc.pid !== undefined) {
        _activeProcesses.set(deploymentId, () => killProcessGroup(proc.pid!));
      }

      let lastOutputAt = Date.now();
      let _resolved = false;
      // True once a line matching isBuildStartLine() is seen.  The stall watcher
      // returns early until then — a silent builder wake-up is not a stall.
      let buildOutputStarted = false;
      // True once the image has been pushed / a machine was created.  Silence after
      // this point is a machine-start timeout, not a registry stall.
      let postPushSeen = false;

      // Declare first so each timer can clear the other.
      let buildTimer!: ReturnType<typeof setTimeout>;
      let stallWatcher!: ReturnType<typeof setInterval>;

      stallWatcher = setInterval(() => {
        if (_resolved) return;
        if (!buildOutputStarted) return; // silent pre-build — not a stall yet
        if (Date.now() - lastOutputAt < stallSilenceMs) return;
        _resolved = true;
        clearInterval(stallWatcher);
        clearTimeout(buildTimer);
        _activeProcesses.delete(deploymentId);
        stepLog(deploymentId, postPushSeen ? "flyctl_machine_timeout" : "flyctl_stall_detected");
        const pid = proc.pid;
        if (pid !== undefined) {
          try { process.kill(-pid, "SIGINT"); } catch { /* already dead */ }
          setTimeout(() => {
            try { process.kill(-pid, "SIGKILL"); } catch { /* already dead */ }
          }, 20_000);
        }
        resolve(postPushSeen ? "machine_timeout" : "stalled");
      }, stallCheckMs);

      // Build timeout: overall hard cap for this single attempt.
      buildTimer = setTimeout(() => {
        if (_resolved) return;
        _resolved = true;
        clearInterval(stallWatcher);
        _activeProcesses.delete(deploymentId);
        if (proc.pid !== undefined) killProcessGroup(proc.pid);
        reject(new DeployError("timeout", "Fly did not respond in time. Please deploy again."));
      }, buildTimeoutMs);

      const handleChunk = (chunk: Buffer) => {
        if (_resolved) return;
        const lines = chunk.toString().split("\n").filter(Boolean);
        for (const line of lines) {
          let scrubbed = scrubSecrets(line);
          // Redact build-arg values from flyctl output so they don't appear in SSE logs.
          // Short values use word-boundary matching to avoid false positives in log text.
          for (const val of buildArgValues) {
            const escaped = val.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const pattern = val.length < 8
              ? new RegExp(`(?<![\\w./-])${escaped}(?![\\w./-])`, 'g')
              : new RegExp(escaped, 'g');
            scrubbed = scrubbed.replace(pattern, '[REDACTED]');
          }
          outputLines.push(scrubbed);
          log(deploymentId, scrubbed);
          if (!postPushSeen && isPostPushLine(scrubbed)) {
            postPushSeen = true;
            buildOutputStarted = true; // post-push implies build has started
          } else if (!buildOutputStarted && isBuildStartLine(scrubbed)) {
            buildOutputStarted = true;
          }
          const machineId = machineStartingId(scrubbed.replace(/\x1b\[[0-9;]*m/g, "").trim());
          if (machineId) machineTimes.set(machineId, Date.now());
          // Capture the deployed image ref (e.g. registry.fly.io/app:deployment-<uuid>)
          // so promoteOrClearPendingByImage can compare it against running machines.
          if (imageCapture.ref === null) {
            const imgMatch = scrubbed.match(/^image:\s+(.+)/i);
            if (imgMatch) imageCapture.ref = imgMatch[1].trim();
          }
        }
        lastOutputAt = Date.now();
      };

      // stdout and stderr both carry flyctl progress — forward both to SSE.
      proc.stdout.on("data", handleChunk);
      proc.stderr.on("data", handleChunk);

      // Without this handler, a missing flyctl binary raises ENOENT outside the
      // Promise and the catch block in runDeploy never fires.
      proc.on("error", (err: Error) => {
        if (_resolved) return;
        _resolved = true;
        clearInterval(stallWatcher);
        clearTimeout(buildTimer);
        _activeProcesses.delete(deploymentId);
        reject(err);
      });

      proc.on("close", (code: number) => {
        if (_resolved) return;
        _resolved = true;
        clearInterval(stallWatcher);
        clearTimeout(buildTimer);
        _activeProcesses.delete(deploymentId);
        if (code !== 0) {
          // When flyctl gets an unrecognised flag it prints usage text; surface
          // only the actionable "Error:" line so the message stays useful.
          const failureLine = extractBuildFailureLine(outputLines);
          const detail = failureLine ?? `Last output:\n${outputLines.slice(-20).join("\n")}`;
          reject(new DeployError("deploy", `Build or deploy failed. ${detail}`));
          return;
        }
        resolve("success");
      });
    });

  // ── First attempt ──────────────────────────────────────────────────────────
  const firstResult = await runOnce();
  if (firstResult === "success") return;

  // ── Post-push silence: machine didn't start in time ───────────────────────
  // Image was already built and pushed — no point rebuilding.
  // Collect diagnostics, log them, and surface a targeted user message.
  if (firstResult === "machine_timeout") {
    await runFlyctlDiagnostics(appName, appId, deploymentId);
    throw new DeployError(
      "timeout",
      "Your app was built, but its machine didn't start in time. Please deploy again.",
    );
  }

  // ── Registry stall: retry the build once ──────────────────────────────────
  log(deploymentId, "Fly's image registry stalled. Retrying the build once…");
  stepLog(deploymentId, "flyctl_deploy_retry");

  const retryResult = await runOnce();
  if (retryResult === "success") return;

  if (retryResult === "machine_timeout") {
    await runFlyctlDiagnostics(appName, appId, deploymentId);
    throw new DeployError(
      "timeout",
      "Your app was built, but its machine didn't start in time. Please deploy again.",
    );
  }

  // ── Both registry stalls exhausted ────────────────────────────────────────
  throw new DeployError(
    "timeout",
    "Fly's image registry did not respond. Please deploy again.",
  );
}

/**
 * After flyctl completes (success or failure), inspect which image the running
 * machines have and decide whether to promote the pending token to live or clear it.
 *
 * Rules:
 *   - No image ref captured (build failed before push) → clear pending; live unchanged.
 *   - Fly API error → leave both tokens valid; never drop the live one on uncertainty.
 *   - No machines running → build failed before machine creation; clear pending.
 *   - All machines on new image → promote pending to live.
 *   - All machines still on old image → clear pending; live unchanged.
 *   - Mixed / missing image info → leave both valid.
 */
/**
 * Extracts the deployment tag from a Fly image reference.
 *
 * Fly flyctl prints (and machines store) references in the form:
 *   registry.fly.io/<app>:deployment-<uuid>[@sha256:<digest>]
 *
 * We extract only the ":deployment-<token>" portion so that an "@sha256:..."
 * digest suffix or a different registry host cannot cause a false mismatch.
 *
 * Returns null when the image string is absent or has no recognisable
 * ":deployment-" tag — callers treat null as "unparseable → leave both valid".
 */
export function extractDeploymentTag(image: string | undefined | null): string | null {
  if (!image) return null;
  // Strip any digest suffix first so it doesn't confuse the tag extraction.
  const withoutDigest = image.split("@")[0];
  // The tag is everything after the last ":".
  const colonIdx = withoutDigest.lastIndexOf(":");
  if (colonIdx === -1) return null;
  const tag = withoutDigest.slice(colonIdx + 1);
  return tag.startsWith("deployment-") ? tag : null;
}

async function promoteOrClearPendingByImage(
  appId: string,
  appName: string,
  builtImageRef: string | null,
  isRedeploy: boolean,
): Promise<void> {
  // For first deploys and recreates, issueProxyTokenForFirstDeploy sets token_hash
  // directly with pending_token_hash = NULL.  There is nothing to promote or clear.
  if (!isRedeploy) return;

  if (!builtImageRef) {
    // No image ref captured (build failed before push) — clear pending so the
    // in-flight token doesn't linger, but the live token is untouched.
    await clearPendingToken(appId);
    console.log("[deploy] token-promotion: cleared (no image ref captured)");
    return;
  }

  const builtTag = extractDeploymentTag(builtImageRef);
  if (!builtTag) {
    // Cannot parse our own image ref — leave both valid rather than risk a lockout.
    console.log("[deploy] token-promotion: left-both (unparseable built image ref)");
    return;
  }

  let machines: import("./flyClient").FlyMachine[];
  try {
    machines = await listMachines(appName);
  } catch (err) {
    // API error — leave both tokens valid, never drop the live one on uncertainty.
    console.log(`[deploy] token-promotion: left-both (listMachines error: ${safeErr(err)})`);
    return;
  }
  if (machines.length === 0) {
    // No machines running — clear pending (deploy failed before machine creation).
    await clearPendingToken(appId);
    console.log("[deploy] token-promotion: cleared (no machines)");
    return;
  }

  const machineTags = machines.map(m => extractDeploymentTag(m.config?.image));

  // Promote only when ALL machines have the same deployment tag as this build.
  if (machineTags.every(t => t === builtTag)) {
    await promotePendingToken(appId);
    console.log(`[deploy] token-promotion: promoted (${machines.length} machine(s) running ${builtTag})`);
    return;
  }

  // Clear pending only when ALL machines have a parseable tag that is clearly
  // different from ours (i.e. still on the old image).  Any unparseable or
  // missing tag means we cannot be certain — leave both valid.
  if (machineTags.every(t => t !== null && t !== builtTag)) {
    await clearPendingToken(appId);
    console.log(`[deploy] token-promotion: cleared (${machines.length} machine(s) still on old image)`);
    return;
  }

  // Mixed or unparseable — leave both tokens valid.
  console.log(`[deploy] token-promotion: left-both (mixed or unparseable machine images, count=${machines.length})`);
}

export async function runDeploy(args: RunDeployArgs): Promise<void> {
  const { deploymentId, appId, zipBuffer, githubUrl, actorUserId, actorKeyId } = args;

  // Guard against double-completion (natural fail vs. shutdown abort racing).
  // Node.js is single-threaded so the check+set below is race-free across
  // synchronous sections; it also prevents double-cleanup if abort fires
  // concurrently with a natural completion.
  let _done = false;

  let flyAppName: string | null = null;
  let flyAppCreatedThisRun = false;
  let workDir: string | null = null;
  let flyTomlPath: string | null = null;
  let orgId: string | null = args.orgId ?? null; // captured in Step 3 for orphan recording
  // Plaintext proxy token captured during Step 3 credential rotation; passed to watchAppStartup
  // so it can probe /__ssc/app-health without reading secrets from the DB (which stores hash only).
  let proxyToken: string | null = null;
  // True when redeploying an existing Fly app — issueProxyTokenForRedeploy sets pending_token_hash
  // and promoteOrClearPendingByImage needs to run.  False for first deploys and recreates.
  let _isRedeploy = false;
  let detectedType: string | null = null; // for the activity log; null until detection ran

  // Collect log events for build log persistence.
  const _buildLogLines: string[] = [];
  const _logEmitter = eventBus.getOrCreate(deploymentId);
  const _collectLog = (event: unknown) => {
    if (
      event !== null && typeof event === "object" &&
      "type" in event &&
      (event as { type: string }).type === "log" &&
      "message" in event
    ) {
      _buildLogLines.push((event as { type: string; message: string }).message);
    }
  };
  _logEmitter.on("event", _collectLog);

  // Best-effort: record deploy.started
  recordActivity({
    eventType: ActivityEventType.DEPLOY_STARTED,
    actorType: actorUserId ? "user" : (actorKeyId ? "api_key" : "system"),
    actorUserId: actorUserId ?? null,
    actorKeyId: actorKeyId ?? null,
    orgId,
    appId,
    targetId: deploymentId,
    ip: null,
    metadata: { source: zipBuffer ? "zip" : "github" },
  });

  const fail = async (err: DeployError): Promise<void> => {
    if (_done) return; // already completed via another path
    _done = true;
    // Kill any flyctl child process still running for this deployment.
    // This is a no-op if the process already exited or was never registered.
    killDeployProcess(deploymentId);
    console.error(`[deploy] ${deploymentId} failed at ${err.stage}: ${err.message}`);
    let userMessage = err.userMessage;
    if (err.stage === "app_startup" && (flyAppCreatedThisRun || !(await hasEverSucceeded(appId)))) {
      userMessage += `\n${startupEnvHint(appId)}`;
    }
    await updateDeploymentStatus(deploymentId, "failed", {
      failure_stage: err.stage,
      failure_message: userMessage,
      error_code: err.errorCode,
      app_startup_logs: err.appStartupLogs,
      finished: true,
    });
    // Best-effort: record deploy.failed
    recordActivity({
      eventType: ActivityEventType.DEPLOY_FAILED,
      actorType: actorUserId ? "user" : (actorKeyId ? "api_key" : "system"),
      actorUserId: actorUserId ?? null,
      actorKeyId: actorKeyId ?? null,
      orgId,
      appId,
      targetId: deploymentId,
      ip: null,
      metadata: { stage: err.stage, deployment_id: deploymentId, app_type: detectedType, error_code: err.errorCode ?? err.stage },
    });
    eventBus.emit(deploymentId, { type: "error", stage: err.stage, message: userMessage });
    eventBus.emit(deploymentId, { type: "status", status: "failed" });
    eventBus.emit(deploymentId, { type: "done" });

    // An app that was built but did not start keeps its Fly app: it may only miss
    // a variable, and values can only be saved on a Fly app that exists.
    if (flyAppCreatedThisRun && flyAppName && err.stage !== "app_startup") {
      // Clear fly_app_id BEFORE destroying the Fly app so any concurrent read
      // sees NULL rather than a name that no longer exists.  A failed redeploy
      // will then create a fresh Fly app instead of trying to target the deleted one.
      await pool.query(
        "UPDATE apps SET fly_app_id = NULL WHERE id = $1",
        [appId],
      ).catch((e) => console.error("[deploy] failed to clear fly_app_id:", safeErr(e)));
      // Retry destroy up to 3 times; on total failure, log with safeErr and
      // record the app name for the reaper to clean up later.
      await destroyWithRetry(flyAppName, orgId);
    }
    if (workDir) {
      fs.rm(workDir, { recursive: true, force: true }, () => {});
    }
    if (flyTomlPath) {
      fs.unlink(flyTomlPath, () => {});
    }
  };

  // Register with the shutdown module so SIGTERM can abort this deploy if the
  // grace period expires before it finishes.  The abort callback calls fail()
  // which marks the DB, emits the final SSE events, and cleans up Fly resources.
  // flyAppName and flyAppCreatedThisRun are closed over by reference so the
  // callback reflects current state at abort time.
  registerDeploy(deploymentId, (stage: string, message: string) => {
    void fail(new DeployError(stage, message));
  });

  // Hard cap: if the whole deploy takes longer than getDeployHardCapMs(), mark it
  // failed and kill any running flyctl child process.  This catches cases where a
  // step hangs silently and no per-step timeout fires first.
  let _hardCapTimer: NodeJS.Timeout | null = setTimeout(() => {
    _hardCapTimer = null;
    void fail(new DeployError("timeout", "Fly did not respond in time. Please deploy again."));
  }, getDeployHardCapMs());

  try {
    await updateDeploymentStatus(deploymentId, "building");
    eventBus.emit(deploymentId, { type: "status", status: "building" });

    // Step 1: get/prepare source
    if (zipBuffer) {
      log(deploymentId, "Extracting zip…");
      workDir = await extractZip(zipBuffer, deploymentId);
    } else if (githubUrl) {
      log(deploymentId, `Cloning ${githubUrl}…`);
      workDir = await cloneRepo(githubUrl, deploymentId);
    } else {
      throw new DeployError("internal", "No source provided.");
    }
    // fly.toml is written outside the customer tree; --config makes flyctl read it
    // from this absolute path regardless of anything in workDir.
    flyTomlPath = workDir + ".fly.toml";

    // Step 2: detect app type (fast-fail before provisioning)
    log(deploymentId, "Detecting app type…");
    let appType: Awaited<ReturnType<typeof detectAppType>>;
    try {
      appType = await detectAppType(workDir);
      detectedType = appType.kind;
      log(deploymentId, `Detected: ${appType.kind}`);
    } catch (err) {
      throw new DeployError(
        "detect",
        err instanceof Error ? err.message : "Could not detect app type.",
      );
    }

    // Step 2b: for user-supplied Dockerfiles, sniff the EXPOSE port and reject 8787
    // before any Fly API calls are made.
    if (appType.kind === "dockerfile") {
      const exposedPort = await sniffExposePort(workDir);
      if (exposedPort === 8787) {
        throw new DeployError(
          "detect",
          "Port 8787 is reserved by the platform. Make your app listen on another port (8080 is the default).",
        );
      }
    }

    // Step 3: ensure Fly app exists
    await assertNotDeleted(appId);
    const app = await getApp(appId);
    orgId = app.org_id; // needed by destroyWithRetry inside fail()

    // Suspension check — catches the race where the app was suspended after
    // intake accepted the request but before the Fly provisioning step.
    if (app.suspended_at !== null) {
      throw new DeployError("provision", "This app is suspended. Contact the platform admin.");
    }
    let appName: string;
    if (app.fly_app_id) {
      appName = app.fly_app_id;
      // The Fly app may have been destroyed externally (or by a pre-fix failed
      // first-deploy that cleared fly_app_id late / not at all).  Verify it
      // still exists; if not, treat it like a brand-new app.
      let flyAppFound = false;
      try {
        flyAppFound = await checkFlyAppExists(appName);
      } catch {
        // Only a 404 means the app is gone (checkFlyAppExists returns false).
        // Recreating on any other error would leave the app's volume, and its
        // data, behind on the old Fly app.
        throw new DeployError("provision", "Could not reach Fly.io. Please deploy again.");
      }
      if (!flyAppFound) {
        const newName = generateFlyAppName();
        log(deploymentId, `Fly app ${appName} not found — recreating as ${newName}`);
        appName = newName;
        let recreateNetwork: string;
        try {
          recreateNetwork = networkForOrg(app.org_id);
        } catch {
          throw new DeployError("provision", "Cannot determine network for this organization. Please contact support.");
        }
        try {
          await createFlyApp(appName, process.env.FLY_ORG_SLUG!, recreateNetwork);
        } catch (err) {
          throw new DeployError("provision", "Failed to create app on Fly.io. Please try again.");
        }
        flyAppCreatedThisRun = true;
        flyAppName = appName;
        await forgetLostEnv(deploymentId, appId, appName);
        await pool.query("UPDATE apps SET fly_app_id = $1 WHERE id = $2", [appName, appId]);

        // Egress policy (recreate path — always full body: networkForOrg confirmed at createFlyApp above)
        { const t0 = Date.now(); stepLog(deploymentId, "egress_policy");
          log(deploymentId, "Setting egress network policy (full: recreated app)…");
          try { await upsertEgressPolicy(appName, EGRESS_POLICY_BODY); }
          catch (err) { stepLog(deploymentId, "egress_policy", t0); throw new DeployError("provision", "Failed to configure network policy. Please try again."); }
          stepLog(deploymentId, "egress_policy", t0); }

        // Proxy token — always reissue on recreate; capture plaintext for watchAppStartup
        { const t0 = Date.now(); stepLog(deploymentId, "proxy_credentials");
          log(deploymentId, "Setting proxy credentials…");
          const recreateToken = await issueProxyTokenForFirstDeploy(appId);
          try { await setProxySecret(appName, recreateToken); }
          catch (err) { stepLog(deploymentId, "proxy_credentials", t0); if (err instanceof DeployError) throw err; throw new DeployError("provision", "Failed to set proxy credentials. Please try again."); }
          proxyToken = recreateToken;
          stepLog(deploymentId, "proxy_credentials", t0); }
      } else {
        // Existing redeploy — full body only if app was created after network-isolation cutoff;
        // legacy body (DNS+HTTP/S) for older apps that may be on the default Fly org network.
        { const t0 = Date.now(); stepLog(deploymentId, "egress_policy");
          const isolated = isNetworkIsolated(app.created_at);
          log(deploymentId, `Applying egress network policy (${isolated ? "full" : "legacy"})…`);
          const egressBody = isolated ? EGRESS_POLICY_BODY : LEGACY_EGRESS_POLICY_BODY;
          try { await upsertEgressPolicy(appName, egressBody); }
          catch (err) { stepLog(deploymentId, "egress_policy", t0); throw new DeployError("provision", "Failed to configure network policy. Please try again."); }
          stepLog(deploymentId, "egress_policy", t0); }
        // Stage a new proxy token for redeploy; promoted to live once the new image is confirmed.
        { const t0 = Date.now(); stepLog(deploymentId, "proxy_credentials");
          log(deploymentId, "Staging proxy credentials for redeploy…");
          const redeployToken = await issueProxyTokenForRedeploy(appId);
          try { await setProxySecret(appName, redeployToken); }
          catch (err) { stepLog(deploymentId, "proxy_credentials", t0); if (err instanceof DeployError) throw err; throw new DeployError("provision", "Failed to set proxy credentials. Please try again."); }
          proxyToken = redeployToken;
          _isRedeploy = true;
          stepLog(deploymentId, "proxy_credentials", t0); }
      }
    } else {
      appName = generateFlyAppName();
      log(deploymentId, `Creating Fly app: ${appName}`);
      let createNetwork: string;
      try {
        createNetwork = networkForOrg(app.org_id);
      } catch {
        throw new DeployError("provision", "Cannot determine network for this organization. Please contact support.");
      }
      try {
        await createFlyApp(appName, process.env.FLY_ORG_SLUG!, createNetwork);
      } catch (err) {
        throw new DeployError("provision", "Failed to create app on Fly.io. Please try again.");
      }
      flyAppCreatedThisRun = true;
      flyAppName = appName;
      await forgetLostEnv(deploymentId, appId, appName);
      await pool.query("UPDATE apps SET fly_app_id = $1 WHERE id = $2", [appName, appId]);

      // Egress policy (first deploy path — always full body: networkForOrg used in createFlyApp above)
      { const t0 = Date.now(); stepLog(deploymentId, "egress_policy");
        log(deploymentId, "Setting egress network policy (full: new app)…");
        try { await upsertEgressPolicy(appName, EGRESS_POLICY_BODY); }
        catch (err) { stepLog(deploymentId, "egress_policy", t0); throw new DeployError("provision", "Failed to configure network policy. Please try again."); }
        stepLog(deploymentId, "egress_policy", t0); }

      // Proxy token — always issue on first deploy; capture plaintext for watchAppStartup
      { const t0 = Date.now(); stepLog(deploymentId, "proxy_credentials");
        log(deploymentId, "Setting proxy credentials…");
        const firstToken = await issueProxyTokenForFirstDeploy(appId);
        try { await setProxySecret(appName, firstToken); }
        catch (err) { stepLog(deploymentId, "proxy_credentials", t0); if (err instanceof DeployError) throw err; throw new DeployError("provision", "Failed to set proxy credentials. Please try again."); }
        proxyToken = firstToken;
        stepLog(deploymentId, "proxy_credentials", t0); }
    }
    flyAppName = appName;

    // Step 3a: the app's volume. Reused when it exists; created before flyctl runs.
    let volume: { id: string; region: string; created: boolean } | null = null;
    if (appNeedsVolume(appType.kind)) {
      const t0 = Date.now(); stepLog(deploymentId, "volume");
      try {
        volume = await ensureAppVolume(appName);
      } catch (err) {
        console.error(`[deploy] volume setup failed for ${appName}:`, safeErr(err));
        throw new DeployError("provision", "Failed to set up storage for your app. Please try again.");
      } finally {
        stepLog(deploymentId, "volume", t0);
      }
      log(deploymentId, volume.created ? `Created 1 GB of storage at ${DATA_PATH}` : `Using the app's storage at ${DATA_PATH}`);
    }

    // Step 3b: generate Dockerfile + fly.toml (lockfile-aware for Node)
    let envSnapshot: EnvSnapshot;
    let buildArgsForDeploy: { name: string; value: string }[] = [];
    { const t0 = Date.now(); stepLog(deploymentId, "generate_files");
      log(deploymentId, "Generating deploy files…");
      // Drop any customer fly configs before writing ours (defense in depth).
      dropCustomerFlyConfigs(workDir, deploymentId);
      try {
        // Fetch env var names so they are injected into the app container secrets list.
        // Values never leave Fly; we only need the names for the machine_config.
        envSnapshot = await takeEnvSnapshot(appId);
        const appSecretNames = envSnapshot.names;

        // For static-build: collect public build-time vars to pass as --build-arg.
        // Vars with public_value=NULL were set before migration 021; skip them and
        // notify the user so they can re-run 'ssc env set' to include them in builds.
        const publicVarRows = (appType.kind === "static-build" && appId)
          ? await pool.query<{ name: string; public_value: string | null }>(
              `SELECT name, public_value
               FROM app_env_vars
               WHERE app_id = $1
                 AND name ~ '^(VITE_|REACT_APP_|NEXT_PUBLIC_|PUBLIC_)'
               ORDER BY name`,
              [appId],
            )
          : { rows: [] as { name: string; public_value: string | null }[] };

        for (const row of publicVarRows.rows) {
          if (row.public_value !== null) {
            buildArgsForDeploy.push({ name: row.name, value: row.public_value });
          } else {
            log(deploymentId, `${row.name} was set before build-time support. Run 'ssc env set <app> ${row.name}' again to include it in builds.`);
          }
        }

        const { nodeVersionLog, storageLog } = await generateDeployFiles(workDir, appName, appType, appId, undefined, appSecretNames, buildArgsForDeploy, app.name, flyTomlPath, volume?.region);
        if (nodeVersionLog) log(deploymentId, nodeVersionLog);
        if (storageLog) log(deploymentId, storageLog);
      } catch (err) {
        stepLog(deploymentId, "generate_files", t0);
        throw new DeployError(
          "provision",
          err instanceof Error ? err.message : "Failed to generate deploy files.",
        );
      }
      stepLog(deploymentId, "generate_files", t0); }

    // Step 4: deploy
    await assertNotDeleted(appId);
    await updateDeploymentStatus(deploymentId, "deploying");
    eventBus.emit(deploymentId, { type: "status", status: "deploying" });
    const flyctlTimes: FlyctlTimes = { begin: Date.now(), machines: new Map(), end: 0 };

    const _imageCapture: { ref: string | null } = { ref: null };
    let _flyctlErr: Error | null = null;
    { const t0 = Date.now(); stepLog(deploymentId, "flyctl_deploy");
      try { await runFlyctlDeploy(workDir, appName, deploymentId, buildArgsForDeploy, appId, flyTomlPath, _imageCapture, flyctlTimes.machines); }
      catch (err) { _flyctlErr = err as Error; }
      flyctlTimes.end = Date.now();
      stepLog(deploymentId, "flyctl_deploy", t0); }

    // Step 4a-post: promote or clear pending token based on which image is running.
    // Runs after flyctl regardless of success/failure — the machine image is authoritative.
    await promoteOrClearPendingByImage(appId, appName, _imageCapture.ref, _isRedeploy).catch(e =>
      console.error("[deploy] token promotion error:", safeErr(e))
    );
    if (_flyctlErr) throw _flyctlErr;
    // The new machine started with every env change made before the snapshot.
    await clearEnvPending(appId, envSnapshot).catch((e) =>
      console.error("[deploy] could not clear pending env changes:", safeErr(e))
    );
    // NULL for static sites. A volume from an earlier server version of the app
    // stays on Fly unattached, and the next server deploy picks it up again.
    await pool.query("UPDATE apps SET volume_id = $1 WHERE id = $2", [volume?.id ?? null, appId]);
    try {
      await assertNotDeleted(appId);
    } catch (err) {
      await stopDeletedApp(appId, appName); // flyctl may have started a machine after the delete
      throw err;
    }

    // Step 4b: verify the access proxy is up
    { const t0 = Date.now(); stepLog(deploymentId, "proxy_verify");
      log(deploymentId, "Verifying access proxy…");
      try {
        await verifyProxy(appName, appId);
      } catch {
        stepLog(deploymentId, "proxy_verify", t0);
        // Proxy failed to come up — destroy every machine so auto_start_machines
        // cannot bring the app back up in a half-deployed state.
        const machines = await listMachines(appName);
        await Promise.all(machines.map((m) => destroyMachine(appName, m.id).catch(() => {})));
        throw new DeployError(
          "verify",
          "The app did not come up behind the access proxy, so it was taken offline. Please redeploy.",
        );
      }
      stepLog(deploymentId, "proxy_verify", t0); }

    // Step 4c: watch for app startup crash (60 s window)
    { const t0 = Date.now(); stepLog(deploymentId, "app_startup_watch");
      log(deploymentId, "Checking your app starts (up to 60s)…");
      const startupOutcome = await watchAppStartup(appId, appName, proxyToken ?? "", flyctlTimes);
      if (startupOutcome.outcome === "app_crashed") {
        stepLog(deploymentId, "app_startup_watch", t0);
        // firstCrashLine is already scrubbed and deduped by fetchStartupOutput.
        const crashLine = startupOutcome.firstCrashLine?.slice(0, 200);
        const crashMsg = crashLine
          ? `Your app crashed on startup: ${crashLine}`
          : "Your app crashed on startup. Check the app output for details.";
        // Fire a Discord alert (deduped by crash_loop+appId within 6h so watchdog won't double-alert).
        void recordAlert("crash_loop", appId, { message: (startupOutcome.firstCrashLine ?? "app crashed on startup").slice(0, 120) });
        throw new DeployError("app_startup", crashMsg, "app_crashed", startupOutcome.appStartupLogs);
      }
      if (startupOutcome.outcome === "app_not_responding") {
        stepLog(deploymentId, "app_startup_watch", t0);
        void recordAlert("crash_loop", appId, { message: "app did not respond after deploy" });
        // If there was any app output before the timeout, include the last line.
        const lastLine = startupOutcome.firstCrashLine?.slice(0, 200);
        const notRespondingMsg = lastLine
          ? `Your app started but never answered on port 8080. Last output: ${lastLine}`
          : "Your app did not respond after starting. Check that it listens on port 8080.";
        throw new DeployError("app_startup", notRespondingMsg, "app_not_responding", startupOutcome.appStartupLogs);
      }
      stepLog(deploymentId, "app_startup_watch", t0); }

    // Step 5: success
    // Guard: if abort fired during an earlier await (e.g. runFlyctlDeploy),
    // fail() already set _done = true.  Skip the success path so we don't
    // overwrite the failed status in the DB.
    if (_done) return;
    _done = true;
    // The live URL follows Fly's deterministic pattern; no JSON parsing needed.
    // fly_machine_id is left NULL — it is purely informational and would require
    // a separate listMachines() API call that isn't worth the extra latency here.
    const appUrl = `https://${appName}.fly.dev`;
    await pool.query(
      `UPDATE apps SET subdomain = $1 WHERE id = $2`,
      [appUrl, appId],
    );
    await updateDeploymentStatus(deploymentId, "success", {
      finished: true,
    });
    // Best-effort: record deploy.succeeded
    recordActivity({
      eventType: ActivityEventType.DEPLOY_SUCCEEDED,
      actorType: actorUserId ? "user" : (actorKeyId ? "api_key" : "system"),
      actorUserId: actorUserId ?? null,
      actorKeyId: actorKeyId ?? null,
      orgId,
      appId,
      targetId: deploymentId,
      ip: null,
      metadata: { deployment_id: deploymentId, app_type: detectedType },
    });
    eventBus.emit(deploymentId, { type: "url", url: appUrl });
    eventBus.emit(deploymentId, { type: "status", status: "success" });
    eventBus.emit(deploymentId, { type: "done" });

    stepLog(deploymentId, "done");
    log(deploymentId, `Deploy complete: ${appUrl}`);
  } catch (err: unknown) {
    if (err instanceof DeployError) {
      await fail(err);
    } else {
      await fail(new DeployError("internal", "An unexpected error occurred. Please try again."));
      console.error("[deploy] unexpected:", safeErr(err));
      captureException(err, { deploymentId, appId, orgId, stage: "internal" });
    }
  } finally {
    // Cancel the hard cap timer if it hasn't fired yet.
    if (_hardCapTimer) { clearTimeout(_hardCapTimer); _hardCapTimer = null; }
    // Always unregister — whether the deploy succeeded, failed, or was aborted.
    unregisterDeploy(deploymentId);
    _logEmitter.off("event", _collectLog);
    // Best-effort: persist the build log (already scrubbed line-by-line in runFlyctlDeploy).
    await saveBuildLog(deploymentId, _buildLogLines).catch((e) =>
      console.error("[deploy] failed to save build log:", safeErr(e)),
    );
    if (workDir) {
      fs.rm(workDir, { recursive: true, force: true }, () => {});
    }
    if (flyTomlPath) {
      fs.unlink(flyTomlPath, () => {});
    }
  }
}
