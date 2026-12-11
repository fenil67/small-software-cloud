-- Email one-time passcodes for proxy sign-in without a Utir account.
-- Stores only the SHA-256 hash of the 6-digit code, never the plaintext.

CREATE TABLE email_otps (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id       UUID        NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  email        TEXT        NOT NULL,
  code_hash    TEXT        NOT NULL,
  expires_at   TIMESTAMPTZ NOT NULL,
  attempts     INT         NOT NULL DEFAULT 0,
  consumed_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Fast lookup by app+email to find the latest active OTP
CREATE INDEX email_otps_app_email_idx
  ON email_otps(app_id, email, created_at DESC);

-- Partial index on expires_at for reaper cleanup (unconsumed rows only)
CREATE INDEX email_otps_expires_at_idx
  ON email_otps(expires_at)
  WHERE consumed_at IS NULL;
