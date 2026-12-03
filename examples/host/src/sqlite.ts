/**
 * SQLite connection and transaction helpers for the reference host.
 *
 * Requirements from docs/reference-host.md: WAL, `foreign_keys = ON`,
 * `busy_timeout = 5000`, and `BEGIN IMMEDIATE` for every write transaction.
 * The T3 ACL / outbox tables are applied as an explicit migration
 * (`migrations/002-t3-host.sql`) so the G0 `schema.sql` and its test remain
 * valid without rewriting that artifact.
 */

import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { initializeSearchAlgorithmInTransaction } from './search-index.ts';

// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { HostError, isBusyError } from './errors.ts';

const SCHEMA_SQL = readFileSync(
  new URL('../schema.sql', import.meta.url),
  'utf8',
);
const MIGRATION_SQL = readFileSync(
  new URL('../migrations/002-t3-host.sql', import.meta.url),
  'utf8',
);
const M1_MIGRATION_SQL = readFileSync(
  new URL('../migrations/003-v02-m1.sql', import.meta.url),
  'utf8',
);
const M2_MIGRATION_SQL = readFileSync(
  new URL('../migrations/004-v02-rich.sql', import.meta.url),
  'utf8',
);
const M3_MIGRATION_SQL = readFileSync(
  new URL('../migrations/005-v02-attachments.sql', import.meta.url),
  'utf8',
);
const M3_MENTIONS_SQL = readFileSync(
  new URL('../migrations/006-v02-mentions.sql', import.meta.url),
  'utf8',
);
const M4_MIGRATION_SQL = readFileSync(
  new URL('../migrations/007-v02-edits.sql', import.meta.url),
  'utf8',
);
const M5_MIGRATION_SQL = readFileSync(
  new URL('../migrations/008-v02-sync.sql', import.meta.url),
  'utf8',
);
const M6_MIGRATION_SQL = readFileSync(
  new URL('../migrations/009-v02-search.sql', import.meta.url),
  'utf8',
);
const M7_MIGRATION_SQL = readFileSync(
  new URL('../migrations/010-v02-conversation.sql', import.meta.url),
  'utf8',
);

const M7_READ_AUDIENCES_SQL = readFileSync(
  new URL('../migrations/011-v02-read-audiences.sql', import.meta.url),
  'utf8',
);

export type HostDatabase = DatabaseSync;

export function openHostDatabase(databasePath: string): HostDatabase {
  if (typeof databasePath !== 'string' || databasePath.length === 0) {
    throw new TypeError('databasePath must be a non-empty string');
  }
  const db = new DatabaseSync(databasePath);
  try {
    // Set the busy timeout before any statement that can contend for a lock.
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA journal_mode = WAL;');
    // Recheck under the write lock so concurrent openers cannot both migrate.
    // schema.sql is also a standalone G0 artifact with connection PRAGMAs;
    // those must not reset a newer version or change journal mode in a tx.
    writeTransaction(db, () => {
      const { user_version: version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
      if (version > 11) throw new Error(`Unsupported reference-host database version ${version}`);
      if (version === 0) {
        const existing = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1").get();
        if (existing) throw new Error('Unversioned non-empty reference-host database');
        db.exec(SCHEMA_SQL.replace(/^PRAGMA .*;\s*$/gm, ''));
      }
      if (version < 2) db.exec(MIGRATION_SQL);
      if (version < 3) db.exec(M1_MIGRATION_SQL);
      if (version < 4) db.exec(M2_MIGRATION_SQL);
      if (version < 5) db.exec(M3_MIGRATION_SQL);
      if (version < 6) db.exec(M3_MENTIONS_SQL);
      if (version < 7) db.exec(M4_MIGRATION_SQL);
      if (version < 8) db.exec(M5_MIGRATION_SQL);
      if (version < 9) db.exec(M6_MIGRATION_SQL);
      if (version < 10) db.exec(M7_MIGRATION_SQL);
      if (version < 11) db.exec(M7_READ_AUDIENCES_SQL);
      // Never change an existing key automatically: incompatible runtimes
      // keep v1 available while search remains gated until maintenance.
      if (!db.prepare('SELECT 1 FROM timeline_search_meta WHERE singleton=1').get()) initializeSearchAlgorithmInTransaction(db);
    });
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // Nothing else to do; the original error is reported below.
    }
    throw error;
  }
}

/**
 * Run a write transaction. `BEGIN IMMEDIATE` takes the write lock up front so
 * position allocation and the entry / submission / dedup / outbox rows commit
 * atomically and in one confirmed order.
 */
export function writeTransaction<T>(
  db: HostDatabase,
  operation: () => T,
): T {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = operation();
    db.exec('COMMIT;');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // A failed rollback must not mask the original failure.
    }
    if (isBusyError(error)) {
      throw new HostError('UNAVAILABLE', 'database busy');
    }
    throw error;
  }
}

/**
 * Run a consistent read transaction. A list request reads ACL, watermark,
 * cursor binding, access revision, and page rows from one snapshot.
 */
export function readTransaction<T>(
  db: HostDatabase,
  operation: () => T,
): T {
  db.exec('BEGIN;');
  try {
    const result = operation();
    db.exec('COMMIT;');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // A failed rollback must not mask the original failure.
    }
    if (isBusyError(error)) {
      throw new HostError('UNAVAILABLE', 'database busy');
    }
    throw error;
  }
}

export function isoFromMs(ms: number): string {
  if (!Number.isFinite(ms)) {
    throw new TypeError('clock returned a non-finite time');
  }
  return new Date(ms).toISOString();
}
