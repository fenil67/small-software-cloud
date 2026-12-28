import { Router, Request, Response } from "express";
import { requireAuth } from "../middleware/requireAuth";
import { requireScope } from "../middleware/requireScope";
import { pool } from "../db";
import { killDeployProcess } from "../services/deployRunner";
import { DELETED_APP_KEEP_DAYS, stopDeletedApp } from "../lib/softDelete";
import { asyncHandler } from "../lib/asyncHandler";
import { safeErr, scrubSecrets } from "../lib/safeErr";
import { ensureOrg } from "../lib/clerkSync";
import { ActivityEventType, recordActivityInTx } from "../lib/activityLog";
import { testOverride } from "../lib/testOverride";

export const appsRouter = Router();
appsRouter.use(requireAuth);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Every route here: a malformed id is "not found", not a database error (500).
appsRouter.param("id", (_req, res, next, id: string) => {
  if (UUID_RE.test(id)) next();
  else res.status(404).json({ error: "app_not_found" });
});
appsRouter.param("deploymentId", (_req, res, next, id: string) => {
  if (UUID_RE.test(id)) next();
  else res.status(404).json({ error: "deployment_not_found" });
});

// Resolve internal org ID for both auth types
async function getOrgId(req: Request): Promise<string | null> {
  const sscAuth = req.sscAuth!;
  if (sscAuth.type === "api_key") return sscAuth.internalOrgId!;
  if (!sscAuth.clerkOrgId) return null;

  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM orgs WHERE clerk_org_id = $1",
    [sscAuth.clerkOrgId],
  );
  if (rows[0]) return rows[0].id;

  // Lazy-create: brand-new workspace — token arrives before our orgs row is seeded.
  // clerkOrgId is from the verified Clerk session token, never from user input.
  return await ensureOrg(sscAuth.clerkOrgId);
}

appsRouter.get("/", requireScope("read"), asyncHandler(async (req: Request, res: Response) => {
  const orgId = await getOrgId(req);
  if (!orgId) { res.status(400).json({ error: "no_active_org" }); return; }

  const { rows } = await pool.query(
    `SELECT
       a.id, a.name, a.slug, a.source_type, a.source_ref,
       a.fly_app_id, a.subdomain, a.created_at,
       a.suspended_at IS NOT NULL AS suspended,
       a.status,
       a.volume_id IS NOT NULL AS has_storage,
       (SELECT d.status FROM deployments d
        WHERE d.app_id = a.id
        ORDER BY d.created_at DESC LIMIT 1) AS latest_deployment_status,
       (SELECT d.finished_at FROM deployments d
        WHERE d.app_id = a.id AND d.status IN ('success','failed','cancelled')
        ORDER BY d.created_at DESC LIMIT 1) AS last_deployed_at
     FROM apps a
     WHERE a.org_id = $1 AND a.deleted_at IS NULL
     ORDER BY a.created_at DESC`,
    [orgId],
  );
  res.json(rows);
}));

appsRouter.get("/:id", requireScope("read"), asyncHandler(async (req: Request, res: Response) => {
  const orgId = await getOrgId(req);
  if (!orgId) { res.status(400).json({ error: "no_active_org" }); return; }

  const { rows } = await pool.query(
    `SELECT
       a.id, a.name, a.slug, a.source_type, a.source_ref,
       a.fly_app_id, a.subdomain, a.created_at,
       a.suspended_at IS NOT NULL AS suspended,
       a.status,
       a.volume_id IS NOT NULL AS has_storage,
       (SELECT d.status FROM deployments d
        WHERE d.app_id = a.id
        ORDER BY d.created_at DESC LIMIT 1) AS latest_deployment_status,
       (SELECT d.finished_at FROM deployments d
        WHERE d.app_id = a.id AND d.status IN ('success','failed','cancelled')
        ORDER BY d.created_at DESC LIMIT 1) AS last_deployed_at
     FROM apps a
     WHERE a.id = $1 AND a.org_id = $2 AND a.deleted_at IS NULL`,
    [req.params.id, orgId],
  );
  if (!rows[0]) { res.status(404).json({ error: "app_not_found" }); return; }
  res.json(rows[0]);
}));

