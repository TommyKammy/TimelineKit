-- M4: independent update metadata and upload holds. Wire-v1 rows remain intact.
CREATE TABLE timeline_edit_metadata (
  scope_key TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  edited_at TEXT NOT NULL,
  PRIMARY KEY (scope_key,entry_id),
  FOREIGN KEY (scope_key,entry_id) REFERENCES timeline_entry(scope_key,entry_id)
) STRICT;

-- A reservation is tied to the M1 operation ledger, not the submission ID
-- namespace. Expiry must terminalize the pending operation before releasing
-- any hold. The request body and reason are not stored here.
CREATE TABLE timeline_edit_reservation (
  tenant_id TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  target_entry_id TEXT NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('participants','internal')),
  grant_revision INTEGER NOT NULL CHECK (grant_revision >= 1),
  admin_revision INTEGER NOT NULL CHECK (admin_revision >= 0),
  fingerprint TEXT NOT NULL CHECK (length(fingerprint)=64 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  lease_expires_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id,subject_key,operation_id),
  FOREIGN KEY (tenant_id,subject_key,operation_id) REFERENCES timeline_operation(tenant_id,subject_key,operation_id)
) STRICT;
CREATE INDEX timeline_edit_reservation_expiry ON timeline_edit_reservation(lease_expires_at);

CREATE TABLE timeline_edit_upload_hold (
  tenant_id TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  upload_id TEXT NOT NULL UNIQUE REFERENCES timeline_upload(upload_id),
  PRIMARY KEY (tenant_id,subject_key,operation_id,upload_id),
  FOREIGN KEY (tenant_id,subject_key,operation_id) REFERENCES timeline_edit_reservation(tenant_id,subject_key,operation_id)
) STRICT;

-- History is metadata-only; active refs remain in timeline_attachment_commit.
CREATE TABLE timeline_attachment_detachment (
  scope_key TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  upload_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  detached_at TEXT NOT NULL,
  PRIMARY KEY (scope_key,entry_id,upload_id,operation_id)
) STRICT;
PRAGMA user_version = 7;
