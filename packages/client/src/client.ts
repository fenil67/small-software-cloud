/**
 * SscClient — typed wrapper around the SSC HTTP API.
 *
 * Configuration is resolved from (in order of precedence):
 *   1. Constructor argument
 *   2. SSC_API_KEY / SSC_API_URL env vars
 *   3. ~/.config/ssc/config.json
 */

import fs from "fs";
import path from "path";
import FormData from "form-data";
import axios from "axios";
import { makeAxios, extractErrorMessage, extractSharingError, extractAppError, throwIfInsufficientScope } from "./http";
import { resolveConfig, SscConfig } from "./config";
import { zipDirectory } from "./zip";
import type {
  App,
  Deployment,
  DeploymentSummary,
  BuildLog,
  IntakeResponse,
  DeployOptions,
  DeployEvent,
  AccessList,
  ShareResult,
  AppEnvVar,
  EnvApplyResult,
  RuntimeLogEntry,
} from "./types";

/**
 * Thrown by deployZip / deployGithub when the platform returns 503
 * {"error":"platform_updating"}.  The CLI catches this and retries once after
 * retryAfterSeconds.
 */
export class PlatformUpdatingError extends Error {
  constructor(public readonly retryAfterSeconds: number) {
    super("Utir is updating, try again in a minute");
    this.name = "PlatformUpdatingError";
  }
}

/**
 * Thrown by deployZip / deployGithub when the platform returns 409
 * {"error":"name_taken"}.  The CLI catches this and prints a helpful message
 * with the exact redeploy command.
 */
export class NameTakenError extends Error {
  constructor(
    public readonly appName: string,
    public readonly existingAppId: string | null,
    message: string,
  ) {
    super(message);
    this.name = "NameTakenError";
  }
}

function throwIfPlatformUpdating(err: unknown): void {
  if (axios.isAxiosError(err) && err.response?.status === 503) {
    const body = err.response?.data as Record<string, unknown> | undefined;
    if (body?.error === "platform_updating") {
      const retryAfter = typeof body?.retry_after === "number" ? body.retry_after : 30;
      throw new PlatformUpdatingError(retryAfter);
    }
  }
}

function throwIfNameTaken(err: unknown): void {
  if (axios.isAxiosError(err) && err.response?.status === 409) {
    const body = err.response?.data as Record<string, unknown> | undefined;
    if (body?.error === "name_taken") {
      const appName = typeof body?.message === "string"
        ? (body.message as string).match(/named '([^']+)'/)?.[1] ?? ""
        : "";
      const existingId = typeof body?.existing_app_id === "string" ? body.existing_app_id : null;
      const msg = typeof body?.message === "string" ? body.message : "name_taken";
      throw new NameTakenError(appName, existingId, msg);
    }
  }
}

/** Read the "name" field from package.json in dirPath, or return null. */
function readPackageJsonName(dirPath: string): string | null {
  try {
    const raw = fs.readFileSync(path.join(dirPath, "package.json"), "utf8");
    const pkg = JSON.parse(raw) as { name?: unknown };
    if (typeof pkg.name === "string" && pkg.name) return pkg.name;
  } catch {}
  return null;
}

export class SscClient {
  private config: SscConfig;

  constructor(config?: Partial<SscConfig>) {
    const resolved = resolveConfig();
    this.config = { ...resolved, ...config };
  }

  // ─── Apps ─────────────────────────────────────────────────────────────────

  /** List the workspace's apps, newest first. */
  async listApps(): Promise<App[]> {
    const ax = makeAxios(this.config);
    try {
      const { data } = await ax.get<App[]>("/v1/apps");
      return data;
    } catch (err) {
      throwIfInsufficientScope(err);
      throw new Error(extractAppError(err));
    }
  }

  async getApp(appId: string): Promise<App> {
    const ax = makeAxios(this.config);
    try {
      const { data } = await ax.get<App>(`/v1/apps/${appId}`);
      return data;
    } catch (err) {
      throwIfInsufficientScope(err);
      throw new Error(extractAppError(err));
    }
  }

