/**
 * GET  /v1/admin/activity          — list events (keyset pagination + filters)
 * GET  /v1/admin/activity/summary  — counts by event_type (24h + 7d)
 * GET  /v1/admin/activity/:id      — single event
 * GET  /v1/admin/activity/export   — CSV download
 * POST /v1/admin/activity/erase    — GDPR erasure
 *
 * C7: Returns 404 to non-admins (not 403) so endpoint existence is not revealed.
 * Routes are mounted BEFORE the existing adminRouter (which returns 403).
 */

import { Router, Request, Response } from "express";
import { requireAuth } from "../middleware/requireAuth";
import { pool } from "../db";
import { asyncHandler } from "../lib/asyncHandler";
import { isAdminId } from "./admin";
import { deleteBetaData } from "../lib/betaAccess";
import {
  ActivityEventType,
  recordActivity,
  recordActivityInTx,
  shouldThrottleActivitySearched,
} from "../lib/activityLog";

export const activityAdminRouter = Router();
activityAdminRouter.use(requireAuth);

/** Split a comma-separated event_type param into individual type strings. */
function parseEventTypes(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Separate router for GET /v1/admin/stats (same 404-for-non-admins guard). */
export const adminStatsRouter = Router();
adminStatsRouter.use(requireAuth);

// ── 404-for-non-admins (C7) ───────────────────────────────────────────────────

function adminOnly(req: Request, res: Response, next: () => void): void {
  const auth = req.sscAuth;
  if (
    !auth ||
    auth.type !== "clerk" ||
    !auth.clerkUserId ||
    !isAdminId(auth.clerkUserId)
  ) {
    res.status(404).json({ error: "not_found" });
    return;
  }
  next();
}

activityAdminRouter.use(adminOnly);
adminStatsRouter.use(adminOnly);

// ── Helpers ───────────────────────────────────────────────────────────────────

function isUuid(s: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}

function escapeLike(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

/** CSV formula injection escaping (C7): prefix cells that could be formulas. */
function csvEscapeCell(val: string): string {
  if (/^[=+\-@]/.test(val) || val.includes("\t") || val.includes("\r")) {
    return `'${val}`;
  }
  return val;
}

function csvRow(cells: (string | null | undefined)[]): string {
  return cells
    .map((c) => {
      const s = c ?? "";
      const escaped = csvEscapeCell(s);
      // Wrap in double-quotes if contains comma, newline, or double-quote
      if (escaped.includes(",") || escaped.includes("\n") || escaped.includes('"')) {
        return `"${escaped.replace(/"/g, '""')}"`;
      }
      return escaped;
    })
    .join(",");
}

// ── GET /stats — on adminStatsRouter (mounted at /v1/admin/stats) ─────────────

adminStatsRouter.get(
  "/",
  asyncHandler(async (_req: Request, res: Response) => {
    // Parallel batch 1: people, workspaces, apps, deploys, activity
    const [peopleRes, appsRes, deploysRes, activityRes] = await Promise.all([
      pool.query<{ people: number; joined_week: number }>(`
        SELECT
          COUNT(*)::int AS people,
          COUNT(*) FILTER (WHERE created_at > now() - INTERVAL '7 days')::int AS joined_week
        FROM users
      `),
      pool.query<{ total: number; live: number; suspended: number }>(`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE suspended_at IS NULL)::int AS live,
          COUNT(*) FILTER (WHERE suspended_at IS NOT NULL)::int AS suspended
        FROM apps WHERE deleted_at IS NULL
      `),
      pool.query<{ total: number; failed: number }>(`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
        FROM deployments WHERE started_at > date_trunc('day', now() AT TIME ZONE 'UTC')
      `),
      pool.query<{ visits: number; refused: number }>(`
        SELECT
          COUNT(*) FILTER (WHERE event_type = 'app.visit')::int AS visits,
          COUNT(*) FILTER (WHERE event_type = 'access.refused')::int AS refused
        FROM activity_events WHERE occurred_at > date_trunc('day', now() AT TIME ZONE 'UTC')
      `),
    ]);

    // Parallel batch 2: workspaces, watchdog, discord, deploy series, open alerts
    const [workspacesRes, watchdogRes, deploySeriesRes, alertsRes] = await Promise.all([
      pool.query<{ total: number; with_teammates: number }>(`
        SELECT
          COUNT(DISTINCT org_id)::int AS total,
          COUNT(DISTINCT org_id) FILTER (WHERE cnt > 1)::int AS with_teammates
        FROM (SELECT org_id, COUNT(*) AS cnt FROM org_members GROUP BY org_id) sub
      `),
      pool.query<{ apps_checked: number; last_checked_at: Date | null }>(`
        SELECT COUNT(*)::int AS apps_checked, MAX(last_probe_at) AS last_checked_at
        FROM watchdog_probe_state
      `),
      pool.query<{ date: string; succeeded: number; failed: number }>(`
        WITH days AS (
          SELECT generate_series(
            date_trunc('day', now() AT TIME ZONE 'UTC') - INTERVAL '13 days',
            date_trunc('day', now() AT TIME ZONE 'UTC'),
            INTERVAL '1 day'
          ) AS day
        )
        SELECT
          to_char(d.day, 'YYYY-MM-DD') AS date,
          COALESCE(COUNT(dep.id) FILTER (WHERE dep.status = 'success'), 0)::int AS succeeded,
          COALESCE(COUNT(dep.id) FILTER (WHERE dep.status = 'failed'),  0)::int AS failed
        FROM days d
        LEFT JOIN deployments dep
          ON date_trunc('day', dep.started_at AT TIME ZONE 'UTC') = d.day
        GROUP BY d.day
        ORDER BY d.day ASC
      `),
      pool.query<{
        id: string;
        kind: string;
        app_id: string | null;
        created_at: Date;
        detail: Record<string, unknown>;
        app_name: string | null;
        owner_email: string | null;
      }>(`
        SELECT wa.id, wa.kind, wa.app_id, wa.created_at, wa.detail,
               a.name AS app_name,
               u.email AS owner_email
        FROM watchdog_alerts wa
        LEFT JOIN apps a ON a.id = wa.app_id
        LEFT JOIN users u ON u.id = a.owner_id
        ORDER BY wa.created_at DESC
        LIMIT 50
      `),
    ]);

    const watchdogRow = watchdogRes.rows[0];
    const watchdog =
      watchdogRow && watchdogRow.apps_checked > 0
        ? {
            apps_checked: watchdogRow.apps_checked,
            last_checked_at: watchdogRow.last_checked_at
              ? watchdogRow.last_checked_at.toISOString()
              : new Date().toISOString(),
          }
        : null;

    const discord_configured =
      typeof process.env.ALERT_DISCORD_WEBHOOK_URL === "string" &&
      process.env.ALERT_DISCORD_WEBHOOK_URL.length > 0;

    const email_sending_configured =
      typeof process.env.RESEND_API_KEY === "string" &&
      process.env.RESEND_API_KEY.length > 0;

    res.json({
      people: peopleRes.rows[0]?.people ?? 0,
      people_joined_this_week: peopleRes.rows[0]?.joined_week ?? 0,
      workspaces: workspacesRes.rows[0]?.total ?? 0,
      workspaces_with_teammates: workspacesRes.rows[0]?.with_teammates ?? 0,
      apps: {
        total: appsRes.rows[0]?.total ?? 0,
        live: appsRes.rows[0]?.live ?? 0,
        suspended: appsRes.rows[0]?.suspended ?? 0,
      },
      deploys_today: {
        total: deploysRes.rows[0]?.total ?? 0,
        failed: deploysRes.rows[0]?.failed ?? 0,
      },
      visits_today: activityRes.rows[0]?.visits ?? 0,
      refused_today: activityRes.rows[0]?.refused ?? 0,
      watchdog,
      discord_configured,
      email_sending_configured,
      deploy_series: deploySeriesRes.rows,
      open_alerts: alertsRes.rows.map((r) => ({
        id: r.id,
        kind: r.kind,
        app_id: r.app_id,
        app_name: r.app_name,
        owner_email: r.owner_email,
        created_at: r.created_at.toISOString(),
        detail: r.detail,
      })),
    });
  }),
);

// ── GET /summary — MUST be registered before /:id ────────────────────────────

activityAdminRouter.get(
  "/summary",
  asyncHandler(async (_req: Request, res: Response) => {
    const { rows } = await pool.query<{
      event_type: string;
      count_24h: string;
      count_7d: string;
    }>(`
      SELECT
        event_type,
        COUNT(*) FILTER (WHERE occurred_at > now() - INTERVAL '24 hours') AS count_24h,
        COUNT(*) FILTER (WHERE occurred_at > now() - INTERVAL '7 days')   AS count_7d
      FROM activity_events
      WHERE occurred_at > now() - INTERVAL '7 days'
      GROUP BY event_type
      ORDER BY event_type
    `);
    res.json(rows.map((r) => ({
      event_type: r.event_type,
      count_24h: parseInt(r.count_24h, 10),
      count_7d: parseInt(r.count_7d, 10),
    })));
  }),
);

// ── GET /export — MUST be registered before /:id ─────────────────────────────

activityAdminRouter.get(
  "/export",
  asyncHandler(async (req: Request, res: Response) => {
    // Build query with same filters as GET /
    const { q, event_type, org_id, app_id, actor_user_id, from, to } = req.query as Record<string, string | undefined>;

    const conditions: string[] = [];
    const params: unknown[] = [];
    let pi = 1;

    if (event_type) {
      const types = parseEventTypes(event_type);
      if (types.length > 0) {
        conditions.push(`ae.event_type = ANY($${pi++}::text[])`);
        params.push(types);
      }
    }
    if (org_id && isUuid(org_id)) {
      conditions.push(`ae.org_id = $${pi++}`);
      params.push(org_id);
    }
    if (app_id && isUuid(app_id)) {
      conditions.push(`ae.app_id = $${pi++}`);
      params.push(app_id);
    }
    if (actor_user_id && isUuid(actor_user_id)) {
      conditions.push(`ae.actor_user_id = $${pi++}`);
      params.push(actor_user_id);
    }
    if (from) {
      const d = new Date(from);
      if (!isNaN(d.getTime())) {
        conditions.push(`ae.occurred_at >= $${pi++}`);
        params.push(d);
      }
    }
    if (to) {
      const d = new Date(to);
      if (!isNaN(d.getTime())) {
        conditions.push(`ae.occurred_at <= $${pi++}`);
        params.push(d);
      }
    }
    if (q?.trim()) {
      const qTrim = q.trim();
      const likePattern = `%${escapeLike(qTrim)}%`;
      conditions.push(`(
        ae.event_type    ILIKE $${pi}   ESCAPE '\\'
        OR ae.actor_email ILIKE $${pi}   ESCAPE '\\'
        OR ae.target_id   ILIKE $${pi}   ESCAPE '\\'
        OR ae.metadata::text ILIKE $${pi} ESCAPE '\\'
        OR EXISTS (SELECT 1 FROM apps a2 WHERE a2.id = ae.app_id AND a2.name ILIKE $${pi} ESCAPE '\\')
        OR EXISTS (SELECT 1 FROM orgs o2 WHERE o2.id = ae.org_id AND o2.name ILIKE $${pi} ESCAPE '\\')
      )`);
      params.push(likePattern);
      pi++;
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const { rows } = await pool.query<{
      id: string;
      occurred_at: Date;
      event_type: string;
      actor_type: string;
      actor_email: string | null;
      target_id: string | null;
      app_id: string | null;
      org_id: string | null;
      metadata: Record<string, unknown>;
    }>(`
      SELECT ae.id, ae.occurred_at, ae.event_type, ae.actor_type,
             ae.actor_email, ae.target_id, ae.app_id, ae.org_id, ae.metadata
      FROM activity_events ae
      ${where}
      ORDER BY ae.occurred_at DESC, ae.id DESC
    `, params);

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="activity.csv"');

    // Header row
    res.write("id,occurred_at,event_type,actor_type,actor_email,target_id,app_id,org_id,metadata\n");

    for (const row of rows) {
      res.write(
        csvRow([
          row.id,
          row.occurred_at.toISOString(),
          row.event_type,
          row.actor_type,
          row.actor_email ?? "",
          row.target_id ?? "",
          row.app_id ?? "",
          row.org_id ?? "",
          JSON.stringify(row.metadata),
        ]) + "\n",
      );
    }

    res.end();

    // Best-effort audit log
    recordActivity({
      eventType: ActivityEventType.ADMIN_ACTIVITY_EXPORTED,
      actorType: "user",
      actorUserId: null, // resolved below; we can't await here after res.end()
      metadata: { count: rows.length },
    });
  }),
);

// ── POST /erase — MUST be registered before /:id ─────────────────────────────

activityAdminRouter.post(
  "/erase",
  asyncHandler(async (req: Request, res: Response) => {
    const { email } = req.body as { email?: string };
    if (!email || typeof email !== "string") {
      res.status(400).json({ error: "validation_error", message: "email is required" });
      return;
    }
    const trimmedEmail = email.trim();
    // Length cap → ASCII-only → shape (order: cap before regex; ASCII blocks homoglyph spoofing).
    if (trimmedEmail.length > 254 ||
        !/^[\x21-\x7E]+$/.test(trimmedEmail) ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      res.status(400).json({ error: "validation_error", message: "Use a plain email address (letters, numbers and standard symbols only)." });
      return;
    }

    // A live account would keep its own data, and get new rows after the erase.
    const { rowCount: accounts } = await pool.query("SELECT 1 FROM users WHERE lower(email) = lower($1)", [trimmedEmail]);
    if (accounts) {
      res.status(409).json({ error: "account_exists", message: "This person still has a Utir account. The account must be deleted first." });
      return;
    }

    // Resolve internal user ID for the admin actor
    const clerkUserId = req.sscAuth!.clerkUserId!;
    const { rows: userRows } = await pool.query<{ id: string }>(
      "SELECT id FROM users WHERE clerk_user_id = $1",
      [clerkUserId],
    );
    const actorUserId: string | null = userRows[0]?.id ?? null;

    // Rate limit: max 5 admin.person_erased events by this user in the last hour
    if (actorUserId) {
      const { rows: rateRows } = await pool.query<{ cnt: string }>(
        `SELECT COUNT(*) AS cnt FROM activity_events
         WHERE event_type = 'admin.person_erased'
           AND actor_user_id = $1
           AND occurred_at > now() - INTERVAL '1 hour'`,
        [actorUserId],
      );
      const cnt = parseInt(rateRows[0]?.cnt ?? "0", 10);
      if (cnt >= 5) {
        res.status(429).json({ error: "rate_limited", message: "Max 5 erasures per hour." });
        return;
      }
    }

    // C4: Escape LIKE wildcards in email for metadata text search
    const escapedEmailPattern = `%${escapeLike(trimmedEmail)}%`;

    const client = await pool.connect();
    let deletedCount = 0;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ssc.allow_erase = 'on'");

      // C4 UPDATE ORDER: UPDATE before DELETE so nothing is skipped

      // 1. Redact PII columns for matching rows
      await client.query(
        `UPDATE activity_events
         SET ip = NULL, user_agent = NULL
         WHERE lower(actor_email) = lower($1) OR lower(target_id) = lower($1)`,
        [trimmedEmail],
      );

      // 2. Redact email from metadata JSONB
      await client.query(
        `UPDATE activity_events
         SET metadata = redact_email_from_jsonb(metadata, $1)
         WHERE metadata::text ILIKE $2 ESCAPE '\\'`,
        [trimmedEmail, escapedEmailPattern],
      );

      // 3. Redact target_id when it equals the email (C4)
      await client.query(
        `UPDATE activity_events
         SET target_id = '[redacted]'
         WHERE lower(target_id) = lower($1)`,
        [trimmedEmail],
      );

      // 4. Delete rows where actor_email matches
      const { rowCount } = await client.query(
        `DELETE FROM activity_events WHERE lower(actor_email) = lower($1)`,
        [trimmedEmail],
      );
      deletedCount = rowCount ?? 0;

      // 4b. Delete email_outbox rows for this recipient or actor
      await client.query(
        `DELETE FROM email_outbox WHERE lower(to_email) = lower($1)`,
        [trimmedEmail],
      );

      // 4c. Delete their beta request
      await deleteBetaData(client, [trimmedEmail.toLowerCase()]);

      // 4d. Delete their sign-in codes, app access by email and workspace invitations
      for (const table of ["email_otps", "pending_access", "workspace_invitations"]) {
        await client.query(`DELETE FROM ${table} WHERE lower(email) = lower($1)`, [trimmedEmail]);
      }

      // 4e. Invitations they sent belong to other people: keep them, without the sender
      await client.query(
        `UPDATE workspace_invitations SET invited_by_name = '', invited_by_email = ''
         WHERE lower(invited_by_email) = lower($1)`,
        [trimmedEmail],
      );

      // 5. Insert the erasure audit event (inside same transaction). It says who and when,
      // never whom: nothing derived from the email, a hash can be reversed or guessed.
      await recordActivityInTx(client, {
        eventType: ActivityEventType.ADMIN_PERSON_ERASED,
        actorType: "user",
        actorUserId,
        metadata: {},
      });

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    res.json({ erased: deletedCount });
  }),
);

// ── GET / — list events with keyset pagination ────────────────────────────────

activityAdminRouter.get(
  "/",
  asyncHandler(async (req: Request, res: Response) => {
    const {
      limit: limitStr,
      cursor: cursorStr,
      q,
      event_type,
      org_id,
      app_id,
      actor_user_id,
      from,
      to,
    } = req.query as Record<string, string | undefined>;

    const limit = Math.min(
      parseInt(limitStr ?? "50", 10) || 50,
      200,
    );

    const conditions: string[] = [];
    const params: unknown[] = [];
    let pi = 1;

    // Cursor-based keyset pagination
    if (cursorStr) {
      try {
        const cursor = JSON.parse(
          Buffer.from(cursorStr, "base64").toString("utf8"),
        ) as { occurred_at: string; id: string };
        if (cursor.occurred_at && cursor.id) {
          conditions.push(
            `(ae.occurred_at, ae.id) < ($${pi++}::timestamptz, $${pi++}::uuid)`,
          );
          params.push(cursor.occurred_at, cursor.id);
        }
      } catch {
        // ignore malformed cursor
      }
    }

    if (event_type) {
      const types = parseEventTypes(event_type);
      if (types.length > 0) {
        conditions.push(`ae.event_type = ANY($${pi++}::text[])`);
        params.push(types);
      }
    }
    if (org_id && isUuid(org_id)) {
      conditions.push(`ae.org_id = $${pi++}`);
      params.push(org_id);
    }
    if (app_id && isUuid(app_id)) {
      conditions.push(`ae.app_id = $${pi++}`);
      params.push(app_id);
    }
    if (actor_user_id && isUuid(actor_user_id)) {
      conditions.push(`ae.actor_user_id = $${pi++}`);
      params.push(actor_user_id);
    }
    if (from) {
      const d = new Date(from);
      if (!isNaN(d.getTime())) {
        conditions.push(`ae.occurred_at >= $${pi++}`);
        params.push(d);
      }
    }
    if (to) {
      const d = new Date(to);
      if (!isNaN(d.getTime())) {
        conditions.push(`ae.occurred_at <= $${pi++}`);
        params.push(d);
      }
    }
    if (q?.trim()) {
      const qTrim = q.trim();
      const likePattern = `%${escapeLike(qTrim)}%`;
      conditions.push(`(
        ae.event_type    ILIKE $${pi}   ESCAPE '\\'
        OR ae.actor_email ILIKE $${pi}   ESCAPE '\\'
        OR ae.target_id   ILIKE $${pi}   ESCAPE '\\'
        OR ae.metadata::text ILIKE $${pi} ESCAPE '\\'
        OR EXISTS (SELECT 1 FROM apps a2 WHERE a2.id = ae.app_id AND a2.name ILIKE $${pi} ESCAPE '\\')
        OR EXISTS (SELECT 1 FROM orgs o2 WHERE o2.id = ae.org_id AND o2.name ILIKE $${pi} ESCAPE '\\')
      )`);
      params.push(likePattern);
      pi++;
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    // Fetch limit+1 to detect if there's a next page
    params.push(limit + 1);
    const { rows } = await pool.query(
      `SELECT ae.*,
              CASE
                WHEN a.id IS NULL THEN NULL
                WHEN a.deleted_at IS NOT NULL THEN a.name || ' (deleted)'
                ELSE a.name
              END AS app_name
       FROM activity_events ae
       LEFT JOIN apps a ON a.id = ae.app_id
       ${where}
       ORDER BY ae.occurred_at DESC, ae.id DESC
       LIMIT $${pi}`,
      params,
    );

    const hasMore = rows.length > limit;
    const events = hasMore ? rows.slice(0, limit) : rows;

    let next_cursor: string | null = null;
    if (hasMore) {
      const last = events[events.length - 1] as { occurred_at: Date; id: string };
      next_cursor = Buffer.from(
        JSON.stringify({ occurred_at: last.occurred_at, id: last.id }),
      ).toString("base64");
    }

    // Best-effort audit of search (throttled: once per unique filter per 10 min)
    const adminId = req.sscAuth!.clerkUserId!;
    const fromStr = from ?? "";
    const toStr = to ?? "";
    const filterKey = JSON.stringify({ q: q ?? "", event_type: event_type ?? "", from: fromStr, to: toStr });
    if (!shouldThrottleActivitySearched(adminId, filterKey)) {
      recordActivity({
        eventType: ActivityEventType.ADMIN_ACTIVITY_SEARCHED,
        actorType: "user",
        actorUserId: null,
        metadata: {
          q: (q ?? "").slice(0, 100),
          event_type: event_type ?? "",
        },
      });
    }

    res.json({ events, next_cursor });
  }),
);

// ── GET /:id — single event ───────────────────────────────────────────────────

activityAdminRouter.get(
  "/:id",
  asyncHandler(async (req: Request, res: Response) => {
    const { id } = req.params;
    if (!isUuid(id)) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    const { rows } = await pool.query(
      `SELECT ae.*,
              CASE
                WHEN a.id IS NULL THEN NULL
                WHEN a.deleted_at IS NOT NULL THEN a.name || ' (deleted)'
                ELSE a.name
              END AS app_name
       FROM activity_events ae
       LEFT JOIN apps a ON a.id = ae.app_id
       WHERE ae.id = $1`,
      [id],
    );
    if (!rows[0]) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.json(rows[0]);
  }),
);
