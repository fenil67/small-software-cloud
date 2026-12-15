#!/usr/bin/env ts-node
/**
 * cleanup-stale-members
 *
 * Finds "ghost" members: Clerk org membership rows whose Clerk user ID no longer
 * exists in our internal `users` table (the user deleted their account). These
 * show up in GET /v1/workspace/members because that endpoint reads from the Clerk
 * API, which may lag behind our DB cleanup.
 *
 * For each ghost member this script can:
 *   dry run  — log the ghost member (no writes)
 *   --apply  — call Clerk API to remove the membership
 *
 * Usage inside `railway ssh --service api --environment staging|production`:
 *   node dist/scripts/cleanup-stale-members.js           # dry run
 *   node dist/scripts/cleanup-stale-members.js --apply   # remove from Clerk
 *
 * This script is SAFE TO RUN MULTIPLE TIMES. Already-removed members are skipped.
 */

import dotenv from "dotenv";
import { Pool } from "pg";
import axios from "axios";

dotenv.config();

const APPLY = process.argv.includes("--apply");

const CLERK_API_BASE = process.env.SSC_BACKFILL_CLERK_API_BASE ?? "https://api.clerk.com/v1";
const CLERK_KEY = process.env.CLERK_SECRET_KEY ?? "";

if (!CLERK_KEY) {
  console.error("CLERK_SECRET_KEY not set — aborting");
  process.exit(1);
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

interface ClerkMember {
  userId: string;
  role: string;
  email: string;
}

async function listOrgMembers(clerkOrgId: string): Promise<ClerkMember[]> {
  const all: ClerkMember[] = [];
  const limit = 100;
  let offset = 0;
  while (true) {
    const { data } = await axios.get(`${CLERK_API_BASE}/organizations/${clerkOrgId}/memberships`, {
      params: { limit, offset },
      headers: { Authorization: `Bearer ${CLERK_KEY}` },
    });
    const page = ((data as { data?: unknown[] }).data ?? []) as Array<{
      role: string;
      public_user_data: { user_id: string; identifier: string };
    }>;
    for (const m of page) {
      all.push({
        userId: m.public_user_data.user_id,
        role: m.role,
        email: m.public_user_data.identifier,
      });
    }
    if (page.length < limit) break;
    offset += limit;
  }
  return all;
}

async function removeOrgMember(clerkOrgId: string, clerkUserId: string): Promise<void> {
  await axios.delete(`${CLERK_API_BASE}/organizations/${clerkOrgId}/memberships/${clerkUserId}`, {
    headers: { Authorization: `Bearer ${CLERK_KEY}` },
  });
}

async function main(): Promise<void> {
  console.log(APPLY ? "Mode: APPLY (will remove from Clerk)" : "Mode: DRY RUN (no writes)");

  const { rows: orgs } = await pool.query<{ id: string; clerk_org_id: string; name: string }>(
    "SELECT id, clerk_org_id, name FROM orgs WHERE deleted_at IS NULL ORDER BY created_at",
  );
  console.log(`Scanning ${orgs.length} active workspaces…\n`);

  let totalGhosts  = 0;
  let totalRemoved = 0;

  for (const org of orgs) {
    let members: ClerkMember[];
    try {
      members = await listOrgMembers(org.clerk_org_id);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`  [${org.name}] Clerk fetch failed — skipping (${msg})`);
      continue;
    }

    for (const m of members) {
      // Check if this Clerk user ID exists in our users table
      const { rows: userRows } = await pool.query<{ id: string }>(
        "SELECT id FROM users WHERE clerk_user_id = $1 LIMIT 1",
        [m.userId],
      );
      if (userRows.length > 0) continue; // known user — not a ghost

      totalGhosts++;
      const tag = `  [${org.name}] user_id=${m.userId} role=${m.role}`;

      if (!APPLY) {
        console.log(`${tag} → ghost member (would remove)`);
        continue;
      }

      try {
        await removeOrgMember(org.clerk_org_id, m.userId);
        console.log(`${tag} → removed from Clerk`);
        totalRemoved++;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`${tag} → remove failed: ${msg}`);
      }

      await new Promise<void>((r) => setTimeout(r, 50));
    }
  }

  if (APPLY) {
    console.log(`\nSummary: found=${totalGhosts} removed=${totalRemoved}`);
  } else {
    console.log(`\nSummary (dry run): ghost_members=${totalGhosts}`);
    console.log("Rerun with --apply to remove ghost members from Clerk.");
  }

  await pool.end();
}

main().catch((e: Error) => {
  console.error("Fatal:", e.message);
  process.exit(1);
});
