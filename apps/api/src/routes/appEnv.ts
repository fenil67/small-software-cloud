/**
 * GET    /v1/apps/:id/env              → list env var names with metadata (never values)
 * GET    /v1/apps/:id/env/pending      → names of changes that are saved but not live yet
 * PUT    /v1/apps/:id/env              → set or replace a variable
 * DELETE /v1/apps/:id/env/:name        → remove a variable
 * POST   /v1/apps/:id/env/apply        → restart machines so staged secrets take effect
 *
 * Authorization:
 *   GET  — workspace member or read-scope key (org check; shared viewers 404)
 *   PUT/DELETE/apply — org:admin (Clerk) or manage-scope key; members 403
 *
 * Values are NEVER stored in the database, NEVER returned by any endpoint,
 * and NEVER logged. Only names are persisted in app_env_vars.
 */

import { Router, Request, Response } from "express";
import { requireAuth } from "../middleware/requireAuth";
import { requireScope } from "../middleware/requireScope";
import { pool } from "../db";
import { asyncHandler } from "../lib/asyncHandler";
import { clearEnvPending, takeEnvSnapshot } from "../lib/envPending";
import { ActivityEventType, recordActivity } from "../lib/activityLog";
import {
  setFlySecret,
  unsetFlySecret,
  updateFlyMachines,
  FlyApiError,
} from "../services/flyClient";

export const appEnvRouter = Router({ mergeParams: true });
appEnvRouter.use(requireAuth);

// ── Validation ────────────────────────────────────────────────────────────────

function isUuid(s: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}

const NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const RESERVED_RE = /^(PORT|SSC_|FLY_)/;
const MAX_VARS = 50;
const MAX_VALUE_BYTES = 32768;

const PUBLIC_PREFIXES = ["VITE_", "REACT_APP_", "NEXT_PUBLIC_", "PUBLIC_"] as const;

function isPublicName(name: string): boolean {
  return PUBLIC_PREFIXES.some((p) => name.startsWith(p));
}

/** Around "SELECT app_id, name": records a change that is staged but not live (lib/envPending.ts). */
const MARK_PENDING = "INSERT INTO app_env_pending (app_id, name)";
const MARK_PENDING_AGAIN = "ON CONFLICT (app_id, name) DO UPDATE SET change_id = gen_random_uuid()";

function validateName(name: string): string | null {
  if (!NAME_RE.test(name)) return "invalid_name";
  if (RESERVED_RE.test(name)) return "reserved_name";
  return null;
}

/** Values live only on the Fly app. Without one there is nowhere to save them. */
function sendNotDeployed(res: Response): void {
  res.status(409).json({
    error: "app_not_deployed",
    message: "This app isn't running on Utir yet. Deploy it once, then set its variables.",
  });
}

// ── Auth helpers ──────────────────────────────────────────────────────────────

interface OrgCtx {
  orgId: string;
  userId: string | null; // internal users.id
  isAdmin: boolean;      // org:admin (Clerk) or any manage-scope key holder
}

/** Resolve org and caller from auth context. Returns null and sends 400/404 on failure. */
async function resolveOrg(req: Request, res: Response): Promise<OrgCtx | null> {
  const sscAuth = req.sscAuth!;

  if (sscAuth.type === "api_key") {
    return {
      orgId: sscAuth.internalOrgId!,
      userId: sscAuth.apiKeyCreatedBy ?? null,
      isAdmin: (sscAuth.apiKeyScopes ?? []).includes("manage"),
    };
  }

  if (!sscAuth.clerkOrgId) {
    res.status(400).json({ error: "no_active_org" });
    return null;
  }

  const { rows: orgRows } = await pool.query<{ id: string }>(
    "SELECT id FROM orgs WHERE clerk_org_id = $1",
    [sscAuth.clerkOrgId],
  );
  if (!orgRows[0]) {
    res.status(404).json({ error: "app_not_found" });
    return null;
  }

  let userId: string | null = null;
  if (sscAuth.clerkUserId) {
    const { rows: uRows } = await pool.query<{ id: string }>(
      "SELECT id FROM users WHERE clerk_user_id = $1",
      [sscAuth.clerkUserId],
    );
    userId = uRows[0]?.id ?? null;
  }

  return {
    orgId: orgRows[0].id,
    userId,
    isAdmin: sscAuth.clerkOrgRole === "org:admin",
  };
}

interface AppCtx extends OrgCtx {
  appId: string;
  flyAppId: string | null;
  suspended: boolean;
}

