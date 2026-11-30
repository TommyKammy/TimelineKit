/**
 * Review 3 — independent cursor-history checks (owner: c-independent).
 *
 * C6 reduces the per-page full-Set copies while keeping the public semantics:
 * the complete cursor history of the current series remains available for
 * cycle detection, including cursors discovered before the 500-entry retention
 * window replaced the displayed entries. Those semantics are what this file
 * freezes; clone/Set-copy counts belong to the implementation owner.
 *
 * The fixture family is independent of the owner's controller tests. All
 * entries/pages are built as valid literal DTO combinations so the future C4
 * type tightening does not require casts for valid inputs. Deliberately
 * malformed input is the only cast, because it is the error path under test.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  createTimelineController,
  type TimelineController,
  type TimelineControllerState,
  type TimelineListRequest,
  type TimelineProvider,
} from '@timelinekit/core/controller';
import type {
  Capabilities,
  Scope,
  TimelineEntry,
  TimelinePage,
} from '@timelinekit/core';

/* ------------------------------------------------------------------ */
/* Independent fixtures                                                */
/* ------------------------------------------------------------------ */

const SCOPE_A: Scope = {
  tenantId: 'tenant-review3-independent',
  subject: { type: 'record', id: 'record-a' },
};

const SCOPE_B: Scope = {
  tenantId: 'tenant-review3-independent',
  subject: { type: 'record', id: 'record-b' },
};

const CAPABILITIES: Capabilities = {
  commentAudiences: ['participants'],
  maxCommentBytes: 16 * 1024,
};

const RECORDED_AT = '2026-11-30T12:00:00.000Z';

function entryFor(id: string, scope: Scope = SCOPE_A): TimelineEntry {
  return {
    schemaVersion: 1,
    id,
    scope,
    projectionVersion: 1,
    family: 'comment',
    eventType: 'comment.created',
    recordedAt: RECORDED_AT,
    audience: 'participants',
    actor: { kind: 'user', label: 'Independent Review 3' },
    summary: `summary ${id}`,
    source: { name: 'review3-independent-cursor-fixture' },
    contentState: 'visible',
    content: {
      kind: 'comment',
      body: { format: 'plain', text: `body ${id}` },
    },
  };
}

function entries(prefix: string, count: number, scope: Scope = SCOPE_A): TimelineEntry[] {
  const result: TimelineEntry[] = [];
  for (let index = 0; index < count; index += 1) {
    result.push(entryFor(`${prefix}-${index}`, scope));
  }
  return result;
}

function pageFor(options: {
  readonly entries?: readonly TimelineEntry[];
  readonly nextCursor?: string | null;
  readonly scope?: Scope;
  readonly viewId?: string;
  readonly accessVersion?: string;
}): TimelinePage {
  return {
    scope: options.scope ?? SCOPE_A,
    viewId: options.viewId ?? 'view-review3',
    accessVersion: options.accessVersion ?? 'access-review3',
    entries: options.entries ?? [],
    nextCursor: options.nextCursor ?? null,
    capabilities: CAPABILITIES,
  };
}

function providerError(code: string): Error {
  const error = new Error(`simulated ${code}`);
  error.name = 'TimelineProviderError';
  (error as Error & { code: string }).code = code;
  return error;
}

type Step =
  | TimelinePage
  | Error
  | (() => Promise<TimelinePage> | TimelinePage);

class ScriptedProvider implements TimelineProvider {
  readonly calls: TimelineListRequest[] = [];

  readonly hooks = new Map<number, () => void>();

  private readonly steps: Step[];

  constructor(steps: Step[]) {
    this.steps = steps;
  }

  list = async (request: TimelineListRequest): Promise<TimelinePage> => {
    this.calls.push(request);
    const index = this.calls.length - 1;
    this.hooks.get(index)?.();
    const step = this.steps[index];
    if (step === undefined) {
      throw new Error(`ScriptedProvider: no step for list call #${index + 1}`);
    }
    if (step instanceof Error) {
      throw step;
    }
    if (typeof step === 'function') {
      return step();
    }
    return step;
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

async function flushSeveral(times = 4): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await flush();
  }
}

