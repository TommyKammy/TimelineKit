import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';

const schemaSql = readFileSync(
  new URL('../examples/host/schema.sql', import.meta.url),
  'utf8',
);

function openDatabase(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql);
  db.exec(`
    INSERT INTO timeline_scope
      (scope_key, tenant_id, subject_type, subject_id, created_at, updated_at)
    VALUES
      ('scope_1', 'tenant_1', 'incident', 'INC-1', 't', 't');
  `);
  return db;
}

function insertVisibleEntry(
  db: DatabaseSync,
  options: { entryId?: string; position?: number; sourceJson?: string } = {},
): void {
  const entryId = options.entryId ?? 'evt_1';
  const position = options.position ?? 1;
  const sourceJson = options.sourceJson ?? '{"name":"host","eventId":"src_1"}';
  db.exec(`
    INSERT INTO timeline_entry
      (scope_key, entry_id, position, schema_version, family, event_type,
       recorded_at, audience, actor_json, summary, source_json,
       content_state, content_json, projection_version, created_at, updated_at)
    VALUES
      ('scope_1', '${entryId}', ${position}, 1, 'comment', 'comment.created',
       '2026-11-30T00:00:00.000Z', 'internal', '{}', 'summary',
       '${sourceJson}', 'visible', '{"kind":"comment"}', 1, 't', 't');
  `);
}

function insertDedup(
  db: DatabaseSync,
  options: { sourceEventId?: string; entryId?: string } = {},
): void {
  const sourceEventId = options.sourceEventId ?? 'src_1';
  const entryId = options.entryId ?? 'evt_1';
  db.exec(`
    INSERT INTO timeline_source_dedup
      (scope_key, source_name, source_event_id, entry_id, created_at)
    VALUES
      ('scope_1', 'host', '${sourceEventId}', '${entryId}', 't');
  `);
}

describe('reference host SQLite schema', () => {
  it('executes on Node built-in SQLite', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(schemaSql);

      const tables = (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(tables).toEqual(
        expect.arrayContaining([
          'timeline_cursor',
          'timeline_entry',
          'timeline_scope',
          'timeline_source_dedup',
          'timeline_submission',
        ]),
      );

      const indexes = (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name",
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(indexes).toEqual(
        expect.arrayContaining([
          'timeline_cursor_expiry',
          'timeline_entry_list',
          'timeline_source_dedup_entry',
        ]),
      );
      expect(indexes).not.toContain('timeline_entry_source_dedup');

      expect(
        (db.prepare('PRAGMA user_version').get() as { user_version: number })
          .user_version,
      ).toBe(1);
      expect(
        (db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number })
          .foreign_keys,
      ).toBe(1);
    } finally {
      db.close();
    }
  });

  it('refuses a redacted row that still carries content', () => {
    const db = openDatabase();
    try {
      expect(() => insertVisibleEntry(db, { sourceJson: '{"name":"host"}' })).not.toThrow();
      expect(() =>
        db.exec(`
          UPDATE timeline_entry
          SET content_state = 'redacted',
              content_json = '{"kind":"comment"}'
          WHERE scope_key = 'scope_1' AND entry_id = 'evt_1';
        `),
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it('keeps the internal source dedup key after projection redaction', () => {
    const db = openDatabase();
    try {
      insertVisibleEntry(db);
      insertDedup(db);

      // A re-delivered source event must not create a second entry.
      expect(() => insertDedup(db)).toThrow();

      db.exec(`
        UPDATE timeline_entry
        SET content_state = 'redacted',
            content_json = NULL,
            summary = 'この活動は表示できません',
            actor_json = '{"kind":"system","label":"非公開"}',
            source_json = '{"name":"redacted"}',
            projection_version = 2
        WHERE scope_key = 'scope_1' AND entry_id = 'evt_1';
      `);

      expect(
        db
          .prepare(
            "SELECT source_name, source_event_id, entry_id FROM timeline_source_dedup",
          )
          .all(),
      ).toEqual([
        { source_name: 'host', source_event_id: 'src_1', entry_id: 'evt_1' },
      ]);
      expect(
        (
          db
            .prepare(
              "SELECT source_json FROM timeline_entry WHERE scope_key = 'scope_1' AND entry_id = 'evt_1'",
            )
            .get() as { source_json: string }
        ).source_json,
      ).toBe('{"name":"redacted"}');

      // The entry is soft-deleted, not physically removed; dedup retains the
      // internal key and blocks an unguarded physical delete.
      expect(() =>
        db.exec(
          "DELETE FROM timeline_entry WHERE scope_key = 'scope_1' AND entry_id = 'evt_1'",
        ),
      ).toThrow();
    } finally {
      db.close();
    }
  });

  it('requires a non-empty rejected code and message', () => {
    const db = openDatabase();
    const insertRejected = (
      submissionId: string,
      code: string | null,
      message: string | null,
    ): void => {
      const codeSql = code === null ? 'NULL' : `'${code}'`;
      const messageSql = message === null ? 'NULL' : `'${message}'`;
      db.exec(`
        INSERT INTO timeline_submission
          (tenant_id, actor_key, submission_id, scope_key, payload_fingerprint,
           status, rejection_code, rejection_message, created_at, updated_at)
        VALUES
          ('tenant_1', 'actor_1', '${submissionId}', 'scope_1', 'fingerprint',
           'rejected', ${codeSql}, ${messageSql}, 't', 't');
      `);
    };

    try {
      expect(() => insertRejected('sub_null_code', null, 'reason')).toThrow();
      expect(() => insertRejected('sub_empty_code', '', 'reason')).toThrow();
      expect(() => insertRejected('sub_blank_code', '   ', 'reason')).toThrow();
      expect(() => insertRejected('sub_null_message', 'CODE', null)).toThrow();
      expect(() => insertRejected('sub_empty_message', 'CODE', '')).toThrow();
      expect(() => insertRejected('sub_blank_message', 'CODE', '   ')).toThrow();

      expect(() =>
        insertRejected('sub_valid_rejection', 'CODE', 'reason'),
      ).not.toThrow();
    } finally {
      db.close();
    }
  });
});
