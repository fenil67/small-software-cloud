/**
 * Builds the Content-Security-Policy header value.
 *
 * Sources confirmed from Clerk's own SDK
 * (@clerk/nextjs/dist/esm/server/content-security-policy.js):
 *
 *   protect.clerk.com hosts (bot-protection / CAPTCHA):
 *     script-src  https://*.protect.clerk.com
 *     frame-src   https://*.protect.clerk.com
 *     connect-src https://*.protect.clerk.com:*   ← port wildcard required
 *
 *   Clerk telemetry (Clerk DEFAULT_DIRECTIVES, all instance types):
 *     connect-src https://clerk-telemetry.com https://*.clerk-telemetry.com
 */

import { POSTHOG_HOST } from "@ssc/analytics";
import type { ClerkHostInfo } from "./clerkCspHosts";

export function buildCsp(clerkInfo: ClerkHostInfo | null, posthog = false): string {
  // Specific Clerk FAPI host (derived from the key).
  // For pk_test_ (dev instances) we also keep the *.clerk.accounts.dev wildcard
  // because dev instances may use multiple sub-domains for Clerk's own traffic.
  // For pk_live_ (production) we use only the specific host.
  // When the key is missing we fall back to the wildcard.
  const specificHost = clerkInfo ? [`https://${clerkInfo.host}`] : [];
  const devWildcard = !clerkInfo || clerkInfo.isDev ? ["https://*.clerk.accounts.dev"] : [];
  const devWildcardWss = !clerkInfo || clerkInfo.isDev ? ["wss://*.clerk.accounts.dev"] : [];
  const specificHostWss = clerkInfo ? [`wss://${clerkInfo.host}`] : [];

  const scriptClerk = [...specificHost, ...devWildcard];
  const connectClerk = [...specificHost, ...specificHostWss, ...devWildcard, ...devWildcardWss];
  const frameClerk = [...specificHost, ...devWildcard];
  const imgClerk = [...specificHost, ...devWildcard];

  return [
    "default-src 'self'",
    // https://*.protect.clerk.com — Clerk bot-protection bootstrap script (all instance types)
    // Source: @clerk/nextjs content-security-policy.js DEFAULT_DIRECTIVES["script-src"]
    `script-src 'self' https://js.clerk.dev ${scriptClerk.join(" ")} https://challenges.cloudflare.com https://*.protect.clerk.com 'unsafe-inline'`,
    "style-src 'self' 'unsafe-inline'",
    [
      "connect-src 'self'",
      "https://api.utir.dev",
      "https://staging-api.utir.dev",
      "https://api.clerk.com",
      ...connectClerk,
      // https://*.protect.clerk.com:* — Clerk bot-protection challenge endpoint (port wildcard required)
      // Source: @clerk/nextjs content-security-policy.js clerkProtectionConnectOrigin
      "https://*.protect.clerk.com:*",
      // Clerk telemetry — Source: @clerk/nextjs content-security-policy.js DEFAULT_DIRECTIVES["connect-src"]
      "https://clerk-telemetry.com",
      "https://*.clerk-telemetry.com",
      "https://*.ingest.sentry.io",
      "https://*.ingest.us.sentry.io",
      ...(posthog ? [POSTHOG_HOST] : []),
    ].join(" "),
    `img-src 'self' data: https: ${imgClerk.join(" ")}`,
    "font-src 'self'",
    // https://*.protect.clerk.com — Clerk bot-protection iframe (all instance types)
    // Source: @clerk/nextjs content-security-policy.js DEFAULT_DIRECTIVES["frame-src"]
    `frame-src https://accounts.clerk.com ${frameClerk.join(" ")} https://challenges.cloudflare.com https://*.protect.clerk.com`,
    "frame-ancestors 'none'",
    "form-action 'self'",
    "base-uri 'self'",
    "worker-src 'self' blob:",
  ].join("; ");
}
