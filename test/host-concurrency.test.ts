import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import {
  adminAccess,
  createHost,
  databasePath,
  makeTempDir,
  openSession,
  removeTempDir,
  runWorker,
  scopeA,
  viewerA,
  waitFor,
} from './fixtures/host-test-helpers.js';
import type { ReferenceTimelineHost } from '../examples/host/src/index.js';

function rawCount(path: string, table: string): number {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const row = db
      .prepare(`SELECT COUNT(*) AS total FROM ${table}`)
      .get() as { total: number };
    return Number(row.total);
  } finally {
    db.close();
  }
}

function workerSubmission(
  databasePathValue: string,
  submissionId: string,
  text: string,
  sharedBuffer?: SharedArrayBuffer,
  mode: 'submit' | 'slow-submit' = 'submit',
) {
  return runWorker({
    mode,
    databasePath: databasePathValue,
    viewer: viewerA,
    access: adminAccess(scopeA.subject),
    scope: scopeA,
    submissionId,
    audience: 'participants',
    body: { format: 'plain', text },
    ...(sharedBuffer === undefined ? {} : { sharedBuffer }),
  });
}

describe('reference host: separate-connection worker concurrency', () => {
  it('converges parallel same-payload submissions on one entry and receipt', async () => {
    const directory = makeTempDir();
    const path = databasePath(directory);
    const host: ReferenceTimelineHost = createHost({ databasePath: path });
    try {
      openSession(host, viewerA, adminAccess(scopeA.subject));
      const results = await Promise.all(
        Array.from({ length: 4 }, () =>
          workerSubmission(path, 'parallel-same', 'same payload'),
        ),
      );
      for (const result of results) {
        expect(result.ok).toBe(true);
        if (result.ok) {
          const status = result.result as {
            status: string;
            receipt: { entryId: string; submissionId: string };
          };
          expect(status.status).toBe('committed');
          expect(status.receipt.submissionId).toBe('parallel-same');
        }
      }
      const entryIds = results.map((result) =>
        result.ok
          ? (result.result as { receipt: { entryId: string } }).receipt.entryId
          : null,
      );
      expect(new Set(entryIds).size).toBe(1);
      expect(rawCount(path, 'timeline_entry')).toBe(1);
      expect(rawCount(path, 'timeline_submission')).toBe(1);

      const status = host.getSubmissionStatus(
        host.createSession({
          viewer: viewerA,
          access: adminAccess(scopeA.subject),
        }),
        { scope: scopeA, submissionId: 'parallel-same' },
      );
      expect(status.status).toBe('committed');
    } finally {
      host.close();
      removeTempDir(directory);
    }
  }, 30_000);

  it('makes exactly one of several different parallel payloads win and conflicts the rest', async () => {
    const directory = makeTempDir();
    const path = databasePath(directory);
    const host = createHost({ databasePath: path });
    try {
      openSession(host, viewerA, adminAccess(scopeA.subject));
      const results = await Promise.all(
        Array.from({ length: 4 }, (_, index) =>
          workerSubmission(path, 'parallel-different', `payload-${index}`),
        ),
      );
      const committed = results.filter((result) => result.ok);
      expect(committed).toHaveLength(1);
      const committedResult = committed[0]!;
      if (!committedResult.ok) {
        throw new Error('unreachable');
      }
      const status = committedResult.result as {
        status: string;
        receipt: { entryId: string };
      };
      expect(status.status).toBe('committed');
      const conflicts = results.filter((result) => !result.ok);
      expect(conflicts).toHaveLength(3);
      for (const result of conflicts) {
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.code).toBe('IDEMPOTENCY_CONFLICT');
        }
      }
      expect(rawCount(path, 'timeline_entry')).toBe(1);
      expect(rawCount(path, 'timeline_submission')).toBe(1);

      const session = host.createSession({
        viewer: viewerA,
        access: adminAccess(scopeA.subject),
      });
      const page = host.listPage(session, { scope: scopeA, limit: 10 });
      expect(page.entries).toHaveLength(1);
      const entry = page.entries[0]!;
      if (entry.contentState !== 'visible' || entry.content.kind !== 'comment') {
        throw new Error('expected a visible comment');
      }
      expect(entry.content.body.format).toBe('plain');
      expect(
        [`payload-0`, `payload-1`, `payload-2`, `payload-3`],
      ).toContain(
        entry.content.body.format === 'plain' ? entry.content.body.text : '',
      );
    } finally {
      host.close();
      removeTempDir(directory);
    }
  }, 30_000);

  it('does not expose an uncommitted slow registration inside the old watermark', async () => {
    const directory = makeTempDir();
    const path = databasePath(directory);
    const host = createHost({ databasePath: path });
    const sharedBuffer = new SharedArrayBuffer(4);
    const state = new Int32Array(sharedBuffer);
    try {
      const session = openSession(host, viewerA, adminAccess(scopeA.subject));
      const first = host.submitComment(session, {
        scope: scopeA,
        submissionId: 'base-1',
        audience: 'participants',
        body: { format: 'plain', text: 'base one' },
      });
      const second = host.submitComment(session, {
        scope: scopeA,
        submissionId: 'base-2',
        audience: 'participants',
        body: { format: 'plain', text: 'base two' },
      });
      expect(first.status).toBe('committed');
      expect(second.status).toBe('committed');

      // Old series: upper bound is 2 and the cursor's last returned row is 2.
      const oldPage = host.listPage(session, { scope: scopeA, limit: 1 });
      expect(oldPage.nextCursor).not.toBeNull();
      const oldCursor = oldPage.nextCursor!;
      const oldUpper = 2;

      const slow = workerSubmission(
        path,
        'slow-commit',
        'slow commit body',
        sharedBuffer,
        'slow-submit',
      );
      await waitFor(
        () => Atomics.load(state, 0) === 1,
        10_000,
        'slow worker transaction',
      );

      // The worker holds BEGIN IMMEDIATE after inserting its entry and has not
      // committed. Readers on other connections must still see only base rows.
      const during = host.listPage(session, { scope: scopeA, limit: 100 });
      expect(
        during.entries.some((entry) =>
          JSON.stringify(entry).includes('slow commit body'),
        ),
      ).toBe(false);
      expect(rawCount(path, 'timeline_entry')).toBe(2);
      const upperRow = (() => {
        const db = new DatabaseSync(path);
        try {
          return db
            .prepare('SELECT last_position FROM timeline_scope')
            .get() as { last_position: number };
        } finally {
          db.close();
        }
      })();
      expect(Number(upperRow.last_position)).toBe(oldUpper);

      Atomics.store(state, 0, 2);
      Atomics.notify(state, 0);
      const slowResult = await slow;
      expect(slowResult.ok).toBe(true);
      if (slowResult.ok) {
        expect(
          (slowResult.result as { status: string }).status,
        ).toBe('committed');
      }

      const after = host.listPage(session, { scope: scopeA, limit: 100 });
      expect(after.entries).toHaveLength(3);
      expect(JSON.stringify(after.entries[0])).toContain('slow commit body');

      // The old series still excludes position 3 and does not skip base row 1.
      const continuation = host.listPage(session, {
        scope: scopeA,
        limit: 1,
        cursor: oldCursor,
      });
      expect(continuation.entries).toHaveLength(1);
      expect(JSON.stringify(continuation.entries[0])).toContain('base one');
      expect(JSON.stringify(continuation)).not.toContain('slow commit body');

      // A fresh first page with a new upper bound includes it as newest.
      const refreshed = host.listPage(session, { scope: scopeA, limit: 100 });
      expect(
        refreshed.entries.map((entry) =>
          JSON.stringify(entry).includes('slow commit body')
            ? 'slow'
            : 'base',
        ),
      ).toEqual(['slow', 'base', 'base']);
    } finally {
      Atomics.store(state, 0, 2);
      Atomics.notify(state, 0);
      host.close();
      removeTempDir(directory);
    }
  }, 30_000);

  it('deduplicates one source event across parallel worker connections', async () => {
    const directory = makeTempDir();
    const path = databasePath(directory);
    const host = createHost({ databasePath: path });
    try {
      openSession(host, viewerA, adminAccess(scopeA.subject));
      const results = await Promise.all(
        Array.from({ length: 4 }, () =>
          runWorker({
            mode: 'ingest',
            databasePath: path,
            viewer: viewerA,
            access: adminAccess(scopeA.subject),
            scope: scopeA,
            sourceName: 'parallel-source',
            sourceEventId: 'parallel-event',
            correlationId: 'parallel-correlation',
            family: 'activity',
            eventType: 'record.created',
            audience: 'participants',
            actor: { kind: 'service', label: 'Service' },
            summary: 'parallel ingest',
            content: { kind: 'activity' },
          }),
        ),
      );
      for (const result of results) {
        expect(result.ok).toBe(true);
      }
      const ids = results.map((result) =>
        result.ok
          ? (result.result as { entryId: string }).entryId
          : null,
      );
      expect(new Set(ids).size).toBe(1);
      expect(rawCount(path, 'timeline_entry')).toBe(1);
      expect(rawCount(path, 'timeline_source_dedup')).toBe(1);
      const deduped = results.filter(
        (result) =>
          result.ok &&
          (result.result as { deduped: boolean }).deduped === false,
      );
      expect(deduped).toHaveLength(1);
    } finally {
      host.close();
      removeTempDir(directory);
    }
  }, 30_000);
});
