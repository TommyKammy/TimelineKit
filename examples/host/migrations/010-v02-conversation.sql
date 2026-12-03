-- Parent binding is immutable and never added to the closed v1 entry DTO.
CREATE TABLE timeline_reply (
  scope_key TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  root_id TEXT NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('participants','internal')),
  PRIMARY KEY(scope_key,entry_id),
  FOREIGN KEY(scope_key,entry_id) REFERENCES timeline_entry(scope_key,entry_id),
  FOREIGN KEY(scope_key,root_id) REFERENCES timeline_entry(scope_key,entry_id)
) WITHOUT ROWID, STRICT;
CREATE INDEX timeline_reply_root ON timeline_reply(scope_key,root_id,entry_id);
-- Bind pending and rejected replies too, so receipt authorization never
-- depends on a committed entry existing.
CREATE TABLE timeline_reply_submission (
  tenant_id TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  root_id TEXT NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('participants','internal')),
  PRIMARY KEY(tenant_id,actor_key,submission_id),
  FOREIGN KEY(tenant_id,actor_key,submission_id) REFERENCES timeline_submission(tenant_id,actor_key,submission_id),
  FOREIGN KEY(scope_key,root_id) REFERENCES timeline_entry(scope_key,entry_id)
) WITHOUT ROWID, STRICT;
CREATE TRIGGER timeline_reply_submission_validate BEFORE INSERT ON timeline_reply_submission BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM timeline_entry root JOIN timeline_scope scope ON scope.scope_key=root.scope_key
    JOIN timeline_submission submission ON submission.tenant_id=NEW.tenant_id AND submission.actor_key=NEW.actor_key
      AND submission.submission_id=NEW.submission_id AND submission.scope_key=NEW.scope_key
    WHERE root.scope_key=NEW.scope_key AND root.entry_id=NEW.root_id AND root.audience=NEW.audience
      AND root.family='comment' AND root.content_state='visible' AND scope.tenant_id=NEW.tenant_id
      AND NOT EXISTS (SELECT 1 FROM timeline_reply parent WHERE parent.scope_key=NEW.scope_key AND parent.entry_id=NEW.root_id)
  ) THEN RAISE(ABORT,'invalid reply submission binding') END;
END;
CREATE TRIGGER timeline_reply_submission_immutable BEFORE UPDATE ON timeline_reply_submission
BEGIN SELECT RAISE(ABORT,'reply submission binding is immutable'); END;
CREATE TRIGGER timeline_reply_submission_no_delete BEFORE DELETE ON timeline_reply_submission
BEGIN SELECT RAISE(ABORT,'reply submission binding is immutable'); END;
CREATE TABLE timeline_thread_disclosure (
  scope_key TEXT NOT NULL,
  root_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision>=1),
  PRIMARY KEY(scope_key,root_id),
  FOREIGN KEY(scope_key,root_id) REFERENCES timeline_entry(scope_key,entry_id)
) WITHOUT ROWID, STRICT;
CREATE TRIGGER timeline_reply_validate BEFORE INSERT ON timeline_reply BEGIN
  SELECT CASE WHEN NEW.entry_id=NEW.root_id OR NOT EXISTS (
    SELECT 1 FROM timeline_entry root JOIN timeline_entry child ON child.scope_key=root.scope_key
    WHERE root.scope_key=NEW.scope_key AND root.entry_id=NEW.root_id AND child.entry_id=NEW.entry_id
      AND root.family='comment' AND root.content_state='visible' AND child.family='comment'
      AND root.audience=NEW.audience AND child.audience=NEW.audience
      AND NOT EXISTS (SELECT 1 FROM timeline_reply parent WHERE parent.scope_key=NEW.scope_key AND parent.entry_id=NEW.root_id)
      AND NOT EXISTS (SELECT 1 FROM timeline_reply descendants WHERE descendants.scope_key=NEW.scope_key AND descendants.root_id=NEW.entry_id)
  ) THEN RAISE(ABORT,'invalid reply binding') END;
END;
CREATE TRIGGER timeline_reply_immutable BEFORE UPDATE ON timeline_reply BEGIN
  SELECT RAISE(ABORT,'reply binding is immutable');
END;
CREATE TRIGGER timeline_reply_no_delete BEFORE DELETE ON timeline_reply BEGIN
  SELECT RAISE(ABORT,'reply binding is immutable');
END;
CREATE TRIGGER timeline_reply_entry_immutable BEFORE UPDATE OF scope_key,entry_id,audience,position,recorded_at ON timeline_entry
WHEN EXISTS (SELECT 1 FROM timeline_reply r WHERE r.scope_key=OLD.scope_key AND r.entry_id=OLD.entry_id)
 AND (OLD.scope_key IS NOT NEW.scope_key OR OLD.entry_id IS NOT NEW.entry_id OR OLD.audience IS NOT NEW.audience OR OLD.position IS NOT NEW.position OR OLD.recorded_at IS NOT NEW.recorded_at)
