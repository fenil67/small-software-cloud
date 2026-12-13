import * as Sentry from "@sentry/nextjs";
import { scrubEvent, scrubBreadcrumb } from "./lib/sentryScrubber";

const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;
if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.NEXT_PUBLIC_RAILWAY_ENVIRONMENT_NAME ?? "development",
    release: process.env.NEXT_PUBLIC_RAILWAY_GIT_COMMIT_SHA,
    tracesSampleRate: 0.1,
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0,
    beforeSend(event) {
      return scrubEvent(event);
    },
    beforeBreadcrumb(bc) {
      return scrubBreadcrumb(bc);
    },
  });
}
