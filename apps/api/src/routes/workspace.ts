/**
 * /v1/workspace
 *
 * GET  /v1/workspace/delete-preview  — counts of what will be removed
 * DELETE /v1/workspace               — destroy the workspace (org:admin only)
 *
 * Clerk session auth only — no API key path (workspace-level destruction is
 * too broad a scope to expose via API key).
 */

import { Router, Request, Response } from "express";
import { requireAuth } from "../middleware/requireAuth";
import { asyncHandler } from "../lib/asyncHandler";
import { pool } from "../db";
import { deleteWorkspaceData, destroyWorkspaceFlyApps } from "../lib/workspaceDelete";
import {
  deleteClerkOrg,
  getClerkOrgDisplayName,
  listOrgMembersAll,
  createOrgInvitationClerk,
  revokeOrgInvitationClerk,
  updateOrgMemberRoleClerk,
  removeOrgMemberClerk,
  countOrgAdmins,
  findClerkUserByEmail,
  getClerkUserVerifiedEmails,
  createOrganizationMembershipClerk,
} from "../lib/clerkSync";
import { ActivityEventType, recordActivity, recordActivityInTx } from "../lib/activityLog";
import { safeErr } from "../lib/safeErr";
import { queueWorkspaceInviteEmail } from "../lib/email/outbox";

export const workspaceRouter = Router();
workspaceRouter.use(requireAuth);

// ── helpers ───────────────────────────────────────────────────────────────────

async function requireClerkAdmin(
  req: Request,
  res: Response,
): Promise<{ orgId: string; clerkOrgId: string; userId: string | null; email: string | null } | null> {
  const sscAuth = req.sscAuth!;
  if (sscAuth.type !== "clerk") {
    res.status(403).json({ error: "clerk_session_required" });
    return null;
  }
  if (sscAuth.clerkOrgRole !== "org:admin") {
    res.status(403).json({ error: "org_admin_required" });
    return null;
  }
  if (!sscAuth.clerkOrgId) {
    res.status(400).json({ error: "no_active_org" });
    return null;
  }

  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM orgs WHERE clerk_org_id = $1 AND deleted_at IS NULL",
    [sscAuth.clerkOrgId],
  );
  if (!rows[0]) {
    res.status(404).json({ error: "org_not_found" });
    return null;
  }

  // Resolve actor info for the activity event
  let userId: string | null = null;
  let email: string | null = null;
  if (sscAuth.clerkUserId) {
    const { rows: userRows } = await pool.query<{ id: string; email: string }>(
      "SELECT id, email FROM users WHERE clerk_user_id = $1",
      [sscAuth.clerkUserId],
    );
    userId = userRows[0]?.id ?? null;
    email = userRows[0]?.email ?? null;
  }

  return { orgId: rows[0].id, clerkOrgId: sscAuth.clerkOrgId, userId, email };
}

// ── requireClerkSession: any Clerk session with active org ───────────────────

async function requireClerkSession(
  req: Request,
  res: Response,
): Promise<{ orgId: string; clerkOrgId: string; clerkUserId: string; userId: string | null; email: string | null } | null> {
  const sscAuth = req.sscAuth!;
  if (sscAuth.type !== "clerk") {
    res.status(403).json({ error: "clerk_session_required" });
    return null;
  }
  if (!sscAuth.clerkOrgId || !sscAuth.clerkUserId) {
    res.status(400).json({ error: "no_active_org" });
    return null;
  }

  const { rows } = await pool.query<{ id: string }>(
    "SELECT id FROM orgs WHERE clerk_org_id = $1 AND deleted_at IS NULL",
    [sscAuth.clerkOrgId],
  );
  if (!rows[0]) {
    res.status(404).json({ error: "org_not_found" });
    return null;
  }

  let userId: string | null = null;
  let email: string | null = null;
  const { rows: userRows } = await pool.query<{ id: string; email: string }>(
    "SELECT id, email FROM users WHERE clerk_user_id = $1",
    [sscAuth.clerkUserId],
  );
  userId = userRows[0]?.id ?? null;
  email = userRows[0]?.email ?? null;

  return { orgId: rows[0].id, clerkOrgId: sscAuth.clerkOrgId, clerkUserId: sscAuth.clerkUserId, userId, email };
}

// ── GET /v1/workspace/delete-preview ─────────────────────────────────────────

