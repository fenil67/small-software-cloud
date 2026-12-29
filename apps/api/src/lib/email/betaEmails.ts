/** Emails of the private beta: the code for the request form, and the approval. */

import type { BuiltEmail } from "./template";

/** Both texts are ours; nothing here comes from the form. */
function layout(title: string, body: string, footer: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${title}</title>
</head>
<body style="margin:0;padding:0;background:#f5f5f5;font-family:system-ui,-apple-system,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" role="presentation" style="background:#f5f5f5;padding:40px 16px;">
    <tr>
      <td align="center">
        <table width="560" cellpadding="0" cellspacing="0" role="presentation"
               style="background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e5e5e5;max-width:560px;width:100%;">
          <tr>
            <td style="padding:28px 32px 20px;border-bottom:1px solid #f0f0f0;">
              <img src="https://app.utir.dev/brand/utir-email-logo.png" width="81" height="32" alt="Utir" style="display:block;" />
            </td>
          </tr>
          <tr>
            <td style="padding:32px 32px 24px;">
              <p style="margin:0 0 16px;font-size:16px;font-weight:600;color:#0d0d0d;line-height:1.4;">${title}</p>
              ${body}
            </td>
          </tr>
          <tr>
            <td style="padding:24px 32px 28px;border-top:1px solid #f0f0f0;">
              <p style="margin:0;font-size:12px;color:#aaa;line-height:1.6;">${footer}</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

const p = (text: string) => `<p style="margin:0 0 16px;font-size:14px;color:#555;line-height:1.6;">${text}</p>`;

export function buildBetaCodeEmail(code: string): BuiltEmail {
  const subject = "Your code for the Utir beta request";
  const how = "Enter this code to send your request. It expires in 10 minutes and works once.";
  const ignore = "If you did not ask for this code, you can safely ignore this email.";
  return {
    subject,
    html: layout(subject, `${p(how)}
              <div style="background:#f5f5f5;border-radius:8px;padding:20px;text-align:center;">
                <span style="font-size:36px;font-weight:700;letter-spacing:0.2em;color:#0d0d0d;font-family:ui-monospace,SFMono-Regular,monospace;">${code}</span>
              </div>`, ignore),
    text: [subject, "", `Code: ${code}`, "", how, "", ignore].join("\n"),
  };
}

export function buildBetaApprovedEmail(signUpUrl: string): BuiltEmail {
  const subject = "You're in: your Utir beta access is ready";
  const how = "Create your account with this same email address. Your access is linked to it, so another address will not work.";
  const why = "You received this because you asked for access to the Utir private beta.";
  return {
    subject,
    html: layout("Your beta request is approved", `${p(how)}
              <a href="${signUpUrl}" target="_blank" rel="noopener noreferrer"
                 style="display:inline-block;padding:12px 28px;background:#0d0d0d;color:#ffffff;font-size:14px;font-weight:600;text-decoration:none;border-radius:8px;">Create your account</a>`, why),
    text: ["Your beta request is approved", "", how, signUpUrl, "", "---", why].join("\n"),
  };
}
