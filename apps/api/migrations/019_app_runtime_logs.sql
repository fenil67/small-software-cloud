-- app_runtime_logs: per-app runtime log lines shipped by Fly Log Shipper (Vector).
-- Lines are inserted by POST /internal/logs/ingest and read by
-- GET /v1/apps/:id/runtime-logs (cursor pagination) and
-- GET /v1/apps/:id/runtime-logs/stream (SSE tail).
-- Rows are deleted by the reaper after 30 days or when an app exceeds the 100 MB cap.
CREATE TABLE IF NOT EXISTS app_runtime_logs (
  id         BIGSERIAL   PRIMARY KEY,
  app_id     UUID        NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  ts         TIMESTAMPTZ NOT NULL,
  instance   TEXT,
  region     TEXT,
  level      TEXT,
  line       TEXT        NOT NULL,
  bytes      INT         NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Cursor-based read (newest first) and SSE tail (oldest new first).
CREATE INDEX IF NOT EXISTS app_runtime_logs_app_id_id_idx
  ON app_runtime_logs(app_id, id DESC);

-- Reaper's DELETE WHERE created_at < now() - INTERVAL '30 days'.
CREATE INDEX IF NOT EXISTS app_runtime_logs_created_at_idx
  ON app_runtime_logs(created_at);