workspaceRouter.get(
  "/delete-preview",
  asyncHandler(async (req: Request, res: Response) => {
    const actor = await requireClerkAdmin(req, res);
    if (!actor) return;
    const { orgId } = actor;

    const [appsRes, keysRes, invitesRes] = await Promise.all([
      pool.query<{ n: string }>(
        "SELECT COUNT(*) AS n FROM apps WHERE org_id = $1 AND deleted_at IS NULL",
        [orgId],
      ),
      pool.query<{ n: string }>(
        "SELECT COUNT(*) AS n FROM api_keys WHERE org_id = $1 AND revoked_at IS NULL",
        [orgId],
      ),
      pool.query<{ n: string }>(
        `SELECT COUNT(*) AS n FROM email_outbox
         WHERE app_id IN (SELECT id FROM apps WHERE org_id = $1)
           AND status IN ('queued', 'sending')`,
        [orgId],
      ),
    ]);

    res.json({
      apps: parseInt(appsRes.rows[0].n, 10),
      keys: parseInt(keysRes.rows[0].n, 10),
      pending_invites: parseInt(invitesRes.rows[0].n, 10),
    });
  }),
);

// ── DELETE /v1/workspace ──────────────────────────────────────────────────────

workspaceRouter.delete(
  "/",
  asyncHandler(async (req: Request, res: Response) => {
    const actor = await requireClerkAdmin(req, res);
    if (!actor) return;
    const { orgId, clerkOrgId, userId, email } = actor;

    // Name confirmation: body must include { confirm_name: "<org name>" }
    const body = req.body as Record<string, unknown>;
    const confirmName = typeof body.confirm_name === "string" ? body.confirm_name.trim() : "";

    if (!confirmName) {
      res.status(400).json({ error: "confirm_name_required" });
      return;
    }

    // Fetch the current display name from Clerk (source of truth — avoids stale DB rows)
    const clerkOrgName = await getClerkOrgDisplayName(clerkOrgId);
    if (clerkOrgName === null) {
      res.status(503).json({ error: "clerk_unavailable" });
      return;
    }
    if (clerkOrgName.trim() !== confirmName) {
      res.status(400).json({ error: "name_mismatch" });
      return;
    }

    const result = await deleteWorkspaceData(orgId, { userId, email });

    // Post-commit: destroy Fly machines (failed destroys go to orphaned_fly_apps → reaper)
    destroyWorkspaceFlyApps(result.fly_app_ids, orgId).catch(() => {});

    // Delete the Clerk organization after our DB transaction commits.
    // If Clerk rejects (e.g. already deleted, network error), our data stays deleted —
    // return 200 with clerk_deleted:false so the caller knows and logs it.
    let clerkDeleted = false;
    try {
      await deleteClerkOrg(clerkOrgId);
      clerkDeleted = true;
    } catch (err) {
      // Log the error without secrets (safeErr strips credentials)
      console.error(`[workspace] Clerk org delete failed for org ${orgId.slice(0, 8)}…:`, safeErr(err));
    }

    res.json({
      deleted: true,
      clerk_deleted: clerkDeleted,
      apps_deleted: result.apps_deleted,
      keys_revoked: result.keys_revoked,
      invites_cancelled: result.invites_cancelled,
    });
  }),
);

// ── GET /v1/workspace/members ─────────────────────────────────────────────────

workspaceRouter.get(
  "/members",
  asyncHandler(async (req: Request, res: Response) => {
    const actor = await requireClerkSession(req, res);
    if (!actor) return;
    const { clerkOrgId } = actor;

    let members;
    try {
      members = await listOrgMembersAll(clerkOrgId);
    } catch (err) {
      console.error("[workspace] listOrgMembers failed:", safeErr(err));
      res.status(503).json({ error: "clerk_unavailable" });
      return;
    }

    // All pending invitations (both 'own' and 'clerk' kind) are stored in workspace_invitations.
    const { rows: invRows } = await pool.query<{
      id: string; email: string; role: string; created_at: Date;
    }>(
      `SELECT id, email, role, created_at
       FROM workspace_invitations
       WHERE org_id = $1 AND status = 'pending' AND expires_at > now()
       ORDER BY created_at DESC`,
      [actor.orgId],
    );

    const invitations = invRows.map((r) => ({
      id: r.id,
      emailAddress: r.email,
      role: r.role,
      createdAt: r.created_at.toISOString(),
    }));

    res.json({ members, invitations });
  }),
);

// ── POST /v1/workspace/invitations ───────────────────────────────────────────

const INVITE_VALID_ROLES = new Set(["org:admin", "org:member"]);
const INVITE_DAILY_LIMIT = 20;
const INVITE_PER_INVITER_DAILY_LIMIT = 10;
// UUID v4 pattern used to distinguish workspace_invitation IDs from Clerk "inv_xxx" IDs
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

