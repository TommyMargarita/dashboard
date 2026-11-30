-- The albums and photos tables already exist in the configured D1 database.
-- This adds shared authentication rate limits and the owner action audit log.
CREATE TABLE IF NOT EXISTS auth_attempts (
  key TEXT PRIMARY KEY NOT NULL,
  window_started INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS admin_audit_log (
  id TEXT PRIMARY KEY NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  album_id TEXT NOT NULL,
  photo_id TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_audit_log_created_at ON admin_audit_log(created_at);
