/**
 * /v1/admin/beta — requests for the private beta.
 *
 * Platform admins with a Clerk session only; 404 for everyone else.
 * The activity log gets ids only: actorUserId would make it add the admin's email.
 */

import { Router, Request, Response } from "express";
import { pool } from "../db";
import { requireAuth } from "../middleware/requireAuth";
import { asyncHandler } from "../lib/asyncHandler";
import { ActivityEventType, recordActivityInTx, type ActivityEventTypeValue } from "../lib/activityLog";
import { deleteBetaData } from "../lib/betaAccess";
import { queueBetaApprovedEmail } from "../lib/email/outbox";
import { adminOnly, isUuid, parseIntParam } from "./admin";
import type { PoolClient } from "pg";

export const betaAdminRouter = Router();
betaAdminRouter.use(requireAuth);
betaAdminRouter.use(adminOnly);
betaAdminRouter.param("id", (_req, res, next, id: string) => {
  if (isUuid(id)) next();
  else res.status(404).json({ error: "not_found" });
});

betaAdminRouter.get("/", asyncHandler(async (req: Request, res: Response) => {
  const status = ["pending", "approved", "declined"].find((s) => s === req.query.status) ?? null;
  const limit = parseIntParam(req.query.limit, 50, 100);
  const page = parseIntParam(req.query.page, 1);
  const where = "WHERE ($1::text IS NULL OR status = $1)";
  const [count, list] = await Promise.all([
    pool.query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM beta_requests ${where}`, [status]),
    pool.query(
      `SELECT id, first_name, last_name, email, phone_e164, phone_country, phone_verified, building, ai_tool, company,
              contact_consent_at IS NOT NULL AS contact_consent, contact_consent_at,
              age_confirmed_at, terms_accepted_at, policy_version, status, decided_at, created_at, updated_at
       FROM beta_requests ${where} ORDER BY created_at DESC, id LIMIT $2 OFFSET $3`,
      [status, limit, (page - 1) * limit],
    ),
  ]);
  const total = count.rows[0].n;
  res.json({ items: list.rows, total, page, limit, pages: Math.ceil(total / limit) });
}));

type Row = { status: string; email: string };

/** Runs `change` on the locked request in one transaction with its activity row. */
function decision(
  change: (client: PoolClient, id: string, row: Row, adminId: string | null) => Promise<{ code: number; body: object; event?: ActivityEventTypeValue }>,
) {
  return asyncHandler(async (req: Request, res: Response) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query<Row>("SELECT status, email FROM beta_requests WHERE id = $1 FOR UPDATE", [req.params.id]);
      if (!rows[0]) {
        await client.query("ROLLBACK");
        res.status(404).json({ error: "not_found" });
        return;
      }
      const admin = await client.query<{ id: string }>("SELECT id FROM users WHERE clerk_user_id = $1", [req.sscAuth!.clerkUserId]);
      const adminId = admin.rows[0]?.id ?? null;
      const { code, body, event } = await change(client, req.params.id, rows[0], adminId);
      if (event) {
        await recordActivityInTx(client, { eventType: event, actorType: "user", targetId: req.params.id, metadata: { admin_user_id: adminId } });
      }
      await client.query("COMMIT");
      res.status(code).json(body);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });
}

const setStatus = (client: PoolClient, id: string, status: string, adminId: string | null) =>
  client.query("UPDATE beta_requests SET status = $2, decided_at = now(), decided_by = $3, updated_at = now() WHERE id = $1", [id, status, adminId]);

betaAdminRouter.post("/:id/approve", decision(async (client, id, row, adminId) => {
  const body = { status: "approved" };
  if (row.status === "approved") return { code: 200, body };
  await setStatus(client, id, "approved", adminId);
  await queueBetaApprovedEmail(client, row.email);
  return { code: 200, body, event: ActivityEventType.BETA_REQUEST_APPROVED };
}));

betaAdminRouter.post("/:id/decline", decision(async (client, id, row, adminId) => {
  const body = { status: "declined" };
  if (row.status === "declined") return { code: 200, body };
  // The approval email is on its way: a late click must not undo it silently.
  if (row.status === "approved") return { code: 409, body: { error: "already_approved", message: "This request is already approved." } };
  await setStatus(client, id, "declined", adminId);
  return { code: 200, body, event: ActivityEventType.BETA_REQUEST_DECLINED };
}));

betaAdminRouter.delete("/:id", decision(async (client, _id, row) => {
  await deleteBetaData(client, [row.email]);
  return { code: 200, body: { deleted: true }, event: ActivityEventType.BETA_REQUEST_DELETED };
}));