workspaceRouter.post(
  "/invitations",
  asyncHandler(async (req: Request, res: Response) => {
    const actor = await requireClerkAdmin(req, res);
    if (!actor) return;
    const { orgId, clerkOrgId, userId, email: actorEmail } = actor;

    const body = req.body as Record<string, unknown>;
    const inviteEmail = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const inviteRole  = typeof body.role  === "string" ? body.role.trim()              : "org:member";

    if (!inviteEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(inviteEmail)) {
      res.status(400).json({ error: "invalid_email" });
      return;
    }
    if (!INVITE_VALID_ROLES.has(inviteRole)) {
      res.status(400).json({ error: "invalid_role" });
      return;
    }

    // Rate limit: max INVITE_DAILY_LIMIT invitations per org per 24h
    // Uses a Postgres advisory lock to prevent concurrent races.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1 || '|invites'))", [orgId]);

      // Per-workspace rate limit
      const { rows: countRows } = await client.query<{ n: string }>(
        `SELECT COUNT(*) AS n FROM activity_events
         WHERE event_type = 'member.invited'
           AND org_id = $1
           AND occurred_at > now() - interval '24 hours'`,
        [orgId],
      );
      const todayOrgCount = parseInt(countRows[0].n, 10);
      if (todayOrgCount >= INVITE_DAILY_LIMIT) {
        await client.query("ROLLBACK");
        res.status(429).json({ error: "invite_rate_limit", limit: INVITE_DAILY_LIMIT });
        return;
      }

      // Per-inviter rate limit
      if (userId) {
        const { rows: inviterRows } = await client.query<{ n: string }>(
          `SELECT COUNT(*) AS n FROM activity_events
           WHERE event_type = 'member.invited'
             AND actor_user_id = $1
             AND occurred_at > now() - interval '24 hours'`,
          [userId],
        );
        const todayInviterCount = parseInt(inviterRows[0].n, 10);
        if (todayInviterCount >= INVITE_PER_INVITER_DAILY_LIMIT) {
          await client.query("ROLLBACK");
          res.status(429).json({ error: "invite_rate_limit_inviter", limit: INVITE_PER_INVITER_DAILY_LIMIT });
          return;
        }
      }

      // Check if already a member via Clerk API (before creating)
      let members;
      try {
        members = await listOrgMembersAll(clerkOrgId);
      } catch {
        await client.query("ROLLBACK");
        res.status(503).json({ error: "clerk_unavailable" });
        return;
      }
      if (members.some((m) => m.email.toLowerCase() === inviteEmail)) {
        await client.query("ROLLBACK");
        res.status(409).json({ error: "already_member" });
        return;
      }

      // Fetch workspace name and inviter display name once (used by both paths).
      const { rows: orgNameRows } = await client.query<{ name: string }>(
        "SELECT name FROM orgs WHERE id = $1",
        [orgId],
      );
      const workspaceName = orgNameRows[0]?.name ?? "";
      const inviterName = (actorEmail ?? "").trim();
      let inviterDisplayName = inviterName;
      if (userId) {
        const { rows: dnRows } = await client.query<{ display_name: string | null }>(
          "SELECT display_name FROM users WHERE id = $1",
          [userId],
        );
        inviterDisplayName = dnRows[0]?.display_name?.trim() || inviterName;
      }

      // Look up whether the invitee already has a Clerk account.
      // "error" (API failure) is treated as "existing account" to fail safely —
      // we prefer sending our own email (no ticket) over accidentally sending a Clerk
      // ticket to someone who already has an account.
      const lookupResult = await findClerkUserByEmail(inviteEmail);
      const useOwnInvite = lookupResult !== "not_found"; // { id } or "error" → own invite path

      let wiId: string;

      if (!useOwnInvite) {
        // ── New email: Clerk invitation + ticket sign-up flow ─────────────────────
        const webUrl = process.env.WEB_URL ?? "";
        const redirectUrl = `${webUrl}/accept-invite?org=${encodeURIComponent(clerkOrgId)}`;
        let clerkInvId: string;
        try {
          const invitation = await createOrgInvitationClerk(clerkOrgId, inviteEmail, inviteRole, redirectUrl);
          clerkInvId = invitation.id;
        } catch (err) {
          await client.query("ROLLBACK");
          const axErr = err as { response?: { status?: number; data?: { errors?: Array<{ code?: string }> } } };
          const code = axErr.response?.data?.errors?.[0]?.code ?? "";
          if (code === "already_a_member" || axErr.response?.status === 422) {
            res.status(409).json({ error: "already_member" });
          } else {
            console.error("[workspace] createOrgInvitation failed:", safeErr(err));
            res.status(503).json({ error: "clerk_unavailable" });
          }
          return;
        }

        // Store the Clerk-kind invitation in workspace_invitations so the invite is
        // indistinguishable from an own-invite row in list/revoke/resend operations.
        try {
          const { rows: wiRows } = await client.query<{ id: string }>(
            `INSERT INTO workspace_invitations
               (org_id, email, role, invited_by, invited_by_name, invited_by_email,
                workspace_name, kind, clerk_invitation_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'clerk', $8)
             RETURNING id`,
            [orgId, inviteEmail, inviteRole, userId, inviterDisplayName, actorEmail ?? "",
             workspaceName, clerkInvId],
          );
          if (!wiRows[0]?.id) throw new Error("no row returned from workspace_invitations insert");
          wiId = wiRows[0].id;
        } catch (err) {
          await client.query("ROLLBACK");
          const pgErr = err as { code?: string };
          if (pgErr.code === "23505") {
            res.status(409).json({ error: "invite_already_pending" });
          } else {
            console.error("[workspace] workspace_invitations insert (clerk kind) failed:", safeErr(err));
            res.status(503).json({ error: "db_error" });
          }
          return;
        }

        await recordActivityInTx(client, {
          eventType: ActivityEventType.MEMBER_INVITED,
          actorType: "user",
          actorUserId: userId,
          actorEmail,
          orgId,
          metadata: { invite_id: wiId, invitee_email: inviteEmail, role: inviteRole },
        });

        await recordActivityInTx(client, {
          eventType: ActivityEventType.WORKSPACE_INVITE_SENT,
          actorType: "user",
          actorUserId: userId,
          actorEmail,
          orgId,
          metadata: { invite_id: wiId, invitee_email: inviteEmail, role: inviteRole },
        });
      } else {
        // ── Existing account (or lookup error): own invite row + our email ───────
        try {
          const { rows: wiRows } = await client.query<{ id: string }>(
            `INSERT INTO workspace_invitations
               (org_id, email, role, invited_by, invited_by_name, invited_by_email, workspace_name)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING id`,
            [orgId, inviteEmail, inviteRole, userId, inviterDisplayName, actorEmail ?? "", workspaceName],
          );
          if (!wiRows[0]?.id) throw new Error("no row returned from workspace_invitations insert");
          wiId = wiRows[0].id;
        } catch (err) {
          await client.query("ROLLBACK");
          const pgErr = err as { code?: string };
          if (pgErr.code === "23505") {
            res.status(409).json({ error: "invite_already_pending" });
          } else {
            console.error("[workspace] workspace_invitations insert failed:", safeErr(err));
            res.status(503).json({ error: "db_error" });
          }
          return;
        }

        await queueWorkspaceInviteEmail(client, {
          workspaceInviteId: wiId,
          toEmail: inviteEmail,
          actorUserId: userId,
          orgId,
        });

        await recordActivityInTx(client, {
          eventType: ActivityEventType.MEMBER_INVITED,
          actorType: "user",
          actorUserId: userId,
          actorEmail,
          orgId,
          metadata: { invite_id: wiId, invitee_email: inviteEmail, role: inviteRole },
        });

        await recordActivityInTx(client, {
          eventType: ActivityEventType.WORKSPACE_INVITE_SENT,
          actorType: "user",
          actorUserId: userId,
          actorEmail,
          orgId,
          metadata: { invite_id: wiId, invitee_email: inviteEmail, role: inviteRole },
        });
      }

      await client.query("COMMIT");
      res.status(201).json({ id: wiId, email: inviteEmail, role: inviteRole });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }),
);

