# v0.2 M2 reference-host database migration

The upgraded reference host applies `004-v02-rich.sql` from database schema 3 under the same `BEGIN IMMEDIATE` startup transaction. If the upgrade fails, SQLite rolls back version 4 and the new table. Resolve the startup error before retrying.

The migration records the original audience of each rich submission in a side table bound to the existing tenant, actor and submission ID. Previously stored submissions keep their existing plain lookup behavior. Both API versions consult the rich marker before returning a rich submission result. The marker survives body deletion and also covers rejected submissions that have no entry. The host writes the ledger, marker and any committed projection within a single transaction. Existing Entry projections retain their v1 wire shape and carry the structured body in the supported generic format.

Follow the [backup and restore procedure](V02-M1-host-sqlite.md) with writers stopped. Use the upgraded host to serve existing v1 clients. Read the [reference host](../../examples/host/README.md) for the opt-in routes and the compiled core requirement.
