-- TimelineKit reference persistent host — G0 design artifact.
--
-- Selected engine: Node.js built-in `node:sqlite` (DatabaseSync), no external
-- runtime dependency. T3 implements the provider/server; G0 only fixes this
-- schema and the ordering / cursor / idempotency design in
-- docs/reference-host.md.
--
-- WAL, a busy timeout, and BEGIN IMMEDIATE for write transactions are required
-- by the reference host. A comment row, its entry, its idempotency result, and
-- its internal source-dedup key must commit in one transaction.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA user_version = 1;

-- One row per (tenant, subject). `last_position` is the confirmed registration
-- watermark. Writes lock this row and allocate the next position inside the
-- same transaction (BEGIN IMMEDIATE), so a delayed commit cannot appear inside
-- an older cursor's upper bound.
CREATE TABLE IF NOT EXISTS timeline_scope (
  scope_key TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  last_position INTEGER NOT NULL DEFAULT 0 CHECK (last_position >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, subject_type, subject_id)
) STRICT;

-- Current disclosure projection of one logical event. `recorded_at` is the
-- first registration time; `position` is the server-internal confirmed order
-- and is never exposed. `content_json` must be NULL for redacted/deleted rows
-- so a redaction cannot leave the old body behind. `source_json` is the
-- disclosure-safe source projection; the raw dedup key lives in
-- timeline_source_dedup and is not part of this projection.
CREATE TABLE IF NOT EXISTS timeline_entry (
  scope_key TEXT NOT NULL
    REFERENCES timeline_scope (scope_key) ON DELETE CASCADE,
  entry_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position >= 1),
  schema_version INTEGER NOT NULL CHECK (schema_version = 1),
  family TEXT NOT NULL CHECK (family IN ('comment', 'change', 'activity')),
  event_type TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  occurred_at TEXT,
  audience TEXT NOT NULL CHECK (audience IN ('participants', 'internal')),
  actor_json TEXT NOT NULL,
  initiated_by_json TEXT,
  summary TEXT NOT NULL,
  source_json TEXT NOT NULL CHECK (json_valid(source_json)),
  content_state TEXT NOT NULL
    CHECK (content_state IN ('visible', 'redacted', 'deleted')),
  content_json TEXT,
  projection_version INTEGER NOT NULL CHECK (projection_version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope_key, entry_id),
  UNIQUE (scope_key, position),
  CHECK (
    (content_state = 'visible' AND content_json IS NOT NULL)
    OR (content_state IN ('redacted', 'deleted') AND content_json IS NULL)
  )
) STRICT;

-- Internal source-event dedup key, deliberately separate from the entry's
-- disclosure projection. Redaction sanitizes `timeline_entry.source_json` but
-- must not delete this row; the host keeps the key to prevent a re-delivered
-- source event from becoming a second activity. `ON DELETE` is intentionally
-- RESTRICT (the default): the reference host soft-deletes entries instead of
-- removing the row, so dedup survives redaction/deletion states.
CREATE TABLE IF NOT EXISTS timeline_source_dedup (
  scope_key TEXT NOT NULL,
  source_name TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (scope_key, source_name, source_event_id),
  FOREIGN KEY (scope_key, entry_id)
    REFERENCES timeline_entry (scope_key, entry_id)
) STRICT;

CREATE INDEX IF NOT EXISTS timeline_source_dedup_entry
  ON timeline_source_dedup (scope_key, entry_id);

-- Page reads walk position DESC within a fixed upper bound.
CREATE INDEX IF NOT EXISTS timeline_entry_list
  ON timeline_entry (scope_key, position DESC);

-- Terminal result of one logical comment submission. There is deliberately no
-- automatic deletion policy here: the reference host keeps committed/rejected
-- keys forever (or until an explicit host retention job with host-issued
-- expiry keys; see docs/reference-host.md).
CREATE TABLE IF NOT EXISTS timeline_submission (
  tenant_id TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  scope_key TEXT NOT NULL REFERENCES timeline_scope (scope_key),
  payload_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('pending', 'committed', 'rejected', 'expired')),
  entry_id TEXT,
  committed_at TEXT,
  projection TEXT CHECK (projection IN ('ready', 'pending')),
  rejection_code TEXT,
  rejection_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, actor_key, submission_id),
  FOREIGN KEY (scope_key, entry_id)
    REFERENCES timeline_entry (scope_key, entry_id),
  CHECK (
    (status = 'committed'
      AND entry_id IS NOT NULL
      AND committed_at IS NOT NULL
      AND projection IS NOT NULL
      AND rejection_code IS NULL
      AND rejection_message IS NULL)
    OR (status = 'rejected'
      AND rejection_code IS NOT NULL
      AND length(trim(rejection_code)) > 0
      AND rejection_message IS NOT NULL
      AND length(trim(rejection_message)) > 0
      AND entry_id IS NULL
      AND committed_at IS NULL
      AND projection IS NULL)
    OR (status IN ('pending', 'expired')
      AND entry_id IS NULL
      AND committed_at IS NULL
      AND projection IS NULL
      AND rejection_code IS NULL
      AND rejection_message IS NULL)
  )
) STRICT;

-- Opaque cursor: the client only receives the random `cursor_id`. The server
-- resolves it and checks scope/viewer/filter/view/access/upper/last/TTL before
-- returning another page. Positions never travel in the token.
CREATE TABLE IF NOT EXISTS timeline_cursor (
  cursor_id TEXT PRIMARY KEY,
  scope_key TEXT NOT NULL
    REFERENCES timeline_scope (scope_key) ON DELETE CASCADE,
  viewer_key TEXT NOT NULL,
  filter_key TEXT NOT NULL,
  view_id TEXT NOT NULL,
  access_version TEXT NOT NULL,
  upper_position INTEGER NOT NULL CHECK (upper_position >= 0),
  last_position INTEGER NOT NULL CHECK (last_position >= 0),
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (last_position <= upper_position)
) STRICT;

CREATE INDEX IF NOT EXISTS timeline_cursor_expiry
  ON timeline_cursor (expires_at);