// ── POST /v1/workspace/invitations/:id/resend ─────────────────────────────────

workspaceRouter.post(
  "/invitations/:id/resend",
  asyncHandler(async (req: Request, res: Response) => {
    const actor = await requireClerkAdmin(req, res);
    if (!actor) return;
    const { orgId, clerkOrgId, userId } = actor;
    const invitationId = req.params.id;

    if (!UUID_RE.test(invitationId)) {
      res.status(400).json({ error: "invalid_id" });
      return;
    }

    const { rows: wiRows } = await pool.query<{
      id: string; email: string; role: string; kind: string; clerk_invitation_id: string | null;
    }>(
      `SELECT id, email, role, kind, clerk_invitation_id
       FROM workspace_invitations
       WHERE id = $1 AND org_id = $2 AND status = 'pending'`,
      [invitationId, orgId],
    );
    if (!wiRows[0]) {
      res.status(404).json({ error: "invitation_not_found" });
      return;
    }
    const wi = wiRows[0];

    if (wi.kind === "clerk") {
      // ── Clerk-kind: revoke old Clerk ticket + issue a fresh one ──────────────
      const webUrl = process.env.WEB_URL ?? "";
      const redirectUrl = `${webUrl}/accept-invite?org=${encodeURIComponent(clerkOrgId)}`;
      const requestingClerkUserId = req.sscAuth!.clerkUserId ?? null;
      let newClerkInvId: string;
      try {
        if (wi.clerk_invitation_id) {
          await revokeOrgInvitationClerk(clerkOrgId, wi.clerk_invitation_id, requestingClerkUserId);
        }
        const newInv = await createOrgInvitationClerk(clerkOrgId, wi.email, wi.role, redirectUrl);
        newClerkInvId = newInv.id;
      } catch (err) {
        console.error("[workspace] resend clerk invitation failed:", safeErr(err));
        res.status(503).json({ error: "clerk_unavailable" });
        return;
      }
      await pool.query(
        `UPDATE workspace_invitations
         SET clerk_invitation_id = $1, expires_at = now() + INTERVAL '7 days'
         WHERE id = $2`,
        [newClerkInvId, invitationId],
      );
      res.json({ id: invitationId });
      return;
    }

    // ── Own-kind: refresh expires_at and queue a new email ────────────────────
    await pool.query(
      `UPDATE workspace_invitations SET expires_at = now() + INTERVAL '7 days' WHERE id = $1`,
      [invitationId],
    );
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await queueWorkspaceInviteEmail(client, {
        workspaceInviteId: invitationId,
        toEmail: wi.email,
        actorUserId: userId,
        orgId,
      });
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("[workspace] resend own invitation failed:", safeErr(err));
      res.status(503).json({ error: "db_error" });
      return;
    } finally {
      client.release();
    }
    res.json({ id: invitationId });
  }),
);

