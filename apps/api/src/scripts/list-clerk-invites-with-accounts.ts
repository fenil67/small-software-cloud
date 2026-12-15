#!/usr/bin/env ts-node
/**
 * list-clerk-invites-with-accounts
 *
 * Lists Clerk org invitations where the invitee already has a Clerk user account.
 * These should have been routed through the own-invite path introduced in Decision D,
 * but may exist for invitations created before the migration.
 *
 * Usage (inside `railway ssh --service api --environment <staging|production>`):
 *   node dist/scripts/list-clerk-invites-with-accounts.js
 *
 * This script is REPORT ONLY — it never modifies data.
 *
 * Output: one line per matching invitation with org_id, email, Clerk invitation ID, created_at.
 */

import dotenv from "dotenv";
import { Pool } from "pg";
import axios from "axios";

dotenv.config();

const clerkKey = process.env.CLERK_SECRET_KEY ?? "";
const clerkApiBase = "https://api.clerk.com/v1";

if (!clerkKey) {
  console.error("CLERK_SECRET_KEY not set — aborting");
  process.exit(1);
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function listClerkOrgInvitations(clerkOrgId: string): Promise<Array<{ id: string; email: string; created_at: number }>> {
  const results: Array<{ id: string; email: string; created_at: number }> = [];
  let page = 1;
  const pageSize = 100;
  while (true) {
    const { data } = await axios.get(
      `${clerkApiBase}/organizations/${clerkOrgId}/invitations?status=pending&limit=${pageSize}&offset=${(page - 1) * pageSize}`,
      { headers: { Authorization: `Bearer ${clerkKey}` } },
    );
    const rows = Array.isArray(data.data) ? data.data : (Array.isArray(data) ? data : []);
    for (const r of rows) {
      results.push({ id: r.id, email: r.email_address ?? r.email, created_at: r.created_at });
    }
    if (rows.length < pageSize) break;
    page++;
  }
  return results;
}

async function findClerkUserByEmail(email: string): Promise<boolean> {
  try {
    const { data } = await axios.get(
      `${clerkApiBase}/users?email_address=${encodeURIComponent(email)}&limit=1`,
      { headers: { Authorization: `Bearer ${clerkKey}` } },
    );
    const users = Array.isArray(data) ? data : (data?.data ?? []);
    return users.length > 0;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const { rows: orgs } = await pool.query<{ id: string; clerk_org_id: string; name: string }>(
    "SELECT id, clerk_org_id, name FROM orgs WHERE deleted_at IS NULL ORDER BY created_at",
  );
  console.log(`Scanning ${orgs.length} active workspaces for pending Clerk invitations to existing accounts...\n`);

  let totalFound = 0;

  for (const org of orgs) {
    let invitations: Array<{ id: string; email: string; created_at: number }>;
    try {
      invitations = await listClerkOrgInvitations(org.clerk_org_id);
    } catch {
      // Skip orgs whose Clerk fetch fails (deleted Clerk org, rate limit, etc.)
      continue;
    }
    if (invitations.length === 0) continue;

    for (const inv of invitations) {
      const hasAccount = await findClerkUserByEmail(inv.email);
      if (hasAccount) {
        const created = inv.created_at ? new Date(inv.created_at).toISOString() : "unknown";
        console.log(`workspace="${org.name}" org_id=${org.id} clerk_inv_id=${inv.id} email=${inv.email} created_at=${created}`);
        totalFound++;
      }
      // Small delay to avoid Clerk rate limits
      await new Promise<void>((r) => setTimeout(r, 50));
    }
  }

  console.log(`\nTotal Clerk invitations to existing accounts: ${totalFound}`);
  console.log("This script is report-only. No data was changed.");

  await pool.end();
}

main().catch((e: Error) => {
  console.error("Fatal:", e.message);
  process.exit(1);
});
