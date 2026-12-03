# v0.2 M3 reference-host database migration

The host applies `005-v02-attachments.sql` and `006-v02-mentions.sql` in the startup transaction, upgrading database schema 4 to 6. Entry wire data remains version 1. If either module fails to migrate, the transaction rolls back to the prior schema version. Resolve the startup error before reopening.

The attachment tables store upload identity, authority and audience, verified metadata, a private blob key and digest, reservation state, committed entry references, and pending deletions. The mention tables store the trusted directory and deduplicate notification intents per entry and target. Status lookup and resumed submission use the same authenticated scope and submission ID. Attachment-only or annotated posts use the M3 routes without changing the closed v1 body format.

Before upgrade, stop writers and the cleanup worker. Back up SQLite and the attachment directory together so each committed reference has the corresponding private bytes. Test the restore in isolation, including an authenticated download and a status lookup. Restore both together to roll back, and reconcile operations after the backup timestamp. See the [v1-host downgrade caution](V02-M1-host-sqlite.md) and [reference-host setup](../../examples/host/README.md).
