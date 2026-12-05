import { SscClient } from "@ssc/client";

export interface LogsOptions {
  runtime?: boolean;
  lines?: string;
  follow?: boolean;
  platform?: boolean;
  timestamps?: boolean;
}

export async function logs(appId: string, opts: LogsOptions = {}): Promise<void> {
  const client = new SscClient();

  // --follow implies --runtime
  const useRuntime = opts.runtime || opts.follow;

  if (!useRuntime) {
    // ── Build log (default) ──────────────────────────────────────────────────
    try {
      const deployments = await client.listDeployments(appId);
      if (deployments.length === 0) {
        console.error("No deployments found for this app.");
        process.exit(1);
      }

      const TERMINAL = new Set(["success", "failed", "cancelled"]);
      const latest = deployments.find((d) => TERMINAL.has(d.status));
      if (!latest) {
        console.error("No completed deployment found. Build may still be in progress.");
        process.exit(1);
      }

      const log = await client.getBuildLog(appId, latest.id);
      if (log.truncated) {
        process.stderr.write("[build log was truncated]\n");
      }
      process.stdout.write(log.content);
      if (!log.content.endsWith("\n")) process.stdout.write("\n");
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    return;
  }

  // ── Runtime log ─────────────────────────────────────────────────────────────
  const limit = opts.lines !== undefined ? parseInt(opts.lines, 10) : 100;
  if (!Number.isFinite(limit) || limit < 1 || limit > 1000) {
    console.error("Error: --lines must be between 1 and 1000");
    process.exit(1);
  }
  const includePlatform = opts.platform ?? false;

  function printEntry(entry: { ts: string; line: string; source: "app" | "platform" }): void {
    let prefix = "";
    if (opts.timestamps) prefix += `${entry.ts} `;
    if (includePlatform && entry.source === "platform") prefix += "[fly] ";
    process.stdout.write(prefix + entry.line + "\n");
  }

  if (!opts.follow) {
    // ── Static fetch: newest-first from API, print oldest-first ───────────────
    try {
      const entries = await client.getRuntimeLogs(appId, { limit, includePlatform });
      // API returns newest-first; print oldest-first
      for (const e of entries.reverse()) {
        printEntry(e);
      }
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    return;
  }

  // ── Follow mode ──────────────────────────────────────────────────────────────
  // First, fetch the last <limit> lines for initial context (oldest-first)
  let afterId: string | undefined;
  try {
    const initial = await client.getRuntimeLogs(appId, { limit, includePlatform });
    for (const e of initial.reverse()) {
      printEntry(e);
      afterId = e.id;
    }
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  // Then stream live updates
  const ac = new AbortController();

  // Exit 0 on SIGINT
  process.on("SIGINT", () => {
    ac.abort();
  });

  try {
    await client.streamRuntimeLogs(appId, {
      after: afterId,
      includePlatform,
      signal: ac.signal,
      onLine: (entry) => {
        printEntry(entry);
      },
    });
  } catch (err) {
    if (!ac.signal.aborted) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  }

  process.exit(0);
}
