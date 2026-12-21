import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs/config";
import { clerkHostFromKey } from "./lib/clerkCspHosts";
import { resolveCspHeaderName } from "./lib/cspConfig";

// Derive the Clerk Frontend API host at build time from the publishable key.
// Falls back to the *.clerk.accounts.dev wildcard when the key is absent or
// undecodable (e.g. CI builds that don't expose the key to this step).
const clerkInfo = clerkHostFromKey(process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY);
if (!clerkInfo) {
  console.warn(
    "[CSP] NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY missing or undecodable — " +
    "using fallback Clerk CSP hosts (*.clerk.accounts.dev)",
  );
}

function buildCsp(): string {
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
    `script-src 'self' https://js.clerk.dev ${scriptClerk.join(" ")} https://challenges.cloudflare.com 'unsafe-inline'`,
    "style-src 'self' 'unsafe-inline'",
    [
      "connect-src 'self'",
      "https://api.utir.dev",
      "https://staging-api.utir.dev",
      "https://api.clerk.com",
      ...connectClerk,
      "https://*.ingest.sentry.io",
      "https://*.ingest.us.sentry.io",
    ].join(" "),
    `img-src 'self' data: https: ${imgClerk.join(" ")}`,
    "font-src 'self'",
    `frame-src https://accounts.clerk.com ${frameClerk.join(" ")} https://challenges.cloudflare.com`,
    "frame-ancestors 'none'",
    "form-action 'self'",
    "base-uri 'self'",
    "worker-src 'self' blob:",
  ].join("; ");
}

// CSP_MODE: "report" (default) → Content-Security-Policy-Report-Only
//           "enforce"          → Content-Security-Policy
// Any other value or unset    → "report" with a build warning.
const cspHeaderName = resolveCspHeaderName(process.env.CSP_MODE);

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [{
      source: "/(.*)",
      headers: [
        { key: "X-Frame-Options", value: "DENY" },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
        { key: cspHeaderName, value: buildCsp() },
      ],
    }];
  },
};

export default withSentryConfig(nextConfig, {
  // Source maps are uploaded only when SENTRY_AUTH_TOKEN is set at build time.
  // Leave it unset in local dev and staging to avoid leaking source code.
  authToken: process.env.SENTRY_AUTH_TOKEN,
  // Suppress Sentry CLI output when no auth token is provided
  silent: !process.env.SENTRY_AUTH_TOKEN,
  // Disable Sentry telemetry
  telemetry: false,
  sourcemaps: {
    // Skip source map uploads when no auth token
    disable: !process.env.SENTRY_AUTH_TOKEN,
  },
});
