/**
 * /v1/invitations — unauthenticated pre-check endpoints used by the web before
 * redeeming a Clerk invitation ticket on the client.
 */

import { Router, Request, Response } from "express";
import { asyncHandler } from "../lib/asyncHandler";
import {
  tryDecodeTicket,
  fetchClerkInvitation,
  checkClerkEmailHasUser,
  getClerkOrgDisplayName,
} from "../lib/clerkSync";

export const invitationsRouter = Router();

// ── Per-IP rate limit ─────────────────────────────────────────────────────────
// 10 requests per 1 minute per IP.
//
// Rate-limited by req.ip, which Express resolves from X-Forwarded-For after
// stripping exactly 1 trusted proxy hop (trust proxy: 1 set in index.ts).
// Railway's load balancer is that 1 hop — it appends the real client IP as the
// rightmost XFF entry, then Express stops there.  An attacker prepending a fake
// IP in X-Forwarded-For before Railway sees it only adds to the left of the
// chain; Express ignores those entries.  Fly-Client-IP is not read here — this
// endpoint is on the Railway API, not behind Fly.

interface IpRlEntry { count: number; windowStart: number }
const _ipInvCheckMap = new Map<string, IpRlEntry>();
const _IP_INV_CHECK_MAX = 10;
const _IP_INV_CHECK_WINDOW_MS = 60 * 1000;

function checkIpInvCheckLimit(ip: string): boolean {
  const now = Date.now();
  const entry = _ipInvCheckMap.get(ip);
  if (!entry || now - entry.windowStart > _IP_INV_CHECK_WINDOW_MS) {
    _ipInvCheckMap.set(ip, { count: 1, windowStart: now });
    return false;
  }
  entry.count++;
  return entry.count > _IP_INV_CHECK_MAX;
}

export function _resetInvCheckLimitForTest(): void { _ipInvCheckMap.clear(); }

// ── POST /check ───────────────────────────────────────────────────────────────
// No auth required. Rate-limited by req.ip (see above).
// Tri-state check: does this ticket belong to a new, existing, or unknown account?
// The ticket is NEVER stored, logged, or consumed.
//
// Steps:
//  1. Decode JWT payload (no sig-verify) → email (sub="user@domain") OR
//     invitation ID (sub/iid="inv_xxx").
//  2a. If email: call checkClerkEmailHasUser directly; call getClerkOrgDisplayName
//      for orgName (best-effort).
//  2b. If inv_id: fetchClerkInvitation(orgId, invId) → email + orgName.
//  3. checkClerkEmailHasUser → user_found / no_user / clerk_error.
//
// Fail-closed: any step that cannot determine status → { status: "unknown" }.
// Only returns { status: "new" } when BOTH the email is confirmed from the
// invitation AND no Clerk user exists for it.
//
// Logs reason code only (never ticket/email/ids):
//   decode_failed | invitation_not_found | clerk_error | user_found | no_user
//
// Body:  { ticket: string, orgId: string }
// Returns: { status: "new" | "existing" | "unknown"; orgName?: string }

invitationsRouter.post(
  "/check",
  asyncHandler(async (req: Request, res: Response) => {
    const body = req.body as { ticket?: string; orgId?: string };
    const ticket = typeof body.ticket === "string" ? body.ticket.trim() : "";
    const orgId = typeof body.orgId === "string" ? body.orgId.trim() : "";

    if (!ticket || ticket.length > 2048) {
      res.status(400).json({ error: "invalid_input" });
      return;
    }
    if (!orgId || !/^org_[A-Za-z0-9]+$/.test(orgId)) {
      res.status(400).json({ error: "invalid_input" });
      return;
    }

    // Rate-limit by real client IP (see comment above)
    const clientIp = req.ip ?? "";
    if (checkIpInvCheckLimit(clientIp)) {
      res.status(429).json({ error: "too_many_requests" });
      return;
    }

    // Decode ticket JWT (no sig verification) → email or invitation ID
    const decoded = tryDecodeTicket(ticket);
    if (!decoded) {
      console.log("[invitations/check] reason=decode_failed");
      res.json({ status: "unknown" });
      return;
    }

    let email: string;
    let orgName: string | undefined;

    if (decoded.kind === "email") {
      // Current Clerk format: sub = email address.  No invitation lookup needed.
      email = decoded.email;
      // Best-effort org name for UX — failure is non-fatal.
      const name = await getClerkOrgDisplayName(orgId);
      orgName = name ?? undefined;
    } else {
      // Older Clerk format: sub/iid = "inv_xxx".  Look up invitation to get email.
      const inv = await fetchClerkInvitation(orgId, decoded.invId);
      if (!inv) {
        console.log("[invitations/check] reason=invitation_not_found");
        res.json({ status: "unknown" });
        return;
      }
      email = inv.emailAddress;
      orgName = inv.orgName || undefined;
    }

    const hasUser = await checkClerkEmailHasUser(email);
    if (hasUser === null) {
      console.log("[invitations/check] reason=clerk_error");
      res.json({ status: "unknown" });
      return;
    }
    if (hasUser) {
      console.log("[invitations/check] reason=user_found");
      res.json({ status: "existing", ...(orgName ? { orgName } : {}) });
      return;
    }
    console.log("[invitations/check] reason=no_user");
    res.json({ status: "new", ...(orgName ? { orgName } : {}) });
  }),
);