function createController(
  provider: TimelineProvider,
  options: {
    pageSize?: number;
    retentionLimit?: number;
  } = {},
): TimelineController {
  return createTimelineController({
    provider,
    context: { scope: SCOPE_A, viewerKey: 'viewer-review3-independent' },
    createSubmissionId: () => 'submission-review3-independent',
    ...options,
  });
}

function expectReady(
  state: TimelineControllerState,
): asserts state is TimelineControllerState & { phase: 'ready' } {
  expect(state.phase).toBe('ready');
  expect(state.contractViolation).toBeNull();
}

const CONTROLLER_SOURCE = (() => {
  const url = new URL('../packages/core/src/controller/controller.ts', import.meta.url);
  const digest = createHash('sha256').update(readFileSync(url)).digest('hex');
  return `${url.pathname} ${digest}`;
})();

if (process.env.REVIEW3_IDENTITY === '1') {
  // eslint-disable-next-line no-console
  console.log(`[review3-cursor-identity] ${CONTROLLER_SOURCE} cwd=${process.cwd()}`);
}

/* ------------------------------------------------------------------ */
/* C6 semantics                                                        */
/* ------------------------------------------------------------------ */

describe('C6 complete cursor history survives window replacement', () => {
  it('remembers a cursor from before the 500-entry window was replaced', async () => {
    const provider = new ScriptedProvider([
      pageFor({ entries: entries('page-0', 100), nextCursor: 'cursor-window-1' }),
      pageFor({ entries: entries('page-1', 100), nextCursor: 'cursor-window-2' }),
      pageFor({ entries: entries('page-2', 100), nextCursor: 'cursor-window-3' }),
      pageFor({ entries: entries('page-3', 100), nextCursor: 'cursor-window-4' }),
      pageFor({ entries: entries('page-4', 100), nextCursor: 'cursor-window-5' }),
      // appending this page would exceed the 500-entry retention window, so
      // the controller replaces the window with this page.
      pageFor({ entries: entries('page-5', 100), nextCursor: 'cursor-window-6' }),
      // This is the oldest cursor of the series and is returned again only
      // after the display window replaced those entries.
      pageFor({ entries: entries('repeat', 100), nextCursor: 'cursor-window-1' }),
    ]);
    const controller = createController(provider, {
      pageSize: 100,
      retentionLimit: 500,
    });

    await controller.refresh();
    expectReady(controller.getState());
    expect(controller.getState().entries).toHaveLength(100);

    for (let page = 1; page <= 4; page += 1) {
      await controller.loadMore();
      expectReady(controller.getState());
      expect(controller.getState().entries).toHaveLength((page + 1) * 100);
    }
    expect(controller.getState().pagination.retentionReached).toBe(true);
    expect(controller.getState().entries).toHaveLength(500);

    await controller.loadMore();
    expectReady(controller.getState());
    // The merge had to replace the 500-entry window with the newest page.
    expect(controller.getState().entries).toHaveLength(100);
    expect(controller.getState().pagination.displayWindow).toBe('older');
    expect(controller.getState().entries.map((entry) => entry.id)).not.toContain(
      'page-0-0',
    );

    const beforeRepeat = controller.getState();
    await controller.loadMore();
    const afterRepeat = controller.getState();

    expect(provider.calls).toHaveLength(7);
    expect(afterRepeat.phase).toBe('error');
    expect(afterRepeat.contractViolation).toBe('CURSOR_REPEATED');
    expect(afterRepeat.nextCursor).toBeNull();
    expect(afterRepeat.pagination.loadingMore).toBe(false);
    expect(afterRepeat.pagination.autoFollowStopped).toBe(true);
    // The repeated page was detected before it could be merged.
    expect(afterRepeat.entries).toEqual(beforeRepeat.entries);
  });

  it('retains a cursor more than 500 commits old across the window replacement', async () => {
    const emptyLoadMores = 150;
    const steps: Step[] = [
      pageFor({ entries: entries('long-initial', 100), nextCursor: 'cursor-long-0' }),
    ];
    let serial = 0;
    // Each empty-page loadMore auto-follows three times and commits four new
    // cursors. 150 calls therefore commit 600 cursors, well past 500 and past
    // the owner's 164-cursor series.
    for (let call = 0; call < emptyLoadMores; call += 1) {
      for (let follow = 0; follow < 4; follow += 1) {
        serial += 1;
        steps.push(pageFor({ nextCursor: `cursor-long-${serial}` }));
      }
    }
    for (let windowPage = 1; windowPage <= 5; windowPage += 1) {
      steps.push(
        pageFor({
          entries: entries(`long-window-${windowPage}`, 100),
          nextCursor: `cursor-real-${windowPage}`,
        }),
      );
    }
    // The oldest cursor must still be detected after both the 500-entry window
    // replacement and more than 500 committed cursor entries.
    steps.push(pageFor({ entries: entries('long-repeat', 100), nextCursor: 'cursor-long-0' }));

    const provider = new ScriptedProvider(steps);
    const controller = createController(provider, {
      pageSize: 100,
      retentionLimit: 500,
    });

    await controller.refresh();
    expectReady(controller.getState());

    for (let call = 0; call < emptyLoadMores; call += 1) {
      await controller.loadMore();
    }
    const longHistory = controller.getState();
    expectReady(longHistory);
    expect(longHistory.nextCursor).toBe('cursor-long-600');
    expect(longHistory.entries).toHaveLength(100);

    for (let windowPage = 1; windowPage <= 4; windowPage += 1) {
      await controller.loadMore();
      expectReady(controller.getState());
    }
    expect(controller.getState().entries).toHaveLength(500);
    expect(controller.getState().pagination.retentionReached).toBe(true);

    await controller.loadMore();
    expectReady(controller.getState());
    expect(controller.getState().entries).toHaveLength(100);
    expect(controller.getState().pagination.displayWindow).toBe('older');

    const beforeRepeat = controller.getState();
    await controller.loadMore();
    const afterRepeat = controller.getState();

    expect(provider.calls).toHaveLength(1 + emptyLoadMores * 4 + 5 + 1);
    expect(afterRepeat.phase).toBe('error');
    expect(afterRepeat.contractViolation).toBe('CURSOR_REPEATED');
    expect(afterRepeat.nextCursor).toBeNull();
    expect(afterRepeat.entries).toEqual(beforeRepeat.entries);
  });
});

