import { describe, expect, it } from 'vitest';
import {
  createSchemaHarness,
  readFixture,
  type JsonObject,
} from './contract-helpers.js';
import {
  applyConversationFrame,
  applyConversationPage,
  conversationUsage,
  initializeConversation,
  reactionFingerprintInput,
  readFingerprintInput,
  replyFingerprintInput,
  validateConversationFrame,
  validateConversationPage,
  validateConversationSnapshot,
  validateMarkReadCommand,
  validateMarkReadLookup,
  validateMarkReadResult,
  validateReactionCommand,
  validateReactionLookup,
  validateReactionResult,
  validateReadMarkerRequest,
  validateReadMarkerResponse,
  validateReplyLookup,
  validateReplyResult,
  validateReplySubmission,
  visibleConversation,
} from '../src/v2/conversation/index.js';

const read = (name: string): JsonObject =>
  readFixture(`conversation/${name}.json`);
const main = read('main'),
  thread = read('thread'),
  page = read('page'),
  frame = read('delta');
const root = main.sync.page.entries[0].entry.id;
function start(value = main) {
  const result = initializeConversation(value, 1);
  if (!result.ok) throw Error('invalid test snapshot');
  return result.value;
}
const next = (base: string, checkpoint: string, extra: object = {}) => ({
  ...frame,
  base,
  next: checkpoint,
  ...extra,
});

