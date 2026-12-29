-- Invite-only beta: requests, their email codes, and who may create a workspace.
-- Additive. No table rewrite and no long lock: a constant default is metadata only.

CREATE TABLE beta_requests (
  id                 UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  first_name         TEXT        NOT NULL,
  last_name          TEXT        NOT NULL,
  email              TEXT        NOT NULL UNIQUE CHECK (email = lower(email)),
  email_verified_at  TIMESTAMPTZ NOT NULL,
  phone_e164         TEXT        NOT NULL,
  phone_country      TEXT        NOT NULL,
  phone_verified     BOOLEAN     NOT NULL DEFAULT false,
  building           TEXT        NOT NULL,
  ai_tool            TEXT        NOT NULL,
  company            TEXT,
  age_confirmed_at   TIMESTAMPTZ NOT NULL,
  terms_accepted_at  TIMESTAMPTZ NOT NULL,
  policy_version     TEXT        NOT NULL,
  contact_consent_at TIMESTAMPTZ,
  status             TEXT        NOT NULL DEFAULT 'pending'
                                 CHECK (status IN ('pending','approved','declined')),
  decided_at         TIMESTAMPTZ,
  decided_by         UUID        REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX beta_requests_created_idx ON beta_requests (created_at DESC);

-- Same pattern as email_otps (022): only an HMAC of the code is stored.
CREATE TABLE beta_codes (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  email       TEXT        NOT NULL,
  code_hash   TEXT        NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  attempts    INT         NOT NULL DEFAULT 0,
  consumed_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX beta_codes_email_idx   ON beta_codes (email, created_at DESC);
CREATE INDEX beta_codes_expires_idx ON beta_codes (expires_at);

-- Everyone who has an account now keeps the right to create workspaces: existing
-- rows get true, rows inserted from here on get false.
ALTER TABLE users ADD COLUMN can_create_workspace BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE users ALTER COLUMN can_create_workspace SET DEFAULT false;