BEGIN SELECT RAISE(ABORT,'reply identity is immutable'); END;
CREATE TRIGGER timeline_reply_root_audience_immutable BEFORE UPDATE OF audience ON timeline_entry
WHEN OLD.audience IS NOT NEW.audience AND EXISTS (SELECT 1 FROM timeline_reply r WHERE r.scope_key=OLD.scope_key AND r.root_id=OLD.entry_id)
BEGIN SELECT RAISE(ABORT,'root audience is immutable'); END;
CREATE TRIGGER timeline_reply_disclosure_update AFTER UPDATE OF content_state ON timeline_entry
WHEN OLD.content_state IS NOT NEW.content_state AND (OLD.content_state='redacted' OR NEW.content_state='redacted')
BEGIN
  INSERT INTO timeline_thread_disclosure(scope_key,root_id,revision)
    SELECT scope_key,root_id,1 FROM timeline_reply WHERE scope_key=NEW.scope_key AND entry_id=NEW.entry_id
    ON CONFLICT(scope_key,root_id) DO UPDATE SET revision=revision+1;
END;

CREATE TABLE timeline_reply_summary (
  scope_key TEXT NOT NULL,
  root_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision>=1),
  reply_count INTEGER NOT NULL CHECK (reply_count>=0),
  PRIMARY KEY(scope_key,root_id),
  FOREIGN KEY(scope_key,root_id) REFERENCES timeline_entry(scope_key,entry_id)
) WITHOUT ROWID, STRICT;
CREATE TRIGGER timeline_reply_summary_insert AFTER INSERT ON timeline_reply BEGIN
  INSERT INTO timeline_reply_summary VALUES (NEW.scope_key,NEW.root_id,2,1)
  ON CONFLICT(scope_key,root_id) DO UPDATE SET revision=revision+1,reply_count=reply_count+1;
END;

CREATE TABLE timeline_reaction (
  scope_key TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  viewer_key TEXT NOT NULL,
  emoji TEXT NOT NULL CHECK (emoji IN ('👍','❤️','🎉')),
  PRIMARY KEY(scope_key,entry_id,viewer_key,emoji),
  FOREIGN KEY(scope_key,entry_id) REFERENCES timeline_entry(scope_key,entry_id)
) WITHOUT ROWID, STRICT;
CREATE TABLE timeline_reaction_revision (
  scope_key TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision>=1),
  PRIMARY KEY(scope_key,entry_id),
  FOREIGN KEY(scope_key,entry_id) REFERENCES timeline_entry(scope_key,entry_id)
) WITHOUT ROWID, STRICT;

-- Main uses root_id='', threads use their root ID; no aggregate reader lists.
CREATE TABLE timeline_self_read (
  tenant_id TEXT NOT NULL,
  viewer_key TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  surface_kind TEXT NOT NULL CHECK (surface_kind IN ('main','thread')),
  root_id TEXT NOT NULL,
  audience TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position>=0),
  revision INTEGER NOT NULL CHECK (revision>=1),
  marker_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,viewer_key,scope_key,surface_kind,root_id,audience),
  CHECK ((surface_kind='main' AND root_id='' AND audience='') OR (surface_kind='thread' AND root_id<>'' AND audience IN ('participants','internal')))
) WITHOUT ROWID, STRICT;
CREATE TABLE timeline_read_marker (
  marker_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  viewer_key TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  surface_kind TEXT NOT NULL CHECK (surface_kind IN ('main','thread')),
  root_id TEXT NOT NULL,
  audience TEXT NOT NULL,
  access_version TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  position INTEGER NOT NULL CHECK (position>=1),
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  CHECK ((surface_kind='main' AND root_id='' AND audience='') OR (surface_kind='thread' AND root_id<>'' AND audience IN ('participants','internal')))
) STRICT;
CREATE INDEX timeline_read_marker_expiry ON timeline_read_marker(expires_at_ms);
CREATE INDEX timeline_read_marker_owner ON timeline_read_marker(tenant_id,viewer_key,scope_key,expires_at_ms);
CREATE TABLE timeline_read_observation (
  tenant_id TEXT NOT NULL,
  viewer_key TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  surface_kind TEXT NOT NULL CHECK (surface_kind IN ('main','thread')),
  root_id TEXT NOT NULL,
  audience TEXT NOT NULL,
  payload_digest TEXT NOT NULL CHECK(length(payload_digest)=64),
  revision INTEGER NOT NULL CHECK(revision>=1),
  PRIMARY KEY(tenant_id,viewer_key,scope_key,surface_kind,root_id,audience),
  CHECK ((surface_kind='main' AND root_id='' AND audience='') OR (surface_kind='thread' AND root_id<>'' AND audience IN ('participants','internal')))
) WITHOUT ROWID, STRICT;