// GET /v1/apps/:id/deployments — last 50 deployments for an app, newest first
appsRouter.get("/:id/deployments", requireScope("read"), asyncHandler(async (req: Request, res: Response) => {
  const orgId = await getOrgId(req);
  if (!orgId) { res.status(400).json({ error: "no_active_org" }); return; }

  // Verify app belongs to this org
  const appCheck = await pool.query<{ id: string }>(
    "SELECT id FROM apps WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL",
    [req.params.id, orgId],
  );
  if (!appCheck.rows[0]) { res.status(404).json({ error: "app_not_found" }); return; }

  const { rows } = await pool.query(
    `SELECT id, status, version, started_at, finished_at, failure_stage, failure_message,
            error_code, app_startup_logs
     FROM deployments
     WHERE app_id = $1
     ORDER BY created_at DESC
     LIMIT 50`,
    [req.params.id],
  );
  res.json(rows);
}));

// GET /v1/apps/:id/deployments/:deploymentId/logs — build log for a deployment
// Access: workspace members only (Clerk org or API key with read scope).
// Users who are only in app_access (shared viewers) have no org claim, so
// getOrgId() returns null or mismatches the app's org_id — both → 404.
// Suspended apps: logs are still visible (they document the last deploy).
appsRouter.get("/:id/deployments/:deploymentId/logs", requireScope("read"), asyncHandler(async (req: Request, res: Response) => {
  const orgId = await getOrgId(req);
  if (!orgId) { res.status(400).json({ error: "no_active_org" }); return; }

  // Verify app belongs to this org (deleted apps → 404)
  const appCheck = await pool.query<{ id: string }>(
    "SELECT id FROM apps WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL",
    [req.params.id, orgId],
  );
  if (!appCheck.rows[0]) { res.status(404).json({ error: "app_not_found" }); return; }

  // Verify deployment belongs to this app (prevents cross-app ID guessing)
  const depCheck = await pool.query<{ id: string }>(
    "SELECT id FROM deployments WHERE id = $1 AND app_id = $2",
    [req.params.deploymentId, req.params.id],
  );
  if (!depCheck.rows[0]) { res.status(404).json({ error: "deployment_not_found" }); return; }

  const { rows } = await pool.query<{ content: string; truncated: boolean; created_at: string }>(
    "SELECT content, truncated, created_at FROM deployment_build_logs WHERE deployment_id = $1",
    [req.params.deploymentId],
  );
  if (rows.length === 0) {
    res.status(404).json({ error: "logs_not_found" });
    return;
  }

  res.json({
    // scrubSecrets again at read time as defence-in-depth (content is already
    // scrubbed line-by-line before storage, but this is a no-cost safety net).
    content: scrubSecrets(rows[0].content),
    truncated: rows[0].truncated,
    created_at: rows[0].created_at,
  });
}));

// DELETE /v1/apps/:id
// Soft delete: the app goes offline and loses all access now, and its name and
// app slot are free. The Fly app and volume stay for 7 days (lib/softDelete.ts).
appsRouter.delete("/:id", requireScope("manage"), asyncHandler(async (req: Request, res: Response) => {
  const sscAuth = req.sscAuth!;

  // Clerk sessions require org:admin — API keys with manage scope are allowed
  if (sscAuth.type === "clerk" && sscAuth.clerkOrgRole !== "org:admin") {
    res.status(403).json({ error: "org_admin_required" });
    return;
  }

  const orgId = await getOrgId(req);
  if (!orgId) { res.status(400).json({ error: "no_active_org" }); return; }

  const { rows } = await pool.query<{ id: string; fly_app_id: string | null }>(
    "SELECT id, fly_app_id FROM apps WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL",
    [req.params.id, orgId],
  );
  if (!rows[0]) { res.status(404).json({ error: "app_not_found" }); return; }

  const { fly_app_id } = rows[0];
  const appId = rows[0].id;

  // Resolve actor user ID
  let actorUserId: string | null = null;
  let actorEmail: string | null = null;
  if (sscAuth.type === "clerk" && sscAuth.clerkUserId) {
    const { rows: userRows } = await pool.query<{ id: string; email: string }>(
      "SELECT id, email FROM users WHERE clerk_user_id = $1",
      [sscAuth.clerkUserId],
    );
    actorUserId = userRows[0]?.id ?? null;
    actorEmail = userRows[0]?.email ?? null;
  } else if (sscAuth.type === "api_key" && sscAuth.apiKeyCreatedBy) {
    actorUserId = sscAuth.apiKeyCreatedBy;
  }

  // Wrap soft-delete + activity event in a transaction (R4: security event)
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "UPDATE apps SET deleted_at = now(), machines_stopped_at = NULL WHERE id = $1",
      [appId],
    );
    await client.query("DELETE FROM app_access WHERE app_id = $1", [appId]);
    await client.query("DELETE FROM pending_access WHERE app_id = $1", [appId]);
    await client.query("DELETE FROM proxy_codes WHERE app_id = $1", [appId]);
    await client.query("DELETE FROM email_otps WHERE app_id = $1", [appId]);
    await client.query("DELETE FROM email_outbox WHERE app_id = $1 AND status IN ('queued', 'sending')", [appId]);
    await recordActivityInTx(client, {
      eventType: ActivityEventType.APP_DELETED,
      actorType: sscAuth.type === "clerk" ? "user" : "api_key",
      actorUserId,
      actorEmail: sscAuth.type === "clerk" ? actorEmail : null,
      actorKeyId: sscAuth.type === "api_key" ? (sscAuth.apiKeyId ?? null) : null,
      orgId,
      appId,
      metadata: {},
    });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  // Stop a deploy that is still running, then the machines. If Fly fails here the
  // reaper retries; until then the proxy already refuses everyone.
  const { rows: running } = await pool.query<{ id: string }>(
    "SELECT id FROM deployments WHERE app_id = $1 AND status IN ('queued', 'building', 'deploying')",
    [appId],
  );
  for (const d of running) killDeployProcess(d.id);
  if (fly_app_id) await stopDeletedApp(appId, fly_app_id);

  res.status(200).json({ deleted: true, data_kept_days: DELETED_APP_KEEP_DAYS });
}));

