/**
 * Privacy scrubber for Sentry events.
 *
 * Uses minimal local interfaces so this module has NO runtime dependency on
 * @sentry/node — it is fully unit-testable with plain JS objects.
 *
 * Rules:
 *  - Authorization / Cookie / Set-Cookie / X-API-Key headers -> [REDACTED]
 *  - Request body (data)   -> removed
 *  - Cookies field         -> removed
 *  - Env vars              -> removed
 *  - Query params named code/token/key/secret/password/otp/state/api_key/ticket/redirect_url/__clerk* -> [REDACTED]
 *  - Bearer / FlyV1 / fm2_ / ssc_ / sk_* / pk_* tokens in strings -> [REDACTED]
 *  - Email addresses       -> [email]
 *  - The page address, error texts, and the names, URLs and headers of spans follow the same rules
 */

// Minimal Sentry-compatible interfaces (no @sentry/node import needed)

export interface ScrubbableRequest {
  url?: string;
  method?: string;
  data?: unknown;
  query_string?: string | Record<string, string> | Array<[string, string]>;
  cookies?: Record<string, string>;
  env?: Record<string, string>;
  headers?: Record<string, string>;
}

export interface ScrubbableEvent {
  request?: ScrubbableRequest;
  user?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  message?: string;
  exception?: { values?: Array<{ value?: string }> };
  /** The name: a route, or the page address. */
  transaction?: string;
  contexts?: { trace?: { data?: Record<string, unknown> } };
  spans?: Array<{ description?: string; data?: Record<string, unknown> }>;
}

export interface ScrubbableBreadcrumb {
  message?: string;
  data?: Record<string, unknown>;
  category?: string;
}

/** Header names (lower-case) whose values are fully redacted. */
const SENSITIVE_HEADERS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-proxy-token",
]);

/** Query / body param names whose values are fully redacted. */
const SENSITIVE_PARAMS = new Set([
  "code",
  "token",
  "key",
  "secret",
  "password",
  "otp",
  "state",
  "api_key",
  "access_token",
  "refresh_token",
  "ticket",
  "redirect_url", // holds a whole URL, with its own parameters
]);

const isSensitiveParam = (name: string) => SENSITIVE_PARAMS.has(name.toLowerCase()) || /^__clerk/i.test(name);

/**
 * Replaces known secret patterns and email addresses in an arbitrary string.
 * Never returns null — always returns a (possibly modified) string.
 */
export function scrubString(s: string): string {
  let out = s;

  // Email addresses -> [email]
  out = out.replace(/[a-zA-Z0-9._%+\-]+(?:@|%40)[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g, "[email]");

  // Bearer <token>
  out = out.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]");

  // FlyV1 <token>
  out = out.replace(/FlyV1\s+\S+/g, "FlyV1 [REDACTED]");

  // Fly short-lived token prefixes: fm2_, fo1_
  out = out.replace(/\b(fm2_|fo1_)[A-Za-z0-9+/=_\-]+/g, "$1[REDACTED]");

  // Clerk secret and publishable keys
  out = out.replace(/\bsk_(test|live)_[A-Za-z0-9]+/g, "sk_$1_[REDACTED]");
  out = out.replace(/\bpk_(test|live)_[A-Za-z0-9]+/g, "pk_$1_[REDACTED]");

  // Platform API keys (ssc_ prefix, base64url body)
  out = out.replace(/\bssc_[A-Za-z0-9_\-]+/g, "ssc_[REDACTED]");

  return out;
}

/** scrubString, plus the sensitive parameters of a URL or a bare query string. */
function scrubUrl(s: string): string {
  return scrubString(s.replace(/(^|[?&#])([^=&?#\s]+)=([^&#\s]*)/g, (full, sep, name) =>
    isSensitiveParam(name) ? `${sep}${name}=[REDACTED]` : full,
  ));
}

/** Span attributes, such as url.full, http.query and http.request.header.x_api_key. */
function scrubAttributes(data: Record<string, unknown>): Record<string, unknown> {
  const scrub = (v: unknown): unknown => typeof v === "string" ? scrubUrl(v) : Array.isArray(v) ? v.map(scrub) : v;
  return Object.fromEntries(Object.entries(data).map(([k, v]) => {
    const isHeader = k.toLowerCase().replace(/_/g, "-").split(".").some((part) => SENSITIVE_HEADERS.has(part));
    return [k, isHeader ? "[REDACTED]" : scrub(v)];
  }));
}

function scrubQueryString(
  qs: string | Record<string, string> | Array<[string, string]>,
): string | Record<string, string> | Array<[string, string]> {
  if (typeof qs === "string") return scrubUrl(qs);

  if (Array.isArray(qs)) {
    return qs.map(([k, v]) =>
      isSensitiveParam(k) ? [k, "[REDACTED]"] : [k, v],
    ) as Array<[string, string]>;
  }

  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(qs)) {
    out[k] = isSensitiveParam(k) ? "[REDACTED]" : v;
  }
  return out;
}

/**
 * beforeSend callback: scrubs PII and secrets from a Sentry event.
 * Returns the modified event (never null — dropping is the caller's decision).
 */
export function scrubEvent<T extends ScrubbableEvent>(event: T): T {
  const req = event.request;
  if (req) {
    if (req.headers) {
      const h: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        h[k] = SENSITIVE_HEADERS.has(k.toLowerCase()) ? "[REDACTED]" : scrubUrl(String(v));
      }
      (event as ScrubbableEvent).request = { ...req, headers: h };
    }

    if (req.data !== undefined) {
      (event as ScrubbableEvent).request = { ...(event as ScrubbableEvent).request!, data: undefined };
    }

    if (req.cookies !== undefined) {
      (event as ScrubbableEvent).request = { ...(event as ScrubbableEvent).request!, cookies: undefined };
    }

    if (req.env !== undefined) {
      (event as ScrubbableEvent).request = { ...(event as ScrubbableEvent).request!, env: undefined };
    }

    if (typeof req.url === "string") {
      (event as ScrubbableEvent).request = { ...(event as ScrubbableEvent).request!, url: scrubUrl(req.url) };
    }

    if (req.query_string !== undefined) {
      (event as ScrubbableEvent).request = {
        ...(event as ScrubbableEvent).request!,
        query_string: scrubQueryString(req.query_string),
      };
    }
  }

  if (typeof event.message === "string") {
    (event as ScrubbableEvent).message = scrubString(event.message);
  }
  for (const e of event.exception?.values ?? []) {
    if (typeof e.value === "string") e.value = scrubUrl(e.value);
  }
  if (typeof event.transaction === "string") (event as ScrubbableEvent).transaction = scrubUrl(event.transaction);
  const trace = event.contexts?.trace;
  if (trace?.data) trace.data = scrubAttributes(trace.data);
  for (const span of event.spans ?? []) {
    if (typeof span.description === "string") span.description = scrubUrl(span.description);
    if (span.data) span.data = scrubAttributes(span.data);
  }

  return event;
}

/**
 * beforeBreadcrumb callback: scrubs PII from a Sentry breadcrumb.
 * Returns the modified breadcrumb (never null).
 */
export function scrubBreadcrumb<T extends ScrubbableBreadcrumb>(bc: T): T {
  const out = { ...bc };
  if (typeof bc.message === "string") {
    (out as ScrubbableBreadcrumb).message = scrubString(bc.message);
  }
  if (bc.data) {
    const d: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(bc.data)) {
      d[k] = typeof v === "string" ? scrubUrl(v) : v;
    }
    (out as ScrubbableBreadcrumb).data = d;
  }
  return out;
}
