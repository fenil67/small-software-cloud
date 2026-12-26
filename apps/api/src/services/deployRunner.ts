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
import { createFlyApp, destroyFlyApp, checkFlyAppExists, upsertEgressPolicy, EGRESS_POLICY_BODY, LEGACY_EGRESS_POLICY_BODY, listMachines, destroyMachine } from "./flyClient";
import { isNetworkIsolated } from "../lib/egressIsolation";
import { networkForOrg } from "../lib/flyNetwork";
import { safeErr, scrubSecrets } from "../lib/safeErr";
import { captureException } from "../lib/sentry";
import { gitEnv, flyctlEnv } from "../lib/childEnv";
import { parseGithubUrl, buildCloneArgs, checkDirSize, GithubUrlError } from "../lib/githubUrl";
import { detectAppType } from "./appDetector";
import { generateDeployFiles, sniffExposePort } from "./dockerfileGen";
import { issueProxyToken } from "../lib/proxyCredentials";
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
  constructor(public stage: string, public userMessage: string) {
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
    await updateDeploymentStatus(deploymentId, "failed", {
      failure_stage: err.stage,
      failure_message: err.userMessage,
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
      metadata: { stage: err.stage, deployment_id: deploymentId },
    });
    eventBus.emit(deploymentId, { type: "error", stage: err.stage, message: err.userMessage });
    eventBus.emit(deploymentId, { type: "status", status: "failed" });
    eventBus.emit(deploymentId, { type: "done" });

    if (flyAppCreatedThisRun && flyAppName) {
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
        // If the existence check itself errors, assume missing and recreate.
        flyAppFound = false;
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
        await pool.query("UPDATE apps SET fly_app_id = $1 WHERE id = $2", [appName, appId]);

        // Egress policy (recreate path — always full body: networkForOrg confirmed at createFlyApp above)
        { const t0 = Date.now(); stepLog(deploymentId, "egress_policy");
          log(deploymentId, "Setting egress network policy (full: recreated app)…");
          try { await upsertEgressPolicy(appName, EGRESS_POLICY_BODY); }
          catch (err) { stepLog(deploymentId, "egress_policy", t0); throw new DeployError("provision", "Failed to configure network policy. Please try again."); }
          stepLog(deploymentId, "egress_policy", t0); }

        // Proxy token — always reissue on recreate
        { const t0 = Date.now(); stepLog(deploymentId, "proxy_credentials");
          log(deploymentId, "Setting proxy credentials…");
          const recreateToken = await issueProxyToken(appId);
          try { await setProxySecret(appName, recreateToken); }
          catch (err) { stepLog(deploymentId, "proxy_credentials", t0); if (err instanceof DeployError) throw err; throw new DeployError("provision", "Failed to set proxy credentials. Please try again."); }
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
        // Ensure proxy credentials exist (issue if missing)
        const { rows: credRows } = await pool.query<{ app_id: string }>(
          "SELECT app_id FROM proxy_credentials WHERE app_id = $1",
          [appId],
        );
        if (credRows.length === 0) {
          const t0 = Date.now(); stepLog(deploymentId, "proxy_credentials");
          log(deploymentId, "Setting proxy credentials…");
          const redeployToken = await issueProxyToken(appId);
          try { await setProxySecret(appName, redeployToken); }
          catch (err) { stepLog(deploymentId, "proxy_credentials", t0); if (err instanceof DeployError) throw err; throw new DeployError("provision", "Failed to set proxy credentials. Please try again."); }
          stepLog(deploymentId, "proxy_credentials", t0);
        }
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
      await pool.query("UPDATE apps SET fly_app_id = $1 WHERE id = $2", [appName, appId]);

      // Egress policy (first deploy path — always full body: networkForOrg used in createFlyApp above)
      { const t0 = Date.now(); stepLog(deploymentId, "egress_policy");
        log(deploymentId, "Setting egress network policy (full: new app)…");
        try { await upsertEgressPolicy(appName, EGRESS_POLICY_BODY); }
        catch (err) { stepLog(deploymentId, "egress_policy", t0); throw new DeployError("provision", "Failed to configure network policy. Please try again."); }
        stepLog(deploymentId, "egress_policy", t0); }

      // Proxy token — always issue on first deploy
      { const t0 = Date.now(); stepLog(deploymentId, "proxy_credentials");
        log(deploymentId, "Setting proxy credentials…");
        const firstToken = await issueProxyToken(appId);
        try { await setProxySecret(appName, firstToken); }
        catch (err) { stepLog(deploymentId, "proxy_credentials", t0); if (err instanceof DeployError) throw err; throw new DeployError("provision", "Failed to set proxy credentials. Please try again."); }
        stepLog(deploymentId, "proxy_credentials", t0); }
    }
    flyAppName = appName;

    // Step 3b: generate Dockerfile + fly.toml (lockfile-aware for Node)
    let buildArgsForDeploy: { name: string; value: string }[] = [];
    { const t0 = Date.now(); stepLog(deploymentId, "generate_files");
      log(deploymentId, "Generating deploy files…");
      // Drop any customer fly configs before writing ours (defense in depth).
      dropCustomerFlyConfigs(workDir, deploymentId);
      try {
        // Fetch env var names so they are injected into the app container secrets list.
        // Values never leave Fly; we only need the names for the machine_config.
        const envRows = appId
          ? await pool.query<{ name: string }>(
              `SELECT name FROM app_env_vars WHERE app_id = $1 ORDER BY name`,
              [appId],
            )
          : { rows: [] as { name: string }[] };
        const appSecretNames = envRows.rows.map((r) => r.name);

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

        const { nodeVersionLog } = await generateDeployFiles(workDir, appName, appType, appId, undefined, appSecretNames, buildArgsForDeploy, app.name, flyTomlPath);
        if (nodeVersionLog) log(deploymentId, nodeVersionLog);
      } catch (err) {
        stepLog(deploymentId, "generate_files", t0);
        throw new DeployError(
          "provision",
          err instanceof Error ? err.message : "Failed to generate deploy files.",
        );
      }
      stepLog(deploymentId, "generate_files", t0); }

    // Step 4: deploy
    await updateDeploymentStatus(deploymentId, "deploying");
    eventBus.emit(deploymentId, { type: "status", status: "deploying" });

    { const t0 = Date.now(); stepLog(deploymentId, "flyctl_deploy");
      try { await runFlyctlDeploy(workDir, appName, deploymentId, buildArgsForDeploy, appId, flyTomlPath); }
      catch (err) { stepLog(deploymentId, "flyctl_deploy", t0); throw err; }
      stepLog(deploymentId, "flyctl_deploy", t0); }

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
      metadata: { deployment_id: deploymentId },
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
