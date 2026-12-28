#!/usr/bin/env ts-node
/**
 * restore-deleted-app
 *
 * Restores an app its owner deleted in the last 7 days, with its data: the Fly
 * app and volume are kept that long, then the reaper destroys them.
 *
 * What comes back: the app, its URL, its data, its environment variables, and
 * access for its creator. Everyone else must be shared with again, because
 * deleting an app revokes all access.
 *
 * Usage inside `railway ssh --service api --environment staging|production`:
 *   node dist/scripts/restore-deleted-app.js                       # list restorable apps
 *   node dist/scripts/restore-deleted-app.js --app <id>            # dry run
 *   node dist/scripts/restore-deleted-app.js --app <id> --apply    # restore
 *
 * Refuses when the 7 days are over, the workspace was deleted, the Fly app is
 * gone, or a live app now uses the same name. Safe to run again: if Fly fails
 * after the app is restored, redeploying the app also brings it back online.
 */

import dotenv from "dotenv";

dotenv.config();

import { pool } from "../db";
import { DELETED_APP_KEEP_DAYS } from "../lib/softDelete";
import { ActivityEventType, recordActivityInTx } from "../lib/activityLog";
import { checkFlyAppExists, listMachines, startMachine, uncordonMachine } from "../services/flyClient";

const APPLY = process.argv.includes("--apply");
const APP_IDX = process.argv.indexOf("--app");
const APP_ID = APP_IDX !== -1 ? process.argv[APP_IDX + 1] : undefined;

const RESTORABLE = `a.deleted_at > now() - make_interval(days => ${DELETED_APP_KEEP_DAYS})
  AND a.fly_app_id IS NOT NULL AND a.fly_purged_at IS NULL AND o.deleted_at IS NULL`;

interface Row {
  id: string; name: string; slug: string; org_id: string; owner_id: string | null;
  fly_app_id: string; volume_id: string | null; suspended_at: Date | null; deleted_at: Date;
}

async function findRestorable(appId?: string): Promise<Row[]> {
  const { rows } = await pool.query<Row>(
    `SELECT a.id, a.name, a.slug, a.org_id, a.owner_id, a.fly_app_id, a.volume_id, a.suspended_at, a.deleted_at
     FROM apps a JOIN orgs o ON o.id = a.org_id
     WHERE ${RESTORABLE} AND ($1::uuid IS NULL OR a.id = $1::uuid)
     ORDER BY a.deleted_at DESC`,
    [appId ?? null],
  );
  return rows;
}

function describe(r: Row): string {
  const until = new Date(r.deleted_at.getTime() + DELETED_APP_KEEP_DAYS * 86_400_000);
  return `${r.id}  ${r.slug}  fly=${r.fly_app_id}  volume=${r.volume_id ?? "none"}  restorable until ${until.toISOString()}`;
}

async function main(): Promise<void> {
  if (!process.env.FLY_API_TOKEN) throw new Error("FLY_API_TOKEN not set");
  if (APP_IDX === -1) {
    // Apps deleted before the 7-day keep existed lost their Fly app right away.
    const ok: string[] = [];
    let gone = 0;
    for (const r of await findRestorable()) {
      try {
        if (await checkFlyAppExists(r.fly_app_id)) ok.push(describe(r));
        else gone++;
      } catch {
        ok.push(`${describe(r)}  (could not check it on Fly)`);
      }
    }
    console.log(`${ok.length} app(s) can be restored:`);
    for (const line of ok) console.log(`  ${line}`);
    if (gone > 0) console.log(`\n${gone} more not restorable: their Fly app no longer exists.`);
    console.log("\nRun again with --app <id> to check one.");
    return;
  }
  if (!APP_ID || !/^[0-9a-f-]{36}$/i.test(APP_ID)) throw new Error("--app needs an app id");

  console.log(APPLY ? "Mode: APPLY" : "Mode: DRY RUN (no changes)");
  const [app] = await findRestorable(APP_ID);
  if (!app) {
    throw new Error(
      `App ${APP_ID} cannot be restored: it is not deleted, was deleted more than ${DELETED_APP_KEEP_DAYS} days ago, or its workspace is gone.`,
    );
  }
  console.log(`  ${describe(app)}`);

  const { rows: taken } = await pool.query<{ id: string }>(
    "SELECT id FROM apps WHERE org_id = $1 AND slug = $2 AND deleted_at IS NULL",
    [app.org_id, app.slug],
  );
  if (taken[0]) throw new Error(`The name "${app.slug}" is used by live app ${taken[0].id}. Delete that app first.`);
  if (!(await checkFlyAppExists(app.fly_app_id))) throw new Error(`Fly app ${app.fly_app_id} no longer exists.`);

  const machines = (await listMachines(app.fly_app_id)).filter((m) => m.state !== "destroyed" && m.state !== "destroying");
  const suspended = app.suspended_at !== null;
  console.log(
    suspended ? "  The app is suspended by an admin: it will be restored but stay offline."
    : machines.length === 0 ? "  No machine left: the owner must redeploy; the data is attached again then."
    : `  ${machines.length} machine(s) to bring back online.`,
  );
  if (!APPLY) {
    console.log("\nNothing changed. Run again with --apply to restore.");
    return;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Repeats the 7-day check, so this can never race the reaper's purge.
    const { rowCount } = await client.query(
      `UPDATE apps a SET deleted_at = NULL, machines_stopped_at = NULL
       FROM orgs o WHERE o.id = a.org_id AND a.id = $1 AND ${RESTORABLE}`,
      [app.id],
    );
    if (rowCount !== 1) throw new Error("The app can no longer be restored.");
    if (app.owner_id) {
      await client.query(
        "INSERT INTO app_access (app_id, user_id, granted_by) VALUES ($1, $2, NULL) ON CONFLICT DO NOTHING",
        [app.id, app.owner_id],
      );
    }
    await recordActivityInTx(client, {
      eventType: ActivityEventType.APP_RESTORED,
      actorType: "system",
      orgId: app.org_id,
      appId: app.id,
      metadata: {},
    });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  console.log("  Restored in the database.");

  if (!suspended) {
    for (const m of machines) {
      await uncordonMachine(app.fly_app_id, m.id);
      await startMachine(app.fly_app_id, m.id);
      console.log(`  Machine ${m.id} is back online.`);
    }
  }
  console.log("\nDone. Tell the owner to share the app again with anyone else who needs it.");
}

main()
  .catch((err: unknown) => {
    console.error("Error:", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  })
  .finally(() => pool.end());
