#!/usr/bin/env ts-node
/**
 * apply-egress-policy
 *
 * Applies the current ssc-default-egress network policy to every live customer
 * app on Fly.  Run this once after deploying any change to EGRESS_POLICY_BODY
 * in flyClient.ts so that existing apps pick up the new policy (e.g., the
 * addition of database ports 5432, 3306, 27017, 6379, 6543).
 *
 * Idempotent: safe to run multiple times.  Continues past individual app
 * failures and prints a summary.  Logs app IDs and counts only — never secrets.
 *
 * Network verification
 * -------------------
 * The Fly GET /apps/{name} API does not return the network field (response has
 * only id, name, status, organization — source:
 * https://docs.fly.io/machines/api/apps-resource.md).  Instead, verification
 * uses the DB created_at timestamp: apps deployed on or after 2026-11-11
 * (commit 90a2cc0, the first use of networkForOrg in createFlyApp) were
 * created with the correct workspace 6PN network.  Earlier apps may be on the
 * default Fly org network and are listed separately; --apply skips them so a
 * human can decide whether to recreate them.
 *
 * Usage inside `railway ssh --service api --environment staging|production`:
 *   node dist/scripts/apply-egress-policy.js          # dry run (no Fly writes)
 *   node dist/scripts/apply-egress-policy.js --apply  # apply to verified apps only
 */

import dotenv from "dotenv";
import { Pool } from "pg";
import { upsertEgressPolicy, listEgressPolicies, EGRESS_POLICY_BODY } from "../services/flyClient";
import { networkForOrg } from "../lib/flyNetwork";
import { isNetworkIsolated, NETWORK_ISOLATION_CUTOFF } from "../lib/egressIsolation";

dotenv.config();

const APPLY = process.argv.includes("--apply");

if (!process.env.FLY_API_TOKEN) {
  console.error("FLY_API_TOKEN not set — aborting");
  process.exit(1);
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function main(): Promise<void> {
  console.log(APPLY ? "Mode: APPLY (will update verified Fly network policies)" : "Mode: DRY RUN (no Fly writes)");
  console.log(`Target policy: ${EGRESS_POLICY_BODY.name} with ${EGRESS_POLICY_BODY.rules[0].ports.length} port entries`);
  console.log(`Network cutoff: ${NETWORK_ISOLATION_CUTOFF.toISOString()} (commit 90a2cc0)\n`);

  const { rows } = await pool.query<{ id: string; fly_app_id: string; org_id: string; created_at: Date }>(
    `SELECT id, fly_app_id, org_id, created_at FROM apps
     WHERE fly_app_id IS NOT NULL AND deleted_at IS NULL
     ORDER BY created_at`,
  );

  console.log(`Found ${rows.length} live app(s) to process\n`);

  let updated      = 0;
  let skipped      = 0;
  let errors       = 0;
  let deleteErrors = 0;
  const unverifiedApps: string[] = [];

  for (const row of rows) {
    const appId        = row.id.slice(0, 8) + "…";
    const flyAppId     = row.fly_app_id;
    const expectedNet  = networkForOrg(row.org_id);
    const isVerified   = isNetworkIsolated(new Date(row.created_at));

    if (!isVerified) {
      unverifiedApps.push(flyAppId);
      console.log(`  ? ${flyAppId}  app=${appId}  expected=${expectedNet}  created_at=${row.created_at.toISOString()}  → UNVERIFIED (pre-cutoff; skip)`);
      continue;
    }

    try {
      const existing    = await listEgressPolicies(flyAppId);
      const hasTarget   = existing.some((p) => p.name === EGRESS_POLICY_BODY.name);
      const currentNames = existing.map((p) => p.name).join(", ") || "(none)";

      if (APPLY) {
        const result = await upsertEgressPolicy(flyAppId, EGRESS_POLICY_BODY);
        if (result.deleteErrors > 0) {
          console.warn(`  ~ ${flyAppId}  app=${appId}  current=[${currentNames}] → applied but ${result.deleteErrors} old policy delete(s) failed (duplicates remain)`);
          deleteErrors += result.deleteErrors;
        } else {
          console.log(`  ✓ ${flyAppId}  app=${appId}  current=[${currentNames}] → applied`);
        }
        updated++;
      } else {
        const action = hasTarget ? "would replace" : "would create";
        console.log(`  ~ ${flyAppId}  app=${appId}  expected=${expectedNet}  current=[${currentNames}] → ${action} ${EGRESS_POLICY_BODY.name}`);
        skipped++;
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`  ✗ ${flyAppId}  app=${appId}  ERROR: ${msg}`);
      errors++;
    }
  }

  if (unverifiedApps.length > 0) {
    console.log(`\nUnverified apps (pre-${NETWORK_ISOLATION_CUTOFF.toISOString().slice(0, 10)}, may not have workspace 6PN network):`);
    for (const id of unverifiedApps) console.log(`  - ${id}`);
    console.log("  → Recreate these apps to put them on the correct workspace network, then re-run.");
  }

  const summaryParts = [
    APPLY ? `updated=${updated}` : `dry-run=${skipped}`,
    `errors=${errors}`,
    `unverified=${unverifiedApps.length}`,
  ];
  if (deleteErrors > 0) summaryParts.push(`delete_errors=${deleteErrors}`);
  console.log(`\nSummary: ${summaryParts.join("  ")}`);

  if (errors > 0) {
    process.exitCode = 1;
  }

  await pool.end();
}

main().catch((err: unknown) => {
  console.error("Fatal:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
