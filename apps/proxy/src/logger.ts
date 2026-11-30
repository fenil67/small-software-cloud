/**
 * All proxy log output flows through here so every line is prefixed with
 * PROXY_LOG_PREFIX.  The ingest endpoint (apps/api/src/routes/logIngest.ts)
 * silently drops any line that starts with this prefix, preventing proxy
 * health-check and access logs from appearing in customer runtime logs.
 *
 * The two constants MUST stay identical — a test in proxy.test.ts asserts it.
 */

/** Must equal PROXY_LOG_PREFIX in apps/api/src/routes/logIngest.ts */
export const PROXY_LOG_PREFIX = '[ssc-proxy] ';

export function log(msg: string): void {
  console.log(PROXY_LOG_PREFIX + msg);
}

export function logError(msg: string): void {
  console.error(PROXY_LOG_PREFIX + msg);
}
