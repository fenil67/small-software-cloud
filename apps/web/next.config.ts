import type { NextConfig } from "next";
import { withSentryConfig } from "@sentry/nextjs/config";

const nextConfig: NextConfig = {
  /* config options here */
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