  async deleteApp(appId: string): Promise<void> {
    const ax = makeAxios(this.config);
    try {
      await ax.delete(`/v1/apps/${appId}`);
    } catch (err) {
      throwIfInsufficientScope(err);
      throw new Error(extractAppError(err));
    }
  }

  // ─── Auth ──────────────────────────────────────────────────────────────────

  /** Validate the configured API key against the server. Returns the org name. */
  async checkAuth(): Promise<{ org: string }> {
    const ax = makeAxios(this.config);
    try {
      const { data } = await ax.get<{ org: string }>("/v1/auth/check");
      return data;
    } catch (err) {
      throwIfInsufficientScope(err);
      throw new Error(extractErrorMessage(err));
    }
  }

  // ─── Deploy ────────────────────────────────────────────────────────────────

  /**
   * Zip a local directory and submit it for deployment.
   * Returns immediately with a deployment ID.
   */
  async deployZip(
    dirPath: string,
    opts: DeployOptions = {},
  ): Promise<IntakeResponse> {
    const zipBuffer = await zipDirectory(dirPath, opts.onSecretsLeftOut);

    const derivedName =
      opts.appName ??
      readPackageJsonName(dirPath) ??
      path.basename(path.resolve(dirPath));

    const form = new FormData();
    form.append("code", zipBuffer, { filename: "app.zip", contentType: "application/zip" });
    form.append("app_name", derivedName);
    if (opts.appId) form.append("app_id", opts.appId);

    const ax = makeAxios(this.config);
    try {
      const { data } = await ax.post<IntakeResponse>(
        "/v1/deployments/intake/zip",
        form,
        { headers: form.getHeaders(), timeout: 120_000 },
      );
      return data;
    } catch (err) {
      throwIfInsufficientScope(err);
      throwIfPlatformUpdating(err);
      throwIfNameTaken(err);
      throw new Error(extractErrorMessage(err));
    }
  }

  /**
   * Submit a GitHub URL for deployment.
   * Returns immediately with a deployment ID.
   */
  async deployGithub(
    githubUrl: string,
    opts: DeployOptions = {},
  ): Promise<IntakeResponse> {
    // Derive app name from the repo slug in the URL if not provided explicitly
    let repoName: string | undefined;
    try {
      const parts = new URL(githubUrl).pathname.split("/").filter(Boolean);
      if (parts[1]) repoName = parts[1];
    } catch {}
    const derivedName = opts.appName ?? repoName;

    const ax = makeAxios(this.config);
    try {
      const { data } = await ax.post<IntakeResponse>(
        "/v1/deployments/intake/github",
        {
          github_url: githubUrl,
          ...(opts.appId ? { app_id: opts.appId } : {}),
          ...(derivedName ? { app_name: derivedName } : {}),
        },
      );
      return data;
    } catch (err) {
      throwIfInsufficientScope(err);
      throwIfPlatformUpdating(err);
      throwIfNameTaken(err);
      throw new Error(extractErrorMessage(err));
    }
  }

  // ─── Logs ─────────────────────────────────────────────────────────────────

  /** List the last 50 deployments for an app, newest first. */
  async listDeployments(appId: string): Promise<DeploymentSummary[]> {
    const ax = makeAxios(this.config);
    try {
      const { data } = await ax.get<DeploymentSummary[]>(`/v1/apps/${appId}/deployments`);
      return data;
    } catch (err) {
      throwIfInsufficientScope(err);
      throw new Error(extractErrorMessage(err));
    }
  }

  /** Fetch the build log for a specific deployment. */
  async getBuildLog(appId: string, deploymentId: string): Promise<BuildLog> {
    const ax = makeAxios(this.config);
    try {
      const { data } = await ax.get<BuildLog>(`/v1/apps/${appId}/deployments/${deploymentId}/logs`);
      return data;
    } catch (err) {
      throwIfInsufficientScope(err);
      throw new Error(extractErrorMessage(err));
    }
  }

