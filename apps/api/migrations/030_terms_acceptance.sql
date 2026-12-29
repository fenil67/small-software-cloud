-- When each user confirmed being 18+ and accepted the Terms and Privacy Policy, and which version.
-- Nullable columns without a default: no table rewrite, no data change.
ALTER TABLE users
  ADD COLUMN age_confirmed_at  TIMESTAMPTZ,
  ADD COLUMN terms_accepted_at TIMESTAMPTZ,
  ADD COLUMN policy_version    TEXT;
