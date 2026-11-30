import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import { createTimelineController } from '@timelinekit/core/controller';
import type { TimelineController } from '@timelinekit/core/controller';

import {
  accessFor,
  adminAccess,
  createHost,
  databasePath,
  makeTempDir,
  openSession,
  removeTempDir,
  scopeA,
  viewerA,
  viewerB,
} from './fixtures/host-test-helpers.js';
import {
  createHttpTimelineProvider,
  createServer,
} from '../examples/host/src/index.js';
import type {
  HostSourceEventInput,
  ReferenceTimelineHost,
} from '../examples/host/src/index.js';

function activity(
  index: number,
  options: {
    audience?: 'participants' | 'internal';
    summary?: string;
    text?: string;
  } = {},
): HostSourceEventInput {
  return {
    scope: scopeA,
    sourceName: 'access-version-test',
    sourceEventId: `source_${index}`,
    family: 'activity',
    eventType: 'record.created',
    audience: options.audience ?? 'participants',
    actor: { kind: 'service', label: 'Service' },
    summary: options.summary ?? `activity ${index}`,
    content:
      options.text === undefined
        ? { kind: 'activity' }
        : { kind: 'activity', body: { format: 'plain', text: options.text } },
  };
}

function entriesCount(host: ReferenceTimelineHost): number {
  const db = new DatabaseSync(host.databasePath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const row = db
      .prepare(
        'SELECT COUNT(*) AS total FROM timeline_entry e JOIN timeline_scope s ON s.scope_key = e.scope_key WHERE s.tenant_id = ? AND s.subject_type = ? AND s.subject_id = ?',
      )
      .get(scopeA.tenantId, scopeA.subject.type, scopeA.subject.id) as {
      total: number;
    };
    return Number(row.total);
  } finally {
    db.close();
  }
}

