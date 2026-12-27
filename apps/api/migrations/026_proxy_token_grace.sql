-- Migration 026: replace grace-period columns with a live/pending model.
-- token_hash      = the token on the currently-running machine (never NULL after first deploy).
-- pending_token_hash = the new token staged during a redeploy, promoted once the
--                     new image is confirmed running (nullable, no expiry).
ALTER TABLE proxy_credentials
  DROP COLUMN IF EXISTS previous_token_hash,
  DROP COLUMN IF EXISTS previous_valid_until;
ALTER TABLE proxy_credentials
  ADD COLUMN IF NOT EXISTS pending_token_hash TEXT;
