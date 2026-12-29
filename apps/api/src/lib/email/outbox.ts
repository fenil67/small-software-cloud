/**
 * Email outbox: queue + sender loop.
 *
 * queueInviteEmail(client, params) — inserts an email_outbox row inside an
 *   existing transaction. Never throws; logs on failure (so the caller's tx
 *   succeeds even if the outbox insert fails).
 *
 * runEmailOutboxSender() — claims queued rows with FOR UPDATE SKIP LOCKED +
 *   lease, sends them, records activity. Called from startReaper().
 *   Skipped when SSC_TEST=1 (tests trigger via /test/run-email-outbox).
 */

import type { PoolClient } from "pg";
import { pool } from "../../db";
import { safeErr } from "../safeErr";
import { buildInviteEmail } from "./template";
import { buildWorkspaceInviteEmail } from "./workspaceInviteEmail";
import { buildBetaApprovedEmail } from "./betaEmails";
import { getEmailSender } from "./sender";
import { ActivityEventType, recordActivity } from "../activityLog";
import { normalizeAppUrl } from "../appUrl";

const BATCH_SIZE = 10;
const LEASE_MINUTES = 2;

/** Backoff schedule: attempts 0–4 → next delay in ms. After attempt 5 → mark failed. */
const BACKOFF_DELAYS_MS = [
  60_000,          // 1 min  (attempt 0 → retry after 1 min)
  5 * 60_000,      // 5 min
  15 * 60_000,     // 15 min
  60 * 60_000,     // 1 hour
  6 * 60 * 60_000, // 6 hours
];

// ── Types ─────────────────────────────────────────────────────────────────────

interface OutboxRow {
  id: string;
  kind: string;
  to_email: string;
  app_id: string | null;
  actor_user_id: string | null;
  workspace_invite_id: string | null;
  attempts: number;
  created_at: Date;
}

interface QueueInviteParams {
  toEmail: string;
  appId: string;
  actorUserId: string | null;
  granterName: string;
  granterEmail: string;
  appName: string;
  appUrl: string | null;
}

interface QueueWorkspaceInviteParams {
  workspaceInviteId: string;
  toEmail: string;
  actorUserId: string | null;
  orgId: string | null;
}

// ── Queue ─────────────────────────────────────────────────────────────────────

/**
 * Insert an email_outbox row inside the caller's transaction.
 * Returns the new row's id, or null on insert failure (non-fatal).
 */
export async function queueInviteEmail(
  client: PoolClient,
  params: QueueInviteParams,
): Promise<string | null> {
  try {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO email_outbox
         (kind, to_email, app_id, actor_user_id,
          status, next_attempt_at)
       VALUES ('invite', $1, $2, $3, 'queued', now())
       RETURNING id`,
      [params.toEmail, params.appId, params.actorUserId],
    );
    return rows[0]?.id ?? null;
  } catch (err) {
    console.error("[email-outbox] queueInviteEmail failed:", safeErr(err));
    return null;
  }
}

/**
 * Insert a workspace_invite email_outbox row inside the caller's transaction.
 * Returns the new row's id, or null on insert failure (non-fatal).
 */
export async function queueWorkspaceInviteEmail(
  client: PoolClient,
  params: QueueWorkspaceInviteParams,
): Promise<string | null> {
  try {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO email_outbox
         (kind, to_email, actor_user_id, workspace_invite_id,
          status, next_attempt_at)
       VALUES ('workspace_invite', $1, $2, $3, 'queued', now())
       RETURNING id`,
      [params.toEmail, params.actorUserId, params.workspaceInviteId],
    );
    return rows[0]?.id ?? null;
  } catch (err) {
    console.error("[email-outbox] queueWorkspaceInviteEmail failed:", safeErr(err));
    return null;
  }
}

/** Queues the approval email of the private beta. Throws, so approval and email go together. */
export async function queueBetaApprovedEmail(client: PoolClient, toEmail: string): Promise<void> {
  await client.query("INSERT INTO email_outbox (kind, to_email) VALUES ('beta_approved', $1)", [toEmail]);
}

// ── Sender loop ───────────────────────────────────────────────────────────────

