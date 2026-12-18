CREATE TABLE IF NOT EXISTS devices (
  device_id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  client_name TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  host_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  paired_at BIGINT NOT NULL,
  last_seen_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  revoked_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_devices_token_hash ON devices (token_hash);
CREATE INDEX IF NOT EXISTS idx_devices_client_id ON devices (client_id);