-- A separate receipt shape is needed for interaction aggregates, but keys are
-- exclusive with M1/M4 operation IDs for the same authenticated principal.
CREATE TABLE timeline_interaction_operation (
  tenant_id TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  surface_kind TEXT NOT NULL CHECK (surface_kind IN ('main','thread')),
  root_id TEXT NOT NULL,
  audience TEXT NOT NULL,
  operation_type TEXT NOT NULL CHECK (operation_type IN ('reaction','read')),
  target_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL CHECK (length(fingerprint)=64 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  receipt_json TEXT NOT NULL CHECK (json_valid(receipt_json)),
  created_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,subject_key,operation_id)
) WITHOUT ROWID, STRICT;
CREATE TRIGGER timeline_interaction_key_guard BEFORE INSERT ON timeline_interaction_operation
WHEN EXISTS (SELECT 1 FROM timeline_operation o WHERE o.tenant_id=NEW.tenant_id AND o.subject_key=NEW.subject_key AND o.operation_id=NEW.operation_id)
BEGIN SELECT RAISE(ABORT,'operation identity already used'); END;
CREATE TRIGGER timeline_operation_interaction_guard BEFORE INSERT ON timeline_operation
WHEN EXISTS (SELECT 1 FROM timeline_interaction_operation o WHERE o.tenant_id=NEW.tenant_id AND o.subject_key=NEW.subject_key AND o.operation_id=NEW.operation_id)
BEGIN SELECT RAISE(ABORT,'operation identity already used'); END;

-- Routing metadata only. Owner-key is set only for private self-read changes.
CREATE TABLE timeline_conversation_journal (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('participants','internal')),
  kind TEXT NOT NULL CHECK (kind IN ('entry','summary','reaction','read')),
  entry_id TEXT NOT NULL,
  root_id TEXT,
  owner_key TEXT,
  created_at_ms INTEGER NOT NULL,
  CHECK ((kind='read') = (owner_key IS NOT NULL))
) STRICT;
CREATE INDEX timeline_conversation_journal_scope ON timeline_conversation_journal(scope_key,audience,sequence);
CREATE INDEX timeline_conversation_journal_owner ON timeline_conversation_journal(scope_key,owner_key,sequence);
CREATE INDEX timeline_conversation_journal_retention ON timeline_conversation_journal(created_at_ms,sequence);
CREATE TABLE timeline_conversation_checkpoint (
  token TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  viewer_key TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  surface_kind TEXT NOT NULL CHECK(surface_kind IN ('main','thread')),
  root_id TEXT NOT NULL,
  audience TEXT NOT NULL,
  access_version TEXT NOT NULL,
  view_id TEXT NOT NULL,
  upper_position INTEGER NOT NULL,
  sequence INTEGER NOT NULL,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  next_token TEXT,
  edge_digest TEXT,
  CHECK ((surface_kind='main' AND root_id='' AND audience='') OR (surface_kind='thread' AND root_id<>'' AND audience IN ('participants','internal')))
) STRICT;
CREATE INDEX timeline_conversation_checkpoint_expiry ON timeline_conversation_checkpoint(expires_at_ms);
CREATE INDEX timeline_conversation_checkpoint_owner ON timeline_conversation_checkpoint(tenant_id,viewer_key,scope_key,created_at_ms);
CREATE INDEX timeline_conversation_checkpoint_retention ON timeline_conversation_checkpoint(scope_key,expires_at_ms,sequence);
CREATE TABLE timeline_conversation_cursor (
  token TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  viewer_key TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  surface_kind TEXT NOT NULL CHECK(surface_kind IN ('main','thread')),
  root_id TEXT NOT NULL,
  audience TEXT NOT NULL,
  access_version TEXT NOT NULL,
  view_id TEXT NOT NULL,
  upper_position INTEGER NOT NULL,
  before_position INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  CHECK ((surface_kind='main' AND root_id='' AND audience='') OR (surface_kind='thread' AND root_id<>'' AND audience IN ('participants','internal')))
) STRICT;
CREATE INDEX timeline_conversation_cursor_expiry ON timeline_conversation_cursor(expires_at_ms);
CREATE INDEX timeline_conversation_cursor_owner ON timeline_conversation_cursor(tenant_id,viewer_key,scope_key,expires_at_ms);
CREATE TRIGGER timeline_conversation_entry_insert AFTER INSERT ON timeline_entry BEGIN
  INSERT INTO timeline_conversation_journal(scope_key,audience,kind,entry_id,created_at_ms)
  VALUES(NEW.scope_key,NEW.audience,'entry',NEW.entry_id,CAST(strftime('%s','now') AS INTEGER)*1000);
END;
CREATE TRIGGER timeline_conversation_entry_update AFTER UPDATE OF projection_version ON timeline_entry
WHEN NEW.projection_version<>OLD.projection_version BEGIN
  INSERT INTO timeline_conversation_journal(scope_key,audience,kind,entry_id,created_at_ms)
  VALUES(NEW.scope_key,NEW.audience,'entry',NEW.entry_id,CAST(strftime('%s','now') AS INTEGER)*1000);
END;
CREATE TRIGGER timeline_conversation_reply_insert AFTER INSERT ON timeline_reply BEGIN
  INSERT INTO timeline_conversation_journal(scope_key,audience,kind,entry_id,root_id,created_at_ms)
  VALUES(NEW.scope_key,NEW.audience,'summary',NEW.root_id,NEW.root_id,CAST(strftime('%s','now') AS INTEGER)*1000);
END;
PRAGMA user_version = 10;
