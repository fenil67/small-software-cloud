-- Persistent storage (one Fly volume per app) and 7-day soft delete.
-- volume_id           = the Fly volume mounted by the app's last successful deploy (NULL = none).
-- machines_stopped_at = when a deleted app's machines were confirmed stopped (NULL = reaper retries).
-- fly_purged_at       = when a deleted app's Fly app and volume were destroyed.
-- Adds nullable columns only: no table rewrite, no long lock, no data change.
ALTER TABLE apps
  ADD COLUMN IF NOT EXISTS volume_id           TEXT,
  ADD COLUMN IF NOT EXISTS machines_stopped_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS fly_purged_at       TIMESTAMPTZ;
