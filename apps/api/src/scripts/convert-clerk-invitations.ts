#!/usr/bin/env ts-node
/**
 * convert-clerk-invitations
 *
 * Converts any remaining kind='clerk' pending invitations in workspace_invitations
 * to kind='own' and queues a Utir invitation email for each.
 *
 * Run after deploying fix/invite-verified-email to staging/production so that
 * invitations sent before the change (via Clerk ticket flow) are converted to
 * the Utir flow. The invitee will receive a fresh email linking to /invitations.
 *
 * Usage inside `railway ssh --service api --environment staging|production`:
 *   node dist/scripts/convert-clerk-invitations.js                 # dry run
 *   node dist/scripts/convert-clerk-invitations.js --apply         # write to DB + queue emails
 *
 * This script is SAFE TO RUN MULTIPLE TIMES. Already-converted rows are skipped.
 * Optionally revokes the old Clerk ticket (best-effort; ignored on error).
 */

import dotenv from "dotenv";
import { Pool } from "pg";
import axios from "axios";
import { listOrgMembersAll } from "../lib/clerkSync";

dotenv.config();

const APPLY = process.argv.includes("--apply");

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

async function revokeClerkInvitation(clerkOrgId: string, clerkInvId: string): Promise<void> {
  await axios.post(
    `${CLERK_API_BASE}/organizations/${clerkOrgId}/invitations/${clerkInvId}/revoke`,
    {},
    { headers: { Authorization: `Bearer ${CLERK_KEY}` } },
  );
}

async function main(): Promise<void> {
  console.log(APPLY ? "Mode: APPLY (will write to DB)" : "Mode: DRY RUN (no writes)");

  const { rows } = await pool.query<{
    id: string;
    org_id: string;
    clerk_org_id: string;
    email: string;
    role: string;
    clerk_invitation_id: string | null;
  }>(
    `SELECT wi.id, wi.org_id, o.clerk_org_id, wi.email, wi.role, wi.clerk_invitation_id
     FROM workspace_invitations wi
     JOIN orgs o ON o.id = wi.org_id
     WHERE wi.kind = 'clerk' AND wi.status = 'pending'
     ORDER BY wi.created_at`,
  );

  console.log(`Found ${rows.length} kind='clerk' pending invitation(s)\n`);

  let converted = 0;
  let skippedMember = 0;

  for (const row of rows) {
    const masked = maskEmail(row.email);
    const tag    = `  ${masked} wi_id=${row.id.slice(0, 8)}…`;

    // Check whether this email is already a current member of the workspace.
    // If so, the invitation is stale — mark it revoked and skip the email.
    let isMember = false;
    try {
      const members = await listOrgMembersAll(row.clerk_org_id);
      isMember = members.some((m) => m.email.toLowerCase() === row.email.toLowerCase());
    } catch {
      // On Clerk error, conservatively treat as not-a-member (convert anyway)
    }

    if (isMember) {
      if (!APPLY) {
        console.log(`${tag} → would skip (email is already a member)`);
        skippedMember++;
        continue;
      }
      // Best-effort: revoke the old Clerk ticket
      if (row.clerk_invitation_id) {
        try {
          await revokeClerkInvitation(row.clerk_org_id, row.clerk_invitation_id);
          console.log(`${tag} → Clerk ticket revoked (member skip)`);
        } catch {
          console.log(`${tag} → Clerk revoke failed (ignored)`);
        }
      }
      await pool.query(
        `UPDATE workspace_invitations
         SET status = 'revoked', responded_at = now()
         WHERE id = $1`,
        [row.id],
      );
      console.log(`${tag} → skipped_member (already a workspace member; invitation revoked)`);
      skippedMember++;
      continue;
    }

    if (!APPLY) {
      console.log(`${tag} → would convert to own-kind + queue email (dry run)`);
      continue;
    }

    // Best-effort: revoke the old Clerk ticket
    if (row.clerk_invitation_id) {
      try {
        await revokeClerkInvitation(row.clerk_org_id, row.clerk_invitation_id);
        console.log(`${tag} → Clerk ticket revoked`);
      } catch {
        console.log(`${tag} → Clerk revoke failed (ignored — ticket may be expired)`);
      }
    }

    // Convert to own-kind and queue email in one transaction
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `UPDATE workspace_invitations
         SET kind = 'own', clerk_invitation_id = NULL, expires_at = now() + INTERVAL '7 days'
         WHERE id = $1`,
        [row.id],
      );
      await client.query(
        `INSERT INTO email_outbox (kind, to_email, workspace_invite_id)
         VALUES ('workspace_invite', $1, $2)`,
        [row.email, row.id],
      );
      await client.query("COMMIT");
      console.log(`${tag} → converted + email queued`);
      converted++;
    } catch (err: unknown) {
      await client.query("ROLLBACK").catch(() => {});
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`${tag} → failed: ${msg}`);
    } finally {
      client.release();
    }
  }

  if (APPLY) {
    console.log(`\nSummary: found=${rows.length} converted=${converted} skipped_member=${skippedMember}`);
  } else {
    console.log(`\nSummary (dry run): found=${rows.length} would_convert=${rows.length - skippedMember} skipped_member=${skippedMember}`);
    console.log("Rerun with --apply to convert and send emails.");
  }

  await pool.end();
}

main().catch((e: Error) => {
  console.error("Fatal:", e.message);
  process.exit(1);
});
