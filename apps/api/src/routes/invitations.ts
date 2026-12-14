/**
 * /v1/invitations — unauthenticated pre-check endpoints used by the web before
 * redeeming a Clerk invitation ticket on the client.
 */

import { Router, Request, Response } from "express";
import { asyncHandler } from "../lib/asyncHandler";
import {
  tryDecodeTicketInvId,
  fetchClerkInvitation,
  checkClerkEmailHasUser,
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
// Checks whether a Clerk invitation ticket belongs to an existing Clerk account
// WITHOUT consuming the ticket.  The ticket is never stored or logged.
//
// Steps:
//  1. Decode the JWT payload (no sig-verify) to extract the invitation ID (sub).
//  2. Fetch the invitation from the Clerk backend API to get the email address.
//  3. Check whether a Clerk user already exists for that email.
//
// On any step failure (not a JWT, invitation not found in orgId, Clerk API error)
// returns { existingAccount: false } — fail-open so new-user sign-ups still work.
//
// Body:  { ticket: string, orgId: string }
// Returns: { existingAccount: boolean, orgName?: string }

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

    // Decode ticket JWT (no sig verification) → invitation ID
    const invId = tryDecodeTicketInvId(ticket);
    if (!invId) {
      res.json({ existingAccount: false });
      return;
    }

    // Fetch invitation from Clerk backend (never log the email)
    const inv = await fetchClerkInvitation(orgId, invId);
    if (!inv) {
      res.json({ existingAccount: false });
      return;
    }

    const existingAccount = await checkClerkEmailHasUser(inv.emailAddress);
    res.json({ existingAccount, ...(inv.orgName ? { orgName: inv.orgName } : {}) });
  }),
);
