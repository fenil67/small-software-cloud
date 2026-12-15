#!/usr/bin/env ts-node
/**
 * backfill-clerk-invitations
 *
 * For every active workspace, fetches pending Clerk org invitations and inserts
 * workspace_invitations rows (kind='clerk') for any that are not yet tracked.
 *
 * Run after the fix/email-code-ux migration (023) on staging + production so that
 * invitations created before the migration appear in the member list correctly.
 *
 * Usage inside `railway ssh --service api --environment staging|production`:
 *   node dist/scripts/backfill-clerk-invitations.js                   # dry run (no writes)
 *   node dist/scripts/backfill-clerk-invitations.js --apply           # write to DB
 *   node dist/scripts/backfill-clerk-invitations.js --apply --max 500 # higher volume cap
 *
 * Guards:
 *   --max N   abort if rows-to-insert would exceed N (default 200). Re-run to continue.
 *
 * This script is SAFE TO RUN MULTIPLE TIMES. Already-tracked invitations are skipped.
 * No emails are sent — the original Clerk ticket email was already delivered.
 */

import dotenv from "dotenv";
import { Pool } from "pg";
import axios from "axios";

dotenv.config();

// ── Args ──────────────────────────────────────────────────────────────────────

const APPLY  = process.argv.includes("--apply");
const maxIdx = process.argv.indexOf("--max");
const MAX    = maxIdx !== -1 ? parseInt(process.argv[maxIdx + 1] ?? "", 10) : 200;

if (isNaN(MAX) || MAX < 1) {
  console.error("--max must be a positive integer");
  process.exit(1);
}

// ── Clerk API ─────────────────────────────────────────────────────────────────

// Allow tests to point at a local Clerk stub instead of the real API.
const CLERK_API_BASE = process.env.SSC_BACKFILL_CLERK_API_BASE ?? "https://api.clerk.com/v1";
const CLERK_KEY = process.env.CLERK_SECRET_KEY ?? "";

if (!CLERK_KEY) {
  console.error("CLERK_SECRET_KEY not set — aborting");
  process.exit(1);
}

// ── DB ────────────────────────────────────────────────────────────────────────

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

// ── Helpers ───────────────────────────────────────────────────────────────────

function maskEmail(email: string): string {
  const atIdx = email.indexOf("@");
  if (atIdx < 1) return "***";
  const local  = email.slice(0, atIdx);
  const domain = email.slice(atIdx + 1);
  return `${local[0]}${"*".repeat(Math.max(0, local.length - 1))}@${domain}`;
}

interface ClerkInvitation {
  id: string;
  email: string;
  role: string;
  createdAt: Date;
  expiresAt: Date;
  inviterUserId: string | null;
}

const VALID_ROLES = new Set(["org:admin", "org:member"]);

