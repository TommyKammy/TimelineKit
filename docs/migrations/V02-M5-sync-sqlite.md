# v0.2 M5 reference-host database migration

The startup transaction applies [008-v02-sync.sql](../../examples/host/migrations/008-v02-sync.sql) to upgrade schema 7 to 8. It adds the change journal, opaque checkpoint state and retention floors. Existing history is available through the initial snapshot. The journal starts recording changes after the upgrade. Its rows hold identifiers and routing metadata, and replay reconstructs entries from their current authorized projections.

Before upgrading, stop writers and maintenance and preserve a consistent backup of SQLite and the private attachment directory. Follow the [M3 backup procedure](V02-M3-attachments-sqlite.md). If startup migration fails, the transaction rolls back. Correct the reported failure and reopen. If restoration is required, restore the paired backup into an isolated instance. Verify that existing entries, attachment access and operation receipts still work, then obtain a fresh sync snapshot before resuming. A checkpoint issued after the restored backup can expire on reconnect.

The reference host issues a fresh checkpoint with a maximum age of 24 hours. Retention and capacity limits can retire an older checkpoint sooner. On reset, discard the old view and obtain a fresh authorized snapshot. See [reference-host stream configuration](../../examples/host/README.md) for heartbeat and intermediary settings.
