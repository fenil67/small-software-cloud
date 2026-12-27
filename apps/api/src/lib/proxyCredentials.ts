/**
 * Proxy credential helpers — live/pending model.
 *
 * issueProxyTokenForFirstDeploy(appId)
 *   Upserts token_hash and clears pending_token_hash.  Used for brand-new apps
 *   and recreates where there is no "currently running" machine to protect.
 *
 * issueProxyTokenForRedeploy(appId)
 *   Writes the new hash to pending_token_hash only.  The live token_hash is left
 *   untouched so the running machine continues to authenticate while the new image
 *   is being built and pushed.
 *
 * resolveProxyToken(token)
 *   Accepts token_hash OR pending_token_hash — no expiry check.
 *   Returns the app_id, or null if neither matches.
 *
 * promotePendingToken(appId)
 *   Atomically moves pending_token_hash → token_hash and NULLs pending.
 *   Called once the new machine is confirmed running the new image.
 *
 * clearPendingToken(appId)
 *   NULLs pending_token_hash without touching token_hash.
 *   Called when a build fails before the new image was deployed (the live token
 *   must remain valid).
 *
 * All tokens carry the "sscp_" prefix.  Plaintext is returned once from the
 * issue helpers and must never be logged or stored.
 */

import crypto from "crypto";
import { pool } from "../db";

const PREFIX = "sscp_";

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/** Brand-new app or recreate: set token_hash directly, clear any pending. */
export async function issueProxyTokenForFirstDeploy(appId: string): Promise<string> {
  const raw = crypto.randomBytes(32).toString("base64url");
  const token = PREFIX + raw;
  const hash = hashToken(token);
  await pool.query(
    `INSERT INTO proxy_credentials (app_id, token_hash, pending_token_hash)
     VALUES ($1, $2, NULL)
     ON CONFLICT (app_id) DO UPDATE
       SET token_hash         = EXCLUDED.token_hash,
           pending_token_hash = NULL,
           rotated_at         = now()`,
    [appId, hash],
  );
  return token;
}

/** Normal redeploy: stage the new token in pending_token_hash; live token unchanged. */
export async function issueProxyTokenForRedeploy(appId: string): Promise<string> {
  const raw = crypto.randomBytes(32).toString("base64url");
  const token = PREFIX + raw;
  const hash = hashToken(token);
  await pool.query(
    `UPDATE proxy_credentials
     SET pending_token_hash = $2,
         rotated_at         = now()
     WHERE app_id = $1`,
    [appId, hash],
  );
  return token;
}

/** Accepts the current live token OR the pending token (no expiry). */
export async function resolveProxyToken(token: string): Promise<string | null> {
  if (!token.startsWith(PREFIX)) return null;
  const hash = hashToken(token);
  const { rows } = await pool.query<{ app_id: string }>(
    `SELECT app_id FROM proxy_credentials
     WHERE token_hash = $1
        OR pending_token_hash = $1`,
    [hash],
  );
  return rows[0]?.app_id ?? null;
}

/** Promote pending → live once the new machine is confirmed running the new image. */
export async function promotePendingToken(appId: string): Promise<void> {
  await pool.query(
    `UPDATE proxy_credentials
     SET token_hash         = pending_token_hash,
         pending_token_hash = NULL
     WHERE app_id = $1
       AND pending_token_hash IS NOT NULL`,
    [appId],
  );
}

/** Clear the pending token (build failed before new image deployed; live token stays). */
export async function clearPendingToken(appId: string): Promise<void> {
  await pool.query(
    `UPDATE proxy_credentials
     SET pending_token_hash = NULL
     WHERE app_id = $1`,
    [appId],
  );
}