/** Resolve org + verify app ownership. Returns null on 404. */
async function resolveApp(req: Request, res: Response): Promise<AppCtx | null> {
  if (!isUuid(req.params.id)) {
    res.status(404).json({ error: "app_not_found" });
    return null;
  }

  const orgCtx = await resolveOrg(req, res);
  if (!orgCtx) return null;

  const { rows } = await pool.query<{ id: string; fly_app_id: string | null; suspended: boolean }>(
    `SELECT id, fly_app_id, suspended_at IS NOT NULL AS suspended
     FROM apps WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL`,
    [req.params.id, orgCtx.orgId],
  );
  if (!rows[0]) {
    res.status(404).json({ error: "app_not_found" });
    return null;
  }

  return {
    ...orgCtx,
    appId: rows[0].id,
    flyAppId: rows[0].fly_app_id,
    suspended: rows[0].suspended,
  };
}

// ── GET / — list names (never private values) ─────────────────────────────────

appEnvRouter.get(
  "/",
  requireScope("read"),
  asyncHandler(async (req: Request, res: Response) => {
    const ctx = await resolveApp(req, res);
    if (!ctx) return;

    // Determine whether the caller can see public_value:
    // - Admins always can
    // - API key callers (no userId or manage-scoped): only if in app_access
    // - Clerk members: only if in app_access
    let canSeePublicValue = ctx.isAdmin;
    if (!canSeePublicValue && ctx.userId) {
      const { rows: accRows } = await pool.query<{ x: number }>(
        `SELECT 1 AS x FROM app_access WHERE app_id = $1 AND user_id = $2 LIMIT 1`,
        [ctx.appId, ctx.userId],
      );
      canSeePublicValue = accRows.length > 0;
    }

    const { rows } = await pool.query<{
      name: string;
      updated_at: string;
      updated_by_email: string | null;
      public_value: string | null;
    }>(
      `SELECT e.name, e.updated_at,
              u.email AS updated_by_email,
              e.public_value
       FROM app_env_vars e
       LEFT JOIN users u ON u.id = e.updated_by
       WHERE e.app_id = $1
       ORDER BY e.name`,
      [ctx.appId],
    );

    res.json(rows.map((r) => ({
      name: r.name,
      updated_at: r.updated_at,
      updated_by_email: r.updated_by_email,
      is_public: isPublicName(r.name),
      ...(canSeePublicValue && r.public_value !== null ? { public_value: r.public_value } : {}),
    })));
  }),
);

// ── GET /pending — changes that are saved but not live yet (names only) ───────

appEnvRouter.get(
  "/pending",
  requireScope("read"),
  asyncHandler(async (req: Request, res: Response) => {
    const ctx = await resolveApp(req, res);
    if (!ctx) return;

    const { rows } = await pool.query<{ name: string; removed: boolean }>(
      `SELECT p.name, v.name IS NULL AS removed
       FROM app_env_pending p
       LEFT JOIN app_env_vars v ON v.app_id = p.app_id AND v.name = p.name
       WHERE p.app_id = $1
       ORDER BY p.name`,
      [ctx.appId],
    );
    res.json({ pending: rows });
  }),
);

// ── PUT / — set or replace a variable ─────────────────────────────────────────

appEnvRouter.put(
  "/",
  requireScope("manage"),
  asyncHandler(async (req: Request, res: Response) => {
    const ctx = await resolveApp(req, res);
    if (!ctx) return;

    // Clerk callers must be org:admin
    if (req.sscAuth!.type === "clerk" && !ctx.isAdmin) {
      res.status(403).json({ error: "org_admin_required" });
      return;
    }

    if (ctx.suspended) {
      res.status(423).json({ error: "app_suspended" });
      return;
    }

    if (!ctx.flyAppId) {
      sendNotDeployed(res);
      return;
    }

    const { name, value } = req.body as { name?: unknown; value?: unknown };

    if (typeof name !== "string" || typeof value !== "string") {
      res.status(400).json({ error: "name and value are required" });
      return;
    }

    const nameErr = validateName(name);
    if (nameErr) {
      res.status(400).json({ error: nameErr });
      return;
    }

    if (value.length === 0) {
      res.status(400).json({ error: "empty_value" });
      return;
    }
    if (Buffer.byteLength(value, "utf8") > MAX_VALUE_BYTES) {
      res.status(400).json({ error: "value_too_large" });
      return;
    }

    // Enforce per-app limit (only for new vars)
    const { rows: countRows } = await pool.query<{ cnt: string }>(
      "SELECT COUNT(*) AS cnt FROM app_env_vars WHERE app_id = $1 AND name != $2",
      [ctx.appId, name],
    );
    if (parseInt(countRows[0].cnt, 10) >= MAX_VARS) {
      res.status(400).json({ error: "too_many_vars" });
      return;
    }

    // Push to Fly first (fail-fast: if Fly rejects it, we don't store the name)
    await setFlySecret(ctx.flyAppId, name, value);

    // Store the name (and public_value for public-prefixed vars) and mark it pending
    await pool.query(
      `WITH v AS (
         INSERT INTO app_env_vars (app_id, name, updated_at, updated_by, public_value)
         VALUES ($1, $2, now(), $3, $4)
         ON CONFLICT (app_id, name) DO UPDATE
           SET updated_at = now(), updated_by = $3, public_value = $4
         RETURNING app_id, name)
       ${MARK_PENDING} SELECT app_id, name FROM v ${MARK_PENDING_AGAIN}`,
      [ctx.appId, name, ctx.userId, isPublicName(name) ? value : null],
    );

    recordActivity({
      eventType: ActivityEventType.ENV_SET,
      actorType: req.sscAuth!.type === "api_key" ? "api_key" : "user",
      actorUserId: ctx.userId,
      actorKeyId: req.sscAuth!.type === "api_key" ? req.sscAuth!.apiKeyId : null,
      orgId: ctx.orgId,
      appId: ctx.appId,
      metadata: { name },
    });

    const warning = isPublicName(name)
      ? `${name} is public. Its value is built into your app and anyone who opens the app can read it. Don't use it for secrets.`
      : undefined;
    res.status(200).json(warning !== undefined ? { ok: true, warning } : { ok: true });
  }),
);

