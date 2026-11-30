/**
 * SDK-04 white-box independent regression.
 *
 * A normal provider page carries a visible body sentinel and a `nextCursor`.
 * After `refresh()`, the controller's own private `entryIndex` and
 * `seenCursors` caches contain that body and cursor. After `destroy()`, the
 * caches *currently owned* by the controller must be empty.
 *
 * This is a source-level inspection: the test reads the private Map/Set with
 * `Reflect` because they are not public API. It deliberately does not retain a
 * pre-destroy Map/Set and assert that the retained copy was cleared, and it
 * makes no claim about GC, heap size, OOM, or leak absence. A fix that replaces
 * the fields with fresh empty collections and one that clears them in place
 * both satisfy this check.
 */

import { describe, expect, it } from 'vitest';
import {
  createTimelineController,
  type TimelineController,
  type TimelineListRequest,
  type TimelineProvider,
} from '@timelinekit/core/controller';
import type {
  Scope,
  TimelineEntry,
  TimelinePage,
} from '@timelinekit/core';

const SCOPE: Scope = {
  tenantId: 'tenant_sdk04',
  subject: { type: 'incident', id: 'INC-SDK04-INDEPENDENT' },
};

const ENTRY_ID = 'evt_sdk04_independent';
const NEXT_CURSOR = 'cursor_sdk04_independent_9f3c';
const BODY_SENTINEL = 'SDK04_PROVIDER_BODY_SENTINEL_9f3c';

const capabilities: TimelinePage['capabilities'] = {
  commentAudiences: ['participants'],
  maxCommentBytes: 16 * 1024,
};

function makeEntry(): TimelineEntry {
  return {
    schemaVersion: 1,
    id: ENTRY_ID,
    scope: SCOPE,
    projectionVersion: 1,
    family: 'comment',
    eventType: 'comment.created',
    recordedAt: '2026-11-30T00:00:00.000Z',
    audience: 'participants',
    actor: { kind: 'user', label: 'SDK04 reviewer' },
    summary: 'SDK04 cache fixture',
    source: { name: 'sdk04-independent-fixture' },
    contentState: 'visible',
    content: {
      kind: 'comment',
      body: { format: 'plain', text: BODY_SENTINEL },
    },
  };
}

function makePage(): TimelinePage {
  return {
    scope: SCOPE,
    viewId: 'view_sdk04_independent',
    accessVersion: 'access_sdk04_independent',
    entries: [makeEntry()],
    nextCursor: NEXT_CURSOR,
    capabilities,
  };
}

class SinglePageProvider implements TimelineProvider {
  readonly requests: TimelineListRequest[] = [];

  async list(request: TimelineListRequest): Promise<TimelinePage> {
    this.requests.push(request);
    return makePage();
  }
}

function createController(provider: TimelineProvider): TimelineController {
  return createTimelineController({
    provider,
    context: { scope: SCOPE, viewerKey: 'viewer_sdk04_independent' },
    createSubmissionId: () => 'submission_sdk04_independent',
  });
}

type PrivateIndexValue = { canonical: string };

/** Reads the controller's current `entryIndex` field, not a saved copy. */
function currentEntryIndex(
  controller: TimelineController,
): Map<string, PrivateIndexValue> {
  const value: unknown = Reflect.get(controller, 'entryIndex');
  if (!(value instanceof Map)) {
    throw new TypeError('controller private entryIndex is not a Map');
  }
  return value as Map<string, PrivateIndexValue>;
}

/** Reads the controller's current `seenCursors` field, not a saved copy. */
function currentSeenCursors(
  controller: TimelineController,
): Set<string> {
  const value: unknown = Reflect.get(controller, 'seenCursors');
  if (!(value instanceof Set)) {
    throw new TypeError('controller private seenCursors is not a Set');
  }
  return value as Set<string>;
}

function expectCurrentPrivateCachesPopulated(
  controller: TimelineController,
): void {
  const index = currentEntryIndex(controller);
  expect(index.size).toBe(1);
  const record = index.get(ENTRY_ID);
  expect(record).toBeDefined();
  // The private cache holds a canonical snapshot, including the normal body.
  expect(record?.canonical).toContain(BODY_SENTINEL);

  const cursors = currentSeenCursors(controller);
  expect(cursors.has(NEXT_CURSOR)).toBe(true);
}

function expectCurrentPrivateCachesEmpty(
  controller: TimelineController,
): void {
  // Re-read the fields after destroy. The pre-destroy Map/Set is intentionally
  // not retained or cleared by this test.
  const index = currentEntryIndex(controller);
  const cursors = currentSeenCursors(controller);
  expect(index.size).toBe(0);
  expect(cursors.size).toBe(0);
}

describe('SDK-04 destroy cache release (white-box)', () => {
  it('releases the controller-owned entryIndex and seenCursors on destroy', async () => {
    const provider = new SinglePageProvider();
    const controller = createController(provider);

    await controller.refresh();

    const state = controller.getState();
    expect(state.phase).toBe('ready');
    expect(provider.requests).toHaveLength(1);
    expect(state.entries).toHaveLength(1);
    expect(state.entries[0]?.id).toBe(ENTRY_ID);
    expect(state.nextCursor).toBe(NEXT_CURSOR);
    expectCurrentPrivateCachesPopulated(controller);

    controller.destroy();

    expect(controller.getState().phase).toBe('destroyed');
    expect(controller.getState().entries).toHaveLength(0);
    expectCurrentPrivateCachesEmpty(controller);
  });
});
