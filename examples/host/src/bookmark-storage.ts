import type { BookmarkSnapshot, BookmarkTarget } from '@timelinekit/core/controller/bookmark';
// @ts-ignore Node type stripping requires explicit .ts.
import { HostError } from './errors.ts';
// @ts-ignore Node type stripping requires explicit .ts.
import { writeTransaction, type HostDatabase } from './sqlite.ts';
// @ts-ignore Node type stripping requires explicit .ts.
import { invalid, prop, readClosedRecord, readIdentifier, readScope, sha256Text } from './validation.ts';

/** An additive extension. Older hosts must still be able to open user_version 11. */
export function enableBookmarks(db: HostDatabase) {
  writeTransaction(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS timeline_bookmark (
      scope_key TEXT NOT NULL REFERENCES timeline_scope(scope_key) ON DELETE CASCADE,
      viewer_key TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK(revision > 0),
      entry_id TEXT, parent_id TEXT, projection INTEGER,
      PRIMARY KEY(scope_key, viewer_key)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS timeline_bookmark_operation (
      scope_key TEXT NOT NULL, viewer_key TEXT NOT NULL,
      operation_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
      PRIMARY KEY(scope_key, viewer_key, operation_id),
      FOREIGN KEY(scope_key, viewer_key) REFERENCES timeline_bookmark(scope_key, viewer_key) ON DELETE CASCADE
    ) WITHOUT ROWID;
  `));
}

export function parseBookmarkChange(input: unknown, conversation: boolean) {
  const record = readClosedRecord(input, 'bookmark', ['scope', 'expectedRevision', 'accessVersion', 'operationId', 'target']);
  const scope = readScope(prop(record, 'scope'));
  const operationId = readIdentifier(prop(record, 'operationId'), 'operationId');
  const accessVersion = readIdentifier(prop(record, 'accessVersion'), 'accessVersion');
  const expectedRevision = prop(record, 'expectedRevision');
  if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) ||
      expectedRevision < 0 || expectedRevision === Number.MAX_SAFE_INTEGER) invalid('revision');
  const value = prop(record, 'target');
  let target: BookmarkTarget | null = null;
  if (value !== null) {
    const row = readClosedRecord(value, 'target', ['entryId', 'parentEntryId', 'projectionVersion']);
    const entryId = readIdentifier(prop(row, 'entryId'), 'entryId');
    const projectionVersion = prop(row, 'projectionVersion');
    if (typeof projectionVersion !== 'number' || !Number.isSafeInteger(projectionVersion) || projectionVersion < 1)
      invalid('projectionVersion');
    target = { entryId, projectionVersion };
    if (Object.hasOwn(row, 'parentEntryId')) {
      const parentEntryId = readIdentifier(prop(row, 'parentEntryId'), 'parentEntryId');
      if (!conversation || parentEntryId === entryId) invalid('parentEntryId');
      target = { ...target, parentEntryId };
    }
  }
  return { scope, target, accessVersion, operationId, expectedRevision };
}

/** Caller has authenticated the viewer and checked the scope in this transaction. */
export function bookmarkInTransaction(
  db: HostDatabase, key: string, viewer: string, conversation: boolean, participants: boolean,
  context: Pick<BookmarkSnapshot, 'scope' | 'accessVersion'>,
  change?: ReturnType<typeof parseBookmarkChange>,
): BookmarkSnapshot {
  const row = db.prepare(`SELECT revision,entry_id,parent_id,projection FROM timeline_bookmark
    WHERE scope_key=? AND viewer_key=?`).get(key, viewer);
  const revision = Number(row?.revision ?? 0);
  function visible(target: BookmarkTarget) {
    if (!participants || (target.parentEntryId && !conversation)) return 0;
    const result = db.prepare(`SELECT e.projection_version FROM timeline_entry e
      LEFT JOIN timeline_reply r ON r.scope_key=e.scope_key AND r.entry_id=e.entry_id
      WHERE e.scope_key=? AND e.entry_id=? AND e.family='comment'
        AND e.audience='participants' AND e.content_state='visible' AND r.root_id IS ?
        AND (r.root_id IS NULL OR (r.audience=e.audience AND EXISTS (
          SELECT 1 FROM timeline_entry p WHERE p.scope_key=e.scope_key AND p.entry_id=r.root_id
          AND p.family='comment' AND p.audience=e.audience AND p.content_state IN ('visible','deleted'))))`)
      .get(key, target.entryId, target.parentEntryId ?? null);
    return Number(result?.projection_version ?? 0);
  }
  const current = (): BookmarkSnapshot => {
    const saved = row?.entry_id ? {
      entryId: String(row.entry_id), projectionVersion: Number(row.projection),
      ...(row.parent_id ? { parentEntryId: String(row.parent_id) } : {}),
    } : null;
    return { ...context, revision, target: saved && visible(saved) >= saved.projectionVersion ? saved : null };
  };
  if (!change) return current();
  const { accessVersion, expectedRevision, operationId, target } = change;
  if (accessVersion !== context.accessVersion) throw new HostError('VIEW_CHANGED');
  const fingerprint = sha256Text(JSON.stringify([accessVersion, expectedRevision, target]));
  const previous = db.prepare(`SELECT fingerprint FROM timeline_bookmark_operation
    WHERE scope_key=? AND viewer_key=? AND operation_id=?`).get(key, viewer, operationId);
  if (previous || revision !== expectedRevision) {
    // A replay must not restore a position superseded by a later writer.
    if (previous?.fingerprint === fingerprint && revision === expectedRevision + 1) {
      const snapshot = current();
      if (!target || snapshot.target) return snapshot;
    }
    throw new HostError('IDEMPOTENCY_CONFLICT');
  }
  if (target && visible(target) !== target.projectionVersion) throw new HostError('IDEMPOTENCY_CONFLICT');
  db.prepare(`INSERT INTO timeline_bookmark(scope_key,viewer_key,revision,entry_id,parent_id,projection)
    VALUES(?,?,?,?,?,?) ON CONFLICT(scope_key,viewer_key) DO UPDATE SET
      revision=excluded.revision,entry_id=excluded.entry_id,parent_id=excluded.parent_id,projection=excluded.projection`)
    .run(key, viewer, revision + 1, target?.entryId ?? null, target?.parentEntryId ?? null, target?.projectionVersion ?? null);
  db.prepare('INSERT INTO timeline_bookmark_operation VALUES(?,?,?,?)').run(key, viewer, operationId, fingerprint);
  return { ...context, revision: revision + 1, target };
}
