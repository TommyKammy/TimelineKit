# v0.2 M4 reference-host database migration

The startup transaction applies `007-v02-edits.sql` to upgrade database schema 6 to 7. The migration adds edited timestamps, operation-specific reservations and upload holds, and detached attachment history. Existing entry wire data remains version 1. If the migration fails, correct the reported error and reopen the database after rollback.

The host binds an edit reservation to the authenticated actor, scope, target, write revision and immutable request fingerprint. Commit updates the body, attachment references, mention annotations, result ledger and internal event in one transaction. Operation IDs stay in the ledger when their reservations expire and when audit rows age out. Metadata-only audit retention defaults to 90 days in the reference host.

Keep SQLite and the private attachment directory together during backup and restoration. Before upgrade, stop writers and maintenance. After restoration, verify authenticated operation lookup and attachment download in an isolated instance. See [M3 backup guidance](V02-M3-attachments-sqlite.md) and [reference-host setup](../../examples/host/README.md).
