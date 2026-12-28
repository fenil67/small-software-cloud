/**
 * The two first-party cookies, shared by utir.dev and app.utir.dev:
 *   utir-consent    the visitor's choice, nothing else
 *   utir-analytics  random visitor id (or users.id) + session, only after Accept
 *
 * Staging also lives under .utir.dev, so the browser sends it production's
 * cookies. Its own have other names, and it never reads production's.
 */

export type Environment = "production" | "staging";
export type Consent = "accepted" | "declined";

const YEAR_SECONDS = 365 * 24 * 60 * 60;

export function currentEnvironment(): Environment {
  return ["utir.dev", "www.utir.dev", "app.utir.dev"].includes(window.location.hostname) ? "production" : "staging";
}

const cookieName = (base: string) => (currentEnvironment() === "production" ? base : `${base}-staging`);
const CONSENT = "utir-consent";
const IDENTITY = "utir-analytics";

function read(base: string): string | null {
  const prefix = `${cookieName(base)}=`;
  const found = document.cookie.split("; ").find((c) => c.startsWith(prefix));
  return found ? found.slice(prefix.length) : null;
}

function write(base: string, value: string, maxAge = YEAR_SECONDS): void {
  const { hostname, protocol } = window.location;
  const domain = hostname === "utir.dev" || hostname.endsWith(".utir.dev") ? "; Domain=.utir.dev" : "";
  const secure = protocol === "https:" ? "; Secure" : "";
  document.cookie = `${cookieName(base)}=${value}; Path=/; Max-Age=${maxAge}; SameSite=Lax${domain}${secure}`;
}

export function readConsent(): Consent | null {
  const v = read(CONSENT);
  return v === "accepted" || v === "declined" ? v : null;
}

export const writeConsent = (choice: Consent): void => write(CONSENT, choice);

export interface Identity {
  id: string;
  /** True when id is our users.id, false when it is a random visitor id. */
  identified: boolean;
  sessionId?: string;
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const UUID_RE = new RegExp(`^${UUID}$`);
const IDENTITY_RE = new RegExp(`^(${UUID})\\.([ui])\\.(${UUID})\\.(\\d+)$`);
const SESSION_IDLE_MS = 30 * 60 * 1000; // posthog-js default
const SESSION_MAX_MS = 24 * 60 * 60 * 1000; // PostHog rejects longer sessions

/** A UUID v7 starts with its creation time in milliseconds. */
const createdAt = (uuidV7: string) => parseInt(uuidV7.replace("-", "").slice(0, 12), 16);

export function readIdentity(now = Date.now()): Identity | null {
  const m = IDENTITY_RE.exec(read(IDENTITY) ?? "");
  if (!m) return null;
  const live = now - Number(m[4]) < SESSION_IDLE_MS && now - createdAt(m[3]) < SESSION_MAX_MS;
  return { id: m[1], identified: m[2] === "i", ...(live ? { sessionId: m[3] } : {}) };
}

export function writeIdentity(identity: Identity & { sessionId: string }): void {
  write(IDENTITY, `${identity.id}.${identity.identified ? "i" : "u"}.${identity.sessionId}.${Date.now()}`);
}

export const deleteIdentity = (): void => write(IDENTITY, "", 0);
