import type { PoolClient } from "pg";

/** "Last updated" of utir.dev/terms and utir.dev/privacy. Change all three together. */
export const POLICY_VERSION = "2026-12-28";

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
