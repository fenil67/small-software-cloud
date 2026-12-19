/**
 * /v1/proxy — API side of the auth-proxy contract.
 *
 * POST  /codes    — Clerk session; issues a short-lived one-time code.
 * POST  /exchange — Proxy-token auth; redeems a code for user identity.
 * GET   /access   — Proxy-token auth; checks whether a user may access an app.
 */

import { Router, Request, Response } from "express";
import crypto from "crypto";
import { pool } from "../db";
import { requireAuth } from "../middleware/requireAuth";
import { asyncHandler } from "../lib/asyncHandler";
import { resolveProxyToken } from "../lib/proxyCredentials";
import { ensureUser } from "../lib/clerkSync";
import { ActivityEventType, recordActivity, recordActivityInTx, shouldThrottleAccessRefused } from "../lib/activityLog";
import { buildOtpEmail } from "../lib/email/otpEmail";
import { getEmailSender } from "../lib/email/sender";
import { safeErr } from "../lib/safeErr";

export const proxyRouter = Router();

// ── Helpers ───────────────────────────────────────────────────────────────────

function isUuid(s: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
}

/** base64url chars only, length 16–64. */
function isValidState(s: string): boolean {
  return /^[A-Za-z0-9_-]{16,64}$/.test(s);
}

/**
 * Same return-path validation as the proxy package:
 * exactly one leading "/", no backslashes, no control chars, max 2 048 chars.
 * Falls back to "/" for anything invalid.
 */
function safeReturnPath(raw: string | null | undefined): string {
  if (!raw || raw.length > 2048) return "/";
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { return "/"; }
  if (!decoded.startsWith("/")) return "/";
  if (decoded.startsWith("//") || decoded.startsWith("/\\")) return "/";
  if (decoded.includes("\\")) return "/";
  for (let i = 0; i < decoded.length; i++) {
    if (decoded.charCodeAt(i) < 32) return "/";
  }
  return raw; // return original URL-encoded form for use in Location/query params
}

/**
 * Hash an OTP code with HMAC-SHA256 keyed by EMAIL_OTP_SECRET.
 * Returns null and responds 503 if the secret is not configured.
 */
function hashOtpCode(code: string, res: Response): string | null {
  const secret = process.env.EMAIL_OTP_SECRET;
  if (!secret) {
    res.status(503).json({ error: "service_unavailable", message: "Email OTP is not configured" });
    return null;
  }
  return crypto.createHmac("sha256", secret).update(code).digest("hex");
}