  // ─── Status ────────────────────────────────────────────────────────────────

  async getDeployment(deploymentId: string): Promise<Deployment> {
    const ax = makeAxios(this.config);
    try {
      const { data } = await ax.get<Deployment>(`/v1/deployments/${deploymentId}`);
      return data;
    } catch (err) {
      throwIfInsufficientScope(err);
      throw new Error(extractErrorMessage(err));
    }
  }

  // ─── Sharing ───────────────────────────────────────────────────────────────

  /** Grant access to an app by email. email_status says whether an invitation email goes out. */
  async shareApp(appId: string, email: string): Promise<ShareResult> {
    const ax = makeAxios(this.config);
    try {
      const { data } = await ax.post<ShareResult>(
        `/v1/apps/${appId}/access`,
        { email },
      );
      return data;
    } catch (err) {
      throwIfInsufficientScope(err);
      throw new Error(extractSharingError(err));
    }
  }

  /** Revoke access to an app by email (removes both app_access and pending rows). */
  async unshareApp(appId: string, email: string): Promise<void> {
    const ax = makeAxios(this.config);
    try {
      await ax.delete(`/v1/apps/${appId}/access/${encodeURIComponent(email)}`);
    } catch (err) {
      throwIfInsufficientScope(err);
      throw new Error(extractSharingError(err));
    }
  }

  /** List current users and pending grants for an app. */
  async listAccess(appId: string): Promise<AccessList> {
    const ax = makeAxios(this.config);
    try {
      const { data } = await ax.get<AccessList>(`/v1/apps/${appId}/access`);
      return data;
    } catch (err) {
      throwIfInsufficientScope(err);
      throw new Error(extractSharingError(err));
    }
  }

  // ─── Env vars ──────────────────────────────────────────────────────────────

  /** List env variable names for an app (names only, never values). */
  async listEnv(appId: string): Promise<AppEnvVar[]> {
    const ax = makeAxios(this.config);
    try {
      const { data } = await ax.get<AppEnvVar[]>(`/v1/apps/${appId}/env`);
      return data;
    } catch (err) {
      throwIfInsufficientScope(err);
      throw new Error(extractErrorMessage(err));
    }
  }

  /** Set or replace an env variable. Returns a warning string for public-prefixed names. */
  async setEnv(appId: string, name: string, value: string): Promise<{ warning?: string }> {
    const ax = makeAxios(this.config);
    try {
      const { data } = await ax.put<{ ok: boolean; warning?: string }>(`/v1/apps/${appId}/env`, { name, value });
      return { warning: data.warning };
    } catch (err) {
      throwIfInsufficientScope(err);
      throw new Error(extractErrorMessage(err));
    }
  }

  /** Remove an env variable. */
  async unsetEnv(appId: string, name: string): Promise<void> {
    const ax = makeAxios(this.config);
    try {
      await ax.delete(`/v1/apps/${appId}/env/${encodeURIComponent(name)}`);
    } catch (err) {
      throwIfInsufficientScope(err);
      throw new Error(extractErrorMessage(err));
    }
  }

  /** Restart app machines so staged env changes take effect. */
  async applyEnv(appId: string): Promise<EnvApplyResult> {
    const ax = makeAxios(this.config);
    try {
      const { data } = await ax.post<EnvApplyResult>(`/v1/apps/${appId}/env/apply`);
      return data;
    } catch (err) {
      throwIfInsufficientScope(err);
      throw new Error(extractErrorMessage(err));
    }
  }

  // ─── Runtime logs ─────────────────────────────────────────────────────────

