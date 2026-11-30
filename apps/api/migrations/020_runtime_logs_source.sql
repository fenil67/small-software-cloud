-- app_runtime_logs: add source column to distinguish customer output ('app')
-- from Fly platform lines ('platform').
-- Default 'app' so existing rows and old ingesters are unaffected.
ALTER TABLE app_runtime_logs
  ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'app';

-- Index for the common filtered query (source='app' only, newest first).
CREATE INDEX IF NOT EXISTS app_runtime_logs_app_id_source_id_idx
  ON app_runtime_logs(app_id, source, id DESC);
