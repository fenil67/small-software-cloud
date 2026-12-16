/**
 * Email template for workspace invitations sent to existing Utir accounts.
 *
 * buildWorkspaceInviteEmail({ inviterName, inviterEmail, workspaceName, role, acceptUrl })
 *   → { subject, html, text }
 *
 * The accept URL points to /invitations (the in-app acceptance page),
 * never to a Clerk ticket.  All user-supplied values are HTML-escaped.
 */

import type { BuiltEmail } from "./template";

export interface WorkspaceInviteEmailParams {
  /** display_name ?? email of the inviter */
  inviterName: string;
  /** Email of the inviter; used as reply-to */
  inviterEmail: string;
  /** Display name of the workspace */
  workspaceName: string;
  /** org:admin | org:member */
  role: string;
  /** Full URL to the /invitations page on the Utir dashboard */
  acceptUrl: string;
  /** Email address of the recipient (to show in sign-in instructions) */
  recipientEmail: string;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeSubject(s: string): string {
  return s.replace(/[\r\n\x00-\x1f\x7f]/g, " ").slice(0, 120);
}

function roleLabel(role: string): string {
  if (role === "org:admin") return "Admin";
  return "Member";
}

export function buildWorkspaceInviteEmail(params: WorkspaceInviteEmailParams): BuiltEmail {
  const { inviterName, inviterEmail, workspaceName, role, acceptUrl, recipientEmail } = params;

  const subject = sanitizeSubject(`${inviterName} invited you to ${workspaceName} on Utir`);

  const eName           = escapeHtml(inviterName);
  const eEmail          = escapeHtml(inviterEmail);
  const eWorkspace      = escapeHtml(workspaceName);
  const eUrl            = escapeHtml(acceptUrl);
  const eRole           = escapeHtml(roleLabel(role));
  const eRecipientEmail = escapeHtml(recipientEmail);

  const hasDisplayName = inviterName !== inviterEmail;
  const inviterLine      = hasDisplayName ? `${eName} (${eEmail})` : eEmail;
  const inviterLineText  = hasDisplayName ? `${inviterName} (${inviterEmail})` : inviterEmail;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:system-ui,-apple-system,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" role="presentation"
         style="background:#f5f5f5;padding:40px 16px;">
    <tr>
      <td align="center">
        <table width="560" cellpadding="0" cellspacing="0" role="presentation"
               style="background:#ffffff;border-radius:16px;overflow:hidden;
                      border:1px solid #e5e5e5;max-width:560px;width:100%;">
          <!-- Logo header -->
          <tr>
            <td style="padding:28px 32px 20px;border-bottom:1px solid #f0f0f0;">
              <img src="https://app.utir.dev/brand/utir-email-logo.png"
                   width="81" height="32" alt="Utir"
                   style="display:block;" />
            </td>
          </tr>
          <!-- Body -->
          <tr>
            <td style="padding:32px 32px 8px;">
              <p style="margin:0 0 16px;font-size:16px;font-weight:600;color:#0d0d0d;line-height:1.4;">
                ${inviterLine} invited you to a workspace
              </p>
              <p style="margin:0 0 8px;font-size:14px;color:#555;line-height:1.6;">
                <strong style="color:#0d0d0d;">${inviterLine}</strong>
                invited you to join
                <strong style="color:#0d0d0d;">${eWorkspace}</strong>
                as an <strong style="color:#0d0d0d;">${eRole}</strong>.
              </p>
              <p style="margin:8px 0 0;font-size:13px;color:#888;line-height:1.5;">
                Sign in to Utir with <strong style="color:#555;">${eRecipientEmail}</strong> to accept.
                No account yet? Create one with this email address.
              </p>
            </td>
          </tr>
          <!-- Button -->
          <tr>
            <td align="center" style="padding:24px 0 0;">
              <a href="${eUrl}"
                 target="_blank"
                 rel="noopener noreferrer"
                 style="display:inline-block;padding:12px 28px;background:#0d0d0d;color:#ffffff;
                        font-family:system-ui,-apple-system,sans-serif;font-size:14px;font-weight:600;
                        text-decoration:none;border-radius:8px;">
                View invitation
              </a>
            </td>
          </tr>
          <!-- Footer -->
          <tr>
            <td style="padding:32px 32px 28px;border-top:1px solid #f0f0f0;margin-top:24px;">
              <p style="margin:0;font-size:12px;color:#aaa;line-height:1.6;">
                You received this because ${inviterLine} invited you to ${eWorkspace} on Utir.
                If you did not expect this email, you can safely ignore it.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const text = [
    `${inviterLineText} invited you to ${workspaceName} on Utir`,
    "",
    `${inviterLineText} invited you to join "${workspaceName}" as an ${roleLabel(role)}.`,
    "",
    `Sign in to Utir with ${recipientEmail} to accept. No account yet? Create one with this email address.`,
    acceptUrl,
    "",
    "---",
    `You received this because ${inviterLineText} invited you to ${workspaceName} on Utir.`,
    "If you did not expect this email, you can safely ignore it.",
  ].join("\n");

  return { subject, html, text };
}