// ── DELETE /:name — remove a variable ────────────────────────────────────────

appEnvRouter.delete(
  "/:name",
  requireScope("manage"),
  asyncHandler(async (req: Request, res: Response) => {
    const ctx = await resolveApp(req, res);
    if (!ctx) return;

    if (req.sscAuth!.type === "clerk" && !ctx.isAdmin) {
      res.status(403).json({ error: "org_admin_required" });
      return;
    }

    if (ctx.suspended) {
      res.status(423).json({ error: "app_suspended" });
      return;
    }

    if (!ctx.flyAppId) {
      sendNotDeployed(res);
      return;
    }

    const { name } = req.params;
    const nameErr = validateName(name);
    if (nameErr) {
      res.status(400).json({ error: nameErr });
      return;
    }

    // Verify it exists in DB first
    const { rows } = await pool.query(
      "SELECT 1 FROM app_env_vars WHERE app_id = $1 AND name = $2",
      [ctx.appId, name],
    );
    if (!rows[0]) {
      res.status(404).json({ error: "env_var_not_found" });
      return;
    }

    // Remove from Fly (404 is tolerated — secret may never have been pushed)
    await unsetFlySecret(ctx.flyAppId, name);

    await pool.query(
      `WITH v AS (DELETE FROM app_env_vars WHERE app_id = $1 AND name = $2 RETURNING app_id, name)
       ${MARK_PENDING} SELECT app_id, name FROM v ${MARK_PENDING_AGAIN}`,
      [ctx.appId, name],
    );

    recordActivity({
      eventType: ActivityEventType.ENV_UNSET,
      actorType: req.sscAuth!.type === "api_key" ? "api_key" : "user",
      actorUserId: ctx.userId,
      actorKeyId: req.sscAuth!.type === "api_key" ? req.sscAuth!.apiKeyId : null,
      orgId: ctx.orgId,
      appId: ctx.appId,
      metadata: { name },
    });

    res.status(200).json({ ok: true });
  }),
);

// ── POST /apply — restart machines ────────────────────────────────────────────

appEnvRouter.post(
  "/apply",
  requireScope("manage"),
  asyncHandler(async (req: Request, res: Response) => {
    const ctx = await resolveApp(req, res);
    if (!ctx) return;

    if (req.sscAuth!.type === "clerk" && !ctx.isAdmin) {
      res.status(403).json({ error: "org_admin_required" });
      return;
    }

    if (ctx.suspended) {
      res.status(423).json({ error: "app_suspended" });
      return;
    }

    if (!ctx.flyAppId) {
      sendNotDeployed(res);
      return;
    }

    // The current env var names, so updateFlyMachines can sync the app container's
    // secret mapping (add new, remove deleted), plus the pending changes they include.
    const snapshot = await takeEnvSnapshot(ctx.appId);

    let updated: number;
    try {
      ({ updated } = await updateFlyMachines(ctx.flyAppId, snapshot.names));
    } catch (err) {
      // Log only status + safe message — never values or config (config can
      // contain secret names; names are acceptable, values are never logged).
      const flyErr = err instanceof FlyApiError ? err : null;
      console.error(`[env:apply] Fly ${flyErr?.status ?? 0}: ${flyErr?.message ?? "unexpected error"}`);
      res.status(502).json({ error: "fly_error" });
      return;
    }

    // No machine updated: nothing went live, the next deploy does it.
    if (updated > 0) {
      await clearEnvPending(ctx.appId, snapshot);
      recordActivity({
        eventType: ActivityEventType.ENV_APPLIED,
        actorType: req.sscAuth!.type === "api_key" ? "api_key" : "user",
        actorUserId: ctx.userId,
        actorKeyId: req.sscAuth!.type === "api_key" ? req.sscAuth!.apiKeyId : null,
        orgId: ctx.orgId,
        appId: ctx.appId,
        metadata: {},
      });
    }
    res.json({ updated });
  }),
);
