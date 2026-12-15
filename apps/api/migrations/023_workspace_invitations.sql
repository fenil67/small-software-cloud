-- 023_workspace_invitations.sql
--
-- Additive migration.
--
-- New table: workspace_invitations
--   Stores ALL pending invitations regardless of whether the invitee already has
--   a Clerk account ('own' kind) or is brand-new to Clerk ('clerk' kind).
--   This makes the two invite paths indistinguishable to inviters.
--
-- email_outbox: add workspace_invite_id column so the outbox sender can build
--   the workspace-invite email body from the workspace_invitations row.

CREATE TABLE workspace_invitations (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id               UUID        NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  email                TEXT        NOT NULL,
  role                 TEXT        NOT NULL DEFAULT 'org:member'
                                   CHECK (role IN ('org:admin','org:member')),
  -- invited_by stores users.id; nullable so backfilled rows need not map to our users table.
  -- No FK constraint follows the activity_events pattern (avoids blocking user deletion;
  -- workspace_invitations rows cascade-delete via org anyway).
  invited_by           UUID,
  -- Denormalized at invite time so the email outbox sender needs no extra lookups
  invited_by_name      TEXT        NOT NULL DEFAULT '',
  invited_by_email     TEXT        NOT NULL DEFAULT '',
  workspace_name       TEXT        NOT NULL DEFAULT '',
  status               TEXT        NOT NULL DEFAULT 'pending'
                                   CHECK (status IN ('pending','accepted','declined','revoked','expired')),
  -- Routing: 'own' = we manage membership directly; 'clerk' = Clerk ticket flow for new accounts
  kind                 TEXT        NOT NULL DEFAULT 'own'
                                   CHECK (kind IN ('own','clerk')),
  -- Stores the Clerk inv_xxx ID for 'clerk'-kind rows so we can revoke/resend via Clerk API.
  -- NULL for 'own'-kind rows.
  clerk_invitation_id  TEXT,
  expires_at           TIMESTAMPTZ NOT NULL DEFAULT now() + INTERVAL '7 days',
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  responded_at         TIMESTAMPTZ
);

-- One active pending invite per (org, email).
-- Prevents duplicate pending invitations for the same address.
CREATE UNIQUE INDEX workspace_invitations_pending_uniq
  ON workspace_invitations (org_id, email)
  WHERE status = 'pending';

-- Org-level lookup (admin list view + cascade-delete check)
CREATE INDEX workspace_invitations_org_idx   ON workspace_invitations (org_id);

-- Invitee lookup for GET /my-invitations
CREATE INDEX workspace_invitations_email_pending_idx
  ON workspace_invitations (email)
  WHERE status = 'pending';

-- Extend email_outbox so the sender can retrieve template data for workspace invites
ALTER TABLE email_outbox
  ADD COLUMN workspace_invite_id UUID
    REFERENCES workspace_invitations(id) ON DELETE SET NULL;