// ── DELETE /v1/workspace/invitations/:id ─────────────────────────────────────

workspaceRouter.delete(
  "/invitations/:id",
  asyncHandler(async (req: Request, res: Response) => {
    const actor = await requireClerkAdmin(req, res);
    if (!actor) return;
    const { orgId, clerkOrgId, userId, email: actorEmail } = actor;
    const invitationId = req.params.id;

    if (!UUID_RE.test(invitationId)) {
      res.status(400).json({ error: "invalid_id" });
      return;
    }

    // Load the invitation to determine kind and routing
    const { rows: wiRows } = await pool.query<{
      id: string; email: string; kind: string; clerk_invitation_id: string | null;
    }>(
      `SELECT id, email, kind, clerk_invitation_id
       FROM workspace_invitations
       WHERE id = $1 AND org_id = $2 AND status = 'pending'`,
      [invitationId, orgId],
    );
    if (!wiRows[0]) {
      res.status(404).json({ error: "invitation_not_found" });
      return;
    }
    const wi = wiRows[0];

    // For Clerk-kind rows, also revoke via Clerk API so the ticket becomes unusable
    if (wi.kind === "clerk" && wi.clerk_invitation_id) {
      const requestingClerkUserId = req.sscAuth!.clerkUserId ?? null;
      try {
        await revokeOrgInvitationClerk(clerkOrgId, wi.clerk_invitation_id, requestingClerkUserId);
      } catch (err) {
        // Log but don't fail: the ticket may already be consumed or expired
        console.error("[workspace] revokeOrgInvitation (clerk kind) failed:", safeErr(err));
      }
    }

    await pool.query(
      `UPDATE workspace_invitations SET status = 'revoked', responded_at = now()
       WHERE id = $1`,
      [invitationId],
    );

    recordActivity({
      eventType: ActivityEventType.WORKSPACE_INVITE_REVOKED,
      actorType: "user",
      actorUserId: userId,
      actorEmail,
      orgId,
      metadata: { invite_id: invitationId, invitee_email: wi.email },
    });

    res.json({ revoked: true });
  }),
);

// ── PATCH /v1/workspace/members/:userId ──────────────────────────────────────