export async function runEmailOutboxSender(): Promise<number> {
  const sender = getEmailSender();
  if (!sender) {
    // RESEND_API_KEY not set — skip silently
    return 0;
  }

  // 1. Reset rows whose lease expired (sending → queued)
  await pool.query(
    `UPDATE email_outbox
     SET status = 'queued', lease_until = NULL
     WHERE status = 'sending' AND lease_until < now()`,
  ).catch((err) =>
    console.error("[email-outbox] lease reset failed:", safeErr(err)),
  );

  // 2. Claim a batch with FOR UPDATE SKIP LOCKED
  const { rows } = await pool.query<OutboxRow>(
    `UPDATE email_outbox
     SET status = 'sending',
         lease_until = now() + INTERVAL '${LEASE_MINUTES} minutes'
     WHERE id IN (
       SELECT id FROM email_outbox
       WHERE status = 'queued' AND next_attempt_at <= now()
       ORDER BY next_attempt_at
       LIMIT ${BATCH_SIZE}
       FOR UPDATE SKIP LOCKED
     )
     RETURNING id, kind, to_email, app_id, actor_user_id, workspace_invite_id, attempts, created_at`,
  );

  if (rows.length === 0) return 0;

  let sent = 0;

  for (const row of rows) {
    await processRow(row, sender);
    sent++;
  }

  return sent;
}

async function processRow(
  row: OutboxRow,
  sender: ReturnType<typeof getEmailSender>,
): Promise<void> {
  if (!sender) return;

  // ── workspace_invite kind ─────────────────────────────────────────────────
  if (row.kind === "workspace_invite") {
    await processWorkspaceInviteRow(row, sender);
    return;
  }

  if (row.kind === "beta_approved") {
    await processBetaApprovedRow(row, sender);
    return;
  }

  // ── invite kind (app-access invite) ──────────────────────────────────────
  // Fetch template data
  let granterName = "Someone";
  let granterEmail = "";
  let appName = "an app";
  let appUrl: string | null = null;

  try {
    if (row.actor_user_id) {
      const { rows: uRows } = await pool.query<{ email: string; display_name: string | null }>(
        "SELECT email, display_name FROM users WHERE id = $1",
        [row.actor_user_id],
      );
      if (uRows[0]) {
        granterEmail = uRows[0].email;
        granterName = uRows[0].display_name?.trim() || uRows[0].email || "Someone";
      }
    }

    if (row.app_id) {
      const { rows: aRows } = await pool.query<{ name: string; subdomain: string | null }>(
        "SELECT name, subdomain FROM apps WHERE id = $1",
        [row.app_id],
      );
      if (aRows[0]) {
        appName = aRows[0].name;
        // null subdomain → app not yet deployed → no button in template (fine)
        // non-null subdomain that fails normalization → permanently invalid; never send
        if (aRows[0].subdomain !== null) {
          appUrl = normalizeAppUrl(aRows[0].subdomain);
          if (appUrl === null) {
            // Do NOT log the raw subdomain value — it may be attacker-controlled
            console.error(`[email-outbox] row ${row.id}: subdomain failed URL normalization — marking failed (no retry)`);
            await pool.query(
              `UPDATE email_outbox
               SET status = 'failed', lease_until = NULL, attempts = attempts + 1,
                   last_error_code = 'invalid_url'
               WHERE id = $1`,
              [row.id],
            ).catch((e) => console.error("[email-outbox] mark-failed (invalid_url) failed:", safeErr(e)));
            return;
          }
        }
      }
    }
  } catch (err) {
    console.error(`[email-outbox] data fetch failed for ${row.id}:`, safeErr(err));
  }

  const { subject, html, text } = buildInviteEmail({
    granterName,
    granterEmail,
    appName,
    appUrl,
  });

  try {
    await sender.send({ // nosemgrep: ajinabraham.njsscan.xss.xss_node.express_xss
      to: row.to_email,
      subject,
      html,
      text,
      idempotencyKey: row.id,
      ...(granterEmail ? { replyTo: granterEmail } : {}),
    });

    // Mark sent
    await pool.query(
      `UPDATE email_outbox
       SET status = 'sent', sent_at = now(), lease_until = NULL, attempts = attempts + 1
       WHERE id = $1`,
      [row.id],
    );

    // Fire-and-forget activity log
    recordActivity({
      eventType: ActivityEventType.EMAIL_INVITE_SENT,
      actorType: "system",
      actorUserId: row.actor_user_id,
      appId: row.app_id,
      targetId: row.to_email,
      metadata: { outbox_id: row.id },
    });
  } catch (err) {
    const attempts = row.attempts + 1;
    const errCode = safeErr(err).slice(0, 200);

    if (attempts >= BACKOFF_DELAYS_MS.length + 1) {
      // Final attempt — mark failed
      await pool.query(
        `UPDATE email_outbox
         SET status = 'failed', lease_until = NULL, attempts = $1, last_error_code = $2
         WHERE id = $3`,
        [attempts, errCode, row.id],
      ).catch((e) => console.error("[email-outbox] mark-failed failed:", safeErr(e)));

      recordActivity({
        eventType: ActivityEventType.EMAIL_INVITE_FAILED,
        actorType: "system",
        actorUserId: row.actor_user_id,
        appId: row.app_id,
        targetId: row.to_email,
        metadata: { outbox_id: row.id, error: errCode, attempts },
      });
    } else {
      // Retry with exponential backoff
      const delayMs = BACKOFF_DELAYS_MS[attempts - 1] ?? BACKOFF_DELAYS_MS[BACKOFF_DELAYS_MS.length - 1];
      await pool.query(
        `UPDATE email_outbox
         SET status = 'queued',
             lease_until = NULL,
             attempts = $1,
             last_error_code = $2,
             next_attempt_at = now() + ($3 * INTERVAL '1 millisecond')
         WHERE id = $4`,
        [attempts, errCode, delayMs, row.id],
      ).catch((e) => console.error("[email-outbox] retry-schedule failed:", safeErr(e)));

      console.error(`[email-outbox] send failed (attempt ${attempts}), retry in ${delayMs}ms:`, errCode);
    }
  }
}

