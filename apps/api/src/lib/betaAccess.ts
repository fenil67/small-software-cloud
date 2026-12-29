import type { PoolClient } from "pg";

/**
 * "Last updated" of utir.dev/terms and utir.dev/privacy. Change all three together.
 * A new value makes everyone accept again on their next dashboard visit.
 */
export const POLICY_VERSION = "2026-12-29";

/** EU, EEA, UK, Switzerland and territories. Same list in apps/web/lib/beta-countries.ts (tested). */
export const BLOCKED_COUNTRIES: ReadonlySet<string> = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE",
  "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
  "IS", "LI", "NO", "GB", "CH",
  "AX", "GF", "GP", "MQ", "RE", "YT", "MF", "GI", "GG", "JE", "IM",
]);

/** Thrown by ensureOrg; the error middleware answers 403 with this code and message. */
export class BetaAccessRequiredError extends Error {
  readonly code = "beta_access_required";
  constructor() {
    super("Utir is in private beta. Request access to create a workspace.");
    this.name = "BetaAccessRequiredError";
  }
}

/** Removes everything the beta form stored about these (lowercase) addresses. */
export async function deleteBetaData(client: PoolClient, emails: string[]): Promise<void> {
  await client.query("DELETE FROM beta_requests WHERE email = ANY($1::text[])", [emails]);
  await client.query("DELETE FROM beta_codes WHERE email = ANY($1::text[])", [emails]);
  await client.query("DELETE FROM email_outbox WHERE kind = 'beta_approved' AND to_email = ANY($1::text[])", [emails]);
}