workspaceRouter.patch(
  "/members/:userId",
  asyncHandler(async (req: Request, res: Response) => {
    const actor = await requireClerkAdmin(req, res);
    if (!actor) return;
    const { orgId, clerkOrgId, userId: actorUserId, email: actorEmail } = actor;
    const targetClerkUserId = req.params.userId;

    const body = req.body as Record<string, unknown>;
    const newRole = typeof body.role === "string" ? body.role.trim() : "";
    if (!INVITE_VALID_ROLES.has(newRole)) {
      res.status(400).json({ error: "invalid_role" });
      return;
    }

    // Verify target is a member of this org
    let members;
    try {
      members = await listOrgMembersAll(clerkOrgId);
    } catch (err) {
      console.error("[workspace] listOrgMembers failed:", safeErr(err));
      res.status(503).json({ error: "clerk_unavailable" });
      return;
    }
    const targetMember = members.find((m) => m.userId === targetClerkUserId);
    if (!targetMember) {
      res.status(404).json({ error: "member_not_found" });
      return;
    }

    // Last-admin guard: cannot demote the last admin
    if (targetMember.role === "org:admin" && newRole !== "org:admin") {
      const adminCount = members.filter((m) => m.role === "org:admin").length;
      if (adminCount <= 1) {
        res.status(409).json({ error: "last_admin" });
        return;
      }
    }

    try {
      await updateOrgMemberRoleClerk(clerkOrgId, targetClerkUserId, newRole);
    } catch (err) {
      console.error("[workspace] updateMemberRole failed:", safeErr(err));
      res.status(503).json({ error: "clerk_unavailable" });
      return;
    }

    recordActivity({
      eventType: ActivityEventType.MEMBER_ROLE_CHANGED,
      actorType: "user",
      actorUserId,
      actorEmail,
      orgId,
      targetId: targetClerkUserId,
      metadata: { old_role: targetMember.role, new_role: newRole },
    });

    res.json({ updated: true });
  }),
);

// ── DELETE /v1/workspace/members/:userId ─────────────────────────────────────

workspaceRouter.delete(
  "/members/:userId",
  asyncHandler(async (req: Request, res: Response) => {
    const actor = await requireClerkAdmin(req, res);
    if (!actor) return;
    const { orgId, clerkOrgId, userId: actorUserId, email: actorEmail } = actor;
    const targetClerkUserId = req.params.userId;

    // Cannot remove yourself — use /leave for that
    const sscAuth = req.sscAuth!;
    if (sscAuth.clerkUserId === targetClerkUserId) {
      res.status(400).json({ error: "cannot_remove_self" });
      return;
    }

    // Verify target is a member of this org
    let members;
    try {
      members = await listOrgMembersAll(clerkOrgId);
    } catch (err) {
      console.error("[workspace] listOrgMembers failed:", safeErr(err));
      res.status(503).json({ error: "clerk_unavailable" });
      return;
    }
    const targetMember = members.find((m) => m.userId === targetClerkUserId);
    if (!targetMember) {
      res.status(404).json({ error: "member_not_found" });
      return;
    }

    // Last-admin guard
    if (targetMember.role === "org:admin") {
      const adminCount = members.filter((m) => m.role === "org:admin").length;
      if (adminCount <= 1) {
        res.status(409).json({ error: "last_admin" });
        return;
      }
    }

    try {
      await removeOrgMemberClerk(clerkOrgId, targetClerkUserId);
    } catch (err) {
      console.error("[workspace] removeOrgMember failed:", safeErr(err));
      res.status(503).json({ error: "clerk_unavailable" });
      return;
    }

    // Revoke target's API keys and app shares in this org
    await pool.query(
      `UPDATE api_keys SET revoked_at = now()
       WHERE org_id = $1
         AND created_by = (SELECT id FROM users WHERE clerk_user_id = $2)
         AND revoked_at IS NULL`,
      [orgId, targetClerkUserId],
    );
    await pool.query(
      `DELETE FROM app_access
       WHERE user_id = (SELECT id FROM users WHERE clerk_user_id = $1)
         AND app_id IN (SELECT id FROM apps WHERE org_id = $2 AND deleted_at IS NULL)`,
      [targetClerkUserId, orgId],
    );

    recordActivity({
      eventType: ActivityEventType.MEMBER_REMOVED,
      actorType: "user",
      actorUserId,
      actorEmail,
      orgId,
      targetId: targetClerkUserId,
      metadata: { removed_role: targetMember.role },
    });

    res.json({ removed: true });
  }),
);

// ── POST /v1/workspace/leave ──────────────────────────────────────────────────