describe('C6 failed attempts do not pollute the cursor history', () => {
  it('does not remember a cursor added by an attempt that failed transiently', async () => {
    const provider = new ScriptedProvider([
      pageFor({ entries: entries('initial', 1), nextCursor: 'cursor-retry-a' }),
      pageFor({ nextCursor: 'cursor-retry-b' }),
      providerError('UNAVAILABLE'),
      pageFor({ entries: entries('retry', 1), nextCursor: 'cursor-retry-b' }),
    ]);
    const controller = createController(provider);

    await controller.refresh();
    await controller.loadMore();
    const failed = controller.getState();
    expect(failed.phase).toBe('error');
    expect(failed.stale).toBe(true);
    expect(failed.entries.map((entry) => entry.id)).toEqual(['initial-0']);
    expect(failed.nextCursor).toBe('cursor-retry-a');

    await controller.loadMore();
    const ready = controller.getState();
    expectReady(ready);
    expect(ready.contractViolation).toBeNull();
    expect(ready.entries.map((entry) => entry.id)).toEqual([
      'initial-0',
      'retry-0',
    ]);
    expect(ready.nextCursor).toBe('cursor-retry-b');
    expect(provider.calls).toHaveLength(4);
  });

  it('does not remember a cursor from a malformed attempt after the series is recovered', async () => {
    const provider = new ScriptedProvider([
      pageFor({ entries: entries('initial', 1), nextCursor: 'cursor-bad-a' }),
      pageFor({ nextCursor: 'cursor-bad-b' }),
      { malformed: true } as unknown as TimelinePage,
      pageFor({ entries: entries('recovered', 1), nextCursor: 'cursor-bad-c' }),
      pageFor({ entries: entries('fresh', 1), nextCursor: 'cursor-bad-b' }),
    ]);
    const controller = createController(provider);

    await controller.refresh();
    await controller.loadMore();
    await flushSeveral();

    const recovered = controller.getState();
    expectReady(recovered);
    expect(recovered.entries.map((entry) => entry.id)).toEqual(['recovered-0']);
    expect(recovered.nextCursor).toBe('cursor-bad-c');

    // `cursor-bad-b` was only part of the broken attempt. A recovered series
    // may legitimately emit it without a false CURSOR_REPEATED.
    await controller.loadMore();
    const ready = controller.getState();
    expectReady(ready);
    expect(ready.entries.map((entry) => entry.id)).toEqual([
      'recovered-0',
      'fresh-0',
    ]);
    expect(ready.nextCursor).toBe('cursor-bad-b');
    expect(provider.calls).toHaveLength(5);
  });

  it('ignores a late response from the series that a refresh replaced', async () => {
    const stale = deferred<TimelinePage>();
    const provider = new ScriptedProvider([
      pageFor({ entries: entries('initial', 1), nextCursor: 'cursor-s-a' }),
      () => stale.promise,
      pageFor({ entries: entries('refreshed', 1), nextCursor: 'cursor-s-new' }),
      pageFor({ entries: entries('fresh', 1), nextCursor: 'cursor-s-stale' }),
    ]);
    const controller = createController(provider);

    await controller.refresh();
    const loading = controller.loadMore();
    await flush();
    await controller.refresh();
    await flushSeveral();

    stale.resolve(
      pageFor({ entries: entries('stale', 1), nextCursor: 'cursor-s-stale' }),
    );
    await loading;
    await flushSeveral();

    const refreshed = controller.getState();
    expectReady(refreshed);
    expect(refreshed.entries.map((entry) => entry.id)).toEqual(['refreshed-0']);
    expect(refreshed.nextCursor).toBe('cursor-s-new');

    // The stale page's cursor was never committed to the new series.
    await controller.loadMore();
    const ready = controller.getState();
    expectReady(ready);
    expect(ready.entries.map((entry) => entry.id)).toEqual([
      'refreshed-0',
      'fresh-0',
    ]);
    expect(ready.nextCursor).toBe('cursor-s-stale');
  });

  it('does not commit the outer cursor when a list callback re-enters refresh', async () => {
    const provider = new ScriptedProvider([
      pageFor({ entries: entries('initial', 1), nextCursor: 'cursor-r-a' }),
      pageFor({ entries: entries('stale', 1), nextCursor: 'cursor-r-stale' }),
      pageFor({ entries: entries('fresh', 1), nextCursor: 'cursor-r-new' }),
      pageFor({ entries: entries('later', 1), nextCursor: 'cursor-r-stale' }),
    ]);
    const controller = createController(provider);
    provider.hooks.set(1, () => {
      // Re-entry from inside the provider callback, before the outer page is
      // returned. The outer operation must lose ownership and commit nothing.
      void controller.refresh();
    });

    await controller.refresh();
    const loading = controller.loadMore();
    await flushSeveral();
    await loading;
    await flushSeveral();

    const refreshed = controller.getState();
    expectReady(refreshed);
    expect(refreshed.entries.map((entry) => entry.id)).toEqual(['fresh-0']);
    expect(refreshed.nextCursor).toBe('cursor-r-new');

    // `cursor-r-stale` belonged only to the superseded outer attempt; reusing
    // it in the current series must not be treated as a cycle.
    await controller.loadMore();
    const ready = controller.getState();
    expectReady(ready);
    expect(ready.entries.map((entry) => entry.id)).toEqual([
      'fresh-0',
      'later-0',
    ]);
    expect(ready.nextCursor).toBe('cursor-r-stale');
  });
});

