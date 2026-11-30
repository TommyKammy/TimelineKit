/**
 * Review 2 — independent controller checks (owner: flash-r2-independent).
 *
 * This file is intentionally designed from the public contract in
 * `packages/core/src/controller/types.ts` and `docs/review2-followup.md`, not
 * from the implementation-owned controller unit tests. It is a separate
 * fixture family: every provider, page, and callback is built here so a
 * regression in the implementation tests cannot mask the behavior.
 *
 * Scope:
 *  - SDK-01: setFilter keeps or discards an unresolved submission based on the
 *    access context, not on whether the display was cleared.
 *  - SDK-02: a re-entrant `onSubmissionDetached` callback must not skip the
 *    mandatory discard, resurrect old rows/body after a failed refresh, lose a
 *    context switch, fire twice, or tear down the request it started.
 *  - SDK-03: an abort listener that synchronously starts one refresh (or one
 *    destroy) must not have its newest request handle/serial overwritten by
 *    the older processing.
 *  - SDK-04: the public surface after destroy; internal retention is reported
 *    separately (source evidence only, no heap measurement).
 *  - SDK-01 boundary probe: a list-only series break keeps the unresolved
 *    submission tracked (contract: a refresh alone must not discard it).
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  createTimelineController,
  type SubmissionDetachedInfo,
  type TimelineController,
  type TimelineControllerState,
  type TimelineListRequest,
  type TimelineProvider,
} from '@timelinekit/core/controller';
import type {
  Capabilities,
  Scope,
  SubmissionStatus,
  TimelineEntry,
  TimelineFilter,
  TimelinePage,
} from '@timelinekit/core';

/* ------------------------------------------------------------------ */
/* Fixtures (independent of the implementation-owned test fixtures)    */
/* ------------------------------------------------------------------ */

const SCOPE_A: Scope = {
  tenantId: 'tenant-independent',
  subject: { type: 'record', id: 'record-a' },
};

const SCOPE_B: Scope = {
  tenantId: 'tenant-independent',
  subject: { type: 'record', id: 'record-b' },
};

const CAPABILITIES: Capabilities = {
  commentAudiences: ['participants'],
  maxCommentBytes: 16 * 1024,
};

const BODY_TEXT = 'independent review2 frozen payload';

function entryFor(id: string, scope: Scope, text = `body ${id}`): TimelineEntry {
  return {
    schemaVersion: 1,
    id,
    scope,
    projectionVersion: 1,
    family: 'comment',
    eventType: 'comment.created',
    recordedAt: '2026-01-02T03:04:05.000Z',
    audience: 'participants',
    actor: { kind: 'user', label: 'Independent Reviewer' },
    summary: `entry ${id}`,
    source: { name: 'review2-independent-fixture' },
    contentState: 'visible',
    content: { kind: 'comment', body: { format: 'plain', text } },
  };
}

function pageFor(options: {
  scope?: Scope;
  viewId?: string;
  accessVersion?: string;
  entries?: readonly TimelineEntry[];
  nextCursor?: string | null;
}): TimelinePage {
  return {
    scope: options.scope ?? SCOPE_A,
    viewId: options.viewId ?? 'view-a',
    accessVersion: options.accessVersion ?? 'access-a',
    entries: options.entries ?? [],
    nextCursor: options.nextCursor ?? null,
    capabilities: CAPABILITIES,
  };
}

type Step =
  | TimelinePage
  | Error
  | (() => Promise<TimelinePage> | TimelinePage);

/**
 * Deterministic provider: the Nth `list` call consumes the Nth script step
 * (the final step repeats). Submission calls resolve as `pending` so an
 * unresolved submission with a frozen body can be observed.
 */
class ScriptedProvider implements TimelineProvider {
  readonly calls: TimelineListRequest[] = [];

  readonly submitCalls: unknown[] = [];

  readonly statusCalls: unknown[] = [];

  private readonly steps: Step[];

  constructor(steps: Step[]) {
    this.steps = steps;
  }

  list = async (request: TimelineListRequest): Promise<TimelinePage> => {
    this.calls.push(request);
    const index = Math.min(this.calls.length - 1, this.steps.length - 1);
    const step = this.steps[index];
    if (step === undefined) {
      // An empty or exhausted plan is a fixture bug, never a silent page.
      throw new Error(
        `ScriptedProvider: no step for list call #${this.calls.length}`,
      );
    }
    if (step instanceof Error) {
      throw step;
    }
    if (typeof step === 'function') {
      return step();
    }
    return step;
  };

