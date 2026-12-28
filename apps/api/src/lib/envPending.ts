/**
 * Env var changes that are staged on Fly but not live yet (app_env_pending).
 * Whoever makes them live (POST /env/apply or a deploy) takes a snapshot first
 * and clears exactly that snapshot after Fly succeeded.
 */
import { pool } from "../db";
import { setFlySecret } from "../services/flyClient";

export interface EnvSnapshot {
  /** Every variable the app should have. */
  names: string[];
  /** The pending changes this snapshot includes. */
  changeIds: string[];
}

/** One statement, so names and pending changes always belong together. */
export async function takeEnvSnapshot(appId: string): Promise<EnvSnapshot> {
  const { rows } = await pool.query<{ names: string[]; change_ids: string[] }>(
    `SELECT ARRAY(SELECT name FROM app_env_vars WHERE app_id = $1 ORDER BY name) AS names,
            ARRAY(SELECT change_id::text FROM app_env_pending WHERE app_id = $1) AS change_ids`,
    [appId],
  );
  return { names: rows[0].names, changeIds: rows[0].change_ids };
}

/** Changes made after the snapshot have a new change_id and stay pending. */
export async function clearEnvPending(appId: string, snapshot: EnvSnapshot): Promise<void> {
  await pool.query(
    "DELETE FROM app_env_pending WHERE app_id = $1 AND change_id = ANY($2::uuid[])",
    [appId, snapshot.changeIds],
  );
}

/**
 * For a Fly app that was just created: it has no secrets, so names saved for an
 * earlier Fly app (one that a failed first deploy destroyed, for example) have no
 * value any more. Forgets them and returns them, so no deploy reports them as live.
 * Public values are also in our database, so those are set again.
 */
export async function resetEnvForNewFlyApp(appId: string, flyAppName: string): Promise<string[]> {
  const { rows: publicVars } = await pool.query<{ name: string; public_value: string }>(
    "SELECT name, public_value FROM app_env_vars WHERE app_id = $1 AND public_value IS NOT NULL",
    [appId],
  );
  for (const v of publicVars) await setFlySecret(flyAppName, v.name, v.public_value);

  const { rows } = await pool.query<{ name: string }>(
    `WITH gone AS (DELETE FROM app_env_vars WHERE app_id = $1 AND public_value IS NULL RETURNING name),
          pending AS (DELETE FROM app_env_pending p WHERE p.app_id = $1
                      AND NOT EXISTS (SELECT 1 FROM app_env_vars v
                                      WHERE v.app_id = p.app_id AND v.name = p.name AND v.public_value IS NOT NULL))
     SELECT name FROM gone ORDER BY name`,
    [appId],
  );
  return rows.map((r) => r.name);
}