  /**
   * Fetch a page of runtime log entries.
   * Returns entries newest-first; pass `before` to paginate backwards.
   */
  async getRuntimeLogs(
    appId: string,
    opts: { before?: string; limit?: number; includePlatform?: boolean } = {},
  ): Promise<RuntimeLogEntry[]> {
    const ax = makeAxios(this.config);
    const params: Record<string, string> = {};
    if (opts.before) params.before = opts.before;
    if (opts.limit !== undefined) params.limit = String(opts.limit);
    if (opts.includePlatform) params.include_platform = "1";
    try {
      const { data } = await ax.get<{ logs: RuntimeLogEntry[]; next_before: string | null }>(
        `/v1/apps/${appId}/runtime-logs`, { params },
      );
      return data.logs;
    } catch (err) {
      throwIfInsufficientScope(err);
      throw new Error(extractErrorMessage(err));
    }
  }

  /**
   * Stream runtime logs via SSE.  Calls `onLine` for each log entry as it
   * arrives.  Reconnects after a server close or network drop, using `after`
   * to resume without duplicates.  Uses exponential backoff (1 s → 30 s,
   * random jitter ±20 %, reset after 60 s connected).  Stops when the
   * AbortSignal fires.
   */
  async streamRuntimeLogs(
    appId: string,
    opts: {
      after?: string;
      includePlatform?: boolean;
      signal: AbortSignal;
      onLine: (entry: RuntimeLogEntry) => void;
    },
  ): Promise<void> {
    const { signal, onLine } = opts;
    let afterId = opts.after;
    // Test-only: allow overriding reconnect base delay (SSC_TEST=1 guard)
    let baseDelayMs = 1_000;
    if (process.env.SSC_TEST === "1") {
      const raw = process.env.STREAM_RECONNECT_DELAY_MS;
      if (raw) {
        const n = parseInt(raw, 10);
        if (Number.isFinite(n) && n >= 0) baseDelayMs = n;
      }
    }
    const maxDelayMs = 30_000;
    const resetAfterMs = 60_000;
    let attempt = 0;

    while (!signal.aborted) {
      let connectedAt: number | null = null;

      try {
        const params: Record<string, string> = {};
        if (afterId) params.after = afterId;
        if (opts.includePlatform) params.include_platform = "1";

        const ax = makeAxios(this.config);
        const url = `/v1/apps/${appId}/runtime-logs/stream`;
        const response = await ax.get(url, {
          params,
          responseType: "stream",
          timeout: 0,
          signal,
        });

        connectedAt = Date.now();
        attempt = 0; // reset backoff after a successful connection

        await new Promise<void>((resolve, reject) => {
          let buffer = "";
          let currentEvent = "";
          const stream = response.data as NodeJS.ReadableStream;

          stream.on("data", (chunk: Buffer) => {
            buffer += chunk.toString("utf8");
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";

            for (const rawLine of lines) {
              if (rawLine.startsWith("event: ")) {
                currentEvent = rawLine.slice("event: ".length).trim();
              } else if (rawLine.startsWith("data: ")) {
                if (currentEvent === "log") {
                  const payload = rawLine.slice("data: ".length).trim();
                  if (!payload) continue;
                  try {
                    const entry = JSON.parse(payload) as RuntimeLogEntry;
                    afterId = entry.id;
                    onLine(entry);
                  } catch {}
                }
                currentEvent = "";
              } else if (rawLine.trim() === "") {
                currentEvent = "";
              }
            }
          });

          stream.on("end", () => resolve());
          stream.on("error", (err: Error) => reject(err));

          signal.addEventListener("abort", () => {
            resolve();
          }, { once: true });
        });
      } catch (err) {
        // AbortError → clean exit
        if (signal.aborted) break;
        if (axios.isAxiosError(err) && err.code === "ERR_CANCELED") break;
      }

      if (signal.aborted) break;

      // Backoff: reset if we were connected for 60+ s, otherwise exponential
      if (connectedAt !== null && Date.now() - connectedAt >= resetAfterMs) {
        attempt = 0;
      }
      const delay = Math.min(baseDelayMs * Math.pow(2, attempt), maxDelayMs);
      const jitter = delay * 0.2 * (Math.random() * 2 - 1); // ±20 %
      attempt++;
      const waitMs = Math.max(0, Math.round(delay + jitter));
      await new Promise<void>((r) => {
        const t = setTimeout(r, waitMs);
        signal.addEventListener("abort", () => { clearTimeout(t); r(); }, { once: true });
      });
    }
  }