  submitComment = async (): Promise<SubmissionStatus> => {
    this.submitCalls.push(true);
    return { status: 'pending' };
  };

  getSubmissionStatus = async (): Promise<SubmissionStatus> => {
    this.statusCalls.push(true);
    return { status: 'unknown' };
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

async function flushSeveral(times = 3): Promise<void> {
  for (let index = 0; index < times; index += 1) {
    await flush();
  }
}

function createController(
  provider: TimelineProvider,
  onSubmissionDetached?: (info: SubmissionDetachedInfo) => void,
): TimelineController {
  return createTimelineController({
    provider,
    context: { scope: SCOPE_A, viewerKey: 'viewer-independent' },
    createSubmissionId: () => 'submission-independent-1',
    ...(onSubmissionDetached === undefined ? {} : { onSubmissionDetached }),
  });
}

async function loadReadySubmission(
  controller: TimelineController,
): Promise<TimelineControllerState> {
  await controller.refresh();
  await controller.submit({
    audience: 'participants',
    body: { format: 'plain', text: BODY_TEXT },
  });
  const state = controller.getState();
  expect(state.phase).toBe('ready');
  expect(state.submission.phase).toBe('pending');
  expect(state.submission.submissionId).toBe('submission-independent-1');
  expect(state.submission.body?.text).toBe(BODY_TEXT);
  return state;
}

const FILTER_ONE: TimelineFilter = { eventTypes: ['comment.created'] };

/*
 * Identity guard: the copied baseline run must execute the controller source
 * that sits next to this test file, not the working tree.
 */
const SOURCE_IDENTITY = (() => {
  const url = new URL('../packages/core/src/controller/controller.ts', import.meta.url);
  const digest = createHash('sha256').update(readFileSync(url)).digest('hex');
  return `${url.pathname} ${digest}`;
})();

if (process.env.REVIEW2_IDENTITY === '1') {
  // eslint-disable-next-line no-console
  console.log(`[review2-identity] ${SOURCE_IDENTITY} cwd=${process.cwd()}`);
}

/* ------------------------------------------------------------------ */
/* SDK-01                                                              */
/* ------------------------------------------------------------------ */

describe('SDK-01 setFilter vs unresolved submission', () => {
  it('keeps the same unresolved submission when the access context is unchanged', async () => {
    const provider = new ScriptedProvider([
      pageFor({ entries: [entryFor('a-1', SCOPE_A)], viewId: 'view-1' }),
      pageFor({
        entries: [entryFor('a-2', SCOPE_A)],
        viewId: 'view-2',
        nextCursor: null,
      }),
    ]);
    const detached: SubmissionDetachedInfo[] = [];
    const controller = createController(provider, (info) => detached.push(info));

    const before = await loadReadySubmission(controller);
    const submissionId = before.submission.submissionId;

    await controller.setFilter(FILTER_ONE);

    const state = controller.getState();
    expect(state.filter.eventTypes).toEqual(['comment.created']);
    expect(state.phase).toBe('ready');
    expect(state.entries.map((entry) => entry.id)).toEqual(['a-2']);
    expect(detached).toHaveLength(0);
    expect(state.submission.submissionId).toBe(submissionId);
    expect(state.submission.phase).toBe('pending');
    expect(state.submission.body?.text).toBe(BODY_TEXT);
    expect(provider.submitCalls).toHaveLength(1);
  });

  it('detaches and discards the frozen body when the first filtered page reports a new accessVersion', async () => {
    const provider = new ScriptedProvider([
      pageFor({ entries: [entryFor('b-0', SCOPE_A)], viewId: 'view-1' }),
      // The filter request observes the disclosure context change...
      pageFor({
        entries: [entryFor('b-1', SCOPE_A)],
        viewId: 'view-2',
        accessVersion: 'access-b',
      }),
      // ...the controller must discard and re-fetch under the new context.
      pageFor({
        entries: [entryFor('b-2', SCOPE_A)],
        viewId: 'view-2',
        accessVersion: 'access-b',
      }),
    ]);
    const detached: SubmissionDetachedInfo[] = [];
    const controller = createController(provider, (info) => detached.push(info));

    const before = await loadReadySubmission(controller);
    const submissionId = before.submission.submissionId;
    const accessBefore = before.generations.access;

    await controller.setFilter(FILTER_ONE);
    await flush();

    const state = controller.getState();
    expect(detached).toHaveLength(1);
    expect(detached[0]?.reason).toBe('access');
    expect(detached[0]?.submissionId).toBe(submissionId);
    expect(Object.prototype.hasOwnProperty.call(detached[0], 'body')).toBe(false);

    expect(state.submission.submissionId).toBeNull();
    expect(state.submission.body).toBeNull();
    expect(state.submission.phase).toBe('editing');
    expect(state.generations.access).toBeGreaterThan(accessBefore);
    expect(state.accessVersion).toBe('access-b');
    expect(state.entries.map((entry) => entry.id)).toEqual(['b-2']);
    expect(state.phase).toBe('ready');
    // One detection request plus one fresh first-page fetch under the new access.
    expect(provider.calls).toHaveLength(3);
  });

  it('keeps the unresolved submission immediately after an invalid first page, then discards it once a different accessVersion is confirmed', async () => {
    const provider = new ScriptedProvider([
      pageFor({ entries: [entryFor('k-1', SCOPE_A)], viewId: 'view-1' }),
      // A structurally invalid page must not detach the submission by itself.
      { bad: 'not-a-page' } as unknown as TimelinePage,
      // The next valid page confirms a different disclosure context...
      pageFor({
        entries: [entryFor('k-2', SCOPE_A)],
        viewId: 'view-1',
        accessVersion: 'access-b',
      }),
      // ...so the controller must discard and fetch again under it.
      pageFor({
        entries: [entryFor('k-3', SCOPE_A)],
        viewId: 'view-1',
        accessVersion: 'access-b',
      }),
    ]);
    const detached: SubmissionDetachedInfo[] = [];
    const controller = createController(provider, (info) => detached.push(info));

    const before = await loadReadySubmission(controller);
    const accessBefore = before.generations.access;

    await controller.refresh();
    const afterInvalid = controller.getState();
    expect(afterInvalid.phase).toBe('error');
    expect(detached).toHaveLength(0);
    expect(afterInvalid.submission.phase).toBe('pending');
    expect(afterInvalid.submission.body?.text).toBe(BODY_TEXT);
    expect(afterInvalid.entries).toHaveLength(0);

    await controller.refresh();
    await flush();

    const state = controller.getState();
    expect(detached).toHaveLength(1);
    expect(detached[0]?.reason).toBe('access');
    expect(state.submission.body).toBeNull();
    expect(state.submission.submissionId).toBeNull();
    expect(state.generations.access).toBeGreaterThan(accessBefore);
    expect(state.accessVersion).toBe('access-b');
    expect(state.phase).toBe('ready');
    expect(state.entries.map((entry) => entry.id)).toEqual(['k-3']);
    expect(provider.calls).toHaveLength(4);
  });

  it('discards the unresolved submission when the post-series-break first page confirms a different accessVersion', async () => {
    const provider = new ScriptedProvider([
      pageFor({
        entries: [entryFor('l-0', SCOPE_A)],
        viewId: 'view-1',
        nextCursor: 'cursor-l',
      }),
      // loadMore sees a different viewId: the page series is broken, and the
      // automatic recovery page carries a new accessVersion.
      pageFor({
        entries: [entryFor('l-break', SCOPE_A)],
        viewId: 'view-other',
        nextCursor: null,
      }),
      pageFor({
        entries: [entryFor('l-recovered', SCOPE_A)],
        viewId: 'view-1',
        accessVersion: 'access-b',
      }),
      pageFor({
        entries: [entryFor('l-final', SCOPE_A)],
        viewId: 'view-1',
        accessVersion: 'access-b',
      }),
    ]);
    const detached: SubmissionDetachedInfo[] = [];
    const controller = createController(provider, (info) => detached.push(info));

    const before = await loadReadySubmission(controller);
    const accessBefore = before.generations.access;

    await controller.loadMore();
    await flushSeveral();

    const state = controller.getState();
    expect(detached).toHaveLength(1);
    expect(detached[0]?.reason).toBe('access');
    expect(state.submission.body).toBeNull();
    expect(state.submission.submissionId).toBeNull();
    expect(state.generations.access).toBeGreaterThan(accessBefore);
    // No row from the pre-break generation survives the confirmed access change.
    const ids = state.entries.map((entry) => entry.id);
    expect(ids).not.toContain('l-0');
    expect(ids).not.toContain('l-break');
    expect(['ready', 'error']).toContain(state.phase);
    if (ids.length > 0) {
      expect(state.accessVersion).toBe('access-b');
    }
  });

  it('keeps the unresolved submission tracked across a list-only series break (viewId change)', async () => {
    const provider = new ScriptedProvider([
      pageFor({
        entries: [entryFor('c-1', SCOPE_A)],
        viewId: 'view-1',
        nextCursor: 'cursor-1',
      }),
      // loadMore observes a different viewId: page series is broken.
      pageFor({
        entries: [entryFor('c-2', SCOPE_A)],
        viewId: 'view-other',
        nextCursor: null,
      }),
      // Recovery first page keeps the same access context.
      pageFor({
        entries: [entryFor('c-3', SCOPE_A)],
        viewId: 'view-1',
      }),
    ]);
    const detached: SubmissionDetachedInfo[] = [];
    const controller = createController(provider, (info) => detached.push(info));

    await loadReadySubmission(controller);
    await controller.loadMore();
    await flush();

    const state = controller.getState();
    expect(detached).toHaveLength(0);
    expect(state.submission.phase).toBe('pending');
    expect(state.submission.body?.text).toBe(BODY_TEXT);
    expect(state.phase).toBe('ready');
    expect(state.viewId).toBe('view-1');
    expect(state.contractViolation).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* SDK-02                                                              */
/* ------------------------------------------------------------------ */

describe('SDK-02 re-entrant detach callback', () => {
  it('makes the mandatory discard visible before the external callback runs', async () => {
    const provider = new ScriptedProvider([
      pageFor({
        entries: [entryFor('d-1', SCOPE_A)],
        viewId: 'view-1',
        nextCursor: 'cursor-d',
      }),
    ]);
    const detached: SubmissionDetachedInfo[] = [];
    let observedInside: TimelineControllerState | null = null;
    let controller!: TimelineController;
    controller = createController(provider, (info) => {
      detached.push(info);
      observedInside = controller.getState();
    });

    await loadReadySubmission(controller);

    controller.invalidate({ reason: 'access' });

    expect(detached).toHaveLength(1);
    expect(observedInside).not.toBeNull();
    // The frozen body and display are mandatory discards for access loss, so
    // host code must never observe them as still-live during the callback.
    expect(observedInside!.submission.body).toBeNull();
    expect(observedInside!.submission.submissionId).toBeNull();
    expect(observedInside!.entries).toHaveLength(0);
    expect(observedInside!.nextCursor).toBeNull();
    expect(observedInside!.capabilities).toBeNull();

    const after = controller.getState();
    expect(after.phase).toBe('idle');
    expect(after.entries).toHaveLength(0);
    expect(after.submission.body).toBeNull();
  });

  it('does not resurrect old rows or the body when the callback starts a refresh that fails', async () => {
    const provider = new ScriptedProvider([
      pageFor({ entries: [entryFor('e-1', SCOPE_A)], viewId: 'view-1' }),
      new Error('independent provider outage'),
    ]);
    const detached: SubmissionDetachedInfo[] = [];
    let refreshStarted: Promise<void> | null = null;
    let controller!: TimelineController;
    controller = createController(provider, (info) => {
      detached.push(info);
      refreshStarted = controller.refresh();
    });

    await loadReadySubmission(controller);
    controller.invalidate({ reason: 'access' });
    expect(detached).toHaveLength(1);
    expect(refreshStarted).not.toBeNull();
    await refreshStarted;

    const state = controller.getState();
    expect(state.entries).toHaveLength(0);
    expect(state.nextCursor).toBeNull();
    expect(state.submission.body).toBeNull();
    expect(state.submission.submissionId).toBeNull();
    expect(state.phase).toBe('error');
    expect(state.stale).toBe(false);
    expect(detached).toHaveLength(1);
  });

  it('keeps the context switch started by the callback', async () => {
    const provider = new ScriptedProvider([
      pageFor({ entries: [entryFor('f-1', SCOPE_A)], viewId: 'view-1' }),
      pageFor({
        scope: SCOPE_B,
        entries: [entryFor('f-2', SCOPE_B)],
        viewId: 'view-b',
        accessVersion: 'access-b',
      }),
    ]);
    const detached: SubmissionDetachedInfo[] = [];
    let contextStarted: Promise<void> | null = null;
    let controller!: TimelineController;
    controller = createController(provider, (info) => {
      detached.push(info);
      contextStarted = controller.setContext({
        scope: SCOPE_B,
        viewerKey: 'viewer-independent-b',
      });
    });

    await loadReadySubmission(controller);
    controller.invalidate({ reason: 'access' });
    expect(contextStarted).not.toBeNull();
    await contextStarted;
    await flush();

    const state = controller.getState();
    expect(state.context.scope).toEqual(SCOPE_B);
    expect(state.context.viewerKey).toBe('viewer-independent-b');
    expect(state.phase).toBe('ready');
    expect(state.entries.map((entry) => entry.id)).toEqual(['f-2']);
    expect(state.submission.body).toBeNull();
    expect(detached).toHaveLength(1);
  });

  it('keeps an outer setContext(B) when the detach callback starts one refresh that fails', async () => {
    const provider = new ScriptedProvider([
      pageFor({ entries: [entryFor('m-1', SCOPE_A)], viewId: 'view-1' }),
      new Error('independent provider outage'),
    ]);
    const detached: SubmissionDetachedInfo[] = [];
    let observedInside: TimelineControllerState | null = null;
    let refreshStarted: Promise<void> | null = null;
    let controller!: TimelineController;
    controller = createController(provider, (info) => {
      detached.push(info);
      observedInside = controller.getState();
      refreshStarted = controller.refresh();
    });

    await loadReadySubmission(controller);

    const switched = controller.setContext({
      scope: SCOPE_B,
      viewerKey: 'viewer-independent-b',
    });
    await switched;
    if (refreshStarted !== null) {
      await refreshStarted;
    }
    await flushSeveral();

    // The outer host-requested context must already be visible to the callback
    // and must not be lost when the callback-started refresh fails.
    expect(observedInside).not.toBeNull();
    expect(observedInside!.context.scope).toEqual(SCOPE_B);
    expect(observedInside!.context.viewerKey).toBe('viewer-independent-b');
    expect(observedInside!.entries).toHaveLength(0);
    expect(observedInside!.submission.body).toBeNull();

    const state = controller.getState();
    expect(state.context.scope).toEqual(SCOPE_B);
    expect(state.context.viewerKey).toBe('viewer-independent-b');
    expect(state.entries).toHaveLength(0);
    expect(state.submission.body).toBeNull();
    expect(state.phase).toBe('error');
    expect(state.stale).toBe(false);
    expect(detached).toHaveLength(1);
    expect(detached[0]?.reason).toBe('context-change');
  });

  it('does not let the older invalidation cancel the request the callback started', async () => {
    const pending = deferred<TimelinePage>();
    const provider = new ScriptedProvider([
      pageFor({ entries: [entryFor('g-1', SCOPE_A)], viewId: 'view-1' }),
      () => pending.promise,
    ]);
    const detached: SubmissionDetachedInfo[] = [];
    let refreshStarted: Promise<void> | null = null;
    let controller!: TimelineController;
    controller = createController(provider, (info) => {
      detached.push(info);
      refreshStarted = controller.refresh();
    });

    await loadReadySubmission(controller);
    controller.invalidate({ reason: 'access' });
    expect(refreshStarted).not.toBeNull();
    expect(provider.calls).toHaveLength(2);

    pending.resolve(pageFor({ entries: [entryFor('g-2', SCOPE_A)], viewId: 'view-2' }));
    await refreshStarted;
    await flushSeveral();

    const state = controller.getState();
    expect(state.phase).toBe('ready');
    expect(state.viewId).toBe('view-2');
    expect(state.entries.map((entry) => entry.id)).toEqual(['g-2']);
    expect(state.error).toBeNull();
    expect(detached).toHaveLength(1);
  });

  it('honours a destroy started by the callback and keeps the destroyed public state', async () => {
    const provider = new ScriptedProvider([
      pageFor({ entries: [entryFor('h-1', SCOPE_A)], viewId: 'view-1' }),
    ]);
    const detached: SubmissionDetachedInfo[] = [];
    let controller!: TimelineController;
    let insideDestroyed = false;
    controller = createController(provider, (info) => {
      detached.push(info);
      controller.destroy();
      insideDestroyed = controller.getState().phase === 'destroyed';
    });

    await loadReadySubmission(controller);
    controller.invalidate({ reason: 'access' });
    await flush();

    expect(insideDestroyed).toBe(true);
    const state = controller.getState();
    expect(state.phase).toBe('destroyed');
    expect(state.entries).toHaveLength(0);
    expect(state.submission.body).toBeNull();
    expect(detached).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------ */
/* SDK-03                                                              */
/* ------------------------------------------------------------------ */

describe('SDK-03 abort listener re-entry', () => {
  it('adopts the response of the request started synchronously from an abort listener', async () => {
    const nextPage = deferred<TimelinePage>();
    const calls: TimelineListRequest[] = [];
    let fired = false;
    let controller!: TimelineController;

    const provider: TimelineProvider = {
      list: (request) => {
        const index = calls.length;
        calls.push(request);
        if (index === 0) {
          // Exactly one re-entry: keeps the fixture finite and deterministic.
          request.signal.addEventListener(
            'abort',
            () => {
              if (fired) {
                return;
              }
              fired = true;
              void controller.refresh();
            },
            { once: true },
          );
          return Promise.resolve(
            pageFor({
              entries: [entryFor('i-1', SCOPE_A)],
              viewId: 'view-1',
              nextCursor: 'cursor-i',
            }),
          );
        }
        if (index === 1) {
          return nextPage.promise;
        }
        return Promise.reject(new Error('unexpected extra list call'));
      },
    };

    controller = createController(provider);
    await controller.refresh();

    // loadMore's beginOperation aborts the completed first request's handle;
    // its abort listener synchronously starts refresh().
    const loadMore = controller.loadMore();
    expect(fired).toBe(true);
    expect(calls).toHaveLength(2);

    nextPage.resolve(
      pageFor({ entries: [entryFor('i-2', SCOPE_A)], viewId: 'view-2' }),
    );
    await loadMore;
    await flushSeveral();

    const state = controller.getState();
    expect(state.phase).toBe('ready');
    expect(state.viewId).toBe('view-2');
    expect(state.entries.map((entry) => entry.id)).toEqual(['i-2']);
    expect(state.error).toBeNull();
  });

  it('keeps the destroyed public state when an abort listener destroys once', async () => {
    const calls: TimelineListRequest[] = [];
    let fired = false;
    let controller!: TimelineController;

    const provider: TimelineProvider = {
      list: (request) => {
        const index = calls.length;
        calls.push(request);
        if (index === 0) {
          return new Promise<TimelinePage>((_resolve, reject) => {
            request.signal.addEventListener(
              'abort',
              () => {
                if (!fired) {
                  fired = true;
                  controller.destroy();
                }
                reject(new Error('aborted'));
              },
              { once: true },
            );
          });
        }
        return Promise.reject(new Error('unexpected extra list call'));
      },
    };

    controller = createController(provider);
    const first = controller.refresh();
    const second = controller.refresh();
    await first;
    await second;
    await flushSeveral();

    expect(fired).toBe(true);
    expect(calls).toHaveLength(1);
    expect(controller.getState().phase).toBe('destroyed');
    expect(controller.getState().entries).toHaveLength(0);

    await controller.refresh();
    await flush();
    expect(calls).toHaveLength(1);
    expect(controller.getState().phase).toBe('destroyed');
  });
});

/* ------------------------------------------------------------------ */
/* SDK-04                                                              */
/* ------------------------------------------------------------------ */

describe('SDK-04 destroyed public surface', () => {
  it('clears the observable display/body and notifies detach exactly once', async () => {
    const provider = new ScriptedProvider([
      pageFor({
        entries: [entryFor('j-1', SCOPE_A), entryFor('j-2', SCOPE_A)],
        viewId: 'view-1',
        nextCursor: 'cursor-j',
      }),
    ]);
    const detached: SubmissionDetachedInfo[] = [];
    const controller = createController(provider, (info) => detached.push(info));

    await loadReadySubmission(controller);
    controller.destroy();

    const state = controller.getState();
    expect(state.phase).toBe('destroyed');
    expect(state.entries).toHaveLength(0);
    expect(state.nextCursor).toBeNull();
    expect(state.capabilities).toBeNull();
    expect(state.submission.body).toBeNull();
    expect(state.submission.submissionId).toBeNull();
    expect(detached).toHaveLength(1);
    expect(detached[0]?.reason).toBe('destroy');

    controller.destroy();
    expect(detached).toHaveLength(1);

    // NOTE (SDK-04): the controller's internal entry index and cursor set are
    // not part of this public snapshot. Internal retention after destroy is
    // reported separately as source evidence; no heap/leak proof is claimed
    // here and no debug API is added.
    expect(SOURCE_IDENTITY).toContain('controller.ts');
  });
});