// ── beta_approved sender ──────────────────────────────────────────────────────

/** No activity row: the log keeps only ids for the beta, and approving is logged already. */
async function processBetaApprovedRow(row: OutboxRow, sender: NonNullable<ReturnType<typeof getEmailSender>>): Promise<void> {
  const { subject, html, text } = buildBetaApprovedEmail(`${process.env.WEB_URL ?? ""}/sign-up`);
  try {
    await sender.send({ to: row.to_email, subject, html, text, idempotencyKey: row.id }); // nosemgrep: ajinabraham.njsscan.xss.xss_node.express_xss
    await pool.query(
      "UPDATE email_outbox SET status = 'sent', sent_at = now(), lease_until = NULL, attempts = attempts + 1 WHERE id = $1",
      [row.id],
    );
  } catch (err) {
    const attempts = row.attempts + 1;
    const delayMs = BACKOFF_DELAYS_MS[attempts - 1]; // undefined after the last retry
    await pool.query(
      `UPDATE email_outbox SET status = $2, lease_until = NULL, attempts = $3, last_error_code = $4,
              next_attempt_at = now() + ($5 * INTERVAL '1 millisecond')
       WHERE id = $1`,
      [row.id, delayMs === undefined ? "failed" : "queued", attempts, safeErr(err).slice(0, 200), delayMs ?? 0],
    ).catch((e) => console.error("[email-outbox] beta retry-schedule failed:", safeErr(e)));
    console.error(`[email-outbox] beta approval send failed (attempt ${attempts})`);
  }
}

// ── workspace_invite sender ───────────────────────────────────────────────────

interface WorkspaceInviteRow {
  id: string;
  invited_by_name: string;
  invited_by_email: string;
  workspace_name: string;
  role: string;
  inviter_display_name: string | null;
  inviter_user_email: string | null;
}

