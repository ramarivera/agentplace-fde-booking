-- Durable Conductor Idempotency Ledger & Event Journal (Cloudflare D1 / SQLite)

CREATE TABLE IF NOT EXISTS idempotency_records (
  scope_key TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  caller_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  key_source TEXT NOT NULL,
  capability TEXT NOT NULL,
  intent_fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('claimed', 'succeeded', 'failed', 'outcome-unknown')),
  request_id TEXT NOT NULL,
  request_json TEXT NOT NULL,
  crm_record_id TEXT,
  response_json TEXT,
  error_code TEXT,
  error_message TEXT,
  reconciliation_token TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  replay_count INTEGER NOT NULL DEFAULT 0,
  trace_id TEXT,
  transitions_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_idempotency_tenant_created
  ON idempotency_records (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_idempotency_key
  ON idempotency_records (idempotency_key);
