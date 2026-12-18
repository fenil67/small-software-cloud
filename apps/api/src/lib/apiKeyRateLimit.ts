/**
 * Sliding-window rate limit for API key authenticated requests.
 * 300 requests per 60-second window per API key.
 *
 * The window is not a true sliding window — it resets when the
 * current time is at least WINDOW_MS after windowStart.
 */

interface Window { count: number; windowStart: number }

const _windows = new Map<string, Window>();
const LIMIT = 300;
const WINDOW_MS = 60_000;

export interface RateLimitResult {
  limited: boolean;
  retryAfterSeconds: number;
}

export function checkApiKeyRateLimit(keyId: string): RateLimitResult {
  const now = Date.now();
  const entry = _windows.get(keyId);
  if (!entry || now - entry.windowStart >= WINDOW_MS) {
    _windows.set(keyId, { count: 1, windowStart: now });
    return { limited: false, retryAfterSeconds: 0 };
  }
  entry.count++;
  if (entry.count > LIMIT) {
    const retryAfterSeconds = Math.ceil((WINDOW_MS - (now - entry.windowStart)) / 1000);
    return { limited: true, retryAfterSeconds };
  }
  return { limited: false, retryAfterSeconds: 0 };
}

export function _resetApiKeyRateLimitForTest(): void {
  _windows.clear();
}
