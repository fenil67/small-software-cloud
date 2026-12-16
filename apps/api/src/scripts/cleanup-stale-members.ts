#!/usr/bin/env ts-node
/**
 * cleanup-stale-members
 *
 * Finds users in OUR database whose Clerk account no longer exists (Clerk returns
 * HTTP 404 with resource_not_found on GET /users/:id).  Removes their data from our
 * DB only — the script NEVER calls any Clerk write endpoint.
 *
 * "Stale" definition: our users table has a clerk_user_id that Clerk returns 404 for.
 * Any other Clerk response (200, 5xx, network error) is treated as an error and blocks
 * --apply so we never accidentally delete a live user due to a transient API hiccup.
 *
 * Apps owned by a stale user are KEPT: deleteUserData sets owner_id = NULL so the
 * app continues running in its workspace.  Workspaces (orgs) are NOT deleted even
 * when the stale user was the sole member — the org becomes memberless but all its
 * apps and data survive.
 *
 * Usage inside `railway ssh --service api --environment staging|production`:
 *   node dist/scripts/cleanup-stale-members.js           # dry run (safe, read-only)
 *   node dist/scripts/cleanup-stale-members.js --apply   # remove stale users from DB
 *
 * This script is SAFE TO RUN MULTIPLE TIMES. Already-removed users are simply absent
 * from the scan. It is NEVER safe to run in an environment where Clerk is unreachable:
 * the error count blocks --apply in that case.
 *
 * --max N (default 200): scan at most N users per run.
 */

import dotenv from "dotenv";
import { Pool } from "pg";
import axios from "axios";

dotenv.config();

const APPLY = process.argv.includes("--apply");
const MAX_IDX = process.argv.indexOf("--max");
const MAX_USERS = MAX_IDX !== -1 ? parseInt(process.argv[MAX_IDX + 1] ?? "200", 10) : 200;

const CLERK_API_BASE = process.env.SSC_BACKFILL_CLERK_API_BASE ?? "https://api.clerk.com/v1";
const CLERK_KEY = process.env.CLERK_SECRET_KEY ?? "";