describe('reference host: stable accessVersion across fresh-page membership changes', () => {
  it('keeps accessVersion stable when an empty scope receives its first comment', () => {
    const directory = makeTempDir();
    const host = createHost({ databasePath: databasePath(directory) });
    try {
      const session = openSession(host, viewerA, adminAccess(scopeA.subject));
      const before = host.listPage(session, { scope: scopeA, limit: 10 });
      expect(before.entries).toEqual([]);
      expect(before.nextCursor).toBeNull();

      const committed = host.submitComment(session, {
        scope: scopeA,
        submissionId: 'av-empty-first',
        audience: 'participants',
        body: { format: 'plain', text: 'first comment' },
      });
      expect(committed.status).toBe('committed');

      const after = host.listPage(session, { scope: scopeA, limit: 10 });
      expect(after.entries).toHaveLength(1);
      expect(after.nextCursor).toBeNull();
      expect(after.viewId).not.toBe(before.viewId);
      expect(after.accessVersion).toBe(before.accessVersion);
    } finally {
      host.close();
      removeTempDir(directory);
    }
  });

  it('keeps accessVersion stable when a non-empty scope receives another row', () => {
    const directory = makeTempDir();
    const host = createHost({ databasePath: databasePath(directory) });
    try {
      const session = openSession(host, viewerA, adminAccess(scopeA.subject));
      host.ingestSourceEvent(activity(1, { summary: 'base row' }));
      const before = host.listPage(session, { scope: scopeA, limit: 10 });
      expect(before.entries).toHaveLength(1);

      host.ingestSourceEvent(activity(2, { summary: 'new row' }));
      const after = host.listPage(session, { scope: scopeA, limit: 10 });
      expect(after.entries).toHaveLength(2);
      expect(after.viewId).not.toBe(before.viewId);
      expect(after.accessVersion).toBe(before.accessVersion);

      // Submitting a comment is also a new version-1 row.
      host.submitComment(session, {
        scope: scopeA,
        submissionId: 'av-nonempty-comment',
        audience: 'participants',
        body: { format: 'plain', text: 'comment row' },
      });
      const afterComment = host.listPage(session, { scope: scopeA, limit: 10 });
      expect(afterComment.entries).toHaveLength(3);
      expect(afterComment.accessVersion).toBe(before.accessVersion);
    } finally {
      host.close();
      removeTempDir(directory);
    }
  });

  it('keeps a fixed-upper cursor valid across a new registration and does not skip rows', () => {
    const directory = makeTempDir();
    const host = createHost({ databasePath: databasePath(directory) });
    try {
      const session = openSession(host, viewerA, adminAccess(scopeA.subject));
      host.ingestSourceEvent(activity(1, { summary: 'old one' }));
      host.ingestSourceEvent(activity(2, { summary: 'old two' }));
      const first = host.listPage(session, { scope: scopeA, limit: 1 });
      expect(first.nextCursor).not.toBeNull();
      const cursor = first.nextCursor!;

      host.ingestSourceEvent(activity(3, { summary: 'new row after cursor' }));

      const continuation = host.listPage(session, {
        scope: scopeA,
        limit: 1,
        cursor,
      });
      expect(continuation.entries).toHaveLength(1);
      expect(JSON.stringify(continuation.entries[0])).toContain('old one');
      expect(JSON.stringify(continuation)).not.toContain('new row after cursor');
      expect(continuation.accessVersion).toBe(first.accessVersion);

      const refreshed = host.listPage(session, { scope: scopeA, limit: 10 });
      expect(refreshed.entries).toHaveLength(3);
      expect(refreshed.accessVersion).toBe(first.accessVersion);
    } finally {
      host.close();
      removeTempDir(directory);
    }
  });

  it('changes accessVersion for authorized redaction but not for a hidden internal row', () => {
    const directory = makeTempDir();
    const host = createHost({ databasePath: databasePath(directory) });
    try {
      const participant = openSession(
        host,
        viewerA,
        accessFor(scopeA.subject, {
          read: ['participants'],
          comment: ['participants'],
          viewResults: true,
        }),
      );
      const internal = openSession(host, viewerB, adminAccess(scopeA.subject));
      host.ingestSourceEvent(activity(1, { summary: 'participant row' }));
      host.ingestSourceEvent(
        activity(2, { audience: 'internal', summary: 'hidden row' }),
      );

      const participantBefore = host.listPage(participant, {
        scope: scopeA,
        limit: 10,
      });
      const internalBefore = host.listPage(internal, {
        scope: scopeA,
        limit: 10,
      });
      const internalCursorPage = host.listPage(internal, {
        scope: scopeA,
        limit: 1,
      });
      const internalCursor = internalCursorPage.nextCursor;

      const hidden = internalBefore.entries.find(
        (entry) => entry.summary === 'hidden row',
      )!;
      host.redactEntry({
        scope: scopeA,
        entryId: hidden.id,
        mode: 'redacted',
      });

      const participantAfterHidden = host.listPage(participant, {
        scope: scopeA,
        limit: 10,
      });
      expect(participantAfterHidden.accessVersion).toBe(
        participantBefore.accessVersion,
      );

      const visible = participantBefore.entries.find(
        (entry) => entry.summary === 'participant row',
      )!;
      host.redactEntry({
        scope: scopeA,
        entryId: visible.id,
        mode: 'redacted',
      });
      const participantAfterVisible = host.listPage(participant, {
        scope: scopeA,
        limit: 10,
      });
      expect(participantAfterVisible.accessVersion).not.toBe(
        participantBefore.accessVersion,
      );

      // The internal viewer sees both rows, so the hidden redaction changed its
      // context and invalidates its fixed-upper cursor.
      expect(internalCursor).not.toBeNull();
      expect(() =>
        host.listPage(internal, {
          scope: scopeA,
          limit: 1,
          cursor: internalCursor!,
        }),
      ).toThrowError(expect.objectContaining({ code: 'VIEW_CHANGED' }));
      const internalAfter = host.listPage(internal, { scope: scopeA, limit: 10 });
      expect(internalAfter.accessVersion).not.toBe(internalBefore.accessVersion);
    } finally {
      host.close();
      removeTempDir(directory);
    }
  });

  it('changes accessVersion on ACL grants and invalidates an old cursor', () => {
    const directory = makeTempDir();
    const host = createHost({ databasePath: databasePath(directory) });
    try {
      const session = openSession(
        host,
        viewerA,
        accessFor(scopeA.subject, {
          read: ['participants'],
          comment: ['participants'],
          viewResults: true,
        }),
      );
      host.ingestSourceEvent(activity(1));
      host.ingestSourceEvent(activity(2));
      const page = host.listPage(session, { scope: scopeA, limit: 1 });
      expect(page.nextCursor).not.toBeNull();

      host.updateAccess(
        session,
        accessFor(scopeA.subject, {
          read: ['participants', 'internal'],
          comment: ['participants'],
          viewResults: true,
        }),
      );
      expect(() =>
        host.listPage(session, {
          scope: scopeA,
          limit: 1,
          cursor: page.nextCursor!,
        }),
      ).toThrowError(expect.objectContaining({ code: 'VIEW_CHANGED' }));
    } finally {
      host.close();
      removeTempDir(directory);
    }
  });

  it('invalidates a historical cursor whose stored accessVersion uses the old algorithm', () => {
    const directory = makeTempDir();
    const host = createHost({ databasePath: databasePath(directory) });
    try {
      const session = openSession(host, viewerA, adminAccess(scopeA.subject));
      host.ingestSourceEvent(activity(1));
      host.ingestSourceEvent(activity(2));
      const page = host.listPage(session, { scope: scopeA, limit: 1 });
      const cursor = page.nextCursor!;
      expect(cursor).not.toBeNull();

      const db = new DatabaseSync(databasePath(directory));
      try {
        db.exec('PRAGMA busy_timeout = 5000;');
        db.prepare(
          'UPDATE timeline_cursor SET access_version = ? WHERE cursor_id = ?',
        ).run('av_legacy_algorithm_value', cursor);
      } finally {
        db.close();
      }
      expect(() =>
        host.listPage(session, { scope: scopeA, limit: 1, cursor }),
      ).toThrowError(expect.objectContaining({ code: 'VIEW_CHANGED' }));
    } finally {
      host.close();
      removeTempDir(directory);
    }
  });
});