workspaceRouter.post(
  "/leave",
  asyncHandler(async (req: Request, res: Response) => {
    const actor = await requireClerkSession(req, res);
    if (!actor) return;
    const { orgId, clerkOrgId, clerkUserId, userId, email: actorEmail } = actor;

    // Verify caller is a member (and get their role)
    let members;
    try {
      members = await listOrgMembersAll(clerkOrgId);
    } catch (err) {
      console.error("[workspace] listOrgMembers failed:", safeErr(err));
      res.status(503).json({ error: "clerk_unavailable" });
      return;
    }
    const self = members.find((m) => m.userId === clerkUserId);
    if (!self) {
      res.status(404).json({ error: "member_not_found" });
      return;
    }

    // Last-admin guard
    if (self.role === "org:admin") {
      const adminCount = members.filter((m) => m.role === "org:admin").length;
      if (adminCount <= 1) {
        res.status(409).json({ error: "last_admin" });
        return;
      }
    }

    try {
      await removeOrgMemberClerk(clerkOrgId, clerkUserId);
    } catch (err) {
      console.error("[workspace] leave failed:", safeErr(err));
      res.status(503).json({ error: "clerk_unavailable" });
      return;
    }

    // Revoke own API keys and app shares in this org
    if (userId) {
      await pool.query(
        `UPDATE api_keys SET revoked_at = now()
         WHERE org_id = $1 AND created_by = $2 AND revoked_at IS NULL`,
        [orgId, userId],
      );
      await pool.query(
        `DELETE FROM app_access
         WHERE user_id = $1
           AND app_id IN (SELECT id FROM apps WHERE org_id = $2 AND deleted_at IS NULL)`,
        [userId, orgId],
      );
    }

    recordActivity({
      eventType: ActivityEventType.MEMBER_LEFT,
      actorType: "user",
      actorUserId: userId,
      actorEmail,
      orgId,
      metadata: { left_role: self.role },
    });

    res.json({ left: true });
  }),
);

// ── GET /v1/workspace/my-invitations ─────────────────────────────────────────
// Returns pending workspace_invitations for the signed-in user, matched against
// ALL of their Clerk-verified email addresses.

workspaceRouter.get(
  "/my-invitations",
  asyncHandler(async (req: Request, res: Response) => {
    const sscAuth = req.sscAuth!;
    if (sscAuth.type !== "clerk") {
      res.status(403).json({ error: "clerk_session_required" });
      return;
    }
    const clerkUserId = sscAuth.clerkUserId!;

    // Get all verified email addresses from Clerk (may return [] on error)
    const verifiedEmails = await getClerkUserVerifiedEmails(clerkUserId);
    if (verifiedEmails.length === 0) {
      res.json({ invitations: [] });
      return;
    }

    const { rows } = await pool.query<{
      id: string;
      org_id: string;
      clerk_org_id: string;
      workspace_name: string;
      email: string;
      role: string;
      invited_by_name: string;
      invited_by_email: string;
      created_at: Date;
      expires_at: Date;
    }>(
      `SELECT wi.id, wi.org_id, o.clerk_org_id, wi.workspace_name,
              wi.email, wi.role, wi.invited_by_name, wi.invited_by_email,
              wi.created_at, wi.expires_at
       FROM workspace_invitations wi
       JOIN orgs o ON o.id = wi.org_id
       WHERE wi.email = ANY($1::text[])
         AND wi.status = 'pending'
         AND wi.expires_at > now()
       ORDER BY wi.created_at DESC`,
      [verifiedEmails],
    );

    res.json({
      invitations: rows.map((r) => ({
        id: r.id,
        orgId: r.clerk_org_id,
        workspaceName: r.workspace_name,
        email: r.email,
        role: r.role,
        inviterName: r.invited_by_name || r.invited_by_email || "Someone",
        inviterEmail: r.invited_by_email,
        createdAt: r.created_at.toISOString(),
        expiresAt: r.expires_at.toISOString(),
      })),
    });
  }),
);

// ── POST /v1/workspace/invitations/:id/accept ─────────────────────────────────
// Invitee (signed in) accepts a pending workspace_invitation.

