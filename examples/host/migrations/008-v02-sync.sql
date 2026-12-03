-- M5 journal records only identifiers and routing metadata, never content.
CREATE TABLE timeline_sync_journal (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('participants','internal')),
  event_type TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL
) STRICT;
CREATE INDEX timeline_sync_journal_scope_audience ON timeline_sync_journal(scope_key,audience,seq);
CREATE INDEX timeline_sync_journal_age ON timeline_sync_journal(created_at_ms,seq);

CREATE TRIGGER timeline_sync_entry_insert AFTER INSERT ON timeline_entry BEGIN
  INSERT INTO timeline_sync_journal(scope_key,entry_id,audience,event_type,created_at_ms)
  VALUES (NEW.scope_key,NEW.entry_id,NEW.audience,NEW.event_type,CAST(strftime('%s','now') AS INTEGER)*1000);
END;
CREATE TRIGGER timeline_sync_entry_projection AFTER UPDATE OF projection_version ON timeline_entry
WHEN NEW.projection_version <> OLD.projection_version BEGIN
  INSERT INTO timeline_sync_journal(scope_key,entry_id,audience,event_type,created_at_ms)
  VALUES (NEW.scope_key,NEW.entry_id,NEW.audience,NEW.event_type,CAST(strftime('%s','now') AS INTEGER)*1000);
END;

-- Tokens are opaque random handles. Edge digests contain no projection body.
CREATE TABLE timeline_sync_checkpoint (
  token TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  viewer_key TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  view_id TEXT NOT NULL,
  access_version TEXT NOT NULL,
  filter_key TEXT NOT NULL,
  upper_position INTEGER NOT NULL,
  sequence INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  next_token TEXT,
  edge_digest TEXT
) STRICT;
CREATE INDEX timeline_sync_checkpoint_scope ON timeline_sync_checkpoint(scope_key,viewer_key,created_at_ms);
CREATE INDEX timeline_sync_checkpoint_expiry ON timeline_sync_checkpoint(expires_at_ms);

-- Floors are kept by authorized audience and event type, not global progress.
CREATE TABLE timeline_sync_floor (
  scope_key TEXT NOT NULL,
  audience TEXT NOT NULL,
  event_type TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  PRIMARY KEY(scope_key,audience,event_type)
) STRICT;
PRAGMA user_version = 8;