async function listPendingClerkInvitations(clerkOrgId: string): Promise<ClerkInvitation[]> {
  const all: ClerkInvitation[] = [];
  const limit = 100;
  let offset = 0;
  while (true) {
    const { data } = await axios.get(
      `${CLERK_API_BASE}/organizations/${clerkOrgId}/invitations`,
      {
        params: { status: "pending", limit, offset },
        headers: { Authorization: `Bearer ${CLERK_KEY}` },
      },
    );
    const page = ((data as { data?: unknown[] }).data ?? []) as Array<{
      id: string;
      email_address: string;
      role: string;
      created_at: number;
      expires_at?: number | null;
      inviter_user_id?: string | null;
    }>;
    for (const r of page) {
      const email = (r.email_address ?? "").trim().toLowerCase();
      if (!email) continue; // skip empty emails (shouldn't happen)
      const createdAt = new Date(r.created_at);
      const expiresAt = r.expires_at
        ? new Date(r.expires_at)
        : new Date(createdAt.getTime() + 7 * 24 * 60 * 60 * 1000);
      all.push({
        id: r.id,
        email,
        role: r.role,
        createdAt,
        expiresAt,
        inviterUserId: r.inviter_user_id ?? null,
      });
    }
    if (page.length < limit) break;
    offset += limit;
  }
  return all;
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log(APPLY ? "Mode: APPLY (will write to DB)" : "Mode: DRY RUN (no writes)");
  console.log(`Max insertable rows: ${MAX}\n`);

  const { rows: orgs } = await pool.query<{ id: string; clerk_org_id: string; name: string }>(
    "SELECT id, clerk_org_id, name FROM orgs WHERE deleted_at IS NULL ORDER BY created_at",
  );
  console.log(`Scanning ${orgs.length} active workspaces…\n`);

  let totalFound    = 0;
  let totalInserted = 0;
  let totalSkipped  = 0;
  let wouldInsert   = 0; // dry-run counter for --max guard

  for (const org of orgs) {
    let invitations: ClerkInvitation[];
    try {
      invitations = await listPendingClerkInvitations(org.clerk_org_id);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`  [${org.name}] Clerk fetch failed — skipping (${msg})`);
      continue;
    }
    if (invitations.length === 0) continue;

    console.log(`  [${org.name}] ${invitations.length} pending Clerk invitation(s)`);
    totalFound += invitations.length;

    for (const inv of invitations) {
      const masked = maskEmail(inv.email);
      const tag    = `    ${masked} clerk_inv_id=${inv.id}`;

      // 1. Validate role
      if (!VALID_ROLES.has(inv.role)) {
        console.log(`${tag} → skipped: invalid_role (${inv.role})`);
        totalSkipped++;
        continue;
      }

      // 2. Already tracked by this Clerk invitation ID?
      const { rows: existing } = await pool.query<{ id: string }>(
        "SELECT id FROM workspace_invitations WHERE clerk_invitation_id = $1 LIMIT 1",
        [inv.id],
      );
      if (existing.length > 0) {
        console.log(`${tag} → skipped: already_tracked`);
        totalSkipped++;
        continue;
      }

      // 3. Map Clerk inviter → internal user ID (best effort; NULL if not found)
      let invitedBy: string | null = null;
      if (inv.inviterUserId) {
        const { rows: uRows } = await pool.query<{ id: string }>(
          "SELECT id FROM users WHERE clerk_user_id = $1 LIMIT 1",
          [inv.inviterUserId],
        );
        invitedBy = uRows[0]?.id ?? null;
      }

      // 4. Dry-run branch: count and report, check --max
      if (!APPLY) {
        wouldInsert++;
        console.log(`${tag} → would insert (dry run)`);
        if (wouldInsert >= MAX) {
          console.log(
            `\nDRY RUN STOPPED: would-insert count reached --max ${MAX}. ` +
            `Inspect and re-run with a higher --max if volume is expected.`,
          );
          console.log(
            `\nSummary (dry run): found=${totalFound} would_insert=${wouldInsert} skipped=${totalSkipped}`,
          );
          await pool.end();
          process.exit(1);
        }
        continue;
      }

      // 5. Apply: INSERT
      try {
        await pool.query(
          `INSERT INTO workspace_invitations
             (org_id, email, role, invited_by, invited_by_name, invited_by_email,
              workspace_name, kind, clerk_invitation_id, created_at, expires_at)
           VALUES ($1, $2, $3, $4, '', '', $5, 'clerk', $6, $7, $8)`,
          [org.id, inv.email, inv.role, invitedBy, org.name, inv.id, inv.createdAt, inv.expiresAt],
        );
        console.log(`${tag} → inserted`);
        totalInserted++;
        if (totalInserted >= MAX) {
          console.log(
            `\nSTOPPED: inserted count reached --max ${MAX}. Re-run to continue from the next batch.`,
          );
          break;
        }
      } catch (err: unknown) {
        const pgErr = err as { code?: string };
        if (pgErr.code === "23505") {
          // Unique violation: a pending own-invite row already exists for this org+email
          console.log(`${tag} → skipped: conflict_with_pending_own_invite`);
        } else {
          console.error(`${tag} → INSERT failed:`, err instanceof Error ? err.message : String(err));
        }
        totalSkipped++;
      }

      await new Promise<void>((r) => setTimeout(r, 10));
    }
  }

  if (APPLY) {
    console.log(`\nSummary: found=${totalFound} inserted=${totalInserted} skipped=${totalSkipped}`);
  } else {
    console.log(
      `\nSummary (dry run): found=${totalFound} would_insert=${wouldInsert} skipped=${totalSkipped}`,
    );
    console.log("Rerun with --apply to write to the database.");
  }

  await pool.end();
}

main().catch((e: Error) => {
  console.error("Fatal:", e.message);
  process.exit(1);
});