describe('C6 series boundaries release the old cursor history', () => {
  it('does not treat an old-series cursor as repeated after refresh', async () => {
    const provider = new ScriptedProvider([
      pageFor({ entries: entries('initial', 1), nextCursor: 'cursor-refresh-a' }),
      pageFor({ entries: entries('older', 1), nextCursor: 'cursor-refresh-b' }),
      pageFor({ entries: entries('refreshed', 1), nextCursor: 'cursor-refresh-new' }),
      pageFor({ entries: entries('later', 1), nextCursor: 'cursor-refresh-b' }),
    ]);
    const controller = createController(provider);

    await controller.refresh();
    await controller.loadMore();
    expectReady(controller.getState());
    expect(controller.getState().nextCursor).toBe('cursor-refresh-b');

    await controller.refresh();
    expectReady(controller.getState());
    expect(controller.getState().nextCursor).toBe('cursor-refresh-new');

    await controller.loadMore();
    const ready = controller.getState();
    expectReady(ready);
    expect(ready.contractViolation).toBeNull();
    expect(ready.entries.map((entry) => entry.id)).toEqual([
      'refreshed-0',
      'later-0',
    ]);
    expect(ready.nextCursor).toBe('cursor-refresh-b');
  });

  it('does not treat the previous context cursor as repeated after setContext', async () => {
    const provider = new ScriptedProvider([
      pageFor({ entries: entries('initial', 1), nextCursor: 'cursor-context-a' }),
      pageFor({ entries: entries('older', 1), nextCursor: 'cursor-context-b' }),
      pageFor({
        entries: entries('context', 1, SCOPE_B),
        nextCursor: 'cursor-context-new',
        scope: SCOPE_B,
        viewId: 'view-review3-b',
        accessVersion: 'access-review3-b',
      }),
      pageFor({
        entries: entries('later', 1, SCOPE_B),
        nextCursor: 'cursor-context-b',
        scope: SCOPE_B,
        viewId: 'view-review3-b',
        accessVersion: 'access-review3-b',
      }),
    ]);
    const controller = createController(provider);

    await controller.refresh();
    await controller.loadMore();
    expectReady(controller.getState());
    expect(controller.getState().nextCursor).toBe('cursor-context-b');

    await controller.setContext({
      scope: SCOPE_B,
      viewerKey: 'viewer-review3-independent',
    });
    await flushSeveral();
    expectReady(controller.getState());
    expect(controller.getState().nextCursor).toBe('cursor-context-new');

    await controller.loadMore();
    const ready = controller.getState();
    expectReady(ready);
    expect(ready.contractViolation).toBeNull();
    expect(ready.entries.map((entry) => entry.id)).toEqual([
      'context-0',
      'later-0',
    ]);
    expect(ready.nextCursor).toBe('cursor-context-b');
  });

  it('does not apply a late loadMore after destroy', async () => {
    const stale = deferred<TimelinePage>();
    const provider = new ScriptedProvider([
      pageFor({ entries: entries('initial', 1), nextCursor: 'cursor-destroy-a' }),
      () => stale.promise,
    ]);
    const controller = createController(provider);

    await controller.refresh();
    const loading = controller.loadMore();
    await flush();
    controller.destroy();
    stale.resolve(
      pageFor({ entries: entries('stale', 1), nextCursor: 'cursor-destroy-b' }),
    );
    await loading;
    await flushSeveral();

    const state = controller.getState();
    expect(state.phase).toBe('destroyed');
    expect(state.entries).toHaveLength(0);
    expect(state.nextCursor).toBeNull();
    expect(state.contractViolation).toBeNull();
    expect(provider.calls).toHaveLength(2);
  });

  it('still detects a repeated cursor inside the current series', async () => {
    const provider = new ScriptedProvider([
      pageFor({ entries: entries('initial', 1), nextCursor: 'cursor-dup' }),
      pageFor({ entries: entries('second', 1), nextCursor: 'cursor-dup' }),
    ]);
    const controller = createController(provider);

    await controller.refresh();
    await controller.loadMore();

    const state = controller.getState();
    expect(state.phase).toBe('error');
    expect(state.contractViolation).toBe('CURSOR_REPEATED');
    expect(state.nextCursor).toBeNull();
    expect(provider.calls).toHaveLength(2);
  });
});