/** Extract proxy-token app_id from Authorization header, or return null. */
async function resolveProxyAuth(req: Request): Promise<string | null> {
  const h = req.headers.authorization;
  if (!h?.startsWith("Bearer ")) return null;
  const token = h.slice("Bearer ".length).trim();
  return resolveProxyToken(token);
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function isValidEmail(s: string): boolean {
  // Length cap first (ReDoS guard), then ASCII-only, then shape.
  if (s.length > 254) return false;
  if (!/^[\x21-\x7E]+$/.test(s)) return false; // reject non-ASCII (Cyrillic, fullwidth, etc.)
  return /^[^\s@]{1,64}@[^\s@]{1,255}$/.test(s);
}

// ── Per-IP in-memory rate limit for OTP requests ──────────────────────────────
// 10 requests per 5 minutes per IP (resets on window expiry)

interface IpRlEntry { count: number; windowStart: number }
const _ipOtpMap = new Map<string, IpRlEntry>();
const _IP_OTP_MAX = 10;
const _IP_OTP_WINDOW_MS = 5 * 60 * 1000;

function checkIpOtpLimit(ip: string): boolean {
  const now = Date.now();
  const entry = _ipOtpMap.get(ip);
  if (!entry || now - entry.windowStart > _IP_OTP_WINDOW_MS) {
    _ipOtpMap.set(ip, { count: 1, windowStart: now });
    return false; // not limited
  }
  entry.count++;
  return entry.count > _IP_OTP_MAX;
}

/** Reset for tests only. */
export function _resetIpOtpMapForTest(): void {
  _ipOtpMap.clear();
}

// Per-email+app in-memory rate limit for OTP requests (privacy guard).
// Tracks all attempt emails, listed or not, so 429 behavior is identical
// for both listed and unlisted emails. Window: 1 hour, max 5.

interface EmailAppRlEntry { count: number; windowStart: number }
const _emailAppOtpMap = new Map<string, EmailAppRlEntry>();
const _EMAIL_APP_OTP_MAX = 5;
const _EMAIL_APP_OTP_WINDOW_MS = 60 * 60 * 1000;

function checkEmailAppOtpLimit(appId: string, email: string): boolean {
  const key = `${appId}:${email}`;
  const now = Date.now();
  const entry = _emailAppOtpMap.get(key);
  if (!entry || now - entry.windowStart > _EMAIL_APP_OTP_WINDOW_MS) {
    _emailAppOtpMap.set(key, { count: 1, windowStart: now });
    return false;
  }
  entry.count++;
  return entry.count > _EMAIL_APP_OTP_MAX;
}

export function _resetEmailAppOtpMapForTest(): void {
  _emailAppOtpMap.clear();
}

// ── POST /codes ───────────────────────────────────────────────────────────────

proxyRouter.post(
  "/codes",
  requireAuth,
  asyncHandler(async (req: Request, res: Response) => {
    // Must be a Clerk session — API keys are not accepted here
    if (req.sscAuth?.type !== "clerk") {
      res.status(403).json({ error: "clerk_session_required" });
      return;
    }

    const body = req.body as { app_id?: string; state?: string; return?: string };

    // Validate app_id
    if (!body.app_id || !isUuid(body.app_id)) {
      res.status(400).json({ error: "validation_error", message: "app_id must be a UUID" });
      return;
    }

    // Validate state
    if (!body.state || !isValidState(body.state)) {
      res
        .status(400)
        .json({ error: "validation_error", message: "state must be base64url, 16 to 64 chars" });
      return;
    }

    // Fetch the app (must exist, not be deleted, and belong to a live org)
    const { rows: appRows } = await pool.query<{
      id: string;
      subdomain: string | null;
      suspended_at: Date | null;
    }>(
      `SELECT a.id, a.subdomain, a.suspended_at
       FROM apps a
       JOIN orgs o ON o.id = a.org_id AND o.deleted_at IS NULL
       WHERE a.id = $1 AND a.deleted_at IS NULL`,
      [body.app_id],
    );
    if (!appRows[0]) {
      res.status(404).json({ error: "app_not_found" });
      return;
    }

    // Suspension check — before access check so a suspended app never issues codes
    if (appRows[0].suspended_at !== null) {
      res.status(403).json({ error: "app_suspended" });
      return;
    }

    // The app's subdomain must be an https URL
    let subdomainUrl: URL;
    try {
      subdomainUrl = new URL(appRows[0].subdomain ?? "");
      if (subdomainUrl.protocol !== "https:") throw new Error("not_https");
    } catch {
      res
        .status(409)
        .json({ error: "app_not_configured", message: "App subdomain is not an https URL" });
      return;
    }

    // Always call ensureUser to refresh the stored email to the verified primary
    // address from Clerk (or "" if unverified / no primary).  This prevents the
    // duplicate-row bug where a stale users row sharing the same email would
    // block the real account from converting a pending grant.
    const clerkUserId = req.sscAuth.clerkUserId!;
    const internalUserId = await ensureUser(clerkUserId);
    const { rows: emailRows } = await pool.query<{ email: string }>(
      "SELECT email FROM users WHERE id = $1",
      [internalUserId],
    );
    const internalUserEmail = emailRows[0]?.email ?? "";

    // Check app_access; if absent, attempt pending-grant conversion
    const { rows: accessRows } = await pool.query(
      "SELECT 1 FROM app_access WHERE app_id = $1 AND user_id = $2",
      [body.app_id, internalUserId],
    );
    if (!accessRows[0]) {
      const storedEmail = internalUserEmail.toLowerCase().trim();
      if (storedEmail) {
        const { rows: pendingRows } = await pool.query<{ granted_by: string | null }>(
          "SELECT granted_by FROM pending_access WHERE app_id = $1 AND email = $2",
          [body.app_id, storedEmail],
        );
        if (pendingRows[0]) {
          // Convert: grant direct access and remove the pending row
          await pool.query(
            `INSERT INTO app_access (app_id, user_id, granted_by)
             VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
            [body.app_id, internalUserId, pendingRows[0].granted_by],
          );
          await pool.query(
            "DELETE FROM pending_access WHERE app_id = $1 AND email = $2",
            [body.app_id, storedEmail],
          );
          // Record pending_claimed event (C5: server-to-server, ip=NULL)
          recordActivity({
            eventType: ActivityEventType.ACCESS_PENDING_CLAIMED,
            actorType: "user",
            actorUserId: internalUserId,
            actorEmail: internalUserEmail || null,
            appId: body.app_id,
            ip: null,
            metadata: {},
          });
          // Fall through — user now has access
        } else {
          // C2 flood throttle + C5 ip=NULL
          if (!shouldThrottleAccessRefused(body.app_id, internalUserId, "no_access")) {
            recordActivity({
              eventType: ActivityEventType.ACCESS_REFUSED,
              actorType: "user",
              actorUserId: internalUserId,
              actorEmail: internalUserEmail || null,
              appId: body.app_id,
              ip: null,
              metadata: { reason: "no_access" },
            });
          }
          res.status(403).json({ error: "no_access" });
          return;
        }
      } else {
        // C2 flood throttle + C5 ip=NULL
        if (!shouldThrottleAccessRefused(body.app_id, internalUserId, "no_access")) {
          recordActivity({
            eventType: ActivityEventType.ACCESS_REFUSED,
            actorType: "user",
            actorUserId: internalUserId,
            actorEmail: internalUserEmail || null,
            appId: body.app_id,
            ip: null,
            metadata: { reason: "no_access" },
          });
        }
        res.status(403).json({ error: "no_access" });
        return;
      }
    }

    // Sanitize return path
    const returnPath = safeReturnPath(body.return ?? null);

    // Generate a one-time code (32 random bytes base64url); store only the hash
    const code = crypto.randomBytes(32).toString("base64url");
    const codeHash = crypto.createHash("sha256").update(code).digest("hex");

    await pool.query(
      `INSERT INTO proxy_codes (code_hash, app_id, user_id, state, return_path, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + INTERVAL '60 seconds')`,
      [codeHash, body.app_id, internalUserId, body.state, returnPath],
    );

    // Build redirect_url from the stored subdomain — never from request input
    const callbackUrl = new URL("/__ssc/callback", subdomainUrl);
    callbackUrl.searchParams.set("code", code);
    callbackUrl.searchParams.set("state", body.state);
    callbackUrl.searchParams.set("return", returnPath);

    res.status(201).json({ redirect_url: callbackUrl.toString() });
  }),
);

// ── POST /exchange ────────────────────────────────────────────────────────────

proxyRouter.post(
  "/exchange",
  asyncHandler(async (req: Request, res: Response) => {
    // Auth: proxy token only — Clerk sessions and API keys are not accepted
    const appId = await resolveProxyAuth(req);
    if (!appId) {
      res.status(401).json({ error: "invalid_proxy_token" });
      return;
    }

    const body = req.body as { code?: string; state?: string };
    if (!body.code || !body.state) {
      res.status(401).json({ error: "invalid_code" });
      return;
    }

    const codeHash = crypto.createHash("sha256").update(body.code).digest("hex");

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Lock the row for the duration of this transaction
      const { rows } = await client.query<{
        id: string;
        app_id: string;
        user_id: string;
        state: string;
        return_path: string | null;
        used_at: Date | null;
        expires_at: Date;
      }>(
        `SELECT id, app_id, user_id, state, return_path, used_at, expires_at
         FROM proxy_codes
         WHERE code_hash = $1
         FOR UPDATE`,
        [codeHash],
      );

      const rollbackAndDeny = async () => {
        await client.query("ROLLBACK");
        res.status(401).json({ error: "invalid_code" });
      };

      const row = rows[0];
      if (!row) { await rollbackAndDeny(); return; }
      if (row.app_id !== appId) { await rollbackAndDeny(); return; }
      if (row.used_at !== null) { await rollbackAndDeny(); return; }
      if (new Date() > new Date(row.expires_at)) { await rollbackAndDeny(); return; }

      // Constant-time state comparison
      const a = Buffer.from(body.state);
      const b = Buffer.from(row.state);
      const len = Math.max(a.length, b.length);
      const aPad = Buffer.concat([a, Buffer.alloc(len - a.length)]);
      const bPad = Buffer.concat([b, Buffer.alloc(len - b.length)]);
      const stateMatch = a.length === b.length && crypto.timingSafeEqual(aPad, bPad);
      if (!stateMatch) { await rollbackAndDeny(); return; }

      // App must still exist, not be deleted, belong to a live org, and not be suspended
      const { rows: appRows } = await client.query<{
        id: string;
        suspended_at: Date | null;
      }>(
        `SELECT a.id, a.suspended_at
         FROM apps a
         JOIN orgs o ON o.id = a.org_id AND o.deleted_at IS NULL
         WHERE a.id = $1 AND a.deleted_at IS NULL`,
        [appId],
      );
      if (!appRows[0]) { await rollbackAndDeny(); return; }
      if (appRows[0].suspended_at !== null) { await rollbackAndDeny(); return; }

      // User must still have access
      const { rows: accessRows } = await client.query(
        "SELECT 1 FROM app_access WHERE app_id = $1 AND user_id = $2",
        [appId, row.user_id],
      );
      if (!accessRows[0]) { await rollbackAndDeny(); return; }

      // Mark code as used
      await client.query(
        "UPDATE proxy_codes SET used_at = now() WHERE id = $1",
        [row.id],
      );

      // Fetch user identity
      const { rows: userRows } = await client.query<{ id: string; email: string }>(
        "SELECT id, email FROM users WHERE id = $1",
        [row.user_id],
      );

      // app.visit: recorded once per successful code exchange (R4, C5: ip=NULL)
      // path = return_path stripped of any query string
      const visitPath = (() => {
        try {
          const p = row.return_path ?? "/";
          // return_path may be URL-encoded; strip query string from path part only
          const decoded = decodeURIComponent(p);
          const qIdx = decoded.indexOf("?");
          return qIdx >= 0 ? decoded.slice(0, qIdx) : decoded;
        } catch {
          return "/";
        }
      })();
      await recordActivityInTx(client, {
        eventType: ActivityEventType.APP_VISIT,
        actorType: "user",
        actorUserId: row.user_id,
        actorEmail: userRows[0]?.email ?? null,
        appId,
        ip: null,
        metadata: { path: visitPath },
      });

      await client.query("COMMIT");

      res.status(200).json({
        user_id: userRows[0].id,
        email: userRows[0].email,
      });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }),
);

// ── GET /access ───────────────────────────────────────────────────────────────

proxyRouter.get(
  "/access",
  asyncHandler(async (req: Request, res: Response) => {
    // Auth: proxy token only
    const appId = await resolveProxyAuth(req);
    if (!appId) {
      res.status(401).json({ error: "invalid_proxy_token" });
      return;
    }

    const userId = req.query.user_id as string | undefined;

    // Non-UUID user_id → false (never a DB error)
    if (!userId || !isUuid(userId)) {
      res.status(200).json({ allowed: false });
      return;
    }

    const { rows } = await pool.query<{ allowed: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM app_access aa
         JOIN apps a ON a.id = aa.app_id
         JOIN orgs o ON o.id = a.org_id AND o.deleted_at IS NULL
         WHERE aa.app_id = $1
           AND aa.user_id = $2
           AND a.deleted_at IS NULL
           AND a.suspended_at IS NULL
       ) AS allowed`,
      [appId, userId],
    );

    res.status(200).json({ allowed: rows[0].allowed });
  }),
);

// ── POST /email-codes/request ─────────────────────────────────────────────────
// Proxy-token auth. Validates email is on pending_access, generates OTP, sends email.

proxyRouter.post(
  "/email-codes/request",
  asyncHandler(async (req: Request, res: Response) => {
    const appId = await resolveProxyAuth(req);
    if (!appId) {
      res.status(401).json({ error: "invalid_proxy_token" });
      return;
    }

    const body = req.body as { email?: string; client_ip?: string };
    const rawEmail = typeof body.email === "string" ? body.email.toLowerCase().trim() : "";
    if (!rawEmail || !isValidEmail(rawEmail)) {
      res.status(400).json({ error: "validation_error", message: "email is required and must be valid" });
      return;
    }

    // Per-IP rate limit
    const clientIp = typeof body.client_ip === "string" ? body.client_ip : "";
    if (clientIp && checkIpOtpLimit(clientIp)) {
      res.status(429).json({ error: "too_many_requests" });
      return;
    }

    // App must exist, not be deleted, org not deleted, not suspended
    const { rows: appRows } = await pool.query<{ suspended_at: Date | null }>(
      `SELECT a.suspended_at
       FROM apps a
       JOIN orgs o ON o.id = a.org_id AND o.deleted_at IS NULL
       WHERE a.id = $1 AND a.deleted_at IS NULL`,
      [appId],
    );
    if (!appRows[0]) {
      res.status(404).json({ error: "app_not_found" });
      return;
    }
    if (appRows[0].suspended_at !== null) {
      res.status(403).json({ error: "app_suspended" });
      return;
    }

    // Per-email+app rate limit (privacy: applies to listed and unlisted emails alike)
    if (checkEmailAppOtpLimit(appId, rawEmail)) {
      res.status(429).json({ error: "too_many_requests" });
      return;
    }

    // Email must be on pending_access or app_access (via users.email)
    const { rows: accessRows } = await pool.query(
      `SELECT 1
       FROM pending_access
       WHERE app_id = $1 AND email = $2
       UNION ALL
       SELECT 1
       FROM app_access aa
       JOIN users u ON u.id = aa.user_id
       WHERE aa.app_id = $1 AND lower(trim(u.email)) = $2
       LIMIT 1`,
      [appId, rawEmail],
    );
    if (!accessRows[0]) {
      res.status(403).json({ error: "not_on_access_list" });
      return;
    }

    // Per-email+app rate limit: max 5 OTP requests per hour
    const { rows: rlRows } = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*) AS cnt
       FROM email_otps
       WHERE app_id = $1 AND email = $2 AND created_at > now() - INTERVAL '1 hour'`,
      [appId, rawEmail],
    );
    if (parseInt(rlRows[0].cnt, 10) >= 5) {
      res.status(429).json({ error: "too_many_requests" });
      return;
    }

    // Generate 6-digit OTP (never logged)
    const codeNum = crypto.randomInt(0, 1_000_000);
    const code = String(codeNum).padStart(6, "0");
    const codeHash = hashOtpCode(code, res);
    if (codeHash === null) return;

    // Invalidate any older unconsumed codes for this app+email before inserting new one
    await pool.query(
      `UPDATE email_otps SET consumed_at = now()
       WHERE app_id = $1 AND email = $2 AND consumed_at IS NULL`,
      [appId, rawEmail],
    );

    await pool.query(
      `INSERT INTO email_otps (app_id, email, code_hash, expires_at)
       VALUES ($1, $2, $3, now() + INTERVAL '10 minutes')`,
      [appId, rawEmail, codeHash],
    );

    // Send email (fire and forget — do not reveal send failure to caller)
    const sender = getEmailSender();
    if (sender) {
      // Fetch app name for the email subject
      const { rows: nameRows } = await pool.query<{ name: string }>(
        "SELECT name FROM apps WHERE id = $1",
        [appId],
      );
      const appName = nameRows[0]?.name ?? "this app";
      const { subject, html, text } = buildOtpEmail({ appName, code });
      sender.send({
        to: rawEmail,
        subject,
        html,
        text,
        idempotencyKey: `otp-${appId}-${rawEmail}-${Date.now()}`,
      }).catch((err: unknown) => {
        console.error(`[email-otp] send failed for app ${appId}: ${safeErr(err)}`);
      });
    } else {
      console.log(`[email-otp] email sending disabled; code not sent for app ${appId}`);
    }

    recordActivity({
      eventType: ActivityEventType.EMAIL_OTP_REQUESTED,
      actorType: "system",
      appId,
      ip: clientIp || null,
      metadata: { email: rawEmail },
    });

    res.status(200).json({ ok: true });
  }),
);

// ── POST /email-codes/verify ──────────────────────────────────────────────────
// Proxy-token auth. Verifies OTP code and returns {email, ok:true} on success.

proxyRouter.post(
  "/email-codes/verify",
  asyncHandler(async (req: Request, res: Response) => {
    const appId = await resolveProxyAuth(req);
    if (!appId) {
      res.status(401).json({ error: "invalid_proxy_token" });
      return;
    }

    const body = req.body as { email?: string; code?: string; client_ip?: string };
    const rawEmail = typeof body.email === "string" ? body.email.toLowerCase().trim() : "";
    const rawCode = typeof body.code === "string" ? body.code.trim() : "";
    const clientIp = typeof body.client_ip === "string" ? body.client_ip : "";

    if (!rawEmail || !rawCode) {
      res.status(400).json({ error: "invalid_code" });
      return;
    }

    // App must still exist and not be suspended
    const { rows: appRows } = await pool.query<{ suspended_at: Date | null }>(
      `SELECT a.suspended_at
       FROM apps a
       JOIN orgs o ON o.id = a.org_id AND o.deleted_at IS NULL
       WHERE a.id = $1 AND a.deleted_at IS NULL`,
      [appId],
    );
    if (!appRows[0] || appRows[0].suspended_at !== null) {
      res.status(403).json({ error: "app_not_accessible" });
      return;
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Find the latest unconsumed OTP for this app+email, lock for update
      const { rows } = await client.query<{
        id: string;
        code_hash: string;
        expires_at: Date;
        attempts: number;
        consumed_at: Date | null;
      }>(
        `SELECT id, code_hash, expires_at, attempts, consumed_at
         FROM email_otps
         WHERE app_id = $1 AND email = $2 AND consumed_at IS NULL
         ORDER BY created_at DESC
         LIMIT 1
         FOR UPDATE`,
        [appId, rawEmail],
      );

      const rollbackAndDeny = async (errorCode: string) => {
        await client.query("ROLLBACK");
        res.status(400).json({ error: errorCode });
      };

      const row = rows[0];
      if (!row) { await rollbackAndDeny("code_not_found"); return; }
      if (new Date() > new Date(row.expires_at)) {
        await client.query("ROLLBACK");
        res.status(400).json({ error: "expired" });
        return;
      }
      if (row.attempts >= 5) {
        await client.query("ROLLBACK");
        res.status(429).json({ error: "max_attempts" });
        return;
      }

      const submittedHash = hashOtpCode(rawCode, res);
      if (submittedHash === null) { await client.query("ROLLBACK").catch(() => {}); return; }
      const a = Buffer.from(submittedHash, "hex");
      const b = Buffer.from(row.code_hash, "hex");
      const codeMatch = a.length === b.length && crypto.timingSafeEqual(a, b);

      if (!codeMatch) {
        await client.query(
          "UPDATE email_otps SET attempts = attempts + 1 WHERE id = $1",
          [row.id],
        );
        await client.query("COMMIT");

        recordActivity({
          eventType: ActivityEventType.EMAIL_OTP_FAILED,
          actorType: "system",
          appId,
          ip: clientIp || null,
          metadata: { email: rawEmail, attempts: row.attempts + 1 },
        });

        // If now exhausted, return max_attempts
        if (row.attempts + 1 >= 5) {
          res.status(429).json({ error: "max_attempts" });
        } else {
          res.status(400).json({ error: "invalid_code", attempts_remaining: 5 - (row.attempts + 1) });
        }
        return;
      }

      // Mark consumed
      await client.query(
        "UPDATE email_otps SET consumed_at = now() WHERE id = $1",
        [row.id],
      );
      await client.query("COMMIT");

      recordActivity({
        eventType: ActivityEventType.EMAIL_OTP_SIGNED_IN,
        actorType: "system",
        appId,
        ip: clientIp || null,
        metadata: { email: rawEmail },
      });

      res.status(200).json({ email: rawEmail, ok: true });
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }),
);

// ── GET /email-access ─────────────────────────────────────────────────────────
// Proxy-token auth. Checks whether an email has access to this app.
// Used by the proxy for sessions that have no Utir user_id.

proxyRouter.get(
  "/email-access",
  asyncHandler(async (req: Request, res: Response) => {
    const appId = await resolveProxyAuth(req);
    if (!appId) {
      res.status(401).json({ error: "invalid_proxy_token" });
      return;
    }

    const email = req.query.email as string | undefined;
    if (!email || !isValidEmail(email.toLowerCase().trim())) {
      res.status(200).json({ allowed: false });
      return;
    }
    const normalizedEmail = email.toLowerCase().trim();

    const { rows } = await pool.query<{ allowed: boolean }>(
      `SELECT EXISTS (
         SELECT 1
         FROM pending_access pa
         JOIN apps a ON a.id = pa.app_id
         JOIN orgs o ON o.id = a.org_id AND o.deleted_at IS NULL
         WHERE pa.app_id = $1
           AND pa.email = $2
           AND a.deleted_at IS NULL
           AND a.suspended_at IS NULL
         UNION ALL
         SELECT 1
         FROM app_access aa
         JOIN users u ON u.id = aa.user_id
         JOIN apps a ON a.id = aa.app_id
         JOIN orgs o ON o.id = a.org_id AND o.deleted_at IS NULL
         WHERE aa.app_id = $1
           AND lower(trim(u.email)) = $2
           AND a.deleted_at IS NULL
           AND a.suspended_at IS NULL
       ) AS allowed`,
      [appId, normalizedEmail],
    );

    res.status(200).json({ allowed: rows[0].allowed });
  }),
);
