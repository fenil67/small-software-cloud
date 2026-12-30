/**
 * /v1/beta — public request form for the private beta. No login.
 *
 * POST /code      — emails a 6-digit code. Same answer for every valid address.
 * POST /requests  — checks the code, then saves the request.
 *
 * Form data never goes to logs, Sentry, Discord or analytics. The IP address is
 * only used for the in-memory rate limit.
 */

import { Router, Request, Response } from "express";
import crypto from "crypto";
import { isSupportedCountry, parsePhoneNumberFromString } from "libphonenumber-js/max";
import { pool } from "../db";
import { asyncHandler } from "../lib/asyncHandler";
import { postToDiscord } from "../lib/alerts";
import { ActivityEventType, recordActivityInTx } from "../lib/activityLog";
import { ALLOWED_COUNTRIES, POLICY_VERSION } from "../lib/betaAccess";
import { buildBetaCodeEmail } from "../lib/email/betaEmails";
import { getEmailSender } from "../lib/email/sender";

export const betaRouter = Router();

const RECEIVED = { status: "received" };
const MAX_ATTEMPTS = 5;

// ── Rate limits (in memory, as for the proxy's email codes) ───────────────────

const limits: Array<Map<string, { count: number; since: number }>> = [];

/** Returns a function that counts a key and says whether it is over the limit. */
function limiter(max: number, windowMs: number): (key: string) => boolean {
  const seen = new Map<string, { count: number; since: number }>();
  limits.push(seen);
  return (key) => {
    const now = Date.now();
    if (seen.size > 10_000) for (const [k, e] of seen) if (now - e.since > windowMs) seen.delete(k);
    const entry = seen.get(key);
    if (!entry || now - entry.since > windowMs) {
      seen.set(key, { count: 1, since: now });
      return false;
    }
    return ++entry.count > max;
  };
}

const codeIpLimited = limiter(10, 5 * 60_000);
const codeEmailLimited = limiter(5, 60 * 60_000);
const requestIpLimited = limiter(20, 5 * 60_000);
const requestEmailLimited = limiter(20, 60 * 60_000);

/** Test-only. */
export function _resetBetaLimitsForTest(): void {
  for (const m of limits) m.clear();
}

function tooMany(res: Response): void {
  res.status(429).json({ error: "too_many_requests", message: "Too many attempts. Try again later." });
}

// ── Input ─────────────────────────────────────────────────────────────────────

/** A field people cannot see. Only bots fill it. */
const isBot = (b: Record<string, unknown>) => typeof b.contact_url === "string" && b.contact_url !== "";

/** Lowercase address, or null. Length cap, then ASCII only, then shape. */
function readEmail(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  if (s.length > 254 || !/^[\x21-\x7E]+$/.test(s)) return null;
  return /^[^\s@]{1,64}@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
}

/** Trimmed text of 1 to max characters without control characters, or null. */
function readText(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const s = v.replace(/\r\n?/g, "\n").replace(/[\x00-\x09\x0b-\x1f\x7f]/g, " ").trim();
  return s.length > 0 && s.length <= max ? s : null;
}

function readPhone(v: unknown, country: unknown): { e164: string; country: string } | null {
  if (typeof v !== "string" || v.length > 32) return null;
  if (typeof country !== "string" || !isSupportedCountry(country)) return null;
  const phone = parsePhoneNumberFromString(v, country);
  // No country: +800 and the like, which are not mobile numbers.
  return phone?.isValid() && phone.country ? { e164: phone.number, country: phone.country } : null;
}

/** HMAC over address and code, so a hash is useless for any other address. */
function hashCode(email: string, code: string): string | null {
  const secret = process.env.EMAIL_OTP_SECRET;
  return secret ? crypto.createHmac("sha256", secret).update(`beta:${email}:${code}`).digest("hex") : null;
}

// ── POST /code ────────────────────────────────────────────────────────────────

betaRouter.post("/code", asyncHandler(async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (isBot(body)) { res.json({ ok: true }); return; }
  if (codeIpLimited(req.ip ?? "")) { tooMany(res); return; }

  const email = readEmail(body.email);
  if (!email) { res.status(400).json({ error: "validation_error", fields: ["email"], message: "Enter a valid email address." }); return; }
  if (codeEmailLimited(email)) { tooMany(res); return; }

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  const hash = hashCode(email, code);
  if (!hash) { res.status(503).json({ error: "service_unavailable" }); return; }

  // Only the newest code works.
  await pool.query("UPDATE beta_codes SET consumed_at = now() WHERE email = $1 AND consumed_at IS NULL", [email]);
  await pool.query(
    "INSERT INTO beta_codes (email, code_hash, expires_at) VALUES ($1, $2, now() + INTERVAL '10 minutes')",
    [email, hash],
  );

  // Not awaited: the answer must not depend on the address or on the email provider.
  const sender = getEmailSender();
  if (sender) {
    sender.send({ to: email, ...buildBetaCodeEmail(code), idempotencyKey: `beta-code-${crypto.randomUUID()}` })
      .catch((err: { statusCode?: number }) => console.error(`[beta] code email failed (${err.statusCode ?? "network"})`));
  } else {
    console.log("[beta] email sending disabled; code not sent");
  }
  res.json({ ok: true });
}));

