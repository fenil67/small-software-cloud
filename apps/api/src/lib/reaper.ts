/**
 * Deployment reaper.
 *
 * reapStalledDeployments — marks deployments stuck in an in-progress status
 *   for > 15 minutes as failed.
 *
 * reapOrphanedFlyApps — retries destroying Fly apps that deployRunner could
 *   not destroy after all its inline retries.  A 404 from Fly counts as
 *   success (app already gone) and removes the row.
 *
 * stopDeletedApps / purgeDeletedApps (softDelete.ts) — keep deleted apps offline,
 *   then destroy their Fly app and volume after 7 days.
 *
 * All of them run on API boot and every 5 minutes thereafter.
 */
import { pool } from "../db";
import { safeErr } from "./safeErr";
import { destroyFlyApp } from "../services/flyClient";
import { killDeployProcess } from "../services/deployRunner";
import { runProbeRound, runMetricsRound, runCrashLoopRound } from "./watchdog";
import { checkOrgMembership } from "./clerkSync";
import { purgeDeletedApps, stopDeletedApp, stopDeletedApps } from "./softDelete";
import { runEmailOutboxSender } from "./email/outbox";

const TIMEOUT_MINUTES = 15;
const INTERVAL_MS = 5 * 60 * 1000;

export async function reapStalledDeployments(): Promise<number> {
  // COALESCE(started_at, created_at): deployments inserted before the
  // started_at-on-building fix have started_at = NULL; fall back to created_at
  // so they are still reaped after the timeout window.
  const { rows } = await pool.query<{
    id: string;
    app_id: string;
    fly_app_id: string | null;
    org_id: string;
  }>(
    `SELECT d.id, d.app_id, a.fly_app_id, a.org_id
     FROM deployments d
     JOIN apps a ON a.id = d.app_id
     WHERE d.status IN ('queued', 'building', 'deploying')
       AND COALESCE(d.started_at, d.created_at) < now() - INTERVAL '${TIMEOUT_MINUTES} minutes'`,
  );
  if (rows.length === 0) return 0;

  let count = 0;
  for (const { id, app_id, fly_app_id, org_id } of rows) {
    // Atomically claim this deployment so concurrent reapers don't double-process.
    const { rowCount } = await pool.query(
      `UPDATE deployments
       SET status          = 'failed',
           failure_stage   = 'timeout',
           failure_message = 'Fly did not respond in time. Please deploy again.',
           finished_at     = now()
       WHERE id = $1
         AND status IN ('queued', 'building', 'deploying')`,
      [id],
    );
    if ((rowCount ?? 0) === 0) continue; // already updated by another reaper or the deploy runner
    count++;

    // Kill any flyctl child process still registered for this deployment.
    killDeployProcess(id);

    // For first deploys, destroy the Fly app to avoid leaving a pending app running
    // and potentially billing. For redeployments it stays, with its machines, volume
    // and variables. An app that was built but did not start counts as deployed.
    if (fly_app_id) {
      const { rows: successRows } = await pool.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM deployments
         WHERE app_id = $1 AND (status = 'success' OR failure_stage = 'app_startup')`,
        [app_id],
      );
      const existedBefore = parseInt(successRows[0]?.c ?? "0", 10) > 0;
      if (!existedBefore) {
        await pool.query("UPDATE apps SET fly_app_id = NULL WHERE id = $1 AND fly_app_id = $2", [app_id, fly_app_id]);
        try {
          await destroyFlyApp(fly_app_id);
          console.log(`[reaper] destroyed Fly app for timed-out first deploy: ${fly_app_id}`);
        } catch (err) {
          console.error(
            `[reaper] failed to destroy Fly app ${fly_app_id} for timed-out deploy:`,
            safeErr(err),
          );
          await pool.query(
            `INSERT INTO orphaned_fly_apps (fly_app_name, org_id, last_error)
             VALUES ($1, $2, $3)
             ON CONFLICT (fly_app_name) DO UPDATE
               SET org_id     = COALESCE(EXCLUDED.org_id, orphaned_fly_apps.org_id),
                   last_error = EXCLUDED.last_error`,
            [fly_app_id, org_id, String(safeErr(err))],
          ).catch(() => {});
        }
      }
    }
  }
  if (count > 0) {
    console.log(`[reaper] marked ${count} stalled deployment(s) as failed`);
  }
  return count;
}

/**
 * Retries destroying every Fly app recorded in orphaned_fly_apps.
 * Successful destroys (including 404-already-gone) remove the row.
 * Failed destroys update last_error for operator visibility.
 * Returns the number of apps successfully destroyed.
 */
export async function reapOrphanedFlyApps(): Promise<number> {
  const { rows } = await pool.query<{ fly_app_name: string }>(
    "SELECT fly_app_name FROM orphaned_fly_apps ORDER BY created_at",
  );
  if (rows.length === 0) return 0;

  let destroyed = 0;
  for (const { fly_app_name } of rows) {
    try {
      // destroyFlyApp already treats 404 as success — no special case needed.
      await destroyFlyApp(fly_app_name);
      await pool.query(
        "DELETE FROM orphaned_fly_apps WHERE fly_app_name = $1",
        [fly_app_name],
      );
      console.log(`[reaper] destroyed orphaned Fly app: ${fly_app_name}`);
      destroyed++;
    } catch (err) {
      console.error(
        `[reaper] failed to destroy orphaned Fly app ${fly_app_name}:`,
        safeErr(err),
      );
      await pool.query(
        "UPDATE orphaned_fly_apps SET last_error = $1 WHERE fly_app_name = $2",
        [String(safeErr(err)), fly_app_name],
      ).catch(() => {});
    }
  }
  return destroyed;
}

/**
 * Marks in-progress deployments of soft-deleted apps as failed and stops any
 * machine they started.
 *
 * When a user deletes an app while a deploy is running, the deploy runner
 * eventually fails but the deployment record may stay stuck in an in-progress
 * state.  This function sweeps those up so they don't linger in the dashboard.
 */
export async function reapDeploymentsOfDeletedApps(): Promise<number> {
  const { rows } = await pool.query<{
    id: string;
    app_id: string;
    fly_app_id: string | null;
  }>(
    `SELECT d.id, d.app_id, a.fly_app_id
     FROM deployments d
     JOIN apps a ON a.id = d.app_id
     WHERE d.status IN ('queued', 'building', 'deploying')
       AND a.deleted_at IS NOT NULL`,
  );
  if (rows.length === 0) return 0;

  let count = 0;
  for (const { id, app_id, fly_app_id } of rows) {
    const { rowCount } = await pool.query(
      `UPDATE deployments
       SET status          = 'failed',
           failure_stage   = 'app_deleted',
           failure_message = 'The app was deleted.',
           finished_at     = now()
       WHERE id = $1
         AND status IN ('queued', 'building', 'deploying')`,
      [id],
    );
    if ((rowCount ?? 0) === 0) continue; // already updated by concurrent reaper
    count++;

    // Kill any flyctl child process still registered for this deployment.
    killDeployProcess(id);

    // The deploy may have started a machine after the delete. Stop it again; the
    // Fly app itself stays until purgeDeletedApps, with the app's data.
    if (fly_app_id) {
      await pool.query("UPDATE apps SET machines_stopped_at = NULL WHERE id = $1", [app_id]);
      await stopDeletedApp(app_id, fly_app_id);
    }
  }
  if (count > 0) {
    console.log(`[reaper] marked ${count} deployment(s) for deleted apps as failed`);
  }
  return count;
}

/** Delete runtime log rows older than 30 days. */
export async function reapOldRuntimeLogs(): Promise<number> {
  const { rowCount } = await pool.query(
    `DELETE FROM app_runtime_logs WHERE created_at < now() - INTERVAL '30 days'`,
  );
  const count = rowCount ?? 0;
  if (count > 0) {
    console.log(`[reaper] deleted ${count} old runtime log(s)`);
  }
  return count;
}

/**
 * Per-app 100 MB cap: for any app whose runtime logs exceed 100 MB (summed bytes),
 * delete oldest rows until the app is back under the cap.
 * Returns the total number of rows deleted.
 */
export async function reapRuntimeLogsBySize(): Promise<number> {
  // Find apps over the 100 MB cap
  const { rows } = await pool.query<{ app_id: string; total_bytes: string }>(
    `SELECT app_id, SUM(bytes)::text AS total_bytes
     FROM app_runtime_logs
     GROUP BY app_id
     HAVING SUM(bytes) > 100 * 1024 * 1024`,
  );
  if (rows.length === 0) return 0;

  let totalDeleted = 0;
  const CAP_BYTES = 100 * 1024 * 1024;

  for (const { app_id, total_bytes } of rows) {
    if (parseInt(total_bytes, 10) <= CAP_BYTES) continue;

    // Keep only the newest rows whose cumulative bytes stay within the cap.
    // Delete every row not in that keep-set (i.e. the oldest overflow rows).
    const { rowCount } = await pool.query(
      `WITH ordered AS (
         SELECT id,
                SUM(bytes) OVER (ORDER BY id DESC) AS running_total_newest_first
         FROM app_runtime_logs
         WHERE app_id = $1
       ),
       to_keep AS (
         SELECT id FROM ordered WHERE running_total_newest_first <= $2
       )
       DELETE FROM app_runtime_logs
       WHERE app_id = $1 AND id NOT IN (SELECT id FROM to_keep)`,
      [app_id, CAP_BYTES],
    );
    const deleted = rowCount ?? 0;
    totalDeleted += deleted;
    if (deleted > 0) {
      console.log(`[reaper] deleted ${deleted} runtime log row(s) for app ${app_id} (over 100 MB cap)`);
    }
  }

  return totalDeleted;
}

/** Delete build logs older than 30 days. */
export async function reapOldBuildLogs(): Promise<number> {
  const { rowCount } = await pool.query(
    `DELETE FROM deployment_build_logs WHERE created_at < now() - INTERVAL '30 days'`,
  );
  const count = rowCount ?? 0;
  if (count > 0) {
    console.log(`[reaper] deleted ${count} old build log(s)`);
  }
  return count;
}

/** Delete proxy_codes rows whose expires_at is more than 1 hour in the past. */
export async function reapExpiredProxyCodes(): Promise<number> {
  const { rowCount } = await pool.query(
    `DELETE FROM proxy_codes WHERE expires_at < now() - INTERVAL '1 hour'`,
  );
  const count = rowCount ?? 0;
  if (count > 0) {
    console.log(`[reaper] deleted ${count} expired proxy code(s)`);
  }
  return count;
}

/** Delete codes of the beta request form that expired more than 1 hour ago. */
export async function reapExpiredBetaCodes(): Promise<number> {
  const { rowCount } = await pool.query("DELETE FROM beta_codes WHERE expires_at < now() - INTERVAL '1 hour'");
  const count = rowCount ?? 0;
  if (count > 0) {
    console.log(`[reaper] deleted ${count} expired beta code(s)`);
  }
  return count;
}

/**
 * Checks every active API key that has a creator and revokes those whose
 * creator has left their org or been deleted.
 *
 * Returns the number of keys revoked.
 * Never revokes on API errors (checkOrgMembership returns null).
 */
export async function reapKeysByMembership(): Promise<number> {
  // Fetch all active keys that have a created_by user
  const { rows } = await pool.query<{
    key_id: string;
    clerk_user_id: string;
    clerk_org_id: string;
  }>(
    `SELECT ak.id AS key_id, u.clerk_user_id, o.clerk_org_id
     FROM api_keys ak
     JOIN users u ON u.id = ak.created_by
     JOIN orgs  o ON o.id = ak.org_id
     WHERE ak.revoked_at IS NULL
       AND ak.created_by IS NOT NULL`,
  );

  let revoked = 0;
  for (const { key_id, clerk_user_id, clerk_org_id } of rows) {
    let result: Awaited<ReturnType<typeof checkOrgMembership>>;
    try {
      result = await checkOrgMembership(clerk_user_id, clerk_org_id);
    } catch {
      // Unexpected error from checkOrgMembership itself — skip
      continue;
    }

    if (result === null) {
      // API error — do not revoke
      continue;
    }

    if (!result.member) {
      const reason = result.reason === "deleted" ? "creator_deleted" : "creator_left_org";
      await pool.query(
        `UPDATE api_keys SET revoked_at = now(), revoked_reason = $1
         WHERE id = $2 AND revoked_at IS NULL`,
        [reason, key_id],
      );
      revoked++;
    }
  }

  if (revoked > 0) {
    console.log(`[reaper] revoked ${revoked} key(s) whose creator left or was deleted`);
  }
  return revoked;
}

const EMAIL_OUTBOX_INTERVAL_MS = 30_000; // 30 seconds

const PROBE_INTERVAL_MS = (() => {
  const raw = process.env.WATCHDOG_PROBE_SECONDS;
  if (raw !== undefined) {
    const v = parseInt(raw, 10);
    if (Number.isInteger(v) && v >= 30 && v <= 3600) return v * 1000;
  }
  return 120 * 1000; // default 120 s
})();
const METRICS_INTERVAL_MS  = 15 * 60 * 1000; // 15 minutes
const MEMBERSHIP_REAP_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

export function startReaper(): void {
  reapStalledDeployments().catch((err) =>
    console.error("[reaper] boot run failed:", safeErr(err)),
  );
  reapOrphanedFlyApps().catch((err) =>
    console.error("[reaper] orphan boot run failed:", safeErr(err)),
  );
  reapExpiredProxyCodes().catch((err) =>
    console.error("[reaper] proxy-codes boot run failed:", safeErr(err)),
  );
  reapExpiredBetaCodes().catch((err) =>
    console.error("[reaper] beta-codes boot run failed:", safeErr(err)),
  );
  reapOldBuildLogs().catch((err) =>
    console.error("[reaper] build-logs boot run failed:", safeErr(err)),
  );
  reapOldRuntimeLogs().catch((err) =>
    console.error("[reaper] runtime-logs boot run failed:", safeErr(err)),
  );
  reapRuntimeLogsBySize().catch((err) =>
    console.error("[reaper] runtime-logs-size boot run failed:", safeErr(err)),
  );
  reapDeploymentsOfDeletedApps().catch((err) =>
    console.error("[reaper] deleted-apps boot run failed:", safeErr(err)),
  );
  stopDeletedApps().catch((err) =>
    console.error("[reaper] stop-deleted boot run failed:", safeErr(err)),
  );
  purgeDeletedApps().catch((err) =>
    console.error("[reaper] purge-deleted boot run failed:", safeErr(err)),
  );
  setInterval(() => {
    reapStalledDeployments().catch((err) =>
      console.error("[reaper] interval run failed:", safeErr(err)),
    );
    reapOrphanedFlyApps().catch((err) =>
      console.error("[reaper] orphan interval run failed:", safeErr(err)),
    );
    reapExpiredProxyCodes().catch((err) =>
      console.error("[reaper] proxy-codes interval run failed:", safeErr(err)),
    );
    reapExpiredBetaCodes().catch((err) =>
      console.error("[reaper] beta-codes interval run failed:", safeErr(err)),
    );
    reapOldBuildLogs().catch((err) =>
      console.error("[reaper] build-logs interval run failed:", safeErr(err)),
    );
    reapOldRuntimeLogs().catch((err) =>
      console.error("[reaper] runtime-logs interval run failed:", safeErr(err)),
    );
    reapRuntimeLogsBySize().catch((err) =>
      console.error("[reaper] runtime-logs-size interval run failed:", safeErr(err)),
    );
    reapDeploymentsOfDeletedApps().catch((err) =>
      console.error("[reaper] deleted-apps interval run failed:", safeErr(err)),
    );
    stopDeletedApps().catch((err) =>
      console.error("[reaper] stop-deleted interval run failed:", safeErr(err)),
    );
    purgeDeletedApps().catch((err) =>
      console.error("[reaper] purge-deleted interval run failed:", safeErr(err)),
    );
  }, INTERVAL_MS);

  // Email outbox sender loop (skipped in test mode — tests trigger via /test/run-email-outbox)
  if (process.env.SSC_TEST !== "1") {
    runEmailOutboxSender().catch((err) =>
      console.error("[email-outbox] boot run failed:", safeErr(err)),
    );
    setInterval(() => {
      runEmailOutboxSender().catch((err) =>
        console.error("[email-outbox] interval run failed:", safeErr(err)),
      );
    }, EMAIL_OUTBOX_INTERVAL_MS);
  }

  // Hourly membership reconciliation (skipped in test mode — tests trigger via /test/run-key-reconciliation)
  if (process.env.SSC_TEST !== "1") {
    setInterval(() => {
      reapKeysByMembership().catch((err) =>
        console.error("[reaper] membership reap interval failed:", safeErr(err)),
      );
    }, MEMBERSHIP_REAP_INTERVAL_MS);
  }

  // ── Watchdog scheduler ─────────────────────────────────────────────────────
  // Skipped when WATCHDOG_ENABLED=false or SSC_TEST=1 (tests trigger rounds
  // explicitly via /test/run-probe-round, /test/run-metrics-round, and
  // /test/run-crash-loop-round).
  if (process.env.WATCHDOG_ENABLED !== "false" && process.env.SSC_TEST !== "1") {
    // Stagger the boot run by 30 s to let the server finish starting.
    setTimeout(() => {
      runProbeRound().catch((err) =>
        console.error("[watchdog] probe boot run failed:", safeErr(err)),
      );
      runMetricsRound().catch((err) =>
        console.error("[watchdog] metrics boot run failed:", safeErr(err)),
      );
      runCrashLoopRound().catch((err) =>
        console.error("[watchdog] crash-loop boot run failed:", safeErr(err)),
      );
    }, 30_000);

    setInterval(() => {
      runProbeRound().catch((err) =>
        console.error("[watchdog] probe interval failed:", safeErr(err)),
      );
    }, PROBE_INTERVAL_MS);

    setInterval(() => {
      runMetricsRound().catch((err) =>
        console.error("[watchdog] metrics interval failed:", safeErr(err)),
      );
    }, METRICS_INTERVAL_MS);

    setInterval(() => {
      runCrashLoopRound().catch((err) =>
        console.error("[watchdog] crash-loop interval failed:", safeErr(err)),
      );
    }, METRICS_INTERVAL_MS);
  }
}