if (!CLERK_KEY) {
  console.error("CLERK_SECRET_KEY not set — aborting");
  process.exit(1);
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

function maskEmail(email: string): string {
  const atIdx = email.indexOf("@");
  if (atIdx < 1) return "***";
  const local  = email.slice(0, atIdx);
  const domain = email.slice(atIdx + 1);
  return `${local[0]}${"*".repeat(Math.max(0, local.length - 1))}@${domain}`;
}

/** Returns true if the user still exists in Clerk, false if they are deleted (404 resource_not_found).
 *  Throws if Clerk returns any other status or a network error. */
async function clerkUserExists(clerkUserId: string): Promise<boolean> {
  const { data, status } = await axios.get(`${CLERK_API_BASE}/users/${clerkUserId}`, {
    headers: { Authorization: `Bearer ${CLERK_KEY}` },
    validateStatus: (s) => s < 600,
  });
  if (status === 200) return true;
  if (status === 404) {
    const body = data as { errors?: Array<{ code?: string }> };
    const code = body?.errors?.[0]?.code;
    if (code === "resource_not_found") return false; // confirmed deleted
    throw new Error(`Clerk 404 without resource_not_found (code=${code ?? "none"}) — treating as error`);
  }
  throw new Error(`Clerk returned HTTP ${status} for user ${clerkUserId}`);
}

interface UserInfo {
  id: string;
  clerkUserId: string;
  email: string;
  appSlugs: string[];
  activeKeyCount: number;
}

/** Fetch apps owned and active API key count for a user (read-only, used for dry-run report). */
async function fetchUserInfo(userId: string, clerkUserId: string, email: string): Promise<UserInfo> {
  const [appsResult, keysResult] = await Promise.all([
    pool.query<{ slug: string }>(
      `SELECT slug FROM apps WHERE owner_id = $1 AND deleted_at IS NULL ORDER BY slug`,
      [userId],
    ),
    pool.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM api_keys WHERE created_by = $1 AND revoked_at IS NULL`,
      [userId],
    ),
  ]);
  return {
    id: userId,
    clerkUserId,
    email,
    appSlugs: appsResult.rows.map((r) => r.slug),
    activeKeyCount: parseInt(keysResult.rows[0].count, 10),
  };
}

function formatUserLine(info: UserInfo): string {
  const masked = maskEmail(info.email);
  const appPart = info.appSlugs.length > 0
    ? `apps=${info.appSlugs.length} (${info.appSlugs.join(", ")})`
    : "apps=0";
  return `id=${info.id} ${masked}: ${appPart}, keys=${info.activeKeyCount}`;
}

async function main(): Promise<void> {
  console.log(APPLY ? "Mode: APPLY (will remove stale users from our DB)" : "Mode: DRY RUN (no writes)");
  console.log(`Scanning up to ${MAX_USERS} users…\n`);

  // Fetch up to MAX_USERS rows from our users table
  const { rows } = await pool.query<{ id: string; clerk_user_id: string; email: string }>(
    `SELECT id, clerk_user_id, email
     FROM users
     WHERE clerk_user_id IS NOT NULL
     ORDER BY created_at
     LIMIT $1`,
    [MAX_USERS],
  );

  console.log(`Found ${rows.length} user(s) to scan.\n`);

  const staleUsers: UserInfo[] = [];
  let errorCount = 0;

  for (const row of rows) {
    const masked = maskEmail(row.email);
    let exists: boolean;
    try {
      exists = await clerkUserExists(row.clerk_user_id);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`  [ERROR] id=${row.id} ${masked}: ${msg}`);
      errorCount++;
      continue;
    }

    if (exists) {
      continue;
    }

    const info = await fetchUserInfo(row.id, row.clerk_user_id, row.email);
    staleUsers.push(info);
    console.log(`  [stale] ${formatUserLine(info)}`);
  }

  console.log(`\nScan complete: scanned=${rows.length} stale=${staleUsers.length} errors=${errorCount}`);

  const totalApps = staleUsers.reduce((s, u) => s + u.appSlugs.length, 0);
  const totalKeys = staleUsers.reduce((s, u) => s + u.activeKeyCount, 0);

  if (errorCount > 0) {
    console.error(`\n${errorCount} error(s) encountered — refusing to run --apply. Fix Clerk connectivity first.`);
    if (APPLY) {
      await pool.end();
      process.exit(1);
    }
    return;
  }

  if (!APPLY) {
    console.log(`\nTotals: stale_users=${staleUsers.length} apps_kept=${totalApps} keys_to_revoke=${totalKeys}`);
    console.log(`\nDry run. Rerun with --apply to remove ${staleUsers.length} stale user(s) from DB.`);
    console.log("Note: apps will be kept (owner_id → NULL). Workspaces are not deleted.");
    await pool.end();
    return;
  }

  if (staleUsers.length === 0) {
    console.log("\nNo stale users to remove.");
    await pool.end();
    return;
  }

  // Apply: remove each stale user from our DB only.
  // deleteUserData already NULLs apps.owner_id so apps survive in their workspace.
  // Workspaces (orgs) are NOT deleted: sole-member orgs become memberless but all
  // their apps, deployments, and env vars stay intact.
  const { deleteUserData } = await import("../lib/userDelete");

  let removed = 0;
  for (const user of staleUsers) {
    try {
      const result = await deleteUserData(user.id, {
        clerkUserId: user.clerkUserId,
        requestId: `cleanup-stale-members:${user.id}`,
      });
      console.log(`  [removed] ${formatUserLine(user)} → keys_revoked=${result.keys_revoked}`);
      removed++;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`  [ERROR] id=${user.id} ${maskEmail(user.email)}: removal failed — ${msg}`);
    }
  }

  console.log(`\nSummary: stale=${staleUsers.length} removed=${removed} apps_kept=${totalApps} keys_revoked=${totalKeys}`);
  await pool.end();
}

main().catch((e: Error) => {
  console.error("Fatal:", e.message);
  process.exit(1);
});
