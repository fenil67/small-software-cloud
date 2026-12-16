-- 024_invite_email_case.sql
--
-- Additive migration.
--
-- Problem: migration 023 created workspace_invitations_pending_uniq on
-- (org_id, email) with a plain TEXT comparison.  Postgres TEXT equality is
-- case-sensitive, so 'alice@test.com' and 'Alice@test.com' would both be
-- accepted, breaking the "one pending invite per address" invariant.
--
-- New paths always call .trim().toLowerCase() before INSERT, but Clerk-kind
-- rows backfilled via convert-clerk-invitations.ts may carry mixed-case emails
-- as Clerk returned them.
--
-- Fix:
--   1. Normalise every existing email column value to lower-case.
--   2. For any (org_id, lower(email)) pair that has more than one pending row
--      (duplicates), keep the newest one and mark older rows 'revoked'.
--   3. Drop the old case-sensitive index and email lookup index.
--   4. Recreate both indexes using lower(email) so the constraint and scans
--      are case-insensitive going forward.

-- 1. Normalise existing emails to lowercase.
UPDATE workspace_invitations
   SET email = lower(email)
 WHERE email != lower(email);

-- 2. Revoke older duplicate-pending rows, keeping the newest per (org_id, lower(email)).
UPDATE workspace_invitations
   SET status = 'revoked', responded_at = now()
 WHERE id IN (
   SELECT id
   FROM (
     SELECT id,
            row_number() OVER (
              PARTITION BY org_id, lower(email)
              ORDER BY created_at DESC
            ) AS rn
     FROM workspace_invitations
     WHERE status = 'pending'
   ) sub
   WHERE rn > 1
 );

-- 3. Drop old indexes.
DROP INDEX IF EXISTS workspace_invitations_pending_uniq;
DROP INDEX IF EXISTS workspace_invitations_email_pending_idx;

-- 4. Recreate with lower(email) so the constraint is case-insensitive.
CREATE UNIQUE INDEX workspace_invitations_pending_uniq
  ON workspace_invitations (org_id, lower(email))
  WHERE status = 'pending';

CREATE INDEX workspace_invitations_email_pending_idx
  ON workspace_invitations (lower(email))
  WHERE status = 'pending';