describe('reference host: controller submission terminal survives fresh refresh', () => {
  function createController(
    host: ReferenceTimelineHost,
    sessionIdCalls: { count: number },
  ): TimelineController {
    const session = openSession(host, viewerA, adminAccess(scopeA.subject));
    return createTimelineController({
      provider: session.provider,
      context: { scope: scopeA, viewerKey: viewerA.viewerKey },
      createSubmissionId: () => {
        sessionIdCalls.count += 1;
        return `controller-submission-${sessionIdCalls.count}`;
      },
    });
  }

  it('retains a committed receipt and one entry after refresh on an empty scope', async () => {
    const directory = makeTempDir();
    const host = createHost({ databasePath: databasePath(directory) });
    const idCalls = { count: 0 };
    const controller = createController(host, idCalls);
    try {
      await controller.refresh();
      const before = controller.getState();
      expect(before.entries).toEqual([]);
      expect(before.capabilities?.commentAudiences).toContain('participants');

      await controller.submit({
        audience: 'participants',
        body: { format: 'plain', text: 'controller empty case' },
      });
      const committed = controller.getState().submission;
      expect(committed.phase).toBe('committed');
      expect(committed.submissionId).toBe('controller-submission-1');
      expect(committed.receipt).not.toBeNull();
      const receipt = committed.receipt;
      const accessBefore = controller.getState().accessVersion;
      const viewBefore = controller.getState().viewId;

      await controller.refresh();
      const state = controller.getState();
      expect(state.submission.phase).toBe('committed');
      expect(state.submission.submissionId).toBe('controller-submission-1');
      expect(state.submission.receipt).toEqual(receipt);
      expect(state.submission.body).toBeNull();
      expect(state.entries).toHaveLength(1);
      expect(state.viewId).not.toBe(viewBefore);
      expect(state.accessVersion).toBe(accessBefore);
      expect(idCalls.count).toBe(1);
      expect(entriesCount(host)).toBe(1);
    } finally {
      controller.destroy();
      host.close();
      removeTempDir(directory);
    }
  }, 20_000);

  it('retains a committed receipt and stable accessVersion over the real HTTP provider', async () => {
    const directory = makeTempDir();
    const host = createHost({ databasePath: databasePath(directory) });
    const idCalls = { count: 0 };
    const session = openSession(host, viewerA, adminAccess(scopeA.subject));
    const server = await createServer({ host, port: 0 });
    try {
      const provider = createHttpTimelineProvider({
        baseUrl: server.url,
        sessionToken: session.token,
        csrfToken: session.csrfToken,
      });
      const controller = createTimelineController({
        provider,
        context: { scope: scopeA, viewerKey: viewerA.viewerKey },
        createSubmissionId: () => {
          idCalls.count += 1;
          return `http-submission-${idCalls.count}`;
        },
      });
      try {
        await controller.refresh();
        const before = controller.getState();
        expect(before.entries).toEqual([]);
        expect(before.capabilities?.commentAudiences).toContain('participants');

        await controller.submit({
          audience: 'participants',
          body: { format: 'plain', text: 'http controller case' },
        });
        const committed = controller.getState().submission;
        expect(committed.phase).toBe('committed');
        const receipt = committed.receipt;
        expect(receipt).not.toBeNull();
        const accessBefore = controller.getState().accessVersion;
        const viewBefore = controller.getState().viewId;

        await controller.refresh();
        const state = controller.getState();
        expect(state.submission.phase).toBe('committed');
        expect(state.submission.receipt).toEqual(receipt);
        expect(state.submission.body).toBeNull();
        expect(state.entries).toHaveLength(1);
        expect(state.viewId).not.toBe(viewBefore);
        expect(state.accessVersion).toBe(accessBefore);
        expect(idCalls.count).toBe(1);
        expect(entriesCount(host)).toBe(1);
      } finally {
        controller.destroy();
      }
    } finally {
      await server.close();
      host.close();
      removeTempDir(directory);
    }
  }, 30_000);

  it('retains a committed receipt after refresh on a non-empty scope', async () => {
    const directory = makeTempDir();
    const host = createHost({ databasePath: databasePath(directory) });
    const idCalls = { count: 0 };
    try {
      host.ingestSourceEvent(activity(1, { summary: 'existing row' }));
      const controller = createController(host, idCalls);
      try {
        await controller.refresh();
        expect(controller.getState().entries).toHaveLength(1);
        await controller.submit({
          audience: 'participants',
          body: { format: 'plain', text: 'controller nonempty case' },
        });
        const committed = controller.getState().submission;
        expect(committed.phase).toBe('committed');
        const receipt = committed.receipt;
        const accessBefore = controller.getState().accessVersion;
        const viewBefore = controller.getState().viewId;

        await controller.refresh();
        const state = controller.getState();
        expect(state.submission.phase).toBe('committed');
        expect(state.submission.receipt).toEqual(receipt);
        expect(state.entries).toHaveLength(2);
        expect(state.viewId).not.toBe(viewBefore);
        expect(state.accessVersion).toBe(accessBefore);
        expect(idCalls.count).toBe(1);
        expect(entriesCount(host)).toBe(2);
      } finally {
        controller.destroy();
      }
    } finally {
      host.close();
      removeTempDir(directory);
    }
  }, 20_000);

  it('still invalidates and detaches on an actual authorized projection change', async () => {
    const directory = makeTempDir();
    const host = createHost({ databasePath: databasePath(directory) });
    const idCalls = { count: 0 };
    let detached = 0;
    try {
      host.ingestSourceEvent(activity(1, { summary: 'will be redacted' }));
      const session = openSession(host, viewerA, adminAccess(scopeA.subject));
      const controller = createTimelineController({
        provider: session.provider,
        context: { scope: scopeA, viewerKey: viewerA.viewerKey },
        createSubmissionId: () => {
          idCalls.count += 1;
          return `detach-submission-${idCalls.count}`;
        },
        onSubmissionDetached: () => {
          detached += 1;
        },
      });
      try {
        await controller.refresh();
        const entry = controller.getState().entries[0]!;
        await controller.submit({
          audience: 'participants',
          body: { format: 'plain', text: 'terminal before redaction' },
        });
        expect(controller.getState().submission.phase).toBe('committed');
        const committedReceipt = controller.getState().submission.receipt;
        expect(committedReceipt).not.toBeNull();

        host.redactEntry({
          scope: scopeA,
          entryId: entry.id,
          mode: 'redacted',
        });
        await controller.refresh();
        const state = controller.getState();
        // An authorized disclosure change still takes the security path:
        // the old terminal is not carried into the new access context.
        expect(state.submission.phase).toBe('editing');
        expect(state.submission.receipt).toBeNull();
        expect(state.entries).toHaveLength(2);
        expect(
          state.entries.find((item) => item.id === entry.id)?.contentState,
        ).toBe('redacted');
        // The terminal was committed, not unresolved, so detach is not called.
        expect(detached).toBe(0);
      } finally {
        controller.destroy();
      }
    } finally {
      host.close();
      removeTempDir(directory);
    }
  }, 20_000);
});
