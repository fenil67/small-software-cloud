-- Migration 021: add public_value column to app_env_vars
-- Public env vars (VITE_, REACT_APP_, NEXT_PUBLIC_, PUBLIC_ prefixes) have
-- their value stored here so it can be injected as a Docker --build-arg.
-- Non-public vars stay Fly-only; their public_value is NULL.

ALTER TABLE app_env_vars ADD COLUMN public_value TEXT NULL;

ALTER TABLE app_env_vars ADD CONSTRAINT app_env_vars_public_value_prefix
  CHECK (
    public_value IS NULL
    OR name ~ '^(VITE_|REACT_APP_|NEXT_PUBLIC_|PUBLIC_)'
  );