async function processWorkspaceInviteRow(
  row: OutboxRow,
  sender: ReturnType<typeof getEmailSender>,
): Promise<void> {
  if (!sender) return;

  // If workspace_invite_id was deleted (cascade), mark permanently failed
  if (!row.workspace_invite_id) {
    await pool.query(
      `UPDATE email_outbox
       SET status = 'failed', lease_until = NULL, attempts = attempts + 1,
           last_error_code = 'invite_deleted'
       WHERE id = $1`,
      [row.id],
    ).catch((e) => console.error("[email-outbox] mark-failed (invite_deleted) failed:", safeErr(e)));
    return;
  }

  let wiRow: WorkspaceInviteRow | null = null;
  try {
    const { rows } = await pool.query<WorkspaceInviteRow>(
      `SELECT wi.invited_by_name, wi.invited_by_email, wi.workspace_name, wi.role,
              u.display_name AS inviter_display_name, u.email AS inviter_user_email
       FROM workspace_invitations wi
       LEFT JOIN users u ON u.id = wi.invited_by
       WHERE wi.id = $1`,
      [row.workspace_invite_id],
    );
    wiRow = rows[0] ?? null;
  } catch (err) {
    console.error(`[email-outbox] workspace invite data fetch failed for ${row.id}:`, safeErr(err));
  }

  if (!wiRow) {
    // Row gone or not found — mark permanently failed (no retry)
    await pool.query(
      `UPDATE email_outbox
       SET status = 'failed', lease_until = NULL, attempts = attempts + 1,
           last_error_code = 'invite_not_found'
       WHERE id = $1`,
      [row.id],
    ).catch((e) => console.error("[email-outbox] mark-failed (invite_not_found) failed:", safeErr(e)));
    return;
  }

  const webUrl = process.env.WEB_URL ?? "";
  const acceptUrl = `${webUrl}/invitations`;

  const { subject, html, text } = buildWorkspaceInviteEmail({ // nosemgrep: ajinabraham.njsscan.xss.xss_node.express_xss
    inviterName:    wiRow.invited_by_name  ||
                    wiRow.invited_by_email ||
                    wiRow.inviter_display_name ||
                    wiRow.inviter_user_email ||
                    "From a workspace admin",
    inviterEmail:   wiRow.invited_by_email,
    workspaceName:  wiRow.workspace_name   || "a workspace",
    role:           wiRow.role,
    acceptUrl,
    recipientEmail: row.to_email,
  });

  try {
    await sender.send({ // nosemgrep: ajinabraham.njsscan.xss.xss_node.express_xss
      to: row.to_email,
      subject,
      html,
      text,
      idempotencyKey: row.id,
      ...(wiRow.invited_by_email ? { replyTo: wiRow.invited_by_email } : {}),
    });

    await pool.query(
      `UPDATE email_outbox
       SET status = 'sent', sent_at = now(), lease_until = NULL, attempts = attempts + 1
       WHERE id = $1`,
      [row.id],
    );

    recordActivity({
      eventType: ActivityEventType.EMAIL_INVITE_SENT,
      actorType: "system",
      actorUserId: row.actor_user_id,
      targetId: row.to_email,
      metadata: { outbox_id: row.id, workspace_invite_id: row.workspace_invite_id },
    });
  } catch (err) {
    const attempts = row.attempts + 1;
    const errCode = safeErr(err).slice(0, 200);

    if (attempts >= BACKOFF_DELAYS_MS.length + 1) {
      await pool.query(
        `UPDATE email_outbox
         SET status = 'failed', lease_until = NULL, attempts = $1, last_error_code = $2
         WHERE id = $3`,
        [attempts, errCode, row.id],
      ).catch((e) => console.error("[email-outbox] mark-failed failed:", safeErr(e)));

      recordActivity({
        eventType: ActivityEventType.EMAIL_INVITE_FAILED,
        actorType: "system",
        actorUserId: row.actor_user_id,
        targetId: row.to_email,
        metadata: { outbox_id: row.id, workspace_invite_id: row.workspace_invite_id, error: errCode, attempts },
      });
    } else {
      const delayMs = BACKOFF_DELAYS_MS[attempts - 1] ?? BACKOFF_DELAYS_MS[BACKOFF_DELAYS_MS.length - 1];
      await pool.query(
        `UPDATE email_outbox
         SET status = 'queued',
             lease_until = NULL,
             attempts = $1,
             last_error_code = $2,
             next_attempt_at = now() + ($3 * INTERVAL '1 millisecond')
         WHERE id = $4`,
        [attempts, errCode, delayMs, row.id],
      ).catch((e) => console.error("[email-outbox] retry-schedule failed:", safeErr(e)));

      console.error(`[email-outbox] workspace invite send failed (attempt ${attempts}), retry in ${delayMs}ms:`, errCode);
    }
  }
}
