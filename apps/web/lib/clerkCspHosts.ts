/**
 * Derive the Clerk Frontend API host from NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY.
 *
 * Key format: pk_test_<base64> or pk_live_<base64>
 * The base64 payload decodes to "<host>$"; we strip the trailing "$".
 *
 * Returns null (and the caller should fall back to the static host list) when
 * the key is absent, malformed, or the payload cannot be decoded.
 */

export interface ClerkHostInfo {
  /** The Clerk Frontend API hostname, e.g. "correct-lion-5.clerk.accounts.dev" */
  host: string;
  /** true for pk_test_ keys (development instances), false for pk_live_ */
  isDev: boolean;
}

export function clerkHostFromKey(key: string | undefined): ClerkHostInfo | null {
  if (!key) return null;
  const match = /^pk_(test|live)_([A-Za-z0-9+/=]+)$/.exec(key);
  if (!match) return null;
  const isDev = match[1] === "test";
  let decoded: string;
  try {
    decoded = Buffer.from(match[2], "base64").toString("utf8");
  } catch {
    return null;
  }
  if (!decoded.endsWith("$")) return null;
  const host = decoded.slice(0, -1);
  // Reject empty strings or payloads with whitespace (would break CSP header)
  if (!host || /[\s]/.test(host)) return null;
  return { host, isDev };
}
