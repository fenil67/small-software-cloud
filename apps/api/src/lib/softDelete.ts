/**
 * Soft delete for apps. A deleted app is offline and inaccessible at once, but
 * its Fly app and volume stay for DELETED_APP_KEEP_DAYS so support can restore it
 * (src/scripts/restore-deleted-app.ts). After that the reaper destroys both.
 */
import { pool } from "../db";
import { safeErr } from "./safeErr";
import { FlyApiError, cordonMachine, destroyFlyApp, listMachines, stopMachine } from "../services/flyClient";

export const DELETED_APP_KEEP_DAYS = 7;

const NOT_RUNNING = new Set(["stopping", "stopped", "suspending", "suspended", "created", "destroying", "destroyed"]);

/**
 * Takes every machine of a Fly app offline without destroying it. Cordon comes
 * first: a machine that is only stopped would be woken by the next request.
 * Throws if any machine could not be handled. A Fly app that is gone is fine.
 */
export async function stopAppMachines(flyAppId: string): Promise<void> {
  try {
    const live = (await listMachines(flyAppId)).filter((m) => m.state !== "destroyed" && m.state !== "destroying");
    await Promise.all(live.map((m) => cordonMachine(flyAppId, m.id)));
    // List again: a request may have woken a machine just before the cordon.
    const running = (await listMachines(flyAppId)).filter((m) => !NOT_RUNNING.has(m.state ?? ""));
    await Promise.all(running.map((m) => stopMachine(flyAppId, m.id)));
  } catch (err) {
    if (err instanceof FlyApiError && err.status === 404) return;
    throw err;
  }
}

/** Stops a deleted app's machines and records it. On failure the reaper retries. */
export async function stopDeletedApp(appId: string, flyAppId: string): Promise<boolean> {
  try {
    await stopAppMachines(flyAppId);
  } catch (err) {
    console.error(`[soft-delete] failed to stop deleted app ${flyAppId}, will retry:`, safeErr(err));
    return false;
  }
  await pool.query(
    "UPDATE apps SET machines_stopped_at = now() WHERE id = $1 AND deleted_at IS NOT NULL",
    [appId],
  );
  return true;
}

/** Reaper: retries deleted apps whose machines were not confirmed stopped. */
export async function stopDeletedApps(): Promise<number> {
  const { rows } = await pool.query<{ id: string; fly_app_id: string }>(
    `SELECT id, fly_app_id FROM apps
     WHERE deleted_at IS NOT NULL AND fly_app_id IS NOT NULL
       AND machines_stopped_at IS NULL AND fly_purged_at IS NULL`,
  );
  let stopped = 0;
  for (const { id, fly_app_id } of rows) {
    if (await stopDeletedApp(id, fly_app_id)) stopped++;
  }
  return stopped;
}

/**
 * Reaper: destroys the Fly app, and with it the volume and its snapshots, of
 * apps deleted more than DELETED_APP_KEEP_DAYS ago. Failures stay for the next run.
 */
export async function purgeDeletedApps(): Promise<number> {
  // The last condition guards live data: never destroy a Fly app a live app uses.
  const due = `deleted_at < now() - make_interval(days => ${DELETED_APP_KEEP_DAYS})
       AND fly_app_id IS NOT NULL AND fly_purged_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM apps live
                       WHERE live.fly_app_id = apps.fly_app_id AND live.deleted_at IS NULL)`;
  const { rows } = await pool.query<{ id: string }>(`SELECT id FROM apps WHERE ${due} ORDER BY deleted_at`);
  let purged = 0;
  for (const { id } of rows) {
    const { rows: still } = await pool.query<{ fly_app_id: string }>(
      `SELECT fly_app_id FROM apps WHERE id = $1 AND ${due}`,
      [id],
    );
    if (!still[0]) continue;
    try {
      await destroyFlyApp(still[0].fly_app_id);
      await pool.query("UPDATE apps SET fly_purged_at = now(), volume_id = NULL WHERE id = $1", [id]);
      console.log(`[reaper] destroyed Fly app of deleted app: ${still[0].fly_app_id}`);
      purged++;
    } catch (err) {
      console.error(`[reaper] failed to destroy Fly app ${still[0].fly_app_id} of deleted app:`, safeErr(err));
    }
  }
  return purged;
}
