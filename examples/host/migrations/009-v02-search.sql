-- M6 literal postings contain tokens and routing metadata, never snippets.
CREATE TABLE timeline_search_meta (
  singleton INTEGER PRIMARY KEY CHECK (singleton=1),
  algorithm_key TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('active','purging'))
) STRICT;
CREATE INDEX timeline_search_backfill_seek ON timeline_entry(scope_key,audience,position);
CREATE TABLE timeline_search_partition (
  scope_key TEXT NOT NULL REFERENCES timeline_scope(scope_key),
  audience TEXT NOT NULL CHECK (audience IN ('participants','internal')),
  mutation_generation INTEGER NOT NULL DEFAULT 0,
  append_generation INTEGER NOT NULL DEFAULT 0,
  ready INTEGER NOT NULL DEFAULT 0 CHECK (ready IN (0,1)),
  build_upper INTEGER NOT NULL DEFAULT 0,
  build_cursor INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(scope_key,audience)
) WITHOUT ROWID, STRICT;

CREATE TABLE timeline_search_posting (
  scope_key TEXT NOT NULL,
  audience TEXT NOT NULL,
  token TEXT NOT NULL,
  position INTEGER NOT NULL,
  entry_id TEXT NOT NULL,
  PRIMARY KEY(scope_key,audience,token,position)
) WITHOUT ROWID, STRICT;
CREATE INDEX timeline_search_posting_replace ON timeline_search_posting(scope_key,audience,entry_id);
CREATE TABLE timeline_search_token_stats (
  scope_key TEXT NOT NULL,
  audience TEXT NOT NULL,
  token TEXT NOT NULL,
  document_count INTEGER NOT NULL CHECK (document_count >= 0),
  PRIMARY KEY(scope_key,audience,token)
) WITHOUT ROWID, STRICT;
CREATE TRIGGER timeline_search_posting_insert AFTER INSERT ON timeline_search_posting BEGIN
  INSERT INTO timeline_search_token_stats VALUES (NEW.scope_key,NEW.audience,NEW.token,1)
  ON CONFLICT(scope_key,audience,token) DO UPDATE SET document_count=document_count+1;
END;
CREATE TRIGGER timeline_search_posting_delete AFTER DELETE ON timeline_search_posting BEGIN
  UPDATE timeline_search_token_stats SET document_count=document_count-1
    WHERE scope_key=OLD.scope_key AND audience=OLD.audience AND token=OLD.token;
  DELETE FROM timeline_search_token_stats WHERE scope_key=OLD.scope_key AND audience=OLD.audience AND token=OLD.token AND document_count=0;
END;

-- A dirty row means the posting set may omit a newly matching result.
CREATE TABLE timeline_search_dirty (
  scope_key TEXT NOT NULL,
  audience TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY(scope_key,audience,entry_id)
) WITHOUT ROWID, STRICT;
CREATE INDEX timeline_search_dirty_position ON timeline_search_dirty(scope_key,audience,position);

-- Per-entry append versions distinguish appends above a fixed upper bound
-- from newly inserted historical positions inside it.
CREATE TABLE timeline_search_insertion (
  scope_key TEXT NOT NULL,
  audience TEXT NOT NULL,
  position INTEGER NOT NULL,
  entry_id TEXT NOT NULL,
  append_generation INTEGER NOT NULL,
  PRIMARY KEY(scope_key,audience,position)
) WITHOUT ROWID, STRICT;
CREATE INDEX timeline_search_insert_generation ON timeline_search_insertion(scope_key,audience,append_generation,position);

-- Opaque, bound, fixed-series cursors. No query, snippet, body or result count.
CREATE TABLE timeline_search_cursor (
  cursor_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  viewer_key TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  query_hash TEXT NOT NULL,
  access_version TEXT NOT NULL,
  fence_json TEXT NOT NULL CHECK (json_valid(fence_json)),
  before_position INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
) STRICT;
CREATE INDEX timeline_search_cursor_expiry ON timeline_search_cursor(expires_at_ms);
CREATE INDEX timeline_search_cursor_owner ON timeline_search_cursor(tenant_id,viewer_key,scope_key,created_at_ms);

