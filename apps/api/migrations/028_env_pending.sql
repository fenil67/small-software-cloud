-- Env var changes saved (staged on Fly) but not live in the app yet. Names only, never values.
-- A row is written with every set/unset and removed once an apply or a deploy has
-- put that change live. change_id is new on every change, so a change made while an
-- apply or deploy is running stays pending.
-- New empty table: no rewrite, no long lock. Changes staged before this migration are not known.
CREATE TABLE app_env_pending (
  app_id    UUID NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  name      TEXT NOT NULL,
  change_id UUID NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY (app_id, name)
);
