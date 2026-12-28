import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs/config";
import { clerkHostFromKey } from "./lib/clerkCspHosts";
import { resolveCspHeaderName } from "./lib/cspConfig";
import { buildCsp } from "./lib/buildCsp";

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

// CSP_MODE: "report" (default) → Content-Security-Policy-Report-Only
//           "enforce"          → Content-Security-Policy
// Any other value or unset    → "report" with a build warning.
const cspHeaderName = resolveCspHeaderName(process.env.CSP_MODE);

const nextConfig: NextConfig = {
  poweredByHeader: false,
  transpilePackages: ["@ssc/analytics"],
  async headers() {
    return [{
      source: "/(.*)",
      headers: [
        { key: "X-Frame-Options", value: "DENY" },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
        { key: cspHeaderName, value: buildCsp(clerkInfo, Boolean(process.env.NEXT_PUBLIC_POSTHOG_KEY)) },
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
