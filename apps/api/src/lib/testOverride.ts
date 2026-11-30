/**
 * testOverride — read an env-var override ONLY under the test harness.
 *
 * Returns the override value when ALL of the following hold:
 *   1. process.env.SSC_TEST === "1"  (server is running under the test harness)
 *   2. The env var is set
 *   3. The value parses to a finite integer >= 1
 *
 * Returns null otherwise, so the caller falls back to its production default.
 * This prevents non-numeric values (NaN hazard) and production leakage.
 */
export function testOverride(envVar: string): number | null {
  if (process.env.SSC_TEST !== "1") return null;
  const raw = process.env[envVar];
  if (!raw) return null;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 1 ? n : null;
}
