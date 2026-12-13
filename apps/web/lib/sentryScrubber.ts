/**
 * Privacy scrubber for Sentry events (web — client, server, edge).
 *
 * No runtime dependency on @sentry/nextjs so this module is fully
 * unit-testable with plain JS objects.
 *
 * Rules:
 *  - Authorization / Cookie / Set-Cookie headers -> [REDACTED]
 *  - Request body (data)   -> removed
 *  - Cookies field         -> removed
 *  - Env vars              -> removed
 *  - Query params named code/token/key/secret/password/otp/state -> [REDACTED]
 *  - Bearer / FlyV1 / fm2_ / ssc_ / sk_* / pk_* tokens -> [REDACTED]
 *  - Email addresses       -> [email]
 */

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
}

export interface ScrubbableBreadcrumb {
  message?: string;
  data?: Record<string, unknown>;
  category?: string;
}

const SENSITIVE_HEADERS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
]);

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
]);

export function scrubString(s: string): string {
  let out = s;
  out = out.replace(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g, "[email]");
  out = out.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]");
  out = out.replace(/FlyV1\s+\S+/g, "FlyV1 [REDACTED]");
  out = out.replace(/\b(fm2_|fo1_)[A-Za-z0-9+/=_\-]+/g, "$1[REDACTED]");
  out = out.replace(/\bsk_(test|live)_[A-Za-z0-9]+/g, "sk_$1_[REDACTED]");
  out = out.replace(/\bpk_(test|live)_[A-Za-z0-9]+/g, "pk_$1_[REDACTED]");
  out = out.replace(/\bssc_[A-Za-z0-9_\-]+/g, "ssc_[REDACTED]");
  return out;
}

function scrubQueryString(
  qs: string | Record<string, string> | Array<[string, string]>,
): string | Record<string, string> | Array<[string, string]> {
  if (typeof qs === "string") {
    return qs.replace(/([?&])([^=&]+)=([^&]*)/g, (_full, sep, name, _value) =>
      SENSITIVE_PARAMS.has(name.toLowerCase()) ? `${sep}${name}=[REDACTED]` : `${sep}${name}=${_value}`,
    );
  }
  if (Array.isArray(qs)) {
    return qs.map(([k, v]) =>
      SENSITIVE_PARAMS.has(k.toLowerCase()) ? [k, "[REDACTED]"] : [k, v],
    ) as Array<[string, string]>;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(qs)) {
    out[k] = SENSITIVE_PARAMS.has(k.toLowerCase()) ? "[REDACTED]" : v;
  }
  return out;
}

export function scrubEvent<T extends ScrubbableEvent>(event: T): T {
  const req = event.request;
  if (req) {
    if (req.headers) {
      const h: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        h[k] = SENSITIVE_HEADERS.has(k.toLowerCase()) ? "[REDACTED]" : v;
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
  return event;
}

export function scrubBreadcrumb<T extends ScrubbableBreadcrumb>(bc: T): T {
  const out = { ...bc };
  if (typeof bc.message === "string") {
    (out as ScrubbableBreadcrumb).message = scrubString(bc.message);
  }
  if (bc.data) {
    const d: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(bc.data)) {
      d[k] = typeof v === "string" ? scrubString(v) : v;
    }
    (out as ScrubbableBreadcrumb).data = d;
  }
  return out;
}
