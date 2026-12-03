-- Standalone M3 foundation. Apply within the host migration transaction.
CREATE TABLE timeline_upload (
  upload_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  scope_key TEXT NOT NULL REFERENCES timeline_scope(scope_key),
  owner_key TEXT NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('participants','internal')),
  grant_revision INTEGER NOT NULL CHECK (grant_revision >= 1),
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('application/pdf','image/png','image/jpeg','text/plain')),
  file_size INTEGER NOT NULL CHECK (file_size BETWEEN 0 AND 10485760),
  status TEXT NOT NULL CHECK (status IN ('awaiting_upload','scanning','ready','rejected','cancelled','expired')),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  blob_key TEXT NOT NULL UNIQUE,
  content_sha256 TEXT,
  inflight INTEGER NOT NULL DEFAULT 0 CHECK (inflight IN (0,1)),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

-- A reservation is retained until the ledger proves this ID cannot commit.
CREATE TABLE timeline_upload_reservation_set (
  tenant_id TEXT NOT NULL,
  owner_key TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('participants','internal')),
  grant_revision INTEGER NOT NULL CHECK (grant_revision >= 1),
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  lease_expires_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, owner_key, submission_id)
) STRICT;
CREATE TABLE timeline_attachment_submission (
  tenant_id TEXT NOT NULL,
  owner_key TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  audience TEXT NOT NULL CHECK (audience IN ('participants','internal')),
  PRIMARY KEY (tenant_id,owner_key,submission_id),
  FOREIGN KEY (tenant_id,owner_key,submission_id)
    REFERENCES timeline_submission(tenant_id,actor_key,submission_id)
) STRICT;
CREATE TABLE timeline_upload_reservation (
  tenant_id TEXT NOT NULL,
  owner_key TEXT NOT NULL,
  submission_id TEXT NOT NULL,
  upload_id TEXT NOT NULL REFERENCES timeline_upload(upload_id),
  PRIMARY KEY (tenant_id, owner_key, submission_id, upload_id),
  UNIQUE (upload_id),
  FOREIGN KEY (tenant_id,owner_key,submission_id)
    REFERENCES timeline_upload_reservation_set(tenant_id,owner_key,submission_id)
) STRICT;

CREATE TABLE timeline_attachment_commit (
  upload_id TEXT PRIMARY KEY REFERENCES timeline_upload(upload_id),
  scope_key TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  committed_at INTEGER NOT NULL,
  FOREIGN KEY (scope_key, entry_id) REFERENCES timeline_entry(scope_key, entry_id)
) STRICT;
CREATE TABLE timeline_attachment_projection (
  scope_key TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  mentions_json TEXT NOT NULL CHECK (json_valid(mentions_json)),
  PRIMARY KEY (scope_key,entry_id),
  FOREIGN KEY (scope_key,entry_id) REFERENCES timeline_entry(scope_key,entry_id)
) STRICT;

-- Deletion is idempotent and retryable. Jobs wait while a put/scan is in flight.
CREATE TABLE timeline_blob_delete_job (
  upload_id TEXT NOT NULL REFERENCES timeline_upload(upload_id),
  blob_key TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL
) STRICT;
CREATE INDEX timeline_upload_expiry ON timeline_upload (expires_at, status);
CREATE INDEX timeline_reservation_expiry ON timeline_upload_reservation_set (lease_expires_at);
CREATE INDEX timeline_blob_delete_due ON timeline_blob_delete_job (next_attempt_at, created_at);
PRAGMA user_version = 5;
