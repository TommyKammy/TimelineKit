-- Host-owned directory and body-free mention intents. Applied transactionally
-- after migration 005 by the host; no transport exposes provisioning or outbox.
CREATE TABLE timeline_mention_user (
  tenant_id TEXT NOT NULL,
  viewer_key TEXT NOT NULL,
  label TEXT NOT NULL,
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  PRIMARY KEY (tenant_id, viewer_key)
) STRICT;

CREATE TABLE timeline_mention_notification (
  scope_key TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  target_viewer_key TEXT NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('participants', 'internal')),
  created_at TEXT NOT NULL,
  handed_off_at TEXT,
  PRIMARY KEY (scope_key, entry_id, target_viewer_key),
  FOREIGN KEY (scope_key, entry_id)
    REFERENCES timeline_entry (scope_key, entry_id) ON DELETE CASCADE
) STRICT;

CREATE INDEX timeline_mention_pending ON timeline_mention_notification (created_at)
  WHERE handed_off_at IS NULL;

PRAGMA user_version = 6;
