import { createAnalytics, readConsent, writeConsent, type Consent } from "@ssc/analytics";

const KEY = process.env.NEXT_PUBLIC_POSTHOG_KEY;

/** Without a key there is no banner, no footer link and no request. */
export const analyticsEnabled = Boolean(KEY);

export const SITE_PATHS = ["/", "/docs", "/privacy", "/security", "/terms"];

const analytics = createAnalytics({
  key: KEY,
  needsAccept: true,
  surface: { events: ["$pageview", "signup_link_clicked"], paths: SITE_PATHS, campaign: true },
});

/** The site is exported with trailing slashes: "/docs/" is "/docs". */
const pagePath = (pathname: string) => pathname.replace(/(.)\/$/, "$1");

export const trackPage = (pathname: string) => analytics.capture("$pageview", pagePath(pathname));
export const trackSignUpClick = () =>
  analytics.capture("signup_link_clicked", pagePath(window.location.pathname), { leavingPage: true });

// ── Banner state ──────────────────────────────────────────────────────────────

let reopened = false;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export type BannerState = "first-visit" | "reopened" | "closed";
export const bannerState = (): BannerState =>
  !analyticsEnabled ? "closed" : reopened ? "reopened" : readConsent() ? "closed" : "first-visit";
export const consentState = (): Consent | null => (analyticsEnabled ? readConsent() : null);

export function openCookieSettings(): void {
  reopened = true;
  notify();
}

export function choose(choice: Consent): void {
  writeConsent(choice);
  reopened = false;
  void analytics.consentChanged();
  notify();
}
