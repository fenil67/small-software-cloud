import * as Sentry from "@sentry/nextjs";
import { scrubEvent, scrubBreadcrumb } from "./lib/sentryScrubber";

const dsn = process.env.SENTRY_DSN;
if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.RAILWAY_ENVIRONMENT_NAME ?? "development",
    release: process.env.RAILWAY_GIT_COMMIT_SHA,
    tracesSampleRate: 0.1,
    // Without "static", Sentry 11 streams spans and never calls beforeSendTransaction.
    traceLifecycle: "static",
    beforeSend(event) {
      return scrubEvent(event);
    },
    beforeSendTransaction(event) {
      return scrubEvent(event);
    },
    beforeBreadcrumb(bc) {
      return scrubBreadcrumb(bc);
    },
  });
}