workspaceRouter.post(
  "/invitations/:id/accept",
  asyncHandler(async (req: Request, res: Response) => {
    const sscAuth = req.sscAuth!;
    if (sscAuth.type !== "clerk") {
      res.status(403).json({ error: "clerk_session_required" });
      return;
    }
    const clerkUserId = sscAuth.clerkUserId!;
    const inviteId = req.params.id;

    if (!UUID_RE.test(inviteId)) {
      res.status(400).json({ error: "invalid_id" });
      return;
    }

    // Load the invitation
    const { rows: wiRows } = await pool.query<{
      id: string; org_id: string; clerk_org_id: string;
      email: string; role: string; status: string; expires_at: Date;
    }>(
      `SELECT wi.id, wi.org_id, o.clerk_org_id, wi.email, wi.role, wi.status, wi.expires_at
       FROM workspace_invitations wi
       JOIN orgs o ON o.id = wi.org_id
       WHERE wi.id = $1`,
      [inviteId],
    );
    const wi = wiRows[0];
    if (!wi) {
      res.status(404).json({ error: "invitation_not_found" });
      return;
    }
    if (wi.status === "accepted") {
      // Idempotent: already accepted (e.g. double-click)
      res.json({ accepted: true });
      return;
    }
    if (wi.status !== "pending") {
      res.status(410).json({ error: "invitation_not_pending", status: wi.status });
      return;
    }
    if (wi.expires_at <= new Date()) {
      // Mark expired so we don't have to re-check on future calls
      await pool.query(
        `UPDATE workspace_invitations SET status = 'expired', responded_at = now() WHERE id = $1`,
        [inviteId],
      ).catch(() => {});
      recordActivity({
        eventType: ActivityEventType.WORKSPACE_INVITE_EXPIRED,
        actorType: "user",
        actorUserId: null,
        orgId: wi.org_id,
        metadata: { invite_id: inviteId },
      });
      res.status(410).json({ error: "invitation_expired" });
      return;
    }

    // Verify the invitation email belongs to this user's verified addresses
    const verifiedEmails = await getClerkUserVerifiedEmails(clerkUserId);
    if (!verifiedEmails.includes(wi.email.toLowerCase())) {
      res.status(403).json({ error: "email_not_verified" });
      return;
    }

    // Create the Clerk org membership directly (no ticket)
    try {
      await createOrganizationMembershipClerk(wi.clerk_org_id, clerkUserId, wi.role);
    } catch (err) {
      const axErr = err as { response?: { status?: number; data?: { errors?: Array<{ code?: string }> } } };
      const code = axErr.response?.data?.errors?.[0]?.code ?? "";
      if (code === "already_a_member" || axErr.response?.status === 422) {
        // Idempotent: already a member — still mark accepted
      } else {
        console.error("[workspace] createOrganizationMembership failed:", safeErr(err));
        res.status(503).json({ error: "clerk_unavailable" });
        return;
      }
    }

    // Mark accepted
    await pool.query(
      `UPDATE workspace_invitations
       SET status = 'accepted', responded_at = now()
       WHERE id = $1 AND status = 'pending'`,
      [inviteId],
    );

    // Look up accepting user's internal ID for activity log
    const { rows: userRows } = await pool.query<{ id: string }>(
      "SELECT id FROM users WHERE clerk_user_id = $1",
      [clerkUserId],
    );
    const acceptorUserId = userRows[0]?.id ?? null;

    recordActivity({
      eventType: ActivityEventType.WORKSPACE_INVITE_ACCEPTED,
      actorType: "user",
      actorUserId: acceptorUserId,
      orgId: wi.org_id,
      metadata: { invite_id: inviteId, role: wi.role },
    });

    res.json({ accepted: true, orgId: wi.clerk_org_id });
  }),
);

// ── POST /v1/workspace/invitations/:id/decline ───────────────────────────────
// Invitee (signed in) declines a pending workspace_invitation.

workspaceRouter.post(
  "/invitations/:id/decline",
  asyncHandler(async (req: Request, res: Response) => {
    const sscAuth = req.sscAuth!;
    if (sscAuth.type !== "clerk") {
      res.status(403).json({ error: "clerk_session_required" });
      return;
    }
    const clerkUserId = sscAuth.clerkUserId!;
    const inviteId = req.params.id;

    if (!UUID_RE.test(inviteId)) {
      res.status(400).json({ error: "invalid_id" });
      return;
    }

    const { rows: wiRows } = await pool.query<{
      id: string; org_id: string; email: string; status: string; expires_at: Date;
    }>(
      `SELECT id, org_id, email, status, expires_at FROM workspace_invitations WHERE id = $1`,
      [inviteId],
    );
    const wi = wiRows[0];
    if (!wi) {
      res.status(404).json({ error: "invitation_not_found" });
      return;
    }
    if (wi.status !== "pending") {
      res.status(410).json({ error: "invitation_not_pending", status: wi.status });
      return;
    }

    // Verify ownership
    const verifiedEmails = await getClerkUserVerifiedEmails(clerkUserId);
    if (!verifiedEmails.includes(wi.email.toLowerCase())) {
      res.status(403).json({ error: "email_not_verified" });
      return;
    }

    await pool.query(
      `UPDATE workspace_invitations SET status = 'declined', responded_at = now() WHERE id = $1`,
      [inviteId],
    );

    const { rows: userRows } = await pool.query<{ id: string }>(
      "SELECT id FROM users WHERE clerk_user_id = $1",
      [clerkUserId],
    );
    const declinerUserId = userRows[0]?.id ?? null;

    recordActivity({
      eventType: ActivityEventType.WORKSPACE_INVITE_DECLINED,
      actorType: "user",
      actorUserId: declinerUserId,
      orgId: wi.org_id,
      metadata: { invite_id: inviteId },
    });

    res.json({ declined: true });
  }),
);
