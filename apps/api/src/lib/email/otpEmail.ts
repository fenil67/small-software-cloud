/**
 * Email template for the email sign-in one-time code.
 *
 * buildOtpEmail({ appName, code })
 *   → { subject, html, text }
 *
 * The code is a 6-digit string such as "123456".
 * All user-supplied values are HTML-escaped.
 */

import type { BuiltEmail } from "./template";

export interface OtpEmailParams {
  /** Name of the app the user is trying to access */
  appName: string;
  /** 6-digit OTP code — rendered verbatim in the email body */
  code: string;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function buildOtpEmail(params: OtpEmailParams): BuiltEmail {
  const { appName, code } = params;
  const eApp = escapeHtml(appName);
  const eCode = escapeHtml(code);

  const subject = `Your sign-in code for ${appName}`.replace(/[\r\n\x00-\x1f\x7f]/g, " ").slice(0, 120);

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
                Your sign-in code for ${eApp}
              </p>
              <p style="margin:0 0 16px;font-size:14px;color:#555;line-height:1.6;">
                Enter this code to sign in. It expires in 10 minutes.
              </p>
              <div style="background:#f5f5f5;border-radius:8px;padding:20px;text-align:center;margin:0 0 16px;">
                <span style="font-size:36px;font-weight:700;letter-spacing:0.2em;color:#0d0d0d;
                             font-family:ui-monospace,SFMono-Regular,monospace;">
                  ${eCode}
                </span>
              </div>
              <p style="margin:0;font-size:13px;color:#888;line-height:1.5;">
                If you did not request this code, you can safely ignore this email.
              </p>
            </td>
          </tr>
          <!-- Footer -->
          <tr>
            <td style="padding:24px 32px 28px;border-top:1px solid #f0f0f0;margin-top:16px;">
              <p style="margin:0;font-size:12px;color:#aaa;line-height:1.6;">
                This code was requested for access to <strong>${eApp}</strong> on Utir.
                It is valid for one use only and expires in 10 minutes.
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
    `Your sign-in code for ${appName}`,
    "",
    `Code: ${code}`,
    "",
    "This code expires in 10 minutes and can only be used once.",
    "",
    "If you did not request this code, you can safely ignore this email.",
    "---",
    `This code was requested for access to "${appName}" on Utir.`,
  ].join("\n");

  return { subject, html, text };
}
