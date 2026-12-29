/**
 * Sentry error tracking for the API.
 *
 * Fully optional: if SENTRY_DSN is unset at startup this module is a no-op.
 * Import this module as the second import in index.ts (after dotenv/config)
 * so SENTRY_DSN is available from the loaded .env file.
 *
 * Usage:
 *   captureException(err)                       — capture an exception
 *   captureException(err, { reqId, path, ... }) — with extra context
 */

import { scrubEvent, scrubBreadcrumb } from "./sentryScrubber";

let _initialized = false;

/** True after initSentry() has been called with a valid DSN. */
export function isSentryEnabled(): boolean {
  return _initialized;
}

/**
 * Initialize Sentry if SENTRY_DSN is set.
 * No-op when DSN is absent — safe to call unconditionally.
 */
export function initSentry(): void {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) return;

  // Lazy import so the module loads cleanly when @sentry/node is not installed
  // (though it's always in package.json — this is defense-in-depth).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Sentry = require("@sentry/node") as typeof import("@sentry/node");

  const env =
    process.env.RAILWAY_ENVIRONMENT_NAME ??
    (process.env.NODE_ENV === "production" ? "production" : "development");

  Sentry.init({
    dsn,
    environment: env,
    release: process.env.RAILWAY_GIT_COMMIT_SHA,
    // Error-only: no performance monitoring. Do not set tracesSampleRate, not even to 0:
    // then Sentry still sends speed data for a request with a sampled sentry-trace header.
    beforeSend(event) {
      return scrubEvent(event);
    },
    beforeBreadcrumb(bc) {
      return scrubBreadcrumb(bc);
    },
  });

  _initialized = true;
  console.log(`[sentry] initialized env=${env} release=${process.env.RAILWAY_GIT_COMMIT_SHA ?? "unknown"}`);
}

/**
 * Capture an exception in Sentry.
 * No-op when Sentry is not initialized.
 */
export function captureException(
  err: unknown,
  context?: Record<string, unknown>,
): void {
  if (!_initialized) return;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Sentry = require("@sentry/node") as typeof import("@sentry/node");
  Sentry.captureException(err, context ? { extra: context } : undefined);
}

/** Export _resetForTest for use in test suite only. */
export function _resetSentryForTest(): void {
  _initialized = false;
}