describe('M7 conversation core', () => {
  it('validates main and thread snapshots, page and metadata-only deltas', () => {
    expect(validateConversationSnapshot(main).ok).toBe(true);
    expect(validateConversationSnapshot(thread).ok).toBe(true);
    expect(validateConversationPage(page).ok).toBe(true);
    expect(validateConversationFrame(frame).ok).toBe(true);
  });
  it('keeps scoped streams independent and never marks read while paging', () => {
    const a = start(main),
      b = start(thread);
    expect(visibleConversation(a)?.surface).toEqual({ kind: 'main' });
    expect(visibleConversation(b)?.surface.kind).toBe('thread');
    const loaded = applyConversationPage(a, page, 1, 'older-1');
    expect(loaded.phase).toBe('live');
    if (a.phase === 'live' && loaded.phase === 'live')
      expect(loaded.read).toEqual(a.read);
    expect(applyConversationPage(a, page, 0, 'older-1')).toBe(a);
    expect(
      applyConversationFrame(
        a,
        {
          ...frame,
          surface: thread.surface,
          summaries: [{ rootId: 'root1', revision: 2, replyCount: 2 }],
        },
        1,
      ),
    ).toMatchObject({ phase: 'reset_required', reason: 'gap' });
  });
  it('prepends older thread pages in wire order even with equal timestamps', () => {
    const template = thread.sync.page.entries[0];
    const makePage = (ids: string[], cursor: string | null) => ({
      ...page,
      surface: thread.surface,
      page: {
        ...page.page,
        page: {
          ...page.page.page,
          entries: ids.map((id) => ({
            ...template,
            entry: { ...template.entry, id },
          })),
          nextCursor: cursor,
        },
      },
      parents: ids.map((entryId) => ({ entryId, parentId: 'root1' })),
      summaries: [],
      reactions: [],
    });
    const first = applyConversationPage(
      start(thread),
      makePage(['older-a', 'older-b'], 'older-2'),
      1,
      'older-1',
    );
    const second = applyConversationPage(
      first,
      makePage(['oldest-a', 'oldest-b'], null),
      1,
      'older-2',
    );
    expect(
      visibleConversation(second)?.entries.map((item) => item.entry.id),
    ).toEqual([
      'oldest-a',
      'oldest-b',
      'older-a',
      'older-b',
      template.entry.id,
    ]);
  });
  it('rejects redacted summaries and unread snapshot targets', () => {
    const row = main.sync.page.entries[0];
    const { content: _, ...entry } = row.entry;
    const redacted = {
      ...row,
      writeRevision: null,
      capabilities: { edit: false, delete: false },
      entry: { ...entry, contentState: 'redacted' },
    };
    const snapshot = {
      ...main,
      sync: { ...main.sync, page: { ...main.sync.page, entries: [redacted] } },
      reactions: [],
    };
    expect(validateConversationSnapshot(snapshot).ok).toBe(false);
    expect(
      initializeConversation(
        {
          ...snapshot,
          summaries: [],
          read: {
            revision: 1,
            marker: null,
            unread: 1,
            firstUnreadEntryId: root,
          },
        },
        1,
      ).ok,
    ).toBe(false);
    const deleted = {
      ...redacted,
      entry: { ...redacted.entry, contentState: 'deleted' },
    };
    expect(
      validateConversationSnapshot({
        ...snapshot,
        sync: {
          ...snapshot.sync,
          page: { ...snapshot.sync.page, entries: [deleted] },
        },
      }).ok,
    ).toBe(true);
  });
  it('applies atomic metadata-only frame, replay and revision fencing', () => {
    const initial = start();
    const after = applyConversationFrame(initial, frame, 1);
    expect(after.phase).toBe('live');
    expect(visibleConversation(after)?.summaries[0]?.replyCount).toBe(1);
    expect(applyConversationFrame(after, frame, 1)).toBe(after);
    expect(
      applyConversationFrame(
        after,
        { ...frame, summaries: [{ rootId: root, revision: 2, replyCount: 2 }] },
        1,
      ),
    ).toMatchObject({ phase: 'reset_required', reason: 'gap' });
    const stale = applyConversationFrame(
      after,
      next('c1', 'c2', {
        summaries: [{ rootId: root, revision: 1, replyCount: 0 }],
      }),
      1,
    );
    expect(visibleConversation(stale)?.summaries[0]?.replyCount).toBe(1);
    expect(
      applyConversationFrame(
        after,
        next('c1', 'c2', {
          summaries: [{ rootId: root, revision: 2, replyCount: 99 }],
        }),
        1,
      ),
    ).toMatchObject({ phase: 'reset_required', reason: 'gap' });
  });
  it('suppresses removed targets on delayed page and later metadata-only updates', () => {
    const initial = start();
    const removed = applyConversationFrame(
      initial,
      next('c0', 'c1', {
        changes: [{ type: 'remove', entryId: root }],
        summaries: [],
        reactions: [],
      }),
      1,
    );
    expect(visibleConversation(removed)?.summaries).toEqual([]);
    expect(visibleConversation(removed)?.reactions).toEqual([]);
    const late = applyConversationPage(removed, page, 1, 'older-1');
    expect(visibleConversation(late)?.entries).toEqual([]);
    expect(visibleConversation(late)?.summaries).toEqual([]);
    expect(visibleConversation(late)?.reactions).toEqual([]);
    const replay = applyConversationFrame(
      late,
      next('c1', 'c2', {
        summaries: main.summaries,
        reactions: main.reactions,
      }),
      1,
    );
    expect(visibleConversation(replay)?.summaries).toEqual([]);
    expect(visibleConversation(replay)?.reactions).toEqual([]);
  });
  it('preserves disclosed deleted-root summary but clears reaction and stale unread target', () => {
    const row = main.sync.page.entries[0];
    const { content: _, ...entry } = row.entry;
    const deleted = {
      ...row,
      writeRevision: null,
      capabilities: { edit: false, delete: false },
      entry: { ...entry, contentState: 'deleted', projectionVersion: 2 },
    };
    const change = {
      type: 'upsert',
      placement: 'existing',
      entry: deleted,
      parentId: null,
    };
    const output = applyConversationFrame(
      start(),
      next('c0', 'c1', { changes: [change], summaries: [] }),
      1,
    );
    expect(visibleConversation(output)?.summaries).toHaveLength(1);
    expect(visibleConversation(output)?.reactions).toEqual([]);
    const unread = start({
      ...main,
      read: { revision: 1, marker: null, unread: 1, firstUnreadEntryId: root },
    });
    expect(
      applyConversationFrame(
        unread,
        next('c0', 'c1', { changes: [change], summaries: [] }),
        1,
      ),
    ).toMatchObject({ phase: 'reset_required', reason: 'gap' });
  });
  it('rejects unsafe parents, audiences, reactions, frames and hidden reset details', () => {
    expect(
      validateConversationSnapshot({
        ...thread,
        parents: [{ entryId: root, parentId: 'other' }],
      }).ok,
    ).toBe(false);
    expect(
      validateConversationSnapshot({
        ...thread,
        surface: { kind: 'thread', rootId: 'root1', audience: 'internal' },
      }).ok,
    ).toBe(false);
    expect(
      validateConversationSnapshot({
        ...main,
        reactions: [
          {
            ...main.reactions[0],
            values: [
              { emoji: '👍', count: 0, self: true },
              ...main.reactions[0].values.slice(1),
            ],
          },
        ],
      }).ok,
    ).toBe(false);
    expect(
      validateConversationFrame({
        ...frame,
        changes: [],
        summaries: [],
        reactions: [],
        read: null,
      }).ok,
    ).toBe(false);
    expect(
      validateConversationFrame({
        schemaVersion: 2,
        kind: 'conversation_reset',
        reason: 'access_changed',
        entryId: 'secret',
      }).ok,
    ).toBe(false);
    expect(
      validateConversationSnapshot({ ...thread, anchorId: 'missing' }).ok,
    ).toBe(false);
    expect(
      validateConversationPage({
        ...page,
        summaries: [{ rootId: 'unknown', revision: 1, replyCount: 1 }],
      }).ok,
    ).toBe(false);
  });
  it('requires an authorized retained or same-frame row for offscreen aggregates', () => {
    const missing = next('c0', 'c1', {
      changes: [],
      summaries: [{ rootId: 'new-root', revision: 1, replyCount: 2 }],
    });
    expect(applyConversationFrame(start(), missing, 1)).toMatchObject({
      phase: 'reset_required',
      reason: 'gap',
    });
    const original = main.sync.page.entries[0];
    const newRow = {
      ...original,
      entry: { ...original.entry, id: 'new-root' },
    };
    const added = {
      ...missing,
      changes: [
        { type: 'upsert', placement: 'new', entry: newRow, parentId: null },
      ],
    };
    const nextState = applyConversationFrame(start(), added, 1);
    expect(nextState.phase).toBe('live');
    expect(
      visibleConversation(nextState)?.summaries.some(
        (item) => item.rootId === 'new-root',
      ),
    ).toBe(true);
  });
  it('purges all state on access reset and tracks authorized retention', () => {
    const state = start();
    expect(conversationUsage(state).entryIds).toContain(root);
    const revoked = applyConversationFrame(
      state,
      {
        schemaVersion: 2,
        kind: 'conversation_reset',
        reason: 'access_changed',
      },
      1,
    );
    expect(revoked).toEqual({ phase: 'revoked', generation: 1 });
    expect(visibleConversation(revoked)).toBeNull();
    expect(conversationUsage(revoked)).toEqual({ entryIds: [], bytes: 0 });
  });
  it('keeps deleted-root history readable while atomically disabling replies', () => {
    const capability = {
      revision: 2,
      reply: false,
      rootContentState: 'deleted',
    };
    expect(
      validateConversationSnapshot({ ...thread, threadCapability: capability })
        .ok,
    ).toBe(true);
    expect(
      validateConversationSnapshot({
        ...thread,
        threadCapability: { ...capability, reply: true },
      }).ok,
    ).toBe(false);
    const initial = start(thread);
    const deletion = {
      ...frame,
      surface: thread.surface,
      changes: [],
      summaries: [],
      reactions: [],
      read: null,
      threadCapability: capability,
    };
    const after = applyConversationFrame(initial, deletion, 1);
    expect(visibleConversation(after)?.threadCapability).toEqual(capability);
    expect(visibleConversation(after)?.entries).toHaveLength(1);
    const stale = {
      ...deletion,
      base: 'c1',
      next: 'c2',
      threadCapability: {
        revision: 1,
        reply: true,
        rootContentState: 'visible',
      },
    };
    expect(
      visibleConversation(applyConversationFrame(after, stale, 1))
        ?.threadCapability,
    ).toEqual(capability);
    const resurrect = {
      ...stale,
      threadCapability: {
        revision: 3,
        reply: true,
        rootContentState: 'visible',
      },
    };
    expect(applyConversationFrame(after, resurrect, 1)).toMatchObject({
      phase: 'reset_required',
      reason: 'gap',
    });
  });
  it('validates explicit read-marker issue/mark and binds scoped surface', () => {
    const request = read('marker-request'),
      response = read('marker-response'),
      mark = read('mark-read');
    expect(validateReadMarkerRequest(request).ok).toBe(true);
    expect(validateReadMarkerResponse(response).ok).toBe(true);
    expect(validateMarkReadCommand(mark).ok).toBe(true);
    expect(validateMarkReadCommand({ ...mark, viewerId: 'forged' }).ok).toBe(
      false,
    );
    expect(
      validateMarkReadLookup({
        schemaVersion: 2,
        scope: mark.scope,
        surface: mark.surface,
        operationId: mark.operationId,
      }).ok,
    ).toBe(true);
    expect(
      validateMarkReadResult({
        schemaVersion: 2,
        operationId: 'r',
        status: 'pending',
      }).ok,
    ).toBe(true);
    expect(
      validateMarkReadResult({
        schemaVersion: 2,
        operationId: 'r',
        status: 'pending',
        targetId: 'private',
      }).ok,
    ).toBe(false);
    expect(
      validateMarkReadResult({
        schemaVersion: 2,
        operationId: 'r',
        status: 'committed',
        scope: mark.scope,
        surface: mark.surface,
        accessVersion: 'access',
        read: main.read,
      }).ok,
    ).toBe(true);
    expect(readFingerprintInput({ ...mark, operationId: 'different' })).toEqual(
      readFingerprintInput(mark),
    );
    expect(
      validateConversationSnapshot({
        ...main,
        read: { ...main.read, unread: 1, firstUnreadEntryId: null },
      }).ok,
    ).toBe(false);
  });
  it('keeps read and reaction result fields distinct and never invokes status getters', () => {
    const reaction = read('reaction-result');
    const { scope, surface, operationId, accessVersion } = reaction;
    const receipt = {
      schemaVersion: 2, operationId, status: 'committed',
      scope, surface, accessVersion, read: main.read,
    };
    expect(validateMarkReadResult(receipt).ok).toBe(true);
    expect(validateMarkReadResult(reaction).ok).toBe(false);
    expect(validateReactionResult(receipt).ok).toBe(false);
    for (const validate of [validateMarkReadResult, validateReactionResult]) {
      let accessed = false;
      const rejected = {
        schemaVersion: 2, operationId, status: 'rejected', code: 'NOT_ALLOWED',
      };
      const result = validate(rejected);
      expect(result.ok && Object.isFrozen(result.value)).toBe(true);
      expect(validate({ ...rejected, code: 'OTHER' }).ok).toBe(false);
      expect(validate({ ...rejected, read: main.read }).ok).toBe(false);
      const accessor = Object.defineProperty({ ...rejected }, 'status', {
        get() { accessed = true; return 'rejected'; },
      });
      expect(validate(accessor).ok).toBe(false);
      expect(accessed).toBe(false);
    }
  });
  it('binds reply parent and uses absolute reaction commands/receipts', () => {
    const reply = read('reply'),
      command = read('reaction-command'),
      result = read('reaction-result');
    expect(validateReplySubmission(reply).ok).toBe(true);
    expect(replyFingerprintInput({ ...reply, rootId: 'another' })).not.toEqual(
      replyFingerprintInput(reply),
    );
    const lookup = {
      schemaVersion: 2,
      scope: reply.scope,
      rootId: reply.rootId,
      audience: reply.audience,
      submissionId: reply.submissionId,
    };
    expect(validateReplyLookup(lookup).ok).toBe(true);
    expect(
      validateReplyResult({
        schemaVersion: 2,
        submissionId: lookup.submissionId,
        status: { status: 'pending' },
      }).ok,
    ).toBe(true);
    expect(validateReactionCommand(command).ok).toBe(true);
    expect(validateReactionResult(result).ok).toBe(true);
    expect(
      validateReactionResult({
        schemaVersion: 2,
        operationId: 'op1',
        status: 'unknown',
      }).ok,
    ).toBe(true);
    expect(
      validateReactionResult({
        schemaVersion: 2,
        operationId: 'op1',
        status: 'unknown',
        targetId: 'private',
      }).ok,
    ).toBe(false);
    expect(reactionFingerprintInput({ ...command, active: false })).not.toEqual(
      reactionFingerprintInput(command),
    );
    expect(
      validateReactionLookup({
        schemaVersion: 2,
        scope: command.scope,
        surface: command.surface,
        operationId: command.operationId,
        targetId: command.targetId,
      }).ok,
    ).toBe(true);
    expect(validateReactionCommand({ ...command, emoji: '👎' }).ok).toBe(false);
  });
  it('compiles closed schema and verifies fixture envelopes', () => {
    const schema = createSchemaHarness().validators.conversation;
    for (const name of [
      'main',
      'thread',
      'page',
      'delta',
      'reply',
      'reaction-command',
      'reaction-result',
      'marker-request',
      'marker-response',
      'mark-read',
    ])
      expect(schema(read(name)), JSON.stringify(schema.errors)).toBe(true);
    expect(schema(read('invalid-reset'))).toBe(false);
  });
});