  // ─── SSE stream ────────────────────────────────────────────────────────────

  /**
   * Open the SSE stream for a deployment and call onEvent for each event.
   * Resolves when the stream ends (done event or connection closed).
   */
  async streamDeployment(
    deploymentId: string,
    onEvent: (event: DeployEvent) => void,
  ): Promise<void> {
    const ax = makeAxios(this.config);

    // Use responseType: 'stream' to get raw HTTP stream
    const response = await ax.get(
      `/v1/deployments/${deploymentId}/stream`,
      { responseType: "stream", timeout: 0 },
    );

    return new Promise<void>((resolve, reject) => {
      let buffer = "";

      response.data.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const raw = line.slice("data: ".length).trim();
          if (!raw) continue;
          try {
            const event = JSON.parse(raw) as DeployEvent;
            onEvent(event);
            if (event.type === "done") {
              resolve();
            }
          } catch {
            // ignore malformed SSE lines
          }
        }
      });

      response.data.on("end", () => resolve());
      response.data.on("error", (err: Error) => reject(err));
    });
  }

  /**
   * Watch a deployment to completion, with automatic reconnect and polling
   * fallback if the SSE stream drops before a "done" event arrives.
   *
   * On stream drop:
   *   1. Calls onReconnect() once (default: writes "Connection lost, checking
   *      status…" to stderr).
   *   2. Polls GET /v1/deployments/:id every 3 s for up to 10 minutes.
   *   3. Synthesizes the appropriate events (status, error, done) from the
   *      terminal poll result so the caller sees a consistent event sequence.
   */
  async watchDeployment(
    deploymentId: string,
    onEvent: (event: DeployEvent) => void,
    options?: {
      onReconnect?: () => void;
      pollIntervalMs?: number;
      pollTimeoutMs?: number;
    },
  ): Promise<void> {
    const onReconnect = options?.onReconnect ?? (() => {
      process.stderr.write("\nConnection lost, checking status…\n");
    });
    const pollInterval = options?.pollIntervalMs ?? 3_000;
    const pollTimeout = options?.pollTimeoutMs ?? 10 * 60 * 1000;

    let gotDone = false;

    try {
      await this.streamDeployment(deploymentId, (event) => {
        if (event.type === "done") gotDone = true;
        onEvent(event);
      });
      return; // stream ended cleanly
    } catch {
      // stream dropped — fall through to polling
    }

    if (gotDone) return; // done event arrived before the drop; nothing to do

    onReconnect();

    const deadline = Date.now() + pollTimeout;
    while (Date.now() < deadline) {
      await new Promise<void>((r) => setTimeout(r, pollInterval));

      let deployment: Deployment;
      try {
        deployment = await this.getDeployment(deploymentId);
      } catch {
        // API unreachable — keep retrying until timeout
        continue;
      }

      const { status, failure_stage, failure_message, url } = deployment;

      if (status === "success") {
        if (url) onEvent({ type: "url", url });
        onEvent({ type: "status", status: "success" });
        onEvent({ type: "done" });
        return;
      }

      if (status === "failed") {
        if (failure_stage && failure_message) {
          onEvent({ type: "error", stage: failure_stage, message: failure_message });
        }
        onEvent({ type: "status", status: "failed" });
        onEvent({ type: "done" });
        return;
      }

      // still building/deploying/queued — keep polling
    }

    // Poll timed out — synthesize a failure so the caller doesn't hang
    onEvent({
      type: "error",
      stage: "stream",
      message: "Lost connection to deploy stream and timed out waiting for a result.",
    });
    onEvent({ type: "status", status: "failed" });
    onEvent({ type: "done" });
  }
}