INSERT INTO timeline_search_partition(scope_key,audience,build_upper)
SELECT s.scope_key,a.audience,s.last_position FROM timeline_scope s
CROSS JOIN (SELECT 'participants' AS audience UNION ALL SELECT 'internal') a;

CREATE TRIGGER timeline_search_insert AFTER INSERT ON timeline_entry BEGIN
  INSERT OR IGNORE INTO timeline_search_partition(scope_key,audience,build_upper)
    VALUES (NEW.scope_key,NEW.audience,NEW.position);
  UPDATE timeline_search_partition SET append_generation=append_generation+1 WHERE scope_key=NEW.scope_key AND audience=NEW.audience;
  INSERT INTO timeline_search_insertion VALUES (NEW.scope_key,NEW.audience,NEW.position,NEW.entry_id,
    (SELECT append_generation FROM timeline_search_partition WHERE scope_key=NEW.scope_key AND audience=NEW.audience))
    ON CONFLICT(scope_key,audience,position) DO UPDATE SET entry_id=excluded.entry_id,append_generation=excluded.append_generation;
  INSERT INTO timeline_search_dirty VALUES (NEW.scope_key,NEW.audience,NEW.entry_id,NEW.position)
    ON CONFLICT(scope_key,audience,entry_id) DO UPDATE SET position=excluded.position;
END;

CREATE TRIGGER timeline_search_immutable_identity BEFORE UPDATE OF entry_id ON timeline_entry
WHEN OLD.entry_id IS NOT NEW.entry_id BEGIN
  SELECT RAISE(ABORT,'timeline entry identity is immutable');
END;

CREATE TRIGGER timeline_search_update_old AFTER UPDATE OF scope_key,audience,position,content_state,content_json,summary,family,event_type,projection_version ON timeline_entry
WHEN OLD.scope_key IS NOT NEW.scope_key OR OLD.audience IS NOT NEW.audience OR OLD.position IS NOT NEW.position OR OLD.content_state IS NOT NEW.content_state OR OLD.content_json IS NOT NEW.content_json OR OLD.summary IS NOT NEW.summary OR OLD.family IS NOT NEW.family OR OLD.event_type IS NOT NEW.event_type OR OLD.projection_version IS NOT NEW.projection_version BEGIN
  INSERT OR IGNORE INTO timeline_search_partition(scope_key,audience,build_upper) VALUES (OLD.scope_key,OLD.audience,OLD.position);
  UPDATE timeline_search_partition SET mutation_generation=mutation_generation+1 WHERE scope_key=OLD.scope_key AND audience=OLD.audience;
  INSERT INTO timeline_search_dirty VALUES (OLD.scope_key,OLD.audience,OLD.entry_id,OLD.position)
    ON CONFLICT(scope_key,audience,entry_id) DO UPDATE SET position=excluded.position;
END;
CREATE TRIGGER timeline_search_update_new AFTER UPDATE OF scope_key,audience ON timeline_entry
WHEN OLD.scope_key IS NOT NEW.scope_key OR OLD.audience IS NOT NEW.audience BEGIN
  INSERT OR IGNORE INTO timeline_search_partition(scope_key,audience,build_upper) VALUES (NEW.scope_key,NEW.audience,NEW.position);
  UPDATE timeline_search_partition SET mutation_generation=mutation_generation+1 WHERE scope_key=NEW.scope_key AND audience=NEW.audience;
  INSERT INTO timeline_search_dirty VALUES (NEW.scope_key,NEW.audience,NEW.entry_id,NEW.position)
    ON CONFLICT(scope_key,audience,entry_id) DO UPDATE SET position=excluded.position;
END;
CREATE TRIGGER timeline_search_delete AFTER DELETE ON timeline_entry BEGIN
  INSERT OR IGNORE INTO timeline_search_partition(scope_key,audience,build_upper) VALUES (OLD.scope_key,OLD.audience,OLD.position);
  UPDATE timeline_search_partition SET mutation_generation=mutation_generation+1 WHERE scope_key=OLD.scope_key AND audience=OLD.audience;
  INSERT INTO timeline_search_dirty VALUES (OLD.scope_key,OLD.audience,OLD.entry_id,OLD.position)
    ON CONFLICT(scope_key,audience,entry_id) DO UPDATE SET position=excluded.position;
END;
PRAGMA user_version = 9;
