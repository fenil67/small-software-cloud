-- Add error_code and app_startup_logs to deployments.
-- error_code: machine-readable failure code (e.g. "app_crashed", "app_not_responding")
-- app_startup_logs: last 20 app-source log lines captured during the startup watch window

ALTER TABLE deployments
  ADD COLUMN IF NOT EXISTS error_code TEXT,
  ADD COLUMN IF NOT EXISTS app_startup_logs TEXT[];
