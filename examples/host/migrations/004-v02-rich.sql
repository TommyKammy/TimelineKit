-- Rich provenance is separate from the v1 ledger so existing rows retain their
-- semantics. This marker survives redaction and gates all result paths.
CREATE TABLE timeline_rich_submission (
  tenant_id TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('participants', 'internal')),
  PRIMARY KEY (tenant_id, actor_key, submission_id),
  FOREIGN KEY (tenant_id, actor_key, submission_id)
    REFERENCES timeline_submission (tenant_id, actor_key, submission_id)
) STRICT;
PRAGMA user_version = 4;
