import { createAnalytics } from "@ssc/analytics";

/**
 * Every page, as its route pattern. A test compares this with the app folder.
 * Real paths are never sent: they hold ids, and URLs can hold Clerk tickets.
 */
export const ROUTES = [
  "/accept-invite",
  "/admin",
  "/admin/activity",
  "/admin/apps",
  "/admin/beta",
  "/admin/users",
  "/admin/workspaces",
  "/apps",
  "/apps/[id]",
  "/invitations",
  "/keys",
  "/onboarding",
  "/pending-invitations",
  "/request-access",
  "/settings",
  "/sign-in",
  "/sign-up",
  "/sso-callback",
];

/** The pattern for a path, or null when no page matches (nothing is sent). */
export function routePattern(pathname: string): string | null {
  if (ROUTES.includes(pathname)) return pathname;
  return /^\/apps\/[^/]+$/.test(pathname) ? "/apps/[id]" : null;
}

export const analytics = createAnalytics({
  key: process.env.NEXT_PUBLIC_POSTHOG_KEY,
  needsAccept: false,
  surface: { events: ["$pageview", "$identify"], paths: ROUTES, campaign: false },
});
