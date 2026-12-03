# v0.2 M1 reference-host database migration

This note records schema version 3 at M1. See the [M2 migration](V02-M2-rich-sqlite.md) for the upgrade to version 4.

The host upgrades database `user_version` 1 or 2 to 3 under a single `BEGIN IMMEDIATE` transaction. The wire discriminator on existing `timeline_entry` rows stays 1; no v1 table is rebuilt. Restarting at version 3 does not rerun the migration. A failed transaction rolls back and may be retried after the cause is repaired. Unknown future versions and nonempty unversioned databases are rejected.

An absent `timeline_write_revision` row means revision 1, including entries inserted after upgrade by the v1 path. The v2 host serializes compare-and-update, projection, operation result, audit, and outbox under one SQLite write transaction. The operation key must remain after audit or outbox retention; `payload_fingerprint` is a hash, and audit/outbox do not contain a submitted body. Moderation reason is restricted to the bounded audit field. Existing ACL deny tombstones and their monotonically increasing revisions remain unchanged. Separate audience-specific disclosure epochs advance on redaction; visible soft-delete markers do not advance them. V2 administration grants are explicit and scoped, separate from v1 ACL behavior.

The optional v2 reference-host command and result paths load the built core v2 validator lazily; build core before using those paths. The v1 reference host remains usable without that build. The v2 list uses an independent cursor and access-version namespace. M5 streaming and cross-process load testing are outside this migration.

Before upgrade, stop writers and take and verify a database backup. **Do not start the previous v0.1 host binary against the upgraded database:** its startup unconditionally executes the old schema and migration, resetting `PRAGMA user_version` to 1 and then 2. Old API and Provider compatibility must be served by the upgraded host. To roll back externally, stop all writers and restore a verified pre-upgrade backup; this loses writes made since that backup, so reconcile them using host procedures. There is no destructive down migration.