// ─── Runtime logs ────────────────────────────────────────────────────────────

const RUNTIME_LOG_DEFAULT_LIMIT = 200;
const RUNTIME_LOG_MAX_LIMIT = 1000;
const RUNTIME_LOG_STREAM_BACKFILL = 100;
const RUNTIME_LOG_STREAM_PING_MS = 15_000;
const RUNTIME_LOG_STREAM_TIMEOUT_MS = 30 * 60 * 1000; // 30 min
const RUNTIME_LOG_STREAM_MAX_CONCURRENT = 5;

// per-user SSE connection tracker: streamKey → appId → list of closeThisStream callbacks (oldest first)
const _streamConnections = new Map<string, Map<string, Array<() => void>>>();
// per-user slot count (for overall cap enforcement): streamKey → count
const _streamSlotCount = new Map<string, number>();

function _streamKey(req: Request): string {
  const auth = req.sscAuth!;
  if (auth.type === "api_key") return `ak:${auth.apiKeyId ?? "unknown"}`;
  return `u:${auth.clerkUserId ?? "unknown"}`;
}

function _countStreams(streamKey: string): number {
  return _streamSlotCount.get(streamKey) ?? 0;
}

/** Exported for test reset. */
export function _resetStreamConnectionsForTest(): void {
  _streamConnections.clear();
  _streamSlotCount.clear();
}

// GET /v1/apps/:id/runtime-logs
// Cursor-based, newest first. ?before=<id>&limit=<n>&include_platform=1
appsRouter.get("/:id/runtime-logs", requireScope("read"), asyncHandler(async (req: Request, res: Response) => {
  const orgId = await getOrgId(req);
  if (!orgId) { res.status(400).json({ error: "no_active_org" }); return; }

  const appCheck = await pool.query<{ id: string }>(
    "SELECT id FROM apps WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL",
    [req.params.id, orgId],
  );
  if (!appCheck.rows[0]) { res.status(404).json({ error: "app_not_found" }); return; }

  const beforeRaw = req.query.before;
  const before = typeof beforeRaw === "string" && /^\d+$/.test(beforeRaw) ? parseInt(beforeRaw, 10) : null;

  const limitRaw = req.query.limit;
  const limit = Math.min(
    typeof limitRaw === "string" && /^\d+$/.test(limitRaw) ? parseInt(limitRaw, 10) : RUNTIME_LOG_DEFAULT_LIMIT,
    RUNTIME_LOG_MAX_LIMIT,
  );

  const includePlatform = req.query.include_platform === "1";

  const params: unknown[] = [req.params.id, limit];
  let extraClauses = "";
  if (before !== null) {
    params.push(before);
    extraClauses += ` AND id < $${params.length}`;
  }
  if (!includePlatform) {
    params.push("app");
    extraClauses += ` AND source = $${params.length}`;
  }

  const { rows } = await pool.query<{
    id: string;
    ts: string;
    instance: string | null;
    region: string | null;
    level: string | null;
    line: string;
    source: string;
  }>(
    `SELECT id::text, ts, instance, region, level, line, source
     FROM app_runtime_logs
     WHERE app_id = $1
       ${extraClauses}
     ORDER BY ts DESC, id DESC
     LIMIT $2`, // nosemgrep: javascript.express.security.injection.tainted-sql-string.tainted-sql-string
    params,
  );

  // next_before is the id of the oldest row in this page (for the next cursor)
  const nextBefore = rows.length === limit ? rows[rows.length - 1]?.id ?? null : null;

  res.json({ logs: rows, next_before: nextBefore });
}));

