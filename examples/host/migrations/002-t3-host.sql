-- T3 reference-host migration (G0 schema v1 -> T3 host schema v2).
--
-- The G0 artifact in ../schema.sql is kept unchanged (and is still covered by
-- test/reference-host-schema.test.ts). This migration adds only the tables the
-- T3 implementation needs. They are host-internal authorization and
-- notification records; neither is part of the TimelineKit wire contract, and
-- neither stores a comment body or a redacted secret.
--
-- `timeline_acl` is the SQL-level authorization source: list / submit /
-- status queries join or read it directly, so an unauthorized row never enters
-- an authorized page. `revision` invalidates old cursors when grants change.
--
-- `timeline_outbox` records in-transaction notification intents (entry created,
-- redacted, deleted, access changed) for a host-owned delivery job. It carries
-- no body text; the reference host exposes only a read method for tests.

CREATE TABLE IF NOT EXISTS timeline_acl (
  scope_key TEXT NOT NULL
    REFERENCES timeline_scope (scope_key) ON DELETE CASCADE,
  viewer_key TEXT NOT NULL,
  read_participants INTEGER NOT NULL DEFAULT 0
    CHECK (read_participants IN (0, 1)),
  read_internal INTEGER NOT NULL DEFAULT 0
    CHECK (read_internal IN (0, 1)),
  comment_participants INTEGER NOT NULL DEFAULT 0
    CHECK (comment_participants IN (0, 1)),
  comment_internal INTEGER NOT NULL DEFAULT 0
    CHECK (comment_internal IN (0, 1)),
  view_results INTEGER NOT NULL DEFAULT 0
    CHECK (view_results IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope_key, viewer_key)
) STRICT;

CREATE TABLE IF NOT EXISTS timeline_outbox (
  outbox_id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL
    REFERENCES timeline_scope (scope_key) ON DELETE CASCADE,
  viewer_key TEXT,
  kind TEXT NOT NULL CHECK (
    kind IN ('entry.created', 'entry.redacted', 'entry.deleted', 'access.changed')
  ),
  entry_id TEXT,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  created_at TEXT NOT NULL,
  delivered_at TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS timeline_outbox_scope
  ON timeline_outbox (scope_key, outbox_id);

CREATE INDEX IF NOT EXISTS timeline_outbox_pending
  ON timeline_outbox (outbox_id)
  WHERE delivered_at IS NULL;

PRAGMA user_version = 2;
