# M6 reference-host search index

Migration 009 is additive. It creates audience-partitioned literal postings, dirty markers, backfill state and opaque cursor records without changing v1 entry DTOs. New and changed entries are marked dirty in SQLite before their transaction commits. The host indexes them in that transaction when its search normalizer is available; otherwise the affected readable partition remains unavailable until caught up. Background maintenance processes bounded batches and yields between them.

The stored algorithm key includes the search implementation, Unicode version and ICU version. Hosts and read workers with a different key fail search closed; v1 reads and writes remain available and continue marking index rows dirty. Do not run heterogeneous normalizers as if they were interchangeable. Coordinate a maintenance window and run:

```sh
pnpm --filter @timelinekit/core build
node examples/host/src/search-maintenance.ts /absolute/path/to/existing.db --rebuild
```

The command does not create a missing database. Rebuild gates partitions before purging old postings in bounded, restartable transactions. If interrupted during purge, rerun with `--rebuild`; after purge has completed and backfill is running, rerun without the flag to resume rather than restart. Old-runtime writers must not be allowed to index after the switch; an incompatible writer leaves dirty markers, so affected searches stay closed until a matching runtime catches up. Test a verified backup and restore procedure before maintenance. The utility assumes later database migrations retain the 009 search tables; review compatibility before using it against a later schema.

Search uses a read-only killable child process for persistent file databases. A one-second deadline is HTTP 504 (closed v2 `UNAVAILABLE` error body); an unavailable or unbuilt index returns a generic search `unavailable` response. The reference host does not offer search for `:memory:` databases. A search cursor has a fixed upper bound and binds the viewer, normalized query, access version and allowed-audience index generations. New appends above that upper bound do not invalidate it; edits, deletions or historical inserts within the bound require restart. No raw query or cursor is placed in a URL or reference-host request log.
