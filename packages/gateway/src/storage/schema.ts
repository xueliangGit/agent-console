export const PG_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS hosts (
  host_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  os TEXT NOT NULL,
  arch TEXT NOT NULL,
  agent_version TEXT NOT NULL,
  status TEXT NOT NULL,
  last_seen_at BIGINT NOT NULL,
  owner_id TEXT,
  tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  channel TEXT NOT NULL DEFAULT 'stable',
  revoked_at BIGINT,
  clock_skew_ms BIGINT,
  token_hash TEXT NOT NULL UNIQUE,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  title TEXT NOT NULL,
  project_id TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  last_seq BIGINT NOT NULL DEFAULT 0,
  archived_at BIGINT,
  json JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_host_updated ON sessions (host_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS approvals (
  approval_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  host_id TEXT,
  tool TEXT NOT NULL,
  command TEXT NOT NULL,
  risk TEXT NOT NULL,
  status TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  decided_on TEXT,
  decided_by TEXT,
  json JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_approvals_host_created ON approvals (host_id, created_at DESC);

CREATE TABLE IF NOT EXISTS allow_rules (
  rule_id TEXT PRIMARY KEY,
  host_id TEXT,
  session_id TEXT,
  tool TEXT NOT NULL,
  command_pattern TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  revoked_at BIGINT,
  json JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_allow_rules_host ON allow_rules (host_id);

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

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGSERIAL PRIMARY KEY,
  ts BIGINT NOT NULL,
  actor TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  host_id TEXT,
  session_id TEXT,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL,
  detail JSONB
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_logs (ts DESC);
`;

export const SQLITE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS hosts (
  host_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  os TEXT NOT NULL,
  arch TEXT NOT NULL,
  agent_version TEXT NOT NULL,
  status TEXT NOT NULL,
  last_seen_at INTEGER NOT NULL,
  owner_id TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  channel TEXT NOT NULL DEFAULT 'stable',
  revoked_at INTEGER,
  clock_skew_ms INTEGER,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  title TEXT NOT NULL,
  project_id TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  archived_at INTEGER,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_host_updated ON sessions (host_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS approvals (
  approval_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  host_id TEXT,
  tool TEXT NOT NULL,
  command TEXT NOT NULL,
  risk TEXT NOT NULL,
  status TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  decided_on TEXT,
  decided_by TEXT,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_approvals_host_created ON approvals (host_id, created_at DESC);

CREATE TABLE IF NOT EXISTS allow_rules (
  rule_id TEXT PRIMARY KEY,
  host_id TEXT,
  session_id TEXT,
  tool TEXT NOT NULL,
  command_pattern TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_allow_rules_host ON allow_rules (host_id);

CREATE TABLE IF NOT EXISTS devices (
  device_id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  client_name TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  host_ids TEXT NOT NULL DEFAULT '[]',
  paired_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_devices_token_hash ON devices (token_hash);
CREATE INDEX IF NOT EXISTS idx_devices_client_id ON devices (client_id);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  actor TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  host_id TEXT,
  session_id TEXT,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_logs (ts DESC);
`;