// GET /v1/apps/:id/runtime-logs/stream
// SSE tail. ?after=<id> to skip backfill rows already seen. ?include_platform=1 for platform lines.
appsRouter.get("/:id/runtime-logs/stream", requireScope("read"), asyncHandler(async (req: Request, res: Response) => {
  const orgId = await getOrgId(req);
  if (!orgId) { res.status(400).json({ error: "no_active_org" }); return; }

  const appCheck = await pool.query<{ id: string }>(
    "SELECT id FROM apps WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL",
    [req.params.id, orgId],
  );
  if (!appCheck.rows[0]) { res.status(404).json({ error: "app_not_found" }); return; }

  const appId = req.params.id;
  const includePlatform = req.query.include_platform === "1";

  // Concurrency cap per user/key (test-harness override only — SSC_TEST=1 required)
  const maxConcurrent = testOverride("RUNTIME_LOG_STREAM_MAX_CONCURRENT_OVERRIDE") ?? RUNTIME_LOG_STREAM_MAX_CONCURRENT;
  const streamKey = _streamKey(req);

  let userAppMap = _streamConnections.get(streamKey);
  if (!userAppMap) { userAppMap = new Map(); _streamConnections.set(streamKey, userAppMap); }

  const appClosers = userAppMap.get(appId) ?? [];
  if (!userAppMap.has(appId)) userAppMap.set(appId, appClosers);

  if (appClosers.length > 0) {
    // "Newest wins": evict the oldest stream on this (user, app) pair.
    // Remove before calling so the old stream's cleanup finds nothing to remove (no double-free).
    const oldest = appClosers.shift()!;
    oldest(); // calls old stream's cleanup (decrements _streamSlotCount) + res.end
    // Re-increment for the new stream (net: slot count unchanged)
    _streamSlotCount.set(streamKey, (_streamSlotCount.get(streamKey) ?? 0) + 1);
    // oldest's cleanup may have deleted the appId key; restore so new stream can register
    if (!_streamConnections.has(streamKey)) _streamConnections.set(streamKey, userAppMap);
    if (!userAppMap.has(appId)) userAppMap.set(appId, appClosers);
  } else {
    // New app slot: check overall cap across all apps for this user/key
    const currentSlots = _countStreams(streamKey);
    if (currentSlots >= maxConcurrent) {
      res.status(429).json({ error: "too_many_streams" });
      return;
    }
    _streamSlotCount.set(streamKey, currentSlots + 1);
  }

  const afterRaw = req.query.after;
  const afterId = typeof afterRaw === "string" && /^\d+$/.test(afterRaw) ? parseInt(afterRaw, 10) : null;

  // Backfill: send RUNTIME_LOG_STREAM_BACKFILL most-recent rows (or rows since afterId)
  let highWaterMark: number | null = afterId;

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  function sendEvent(name: string, data: unknown): void {
    res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  // Declared before cleanup so they are initialized (to undefined) before any
  // async suspension point. Using let avoids a TDZ ReferenceError if cleanup()
  // is called (e.g. via "newest wins" eviction) before the timers are set up.
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

  // Declared before use in cleanup; assigned immediately below.
  let closeThisStream!: () => void;

  let _cleaned = false;
  function cleanup(): void {
    if (_cleaned) return;
    _cleaned = true;
    try {
      clearInterval(pollTimer);
      clearInterval(pingTimer);
      clearTimeout(timeoutTimer);
      // Remove this stream's closer from the connections map
      const appMapC = _streamConnections.get(streamKey);
      if (appMapC) {
        const closers = appMapC.get(appId) ?? [];
        const idx = closers.indexOf(closeThisStream);
        if (idx !== -1) closers.splice(idx, 1);
        if (closers.length === 0) appMapC.delete(appId);
        if (appMapC.size === 0) _streamConnections.delete(streamKey);
      }
      const n = _streamSlotCount.get(streamKey) ?? 1;
      if (n <= 1) { _streamSlotCount.delete(streamKey); }
      else { _streamSlotCount.set(streamKey, n - 1); }
    } catch (err) {
      // Should never happen — log but never rethrow so the process cannot be
      // brought down by an unexpected cleanup error.
      console.error("[stream cleanup] unexpected error (bug)", safeErr(err));
    }
  }

  closeThisStream = function (): void {
    cleanup();
    res.end();
  };

  appClosers.push(closeThisStream);

  req.on("close", cleanup);
  res.on("close", cleanup);
  res.on("error", cleanup);

  // Backfill
  try {
    // Test-only: artificial delay to force "newest wins" eviction to race against
    // an in-progress backfill (TDZ regression — SSC_TEST=1 required)
    const backfillDelayMs = testOverride("RUNTIME_LOG_STREAM_BACKFILL_DELAY_MS_OVERRIDE");
    if (backfillDelayMs !== null) {
      await new Promise<void>((r) => setTimeout(r, backfillDelayMs));
    }
    const backfillParams: unknown[] = [appId, RUNTIME_LOG_STREAM_BACKFILL];
    let backfillExtra = "";
    if (afterId !== null) {
      backfillParams.push(afterId);
      backfillExtra += ` AND id > $${backfillParams.length}`;
    }
    if (!includePlatform) {
      backfillParams.push("app");
      backfillExtra += ` AND source = $${backfillParams.length}`;
    }
    const backfillRows = await pool.query<{
      id: string;
      ts: string;
      instance: string | null;
      region: string | null;
      level: string | null;
      line: string;
      source: string;
    }>(
      `SELECT id::text, ts, instance, region, level, line, source
       FROM app_runtime_logs
       WHERE app_id = $1
         ${backfillExtra}
       ORDER BY id DESC
       LIMIT $2`, // nosemgrep: javascript.express.security.injection.tainted-sql-string.tainted-sql-string
      backfillParams,
    );

    // Send oldest→newest
    const ordered = backfillRows.rows.slice().reverse();
    for (const row of ordered) {
      sendEvent("log", row);
      const rowId = parseInt(row.id, 10);
      if (highWaterMark === null || rowId > highWaterMark) highWaterMark = rowId;
    }
  } catch {
    // DB error on backfill — still continue tailing
  }

  // Poll interval (test-harness override only — SSC_TEST=1 required)
  const pollMs = testOverride("RUNTIME_LOG_STREAM_POLL_MS_OVERRIDE") ?? 1_000;
  pollTimer = setInterval(async () => {
    try {
      const pollParams: unknown[] = [appId];
      let pollExtra = "";
      if (highWaterMark !== null) {
        pollParams.push(highWaterMark);
        pollExtra += ` AND id > $${pollParams.length}`;
      }
      if (!includePlatform) {
        pollParams.push("app");
        pollExtra += ` AND source = $${pollParams.length}`;
      }
      const { rows } = await pool.query<{
        id: string;
        ts: string;
        instance: string | null;
        region: string | null;
        level: string | null;
        line: string;
        source: string;
      }>(
        `SELECT id::text, ts, instance, region, level, line, source
         FROM app_runtime_logs
         WHERE app_id = $1
           ${pollExtra}
         ORDER BY id ASC
         LIMIT 500`, // nosemgrep: javascript.express.security.injection.tainted-sql-string.tainted-sql-string
        pollParams,
      );
      for (const row of rows) {
        sendEvent("log", row);
        const rowId = parseInt(row.id, 10);
        if (highWaterMark === null || rowId > highWaterMark) highWaterMark = rowId;
      }
    } catch {
      // DB errors during polling are non-fatal — keep tailing
    }
  }, pollMs);

  // Heartbeat interval (test-harness override only — SSC_TEST=1 required)
  const pingMs = testOverride("RUNTIME_LOG_STREAM_PING_MS_OVERRIDE") ?? RUNTIME_LOG_STREAM_PING_MS;
  pingTimer = setInterval(() => {
    if (testOverride("RUNTIME_LOG_STREAM_HEARTBEAT_FAIL_OVERRIDE") !== null) {
      // Test-only: simulate a heartbeat write failure to verify slot release
      cleanup();
      res.end();
      return;
    }
    try {
      res.write(": ping\n\n");
    } catch {
      cleanup();
      res.end();
    }
  }, pingMs);

  // 30-minute hard timeout
  timeoutTimer = setTimeout(() => {
    sendEvent("done", { reason: "timeout" });
    cleanup();
    res.end();
  }, testOverride("RUNTIME_LOG_STREAM_TIMEOUT_MS_OVERRIDE") ?? RUNTIME_LOG_STREAM_TIMEOUT_MS);
}));
