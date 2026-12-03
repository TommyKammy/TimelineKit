-- Additive M1 storage; applied inside a transaction. Wire schema remains v1.
-- A missing revision row means 1, including new v1 entries. The first accepted
-- update inserts revision 2; later updates use compare-and-swap.
CREATE TABLE timeline_write_revision (
  scope_key TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 2),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope_key, entry_id),
  FOREIGN KEY (scope_key, entry_id) REFERENCES timeline_entry (scope_key, entry_id)
) STRICT;

-- Retain the operation key independently of audit and outbox retention.
-- Store a SHA-256 fingerprint, not a submitted body or arbitrary JSON.
CREATE TABLE timeline_operation (
  tenant_id TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  scope_key TEXT NOT NULL REFERENCES timeline_scope (scope_key),
  operation_type TEXT NOT NULL,
  target_entry_id TEXT NOT NULL,
  payload_fingerprint TEXT NOT NULL CHECK (length(payload_fingerprint) = 64 AND payload_fingerprint NOT GLOB '*[^0-9a-f]*'),
  status TEXT NOT NULL CHECK (status IN ('pending', 'committed', 'rejected', 'expired')),
  result_revision INTEGER CHECK (result_revision >= 2),
  result_projection_version INTEGER CHECK (result_projection_version >= 1),
  rejection_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, subject_key, operation_id),
  FOREIGN KEY (scope_key, target_entry_id) REFERENCES timeline_entry (scope_key, entry_id),
  CHECK (
    (status = 'committed' AND result_revision IS NOT NULL AND result_projection_version IS NOT NULL AND rejection_code IS NULL)
    OR (status = 'rejected' AND result_revision IS NULL AND result_projection_version IS NULL AND rejection_code IS NOT NULL AND length(trim(rejection_code)) BETWEEN 1 AND 128)
    OR (status IN ('pending', 'expired') AND result_revision IS NULL AND result_projection_version IS NULL AND rejection_code IS NULL)
  )
) STRICT;

-- Bounded administrative reason lives only in audit, never in outbox.
-- Neither table cascades from the operation ledger.
CREATE TABLE timeline_operation_audit (
  audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  target_entry_id TEXT NOT NULL,
  operation_type TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('committed', 'rejected')),
  revision INTEGER CHECK (revision >= 2),
  moderation_reason TEXT CHECK (moderation_reason IS NULL OR length(trim(moderation_reason)) BETWEEN 1 AND 1000),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE timeline_operation_outbox (
  outbox_id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  target_entry_id TEXT NOT NULL,
  operation_type TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 2),
  created_at TEXT NOT NULL,
  delivered_at TEXT
) STRICT;
CREATE INDEX timeline_operation_outbox_pending ON timeline_operation_outbox (outbox_id) WHERE delivered_at IS NULL;
-- Independent trusted administration grants; never alter the v1 ACL epoch.
CREATE TABLE timeline_v2_admin (
  scope_key TEXT NOT NULL REFERENCES timeline_scope (scope_key),
  viewer_key TEXT NOT NULL,
  allowed INTEGER NOT NULL CHECK (allowed IN (0, 1)),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  PRIMARY KEY (scope_key, viewer_key)
) STRICT;
CREATE TABLE timeline_v2_cursor (
  cursor_id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL,
  viewer_key TEXT NOT NULL,
  view_id TEXT NOT NULL,
  access_version TEXT NOT NULL,
  upper_position INTEGER NOT NULL,
  before_position INTEGER NOT NULL,
  expires_at TEXT NOT NULL
) STRICT;
CREATE TABLE timeline_v2_disclosure (
  scope_key TEXT NOT NULL REFERENCES timeline_scope (scope_key),
  audience TEXT NOT NULL CHECK (audience IN ('participants', 'internal')),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  PRIMARY KEY (scope_key, audience)
) STRICT;
PRAGMA user_version = 3;