// ── POST /requests ────────────────────────────────────────────────────────────

betaRouter.post("/requests", asyncHandler(async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (isBot(body)) { res.json(RECEIVED); return; }
  if (requestIpLimited(req.ip ?? "")) { tooMany(res); return; }

  const email = readEmail(body.email);
  const firstName = readText(body.first_name, 100);
  const lastName = readText(body.last_name, 100);
  const phone = readPhone(body.phone, body.phone_country);
  const building = readText(body.building, 2000);
  const aiTool = readText(body.ai_tool, 200);
  const hasCompany = typeof body.company === "string" ? body.company.trim() !== "" : body.company != null;
  const company = hasCompany ? readText(body.company, 200) : null;

  const fields: string[] = [];
  if (!firstName) fields.push("first_name");
  if (!lastName) fields.push("last_name");
  if (!email) fields.push("email");
  if (!phone) fields.push("phone");
  if (!building) fields.push("building");
  if (!aiTool) fields.push("ai_tool");
  if (hasCompany && !company) fields.push("company");
  if (body.age_confirmed !== true) fields.push("age_confirmed");
  if (body.terms_accepted !== true) fields.push("terms_accepted");
  if (!email || !phone || fields.length > 0) {
    res.status(400).json({ error: "validation_error", fields, message: "Check the marked fields." });
    return;
  }
  // The chosen country, and the one the number really belongs to.
  if (!ALLOWED_COUNTRIES.has(body.phone_country as string) || !ALLOWED_COUNTRIES.has(phone.country)) {
    res.status(400).json({ error: "country_not_available", fields: ["phone"], message: "The beta is not available in this country yet." });
    return;
  }
  if (requestEmailLimited(email)) { tooMany(res); return; }

  const hash = hashCode(email, typeof body.code === "string" ? body.code.trim() : "");
  if (!hash) { res.status(503).json({ error: "service_unavailable" }); return; }

  const client = await pool.connect();
  let result: { status: string } = RECEIVED;
  let isNew = false;
  try {
    await client.query("BEGIN");

    // The lock on the code also puts two requests for one address in a row.
    const { rows: codes } = await client.query<{ id: string; code_hash: string; attempts: number }>(
      `SELECT id, code_hash, attempts FROM beta_codes
       WHERE email = $1 AND consumed_at IS NULL AND expires_at > now()
       ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
      [email],
    );
    const stored = codes[0];
    if (!stored || stored.attempts >= MAX_ATTEMPTS) {
      await client.query("ROLLBACK");
      res.status(400).json({ error: "code_expired", message: "This code no longer works. Request a new one." });
      return;
    }
    if (!crypto.timingSafeEqual(Buffer.from(hash, "hex"), Buffer.from(stored.code_hash, "hex"))) {
      await client.query("UPDATE beta_codes SET attempts = attempts + 1 WHERE id = $1", [stored.id]);
      await client.query("COMMIT");
      res.status(400).json({ error: "invalid_code", message: "That code is not right." });
      return;
    }
    await client.query("UPDATE beta_codes SET consumed_at = now() WHERE id = $1", [stored.id]);

    const values = [
      email, firstName, lastName, phone.e164, phone.country, building, aiTool, company, POLICY_VERSION,
      body.contact_consent === true,
    ];
    const { rows: existing } = await client.query<{ status: string }>(
      "SELECT status FROM beta_requests WHERE email = $1 FOR UPDATE",
      [email],
    );
    if (!existing[0]) {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO beta_requests
           (email, first_name, last_name, phone_e164, phone_country, building, ai_tool, company, policy_version,
            contact_consent_at, email_verified_at, age_confirmed_at, terms_accepted_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, CASE WHEN $10 THEN now() END, now(), now(), now())
         RETURNING id`,
        values,
      );
      await recordActivityInTx(client, {
        eventType: ActivityEventType.BETA_REQUEST_SUBMITTED,
        actorType: "system",
        targetId: rows[0].id,
        metadata: {},
      });
      isNew = true;
    } else if (existing[0].status === "pending") {
      await client.query(
        `UPDATE beta_requests SET
           first_name = $2, last_name = $3, phone_e164 = $4, phone_country = $5, phone_verified = false,
           building = $6, ai_tool = $7, company = $8, policy_version = $9,
           contact_consent_at = CASE WHEN $10 THEN now() END,
           email_verified_at = now(), age_confirmed_at = now(), terms_accepted_at = now(), updated_at = now()
         WHERE email = $1`,
        values,
      );
    } else if (existing[0].status === "approved") {
      result = { status: "approved" };
    } // declined: stays declined, and the answer does not tell
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  if (isNew) void notifyDiscord();
  res.json(result);
}));

/** No personal data: Discord is not a place for it. Never throws. */
async function notifyDiscord(): Promise<void> {
  const url = process.env.ALERT_DISCORD_WEBHOOK_URL;
  if (!url) return;
  const { delivered, failReason } = await postToDiscord(url, { content: `New beta request: ${process.env.WEB_URL ?? ""}/admin/beta` });
  if (!delivered) console.error(`[beta] discord delivery failed (${failReason})`);
}
