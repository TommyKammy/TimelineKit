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
import { HostError, isBusyError } from './errors.ts';

const SCHEMA_SQL = readFileSync(
  new URL('../schema.sql', import.meta.url),
  'utf8',
);
const MIGRATION_SQL = readFileSync(
  new URL('../migrations/002-t3-host.sql', import.meta.url),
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
    db.exec(SCHEMA_SQL);
    db.exec(MIGRATION_SQL);
    db.exec('PRAGMA foreign_keys = ON;');
    const version = db.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    if (version.user_version < 2) {
      throw new Error('T3 reference-host migration was not applied');
    }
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
