/**
 * Resolves the CSP HTTP header name from the CSP_MODE env var.
 *
 * "report"  (or unset) → "Content-Security-Policy-Report-Only"
 * "enforce"            → "Content-Security-Policy"
 * anything else        → "Content-Security-Policy-Report-Only" + console.warn
 */
export function resolveCspHeaderName(
  mode: string | undefined,
  warn: (msg: string) => void = console.warn,
): string {
  if (!mode || mode === "report") {
    return "Content-Security-Policy-Report-Only";
  }
  if (mode === "enforce") {
    return "Content-Security-Policy";
  }
  warn(
    `[CSP] Unknown CSP_MODE="${mode}" — expected "report" or "enforce". Falling back to report-only.`,
  );
  return "Content-Security-Policy-Report-Only";
}
