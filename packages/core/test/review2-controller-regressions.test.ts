/**
 * Review 2 controller regressions (owner: flash-r2-controller).
 *
 * These tests are finite unit reproductions for the controller-owned P1/P2
 * review items:
 *
 *  - SDK-01: `setFilter` must not lose the access-version comparison baseline.
 *    A→filter→A keeps an unresolved submission; A→filter→B discards the frozen
 *    body and detaches exactly once. The same baseline lifetime is checked for
 *    a first-page contract failure and for a series-break recovery.
 *  - SDK-02: the mandatory new context / access discard / empty state and the
 *    ownership release of the old request must be committed before any host
 *    callback runs. A detach callback may re-enter with refresh, setContext,
 *    invalidate, or destroy without losing the mandatory discard or the
 *    callback's own operation.
 *  - SDK-03: an abort listener that synchronously starts one refresh (from
 *    `invalidate`, `loadMore`/`beginOperation`, or an empty-page follow-up)
 *    must keep its newest request handle/serial; the old processing may not
 *    clobber it. A listener-initiated destroy keeps the public destroyed state.
 *
 * The fixture family is self-contained so the same file can run against a
 * frozen baseline source snapshot through a resolve alias (RED) and against the
 * working tree (GREEN).
 */
import { describe, expect, it } from 'vitest';

import type {
  Capabilities,
  Scope,
  SubmissionStatus,
  TimelineEntry,
  TimelinePage,
} from '@timelinekit/core';
import {
  createTimelineController,
  type GetSubmissionStatusRequest,
  type SubmissionDetachedInfo,
  type SubmitCommentRequest,
  type TimelineContext,
  type TimelineController,
  type TimelineControllerOptions,
  type TimelineControllerState,
  type TimelineListRequest,
  type TimelineProvider,
  type TimelineProviderError,
  type TimelineSubmissionScheduler,
} from '@timelinekit/core/controller';

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const scopeA: Scope = {
  tenantId: 'tenant_review2_controller',
  subject: { type: 'incident', id: 'INC-R2-CONTROLLER-A' },
};

const scopeB: Scope = {
  tenantId: 'tenant_review2_controller',
  subject: { type: 'incident', id: 'INC-R2-CONTROLLER-B' },
};

const contextA: TimelineContext = { scope: scopeA, viewerKey: 'viewer_review2_a' };
const contextB: TimelineContext = { scope: scopeB, viewerKey: 'viewer_review2_b' };

const capabilities: Capabilities = {
  commentAudiences: ['participants', 'internal'],
  maxCommentBytes: 16 * 1024,
};

const BODY_TEXT = 'review2 frozen payload';

function makeEntry(
  id: string,
  scope: Scope = scopeA,
  projectionVersion = 1,
): TimelineEntry {
  return {
    schemaVersion: 1,
    id,
    scope,
    projectionVersion,
    family: 'comment',
    eventType: 'comment.created',
    recordedAt: '2026-11-30T03:04:05.000Z',
    audience: 'participants',
    actor: { kind: 'user', label: 'Review 2' },
    summary: `entry ${id}`,
    source: { name: 'review2-controller-fixture' },
    contentState: 'visible',
    content: { kind: 'comment', body: { format: 'plain', text: `body ${id}` } },
  };
}

function makePage(overrides: Partial<TimelinePage> = {}): TimelinePage {
  return {
    scope: scopeA,
    viewId: 'view_r2_a',
    accessVersion: 'access_r2_a',
    entries: [],
    nextCursor: null,
    capabilities,
    ...overrides,
  };
}

function ids(state: TimelineControllerState): string[] {
  return state.entries.map((entry) => entry.id);
}

type Deferred<T> = {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

function providerError(
  code: TimelineProviderError['code'],
  message = 'synthetic review2 failure',
): TimelineProviderError {
  return { name: 'TimelineProviderError', code, message };
}

function committedStatus(submissionId: string): SubmissionStatus {
  return {
    status: 'committed',
    receipt: {
      submissionId,
      scope: scopeA,
      entryId: 'evt_review2_committed',
      committedAt: '2026-11-30T05:00:00.000Z',
      projection: 'ready',
    },
  };
}

type PendingList = {
  readonly request: TimelineListRequest;
  readonly deferred: Deferred<TimelinePage>;
};

type PendingSubmit = {
  readonly request: SubmitCommentRequest;
  readonly deferred: Deferred<SubmissionStatus>;
};

type PendingStatus = {
  readonly request: GetSubmissionStatusRequest;
  readonly deferred: Deferred<SubmissionStatus>;
};

/** Deterministic provider whose list/submit/status responses tests resolve. */
class ReviewProvider implements TimelineProvider {
  readonly listCalls: PendingList[] = [];

  readonly submitCalls: PendingSubmit[] = [];

  readonly statusCalls: PendingStatus[] = [];

  onListAbort: ((request: TimelineListRequest) => void) | undefined = undefined;

  list(request: TimelineListRequest): Promise<TimelinePage> {
    const pending = deferred<TimelinePage>();
    this.listCalls.push({ request, deferred: pending });
    const hook = this.onListAbort;
    if (hook !== undefined) {
      request.signal.addEventListener(
        'abort',
        () => {
          hook(request);
        },
        { once: true },
      );
    }
    return pending.promise;
  }

  submitComment(request: SubmitCommentRequest): Promise<SubmissionStatus> {
    const pending = deferred<SubmissionStatus>();
    this.submitCalls.push({ request, deferred: pending });
    return pending.promise;
  }

  getSubmissionStatus(
    request: GetSubmissionStatusRequest,
  ): Promise<SubmissionStatus> {
    const pending = deferred<SubmissionStatus>();
    this.statusCalls.push({ request, deferred: pending });
    return pending.promise;
  }
}

function createController(
  provider: TimelineProvider,
  options: Partial<TimelineControllerOptions> = {},
): TimelineController {
  let serial = 0;
  return createTimelineController({
    provider,
    context: contextA,
    createSubmissionId: () => {
      serial += 1;
      return `submission_review2_${serial}`;
    },
    ...options,
  });
}

async function startReady(
  controller: TimelineController,
  provider: ReviewProvider,
  page: TimelinePage,
): Promise<void> {
  const refreshing = controller.refresh();
  await flush();
  const call = provider.listCalls[0];
  expect(call).toBeDefined();
  call!.deferred.resolve(page);
  await refreshing;
  expect(controller.getState().phase).toBe('ready');
}

async function startUnresolvedSubmission(
  controller: TimelineController,
  provider: ReviewProvider,
): Promise<PendingSubmit> {
  const submitting = controller.submit({
    audience: 'internal',
    body: { format: 'plain', text: BODY_TEXT },
  });
  await flush();
  const call = provider.submitCalls[0];
  expect(call).toBeDefined();
  call!.deferred.resolve({ status: 'pending' });
  await submitting;
  expect(controller.getState().submission.phase).toBe('pending');
  expect(controller.getState().submission.body?.text).toBe(BODY_TEXT);
  return call!;
}

/* ------------------------------------------------------------------ */
/* SDK-01: access-version comparison baseline lifetime                  */
/* ------------------------------------------------------------------ */

describe('SDK-01 setFilter keeps the access comparison baseline', () => {
  it('keeps the unresolved submission when the filtered page has the same accessVersion', async () => {
    const provider = new ReviewProvider();
    const detached: SubmissionDetachedInfo[] = [];
    const controller = createController(provider, {
      onSubmissionDetached: (info) => detached.push(info),
    });
    await startReady(
      controller,
      provider,
      makePage({ entries: [makeEntry('evt_same_1')], viewId: 'view_same_1' }),
    );
    await startUnresolvedSubmission(controller, provider);
    const before = controller.getState();
    const accessBefore = before.generations.access;
    const submissionId = before.submission.submissionId;

    const filtering = controller.setFilter({ eventTypes: ['comment.created'] });
    await flush();
    expect(provider.listCalls).toHaveLength(2);
    provider.listCalls[1]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_same_2')],
        viewId: 'view_same_2',
      }),
    );
    await filtering;

    const state = controller.getState();
    expect(detached).toHaveLength(0);
    expect(state.submission.phase).toBe('pending');
    expect(state.submission.submissionId).toBe(submissionId);
    expect(state.submission.body?.text).toBe(BODY_TEXT);
    expect(state.generations.access).toBe(accessBefore);
    expect(state.phase).toBe('ready');
    expect(ids(state)).toEqual(['evt_same_2']);
  });

  it('A→filter→B detaches once, discards the frozen body, and refetches', async () => {
    const provider = new ReviewProvider();
    const detached: SubmissionDetachedInfo[] = [];
    const controller = createController(provider, {
      onSubmissionDetached: (info) => detached.push(info),
    });
    await startReady(
      controller,
      provider,
      makePage({ entries: [makeEntry('evt_a_1')], viewId: 'view_a' }),
    );
    const submitCall = await startUnresolvedSubmission(controller, provider);
    const before = controller.getState();
    const accessBefore = before.generations.access;
    const originalScope = submitCall.request.scope;
    const submissionId = submitCall.request.submissionId;

    const filtering = controller.setFilter({ eventTypes: ['comment.created'] });
    await flush();
    expect(provider.listCalls).toHaveLength(2);
    // The first page of the new filter series reports a different disclosure
    // context. The display was cleared, but the comparison baseline must remain.
    provider.listCalls[1]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_b_rejected')],
        viewId: 'view_b',
        accessVersion: 'access_r2_b',
      }),
    );
    await flush();
    expect(provider.listCalls).toHaveLength(3);
    provider.listCalls[2]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_b_accepted')],
        viewId: 'view_b',
        accessVersion: 'access_r2_b',
      }),
    );
    await filtering;

    const state = controller.getState();
    expect(detached).toHaveLength(1);
    expect(detached[0]).toEqual({
      scope: originalScope,
      submissionId,
      reason: 'access',
    });
    expect(Object.prototype.hasOwnProperty.call(detached[0], 'body')).toBe(false);
    expect(state.generations.access).toBe(accessBefore + 1);
    expect(state.submission.phase).toBe('editing');
    expect(state.submission.submissionId).toBeNull();
    expect(state.submission.body).toBeNull();
    expect(state.accessVersion).toBe('access_r2_b');
    expect(state.phase).toBe('ready');
    expect(ids(state)).toEqual(['evt_b_accepted']);
  });

  it('a first-page contract failure keeps the access baseline for the next refresh', async () => {
    const provider = new ReviewProvider();
    const detached: SubmissionDetachedInfo[] = [];
    const controller = createController(provider, {
      onSubmissionDetached: (info) => detached.push(info),
    });
    await startReady(
      controller,
      provider,
      makePage({ entries: [makeEntry('evt_invalid_1')], viewId: 'view_invalid' }),
    );
    await startUnresolvedSubmission(controller, provider);
    const accessBefore = controller.getState().generations.access;

    let refreshing = controller.refresh();
    await flush();
    provider.listCalls[1]!.deferred.resolve({
      bad: 'not-a-page',
    } as unknown as TimelinePage);
    await refreshing;

    const afterInvalid = controller.getState();
    expect(afterInvalid.phase).toBe('error');
    expect(afterInvalid.contractViolation).toBe('PAGE_SERIES_BROKEN');
    expect(detached).toHaveLength(0);
    expect(afterInvalid.submission.phase).toBe('pending');
    expect(afterInvalid.submission.body?.text).toBe(BODY_TEXT);
    expect(afterInvalid.entries).toHaveLength(0);

    refreshing = controller.refresh();
    await flush();
    expect(provider.listCalls).toHaveLength(3);
    provider.listCalls[2]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_after_invalid')],
        viewId: 'view_invalid',
        accessVersion: 'access_r2_b',
      }),
    );
    await flush();
    expect(provider.listCalls).toHaveLength(4);
    provider.listCalls[3]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_after_invalid_2')],
        viewId: 'view_invalid',
        accessVersion: 'access_r2_b',
      }),
    );
    await refreshing;

    const state = controller.getState();
    expect(detached).toHaveLength(1);
    expect(detached[0]?.reason).toBe('access');
    expect(state.generations.access).toBe(accessBefore + 1);
    expect(state.submission.body).toBeNull();
    expect(state.submission.submissionId).toBeNull();
    expect(state.accessVersion).toBe('access_r2_b');
    expect(state.phase).toBe('ready');
    expect(ids(state)).toEqual(['evt_after_invalid_2']);
  });

  it('a series-break recovery keeps the access baseline and detaches when access changes', async () => {
    const provider = new ReviewProvider();
    const detached: SubmissionDetachedInfo[] = [];
    const controller = createController(provider, {
      onSubmissionDetached: (info) => detached.push(info),
    });
    await startReady(
      controller,
      provider,
      makePage({
        entries: [makeEntry('evt_break_head')],
        viewId: 'view_break',
        nextCursor: 'cursor_break',
      }),
    );
    await startUnresolvedSubmission(controller, provider);
    const accessBefore = controller.getState().generations.access;

    const loading = controller.loadMore();
    await flush();
    provider.listCalls[1]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_break_page')],
        viewId: 'view_other',
        nextCursor: null,
        accessVersion: 'access_r2_a',
      }),
    );
    await flush();
    expect(provider.listCalls).toHaveLength(3);
    provider.listCalls[2]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_break_recovered')],
        viewId: 'view_break',
        nextCursor: null,
        accessVersion: 'access_r2_b',
      }),
    );
    await loading;

    const state = controller.getState();
    expect(detached).toHaveLength(1);
    expect(detached[0]?.reason).toBe('access');
    expect(state.generations.access).toBe(accessBefore + 1);
    expect(state.submission.body).toBeNull();
    expect(state.submission.submissionId).toBeNull();
    expect(ids(state)).toEqual([]);
    expect(state.phase).toBe('error');
    expect(state.accessVersion).toBeNull();
  });

  it('a list-only series break keeps the unresolved submission tracked', async () => {
    const provider = new ReviewProvider();
    const detached: SubmissionDetachedInfo[] = [];
    const controller = createController(provider, {
      onSubmissionDetached: (info) => detached.push(info),
    });
    await startReady(
      controller,
      provider,
      makePage({
        entries: [makeEntry('evt_list_break_head')],
        viewId: 'view_list_break',
        nextCursor: 'cursor_list_break',
      }),
    );
    await startUnresolvedSubmission(controller, provider);

    const loading = controller.loadMore();
    await flush();
    provider.listCalls[1]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_list_break_page')],
        viewId: 'view_list_break_other',
        nextCursor: null,
        accessVersion: 'access_r2_a',
      }),
    );
    await flush();
    expect(provider.listCalls).toHaveLength(3);
    provider.listCalls[2]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_list_break_recovered')],
        viewId: 'view_list_break',
        nextCursor: null,
        accessVersion: 'access_r2_a',
      }),
    );
    await loading;

    const state = controller.getState();
    expect(detached).toHaveLength(0);
    expect(state.submission.phase).toBe('pending');
    expect(state.submission.body?.text).toBe(BODY_TEXT);
    expect(state.phase).toBe('ready');
    expect(state.viewId).toBe('view_list_break');
    expect(state.contractViolation).toBeNull();
  });

  it('control: the recovery page after an access mismatch becomes the new baseline', async () => {
    // Contract record: the mismatching page (B) is never published. The first
    // detection already discards the old display/body and detaches once, so the
    // fresh recovery page (C) defines the new access baseline. This is pinned
    // by the existing controller test for one-new-first-page recovery.
    const provider = new ReviewProvider();
    const detached: SubmissionDetachedInfo[] = [];
    const controller = createController(provider, {
      onSubmissionDetached: (info) => detached.push(info),
    });
    await startReady(
      controller,
      provider,
      makePage({ entries: [makeEntry('evt_bc_a')], accessVersion: 'access_r2_a' }),
    );
    await startUnresolvedSubmission(controller, provider);
    const accessBefore = controller.getState().generations.access;

    const filtering = controller.setFilter({ eventTypes: ['comment.created'] });
    await flush();
    provider.listCalls[1]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_bc_b')],
        accessVersion: 'access_r2_b',
      }),
    );
    await flush();
    expect(provider.listCalls).toHaveLength(3);
    provider.listCalls[2]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_bc_c')],
        accessVersion: 'access_r2_c',
      }),
    );
    await filtering;

    const state = controller.getState();
    expect(state.phase).toBe('ready');
    expect(state.accessVersion).toBe('access_r2_c');
    expect(ids(state)).toEqual(['evt_bc_c']);
    expect(state.generations.access - accessBefore).toBe(1);
    expect(detached).toHaveLength(1);
    expect(state.submission.body).toBeNull();
    expect(provider.listCalls).toHaveLength(3);
  });
});

/* ------------------------------------------------------------------ */
/* SDK-02: mandatory commit before the external detach callback         */
/* ------------------------------------------------------------------ */

describe('SDK-02 detach callback re-entry', () => {
  it('invalidate commits the access discard before the detach callback runs', async () => {
    const provider = new ReviewProvider();
    const detached: SubmissionDetachedInfo[] = [];
    let inside: TimelineControllerState | null = null;
    let controller!: TimelineController;
    controller = createController(provider, {
      onSubmissionDetached: (info) => {
        detached.push(info);
        inside = controller.getState();
      },
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_d1')] }));
    await startUnresolvedSubmission(controller, provider);
    const accessBefore = controller.getState().generations.access;

    controller.invalidate({ reason: 'access' });

    expect(detached).toHaveLength(1);
    expect(detached[0]?.reason).toBe('access');
    expect(inside).not.toBeNull();
    const observed = inside as unknown as TimelineControllerState;
    expect(observed.phase).toBe('idle');
    expect(observed.entries).toHaveLength(0);
    expect(observed.nextCursor).toBeNull();
    expect(observed.capabilities).toBeNull();
    expect(observed.submission.body).toBeNull();
    expect(observed.submission.submissionId).toBeNull();
    expect(observed.generations.access).toBe(accessBefore + 1);

    const state = controller.getState();
    expect(state.phase).toBe('idle');
    expect(state.entries).toHaveLength(0);
    expect(state.submission.body).toBeNull();
  });

  it('setContext commits the new context before the callback and keeps its refresh request', async () => {
    const provider = new ReviewProvider();
    const detached: SubmissionDetachedInfo[] = [];
    let inside: TimelineControllerState | null = null;
    let inner: Promise<void> | null = null;
    let controller!: TimelineController;
    controller = createController(provider, {
      onSubmissionDetached: (info) => {
        detached.push(info);
        inside = controller.getState();
        inner = controller.refresh();
      },
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_ctx_1')] }));
    const submitCall = await startUnresolvedSubmission(controller, provider);

    const switched = controller.setContext(contextB);
    await flush();
    expect(detached).toHaveLength(1);
    expect(detached[0]?.scope).toEqual(scopeA);
    expect(detached[0]?.submissionId).toBe(submitCall.request.submissionId);
    expect(detached[0]?.reason).toBe('context-change');
    expect(inside).not.toBeNull();
    const observed = inside as unknown as TimelineControllerState;
    expect(observed.context).toEqual(contextB);
    expect(observed.entries).toHaveLength(0);
    expect(observed.submission.body).toBeNull();

    expect(provider.listCalls).toHaveLength(2);
    expect(provider.listCalls[1]!.request.scope).toEqual(scopeB);
    provider.listCalls[1]!.deferred.resolve(
      makePage({
        scope: scopeB,
        viewId: 'view_r2_b',
        accessVersion: 'access_r2_b',
        entries: [makeEntry('evt_ctx_2', scopeB)],
      }),
    );
    await switched;
    if (inner !== null) {
      await inner;
    }

    const state = controller.getState();
    expect(state.context).toEqual(contextB);
    expect(state.phase).toBe('ready');
    expect(ids(state)).toEqual(['evt_ctx_2']);
    expect(state.submission.body).toBeNull();
    expect(detached).toHaveLength(1);
  });

  it('recoverAccess commits the discard before the callback; its refresh is adopted', async () => {
    const provider = new ReviewProvider();
    const detached: SubmissionDetachedInfo[] = [];
    let inside: TimelineControllerState | null = null;
    let inner: Promise<void> | null = null;
    let controller!: TimelineController;
    controller = createController(provider, {
      onSubmissionDetached: (info) => {
        detached.push(info);
        inside = controller.getState();
        inner = controller.refresh();
      },
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_access_1')] }));
    await startUnresolvedSubmission(controller, provider);
    const accessBefore = controller.getState().generations.access;

    const refreshing = controller.refresh();
    await flush();
    provider.listCalls[1]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_access_page_b')],
        viewId: 'view_r2_b',
        accessVersion: 'access_r2_b',
      }),
    );
    await flush();

    expect(detached).toHaveLength(1);
    expect(detached[0]?.reason).toBe('access');
    expect(inside).not.toBeNull();
    const observed = inside as unknown as TimelineControllerState;
    expect(observed.submission.body).toBeNull();
    expect(observed.entries).toHaveLength(0);
    expect(observed.generations.access).toBe(accessBefore + 1);

    expect(provider.listCalls).toHaveLength(3);
    provider.listCalls[2]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_access_recovered')],
        viewId: 'view_r2_b',
        accessVersion: 'access_r2_b',
      }),
    );
    await refreshing;
    if (inner !== null) {
      await inner;
    }

    const state = controller.getState();
    expect(state.generations.access).toBe(accessBefore + 1);
    expect(state.submission.body).toBeNull();
    expect(state.submission.submissionId).toBeNull();
    expect(state.accessVersion).toBe('access_r2_b');
    expect(state.phase).toBe('ready');
    expect(ids(state)).toEqual(['evt_access_recovered']);
    expect(detached).toHaveLength(1);
  });

  it('a submission access failure commits error/discard before the callback refresh', async () => {
    const provider = new ReviewProvider();
    const detached: SubmissionDetachedInfo[] = [];
    let inside: TimelineControllerState | null = null;
    let inner: Promise<void> | null = null;
    let controller!: TimelineController;
    controller = createController(provider, {
      onSubmissionDetached: (info) => {
        detached.push(info);
        inside = controller.getState();
        inner = controller.refresh();
      },
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_fail_1')] }));
    const accessBefore = controller.getState().generations.access;

    const submitting = controller.submit({
      audience: 'internal',
      body: { format: 'plain', text: BODY_TEXT },
    });
    await flush();
    provider.submitCalls[0]!.deferred.reject(providerError('ACCESS_DENIED'));
    await flush();

    expect(detached).toHaveLength(1);
    expect(detached[0]?.reason).toBe('access');
    expect(inside).not.toBeNull();
    const observed = inside as unknown as TimelineControllerState;
    expect(observed.phase).toBe('error');
    expect(observed.entries).toHaveLength(0);
    expect(observed.submission.body).toBeNull();
    expect(observed.generations.access).toBe(accessBefore + 1);

    expect(provider.listCalls).toHaveLength(2);
    provider.listCalls[1]!.deferred.resolve(
      makePage({ entries: [makeEntry('evt_fail_recovered')] }),
    );
    await submitting;
    if (inner !== null) {
      await inner;
    }

    const state = controller.getState();
    expect(state.generations.access).toBe(accessBefore + 1);
    expect(state.submission.phase).toBe('editing');
    expect(state.submission.body).toBeNull();
    expect(state.submission.submissionId).toBeNull();
    expect(state.phase).toBe('ready');
    expect(ids(state)).toEqual(['evt_fail_recovered']);
    expect(detached).toHaveLength(1);
  });

  it('delivers the detach once when aborting the old list request re-enters destroy', async () => {
    const provider = new ReviewProvider();
    const detached: SubmissionDetachedInfo[] = [];
    let destroyedFromAbort = 0;
    let controller!: TimelineController;
    controller = createController(provider, {
      onSubmissionDetached: (info) => detached.push(info),
    });
    provider.onListAbort = () => {
      destroyedFromAbort += 1;
      controller.destroy();
    };
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_abort_destroy')] }));
    await startUnresolvedSubmission(controller, provider);

    controller.invalidate({ reason: 'access' });

    expect(destroyedFromAbort).toBe(1);
    expect(detached).toHaveLength(1);
    expect(detached[0]?.reason).toBe('access');
    const state = controller.getState();
    expect(state.phase).toBe('destroyed');
    expect(state.entries).toHaveLength(0);
    expect(state.submission.body).toBeNull();
    expect(provider.listCalls).toHaveLength(1);
  });

  it('scheduler cancellation re-entry into destroy still delivers the detach once', async () => {
    const provider = new ReviewProvider();
    const detached: SubmissionDetachedInfo[] = [];
    let clears = 0;
    let controller!: TimelineController;
    const scheduler: TimelineSubmissionScheduler = {
      now: () => 0,
      setTimeout: () => ({ timer: true }),
      clearTimeout: () => {
        clears += 1;
        controller.destroy();
      },
    };
    controller = createController(provider, {
      submissionScheduler: scheduler,
      onSubmissionDetached: (info) => detached.push(info),
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_timer')] }));
    await startUnresolvedSubmission(controller, provider);
    expect(clears).toBe(0);

    controller.invalidate({ reason: 'access' });

    expect(clears).toBe(1);
    expect(detached).toHaveLength(1);
    expect(detached[0]?.reason).toBe('access');
    expect(controller.getState().phase).toBe('destroyed');
    expect(controller.getState().submission.body).toBeNull();
  });

  it('a destroy started by the detach callback keeps the destroyed state', async () => {
    const provider = new ReviewProvider();
    const detached: SubmissionDetachedInfo[] = [];
    let controller!: TimelineController;
    controller = createController(provider, {
      onSubmissionDetached: (info) => {
        detached.push(info);
        controller.destroy();
      },
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_destroy')] }));
    await startUnresolvedSubmission(controller, provider);

    await controller.setContext(contextB);

    const state = controller.getState();
    expect(state.phase).toBe('destroyed');
    expect(state.entries).toHaveLength(0);
    expect(state.submission.body).toBeNull();
    expect(state.submission.submissionId).toBeNull();
    expect(detached).toHaveLength(1);
    expect(detached[0]?.reason).toBe('context-change');
    expect(provider.listCalls).toHaveLength(1);
  });

  it('a setContext started by the detach callback keeps the new context', async () => {
    const provider = new ReviewProvider();
    const detached: SubmissionDetachedInfo[] = [];
    let inner: Promise<void> | null = null;
    let controller!: TimelineController;
    controller = createController(provider, {
      onSubmissionDetached: (info) => {
        detached.push(info);
        inner = controller.setContext(contextB);
      },
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_outer')] }));
    await startUnresolvedSubmission(controller, provider);

    controller.invalidate({ reason: 'access' });
    await flush();
    expect(detached).toHaveLength(1);
    expect(provider.listCalls).toHaveLength(2);
    expect(provider.listCalls[1]!.request.scope).toEqual(scopeB);
    provider.listCalls[1]!.deferred.resolve(
      makePage({
        scope: scopeB,
        viewId: 'view_r2_b',
        accessVersion: 'access_r2_b',
        entries: [makeEntry('evt_inner_context', scopeB)],
      }),
    );
    if (inner !== null) {
      await inner;
    }

    const state = controller.getState();
    expect(state.context).toEqual(contextB);
    expect(state.phase).toBe('ready');
    expect(ids(state)).toEqual(['evt_inner_context']);
    expect(state.submission.body).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* SDK-03: abort-listener request ownership                             */
/* ------------------------------------------------------------------ */

describe('SDK-03 abort listener re-entry', () => {
  it('a refresh started by the invalidate abort listener keeps its request', async () => {
    const provider = new ReviewProvider();
    let inner: Promise<void> | null = null;
    let abortHookCalls = 0;
    let controller!: TimelineController;
    controller = createController(provider);
    provider.onListAbort = () => {
      abortHookCalls += 1;
      if (abortHookCalls === 1) {
        inner = controller.refresh();
      }
    };
    await startReady(
      controller,
      provider,
      makePage({ entries: [makeEntry('evt_abort_refresh_1')] }),
    );

    controller.invalidate({ reason: 'access' });
    await flush();
    expect(abortHookCalls).toBe(1);
    expect(provider.listCalls).toHaveLength(2);
    provider.listCalls[1]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_abort_refresh_2')],
        viewId: 'view_abort_refresh_2',
      }),
    );
    if (inner !== null) {
      await inner;
    }

    const state = controller.getState();
    expect(state.phase).toBe('ready');
    expect(state.viewId).toBe('view_abort_refresh_2');
    expect(ids(state)).toEqual(['evt_abort_refresh_2']);
    expect(state.error).toBeNull();
  });

  it('empty-page auto-follow does not clobber the refresh started by the abort listener', async () => {
    const provider = new ReviewProvider();
    let inner: Promise<void> | null = null;
    let abortHookCalls = 0;
    let controller!: TimelineController;
    controller = createController(provider);
    provider.onListAbort = () => {
      abortHookCalls += 1;
      if (abortHookCalls === 1) {
        inner = controller.refresh();
      }
    };

    const refreshing = controller.refresh();
    await flush();
    provider.listCalls[0]!.deferred.resolve(
      makePage({ entries: [], nextCursor: 'cursor_empty_follow' }),
    );
    await flush();

    expect(abortHookCalls).toBe(1);
    expect(provider.listCalls).toHaveLength(2);
    await refreshing;
    provider.listCalls[1]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_follow_inner')],
        viewId: 'view_follow_inner',
      }),
    );
    if (inner !== null) {
      await inner;
    }

    const state = controller.getState();
    expect(state.phase).toBe('ready');
    expect(state.viewId).toBe('view_follow_inner');
    expect(ids(state)).toEqual(['evt_follow_inner']);
  });

  it('a destroy from the aborted request keeps the public destroyed state', async () => {
    const calls: TimelineListRequest[] = [];
    let fired = false;
    let controller!: TimelineController;
    const provider: TimelineProvider = {
      list: (request) => {
        calls.push(request);
        if (calls.length > 1) {
          return Promise.reject(new Error('unexpected extra list call'));
        }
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
      },
    };
    controller = createController(provider);

    const first = controller.refresh();
    const second = controller.refresh();
    await first;
    await second;
    await flush();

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
/* Scheduler auto-follow host-boundary re-entry                        */
/* ------------------------------------------------------------------ */

type ProbeTimer = {
  readonly id: number;
  readonly at: number;
  readonly callback: () => void;
};

/**
 * Deterministic scheduler with one-shot re-entry hooks for `now()`,
 * `clearTimeout()`, and observer counters. `flag` marks the boundary after a
 * destroy/invalidate hook so a test can detect a setTimeout created too late.
 */
class HookScheduler implements TimelineSubmissionScheduler {
  nowMs = 0;

  nowCalls = 0;

  setTimeoutCalls = 0;

  setTimeoutCallsAfterFlag = 0;

  flag = false;

  nowHook: (() => void) | undefined = undefined;

  clearHook: (() => void) | undefined = undefined;

  private serial = 0;

  private timers: ProbeTimer[] = [];

  now(): number {
    this.nowCalls += 1;
    const hook = this.nowHook;
    this.nowHook = undefined;
    hook?.();
    return this.nowMs;
  }

  setTimeout(callback: () => void, delayMs: number): unknown {
    this.serial += 1;
    this.setTimeoutCalls += 1;
    if (this.flag) {
      this.setTimeoutCallsAfterFlag += 1;
    }
    this.timers.push({
      id: this.serial,
      at: this.nowMs + Math.max(0, delayMs),
      callback,
    });
    return this.serial;
  }

  clearTimeout(handle: unknown): void {
    const hook = this.clearHook;
    this.clearHook = undefined;
    hook?.();
    this.timers = this.timers.filter((timer) => timer.id !== handle);
  }

  advance(ms: number): void {
    const target = this.nowMs + ms;
    for (;;) {
      const due = this.timers
        .filter((timer) => timer.at <= target)
        .sort((left, right) => left.at - right.at || left.id - right.id)[0];
      if (due === undefined) {
        break;
      }
      this.timers = this.timers.filter((timer) => timer !== due);
      this.nowMs = due.at;
      due.callback();
    }
    this.nowMs = target;
  }

  pendingCount(): number {
    return this.timers.length;
  }
}

describe('scheduler auto-follow host-boundary re-entry', () => {
  it('a manual lookup started from now() does not count an automatic poll', async () => {
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = createController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 2000,
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_sched_1')] }));
    await startUnresolvedSubmission(controller, provider);
    expect(scheduler.pendingCount()).toBe(1);

    let manual: Promise<void> | null = null;
    scheduler.nowHook = () => {
      manual = controller.resolveSubmission();
    };
    scheduler.advance(2000);
    await flush();

    expect(provider.statusCalls).toHaveLength(1);
    expect(controller.getState().submission.autoFollowCount).toBe(0);
    expect(scheduler.pendingCount()).toBe(0);

    provider.statusCalls[0]!.deferred.resolve({ status: 'pending' });
    if (manual !== null) {
      await manual;
    }
    await flush();
    expect(scheduler.pendingCount()).toBe(1);

    scheduler.advance(2000);
    await flush();
    expect(provider.statusCalls).toHaveLength(2);
    expect(controller.getState().submission.autoFollowCount).toBe(1);
  });

  it('destroy from now() during rescheduling creates no timer afterwards', async () => {
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = createController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 2000,
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_sched_destroy')] }));
    await startUnresolvedSubmission(controller, provider);
    expect(scheduler.pendingCount()).toBe(1);

    const manual = controller.resolveSubmission();
    await flush();
    expect(provider.statusCalls).toHaveLength(1);
    scheduler.nowHook = () => {
      controller.destroy();
      scheduler.flag = true;
    };
    provider.statusCalls[0]!.deferred.resolve({ status: 'pending' });
    await manual;
    await flush();

    expect(controller.getState().phase).toBe('destroyed');
    expect(scheduler.setTimeoutCallsAfterFlag).toBe(0);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('invalidate from now() during rescheduling creates no timer afterwards', async () => {
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = createController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 2000,
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_sched_invalidate')] }));
    await startUnresolvedSubmission(controller, provider);
    expect(scheduler.pendingCount()).toBe(1);

    const manual = controller.resolveSubmission();
    await flush();
    expect(provider.statusCalls).toHaveLength(1);
    scheduler.nowHook = () => {
      controller.invalidate({ reason: 'access' });
      scheduler.flag = true;
    };
    provider.statusCalls[0]!.deferred.resolve({ status: 'pending' });
    await manual;
    await flush();

    expect(controller.getState().phase).toBe('idle');
    expect(scheduler.setTimeoutCallsAfterFlag).toBe(0);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('clearAutoTimer returns its own token across a clearTimeout re-entry (latent helper contract)', async () => {
    // The public flows clear autoTimerHandle before scheduleAutoFollow runs, so
    // this forced precondition is latent, not a reachable public defect today.
    // The test pins the helper contract: a clearTimeout re-entry must not lend
    // its newer token to the stale schedule attempt.
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = createController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 2000,
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_sched_latent')] }));
    await startUnresolvedSubmission(controller, provider);
    expect(scheduler.pendingCount()).toBe(1);

    const internals = controller as unknown as {
      autoTimerHandle: unknown;
      submissionEpoch: number;
      scheduleAutoFollow: (
        retryAfterMs: number,
        epoch: number,
        submissionId: string,
      ) => void;
    };
    // Remove the real scheduled timer directly, then force the precondition.
    scheduler.clearTimeout(Reflect.get(internals, 'autoTimerHandle'));
    Reflect.set(internals, 'autoTimerHandle', 'stale-review2-handle');
    const nowCallsBefore = scheduler.nowCalls;
    const setTimeoutCallsBefore = scheduler.setTimeoutCalls;
    scheduler.clearHook = () => {
      controller.invalidate({ reason: 'access' });
    };
    internals.scheduleAutoFollow.call(
      internals,
      0,
      internals.submissionEpoch,
      controller.getState().submission.submissionId!,
    );
    await flush();

    expect(controller.getState().phase).toBe('idle');
    expect(scheduler.pendingCount()).toBe(0);
    expect(scheduler.nowCalls).toBe(nowCallsBefore);
    expect(scheduler.setTimeoutCalls).toBe(setTimeoutCallsBefore);
  });
});

/* ------------------------------------------------------------------ */
/* clearAutoTimer host-boundary ownership audit                        */
/* ------------------------------------------------------------------ */

describe('clearAutoTimer host-boundary ownership', () => {
  it('afterTerminal aborts only the captured opposite handle, never a new submission', async () => {
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = createController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 2000,
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_terminal_capture')] }));

    const submitting = controller.submit({
      audience: 'internal',
      body: { format: 'plain', text: 'first' },
    });
    await flush();
    void controller.resolveSubmission();
    await flush();
    provider.submitCalls[0]!.deferred.resolve({ status: 'pending' });
    await submitting;
    await flush();

    // The fixed scheduleAutoFollow guard no longer arms this handle on the
    // public path; force it so the afterTerminal capture contract stays pinned.
    const internals = controller as unknown as { autoTimerHandle: unknown };
    Reflect.set(internals, 'autoTimerHandle', 'forced-after-terminal');
    let second: Promise<void> | null = null;
    scheduler.clearHook = () => {
      second = controller.submit({
        audience: 'internal',
        body: { format: 'plain', text: 'second' },
      });
    };
    provider.statusCalls[0]!.deferred.resolve(committedStatus('submission_review2_1'));
    await flush();

    expect(provider.submitCalls).toHaveLength(2);
    expect(provider.submitCalls[1]!.request.signal.aborted).toBe(false);
    void second;
  });

  it('performStatusLookup does not reinstall over a nested lookup from clearTimeout', async () => {
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = createController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 2000,
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_nested_lookup')] }));
    await startUnresolvedSubmission(controller, provider);
    expect(scheduler.pendingCount()).toBe(1);

    let hookCalls = 0;
    let nested: Promise<void> | null = null;
    scheduler.clearHook = () => {
      hookCalls += 1;
      nested = controller.resolveSubmission();
    };
    const outer = controller.resolveSubmission();
    await flush();

    // The hook must actually have fired and started a distinct nested lookup;
    // otherwise a vanished clear path could make this test pass for no reason.
    expect(hookCalls).toBe(1);
    expect(nested).not.toBeNull();
    expect(outer).toBeInstanceOf(Promise);
    expect(provider.statusCalls).toHaveLength(1);

    void controller.resolveSubmission();
    await flush();
    expect(provider.statusCalls).toHaveLength(1);
  });

  it('applyInvalidReceipt does not overwrite an invalidation from clearTimeout', async () => {
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = createController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 2000,
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_invalid_receipt')] }));

    const submitting = controller.submit({
      audience: 'internal',
      body: { format: 'plain', text: 'first' },
    });
    await flush();
    void controller.resolveSubmission();
    await flush();
    provider.statusCalls[0]!.deferred.resolve({ status: 'pending' });
    await flush();
    expect(scheduler.pendingCount()).toBe(1);

    scheduler.clearHook = () => {
      controller.invalidate({ reason: 'access' });
    };
    provider.submitCalls[0]!.deferred.resolve(committedStatus('submission_other'));
    await flush();
    await submitting;

    const state = controller.getState();
    expect(state.phase).toBe('idle');
    expect(state.submission.phase).toBe('editing');
    expect(state.contractViolation).toBeNull();
  });

  it('handleSubmissionFailure preserves an invalidation from clearTimeout', async () => {
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = createController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 2000,
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_failure_clear')] }));

    const submitting = controller.submit({
      audience: 'internal',
      body: { format: 'plain', text: 'first' },
    });
    await flush();
    void controller.resolveSubmission();
    await flush();
    provider.statusCalls[0]!.deferred.resolve({ status: 'pending' });
    await flush();
    expect(scheduler.pendingCount()).toBe(1);

    scheduler.clearHook = () => {
      controller.invalidate({ reason: 'access' });
    };
    provider.submitCalls[0]!.deferred.reject(providerError('RECONCILIATION_REQUIRED'));
    await flush();
    await submitting;

    const state = controller.getState();
    expect(state.phase).toBe('idle');
    expect(state.submission.phase).toBe('editing');
    expect(state.contractViolation).toBeNull();
  });

  it('applyStatus(expired) preserves an invalidation from clearTimeout', async () => {
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = createController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 2000,
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_expired_clear')] }));

    const submitting = controller.submit({
      audience: 'internal',
      body: { format: 'plain', text: 'first' },
    });
    await flush();
    void controller.resolveSubmission();
    await flush();
    provider.statusCalls[0]!.deferred.resolve({ status: 'pending' });
    await flush();
    expect(scheduler.pendingCount()).toBe(1);

    scheduler.clearHook = () => {
      controller.invalidate({ reason: 'access' });
    };
    provider.submitCalls[0]!.deferred.resolve({ status: 'expired' });
    await flush();
    await submitting;

    const state = controller.getState();
    expect(state.phase).toBe('idle');
    expect(state.submission.phase).toBe('editing');
    expect(state.submission.reconciliationRequired).toBe(false);
  });

  it('sendSubmission does not send after a clearTimeout re-entry invalidates the attempt (latent helper contract)', async () => {
    // Forced precondition: normal public flows do not leave an auto timer handle
    // while an attempt can start. The test pins the post-clear ownership guard.
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = createController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 2000,
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_send_guard')] }));

    Reflect.set(
      controller as unknown as { autoTimerHandle: unknown },
      'autoTimerHandle',
      'stale-send-handle',
    );
    scheduler.clearHook = () => {
      controller.invalidate({ reason: 'access' });
    };
    void controller.submit({
      audience: 'internal',
      body: { format: 'plain', text: 'forced' },
    });
    await flush();

    expect(provider.submitCalls).toHaveLength(0);
    expect(controller.getState().phase).toBe('idle');
  });

  it('fireAutoFollow count notification re-entry does not keep a poll credit', async () => {
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = createController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 2000,
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_count_reentry')] }));
    await startUnresolvedSubmission(controller, provider);
    expect(scheduler.pendingCount()).toBe(1);

    let manual: Promise<void> | null = null;
    let once = false;
    controller.subscribe((state) => {
      if (!once && state.submission.autoFollowCount === 1) {
        once = true;
        manual = controller.resolveSubmission();
      }
    });
    scheduler.advance(2000);
    await flush();

    const state = controller.getState();
    expect(provider.statusCalls).toHaveLength(1);
    expect(state.submission.autoFollowCount).toBe(0);
    expect(scheduler.pendingCount()).toBe(0);
    void manual;
  });

  it('scheduleAutoFollow does not arm a timer while a manual lookup owns the attempt', async () => {
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = createController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 2000,
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_pending_notify')] }));

    let manual: Promise<void> | null = null;
    let once = false;
    controller.subscribe((state) => {
      if (!once && state.submission.phase === 'pending') {
        once = true;
        manual = controller.resolveSubmission();
      }
    });
    const submitting = controller.submit({
      audience: 'internal',
      body: { format: 'plain', text: 'first' },
    });
    await flush();
    provider.submitCalls[0]!.deferred.resolve({ status: 'pending' });
    await submitting;
    await flush();

    expect(provider.statusCalls).toHaveLength(1);
    expect(scheduler.pendingCount()).toBe(0);
    void manual;
  });
});

describe('submit abort-boundary ownership', () => {
  it('a new submission captures the old in-flight handle and keeps the post-abort guard', async () => {
    const provider = new ReviewProvider();
    const controller = createController(provider);
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_submit_capture')] }));

    const first = controller.submit({
      audience: 'internal',
      body: { format: 'plain', text: 'first' },
    });
    await flush();
    const oldRequest = provider.submitCalls[0]!.request;
    void controller.resolveSubmission();
    await flush();
    provider.statusCalls[0]!.deferred.resolve(committedStatus(oldRequest.submissionId));
    await flush();
    // The terminal lookup asked the still-in-flight submit to stop; its handle
    // stays on the controller until the provider settles.
    expect(oldRequest.signal.aborted).toBe(true);

    let once = false;
    controller.subscribe((state) => {
      if (!once && state.submission.phase === 'sending') {
        once = true;
        controller.invalidate({ reason: 'access' });
      }
    });
    const second = controller.submit({
      audience: 'internal',
      body: { format: 'plain', text: 'second' },
    });
    await flush();
    await second;

    // The new attempt committed `sending`, captured the old handle, and the
    // subscriber invalidation then won before any new request was installed.
    expect(provider.submitCalls).toHaveLength(1);
    expect(provider.submitCalls[0]!.request).toBe(oldRequest);
    expect(controller.getState().phase).toBe('idle');
    expect(controller.getState().submission.phase).toBe('editing');
    void first;
  });
});

/* ------------------------------------------------------------------ */
/* Concurrent submit/status result priority (reconciliation lock)      */
/* ------------------------------------------------------------------ */

async function startConcurrentTwoLookups(
  controller: TimelineController,
  provider: ReviewProvider,
  scheduler: HookScheduler,
): Promise<{ submitting: Promise<void>; second: Promise<void> }> {
  const submitting = controller.submit({
    audience: 'internal',
    body: { format: 'plain', text: 'race body' },
  });
  await flush();
  const first = controller.resolveSubmission();
  await flush();
  expect(provider.statusCalls).toHaveLength(1);
  provider.statusCalls[0]!.deferred.resolve({ status: 'pending' });
  await first;
  await flush();
  // The pending response arms the automatic timer while submit is in flight.
  expect(scheduler.pendingCount()).toBe(1);
  const second = controller.resolveSubmission();
  await flush();
  expect(provider.statusCalls).toHaveLength(2);
  return { submitting, second };
}

function raceController(
  provider: ReviewProvider,
  scheduler: HookScheduler,
): TimelineController {
  return createController(provider, {
    submissionScheduler: scheduler,
    submissionPollIntervalMs: 2000,
  });
}

describe('concurrent result priority keeps the reconciliation lock', () => {
  it('a late status pending does not clear an expired reconciliation state', async () => {
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = raceController(provider, scheduler);
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_race_expired')] }));
    const { submitting, second } = await startConcurrentTwoLookups(controller, provider, scheduler);

    provider.submitCalls[0]!.deferred.resolve({ status: 'expired' });
    await submitting;
    await flush();
    expect(controller.getState().submission.phase).toBe('expired');

    provider.statusCalls[1]!.deferred.resolve({ status: 'pending' });
    await second;
    await flush();

    const state = controller.getState();
    expect(state.submission.phase).toBe('expired');
    expect(state.submission.body).toBeNull();
    expect(state.submission.reconciliationRequired).toBe(true);
    expect(state.submission.autoFollowStopped).toBe(true);
  });

  it('a late status pending does not clear an invalid-receipt reconciliation state', async () => {
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = raceController(provider, scheduler);
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_race_invalid')] }));
    const { submitting, second } = await startConcurrentTwoLookups(controller, provider, scheduler);

    provider.submitCalls[0]!.deferred.resolve(committedStatus('submission_other'));
    await submitting;
    await flush();
    const locked = controller.getState().submission;
    expect(locked.phase).toBe('unknown');
    expect(locked.reconciliationRequired).toBe(true);

    provider.statusCalls[1]!.deferred.resolve({ status: 'pending' });
    await second;
    await flush();

    const state = controller.getState();
    expect(state.submission.phase).toBe('unknown');
    expect(state.submission.body).not.toBeNull();
    expect(state.submission.reconciliationRequired).toBe(true);
    expect(state.contractViolation).toBe('SUBMISSION_RECEIPT_INVALID');
  });

  it('control: a committed status after expired is still accepted as terminal', async () => {
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = raceController(provider, scheduler);
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_race_control')] }));
    const { submitting, second } = await startConcurrentTwoLookups(controller, provider, scheduler);

    provider.submitCalls[0]!.deferred.resolve({ status: 'expired' });
    await submitting;
    await flush();
    const submissionId = provider.submitCalls[0]!.request.submissionId;

    provider.statusCalls[1]!.deferred.resolve(committedStatus(submissionId));
    await second;
    await flush();

    const state = controller.getState();
    expect(state.submission.phase).toBe('committed');
    expect(state.submission.reconciliationRequired).toBe(false);
    expect(state.submission.receipt?.submissionId).toBe(submissionId);
  });

  it('a concurrent provider failure after expired keeps the expired body invariant', async () => {
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = raceController(provider, scheduler);
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_race_failure')] }));
    const { submitting, second } = await startConcurrentTwoLookups(controller, provider, scheduler);

    provider.submitCalls[0]!.deferred.resolve({ status: 'expired' });
    await submitting;
    await flush();
    expect(controller.getState().submission.phase).toBe('expired');

    provider.statusCalls[1]!.deferred.reject(providerError('UNAVAILABLE'));
    await second;
    await flush();

    const state = controller.getState();
    expect(state.submission.phase).toBe('expired');
    expect(state.submission.body).toBeNull();
    expect(state.submission.reconciliationRequired).toBe(true);
    expect(state.submission.autoFollowStopped).toBe(true);
  });

  it('a concurrent invalid receipt after expired keeps the expired body invariant', async () => {
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = raceController(provider, scheduler);
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_race_late_invalid')] }));
    const { submitting, second } = await startConcurrentTwoLookups(controller, provider, scheduler);

    provider.submitCalls[0]!.deferred.resolve({ status: 'expired' });
    await submitting;
    await flush();
    expect(controller.getState().submission.phase).toBe('expired');

    provider.statusCalls[1]!.deferred.resolve(committedStatus('submission_other'));
    await second;
    await flush();

    const state = controller.getState();
    expect(state.submission.phase).toBe('expired');
    expect(state.submission.body).toBeNull();
    expect(state.submission.reconciliationRequired).toBe(true);
    expect(state.contractViolation).toBeNull();
  });

  it('control: access failure after expired still takes the security path', async () => {
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const detached: SubmissionDetachedInfo[] = [];
    const controller = createController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 2000,
      onSubmissionDetached: (info) => detached.push(info),
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_race_access')] }));
    const { submitting, second } = await startConcurrentTwoLookups(controller, provider, scheduler);

    provider.submitCalls[0]!.deferred.resolve({ status: 'expired' });
    await submitting;
    await flush();

    provider.statusCalls[1]!.deferred.reject(providerError('ACCESS_DENIED'));
    await second;
    await flush();

    const state = controller.getState();
    expect(state.phase).toBe('error');
    expect(state.submission.phase).toBe('editing');
    expect(state.submission.body).toBeNull();
    // `expired` is not an unresolved phase under the public detach contract.
    expect(detached).toHaveLength(0);
  });
});

describe('retrySubmission captures the logical resend identity', () => {
  it('does not read a newer epoch or scope after the host clearTimeout', async () => {
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = createController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 2000,
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_retry_capture')] }));

    const submitting = controller.submit({
      audience: 'internal',
      body: { format: 'plain', text: 'retry body' },
    });
    await flush();
    provider.submitCalls[0]!.deferred.resolve({ status: 'unknown' });
    await submitting;
    expect(controller.getState().submission.phase).toBe('unknown');

    type SendHook = { sendSubmission: (input: unknown) => Promise<void> };
    const internals = controller as unknown as SendHook;
    const originalSend = internals.sendSubmission;
    let sendCalls = 0;
    internals.sendSubmission = (input: unknown) => {
      sendCalls += 1;
      return originalSend.call(controller, input);
    };

    const retry = controller.retrySubmission();
    await flush();
    expect(provider.statusCalls).toHaveLength(1);

    let hookCalls = 0;
    scheduler.clearHook = () => {
      hookCalls += 1;
      controller.invalidate({ reason: 'access' });
    };
    provider.statusCalls[0]!.deferred.resolve({ status: 'unknown' });
    await retry;
    await flush();

    // The forced host boundary is the retry's own clearAutoTimer: the status
    // response armed a timer, and the captured epoch/scope guard stops the
    // resend before sendSubmission can borrow newer values.
    expect(hookCalls).toBe(1);
    expect(sendCalls).toBe(0);
    expect(controller.getState().phase).toBe('idle');
    expect(provider.submitCalls).toHaveLength(1);
  });
});

describe('retrySubmission clearTimeout re-entry ownership', () => {
  it('a nested retry started by clearTimeout owns the single explicit resend', async () => {
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = createController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 2000,
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_retry_recursive')] }));

    const submitting = controller.submit({
      audience: 'internal',
      body: { format: 'plain', text: 'retry recursive' },
    });
    await flush();
    provider.submitCalls[0]!.deferred.resolve({ status: 'unknown' });
    await submitting;
    expect(controller.getState().submission.phase).toBe('unknown');
    expect(scheduler.pendingCount()).toBe(1);

    const outer = controller.retrySubmission();
    await flush();
    expect(provider.statusCalls).toHaveLength(1);

    let nested: Promise<void> | null = null;
    let hookCalls = 0;
    scheduler.clearHook = () => {
      hookCalls += 1;
      nested = controller.retrySubmission();
    };
    provider.statusCalls[0]!.deferred.resolve({ status: 'unknown' });
    await flush();

    // The host boundary really re-entered, and the nested lookup owns the
    // single explicit resend; the stale outer retry must stand down.
    expect(hookCalls).toBe(1);
    expect(nested).not.toBeNull();
    expect(provider.statusCalls).toHaveLength(2);
    expect(provider.submitCalls).toHaveLength(1);

    provider.statusCalls[1]!.deferred.resolve({ status: 'unknown' });
    await flush();
    expect(provider.submitCalls).toHaveLength(2);
    expect(controller.getState().submission.phase).toBe('unknown');
    void outer;
    void nested;
  });

  it('control: a plain unknown retry sends exactly one same-payload resend', async () => {
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = createController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 2000,
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_retry_plain')] }));

    const submitting = controller.submit({
      audience: 'internal',
      body: { format: 'plain', text: 'retry plain' },
    });
    await flush();
    provider.submitCalls[0]!.deferred.resolve({ status: 'unknown' });
    await submitting;

    const retry = controller.retrySubmission();
    await flush();
    expect(provider.statusCalls).toHaveLength(1);
    provider.statusCalls[0]!.deferred.resolve({ status: 'unknown' });
    await flush();

    expect(provider.submitCalls).toHaveLength(2);
    const first = provider.submitCalls[0]!.request;
    const second = provider.submitCalls[1]!.request;
    expect(second.submissionId).toBe(first.submissionId);
    expect(second.scope).toEqual(first.scope);
    expect(second.body).toEqual(first.body);
    expect(second.signal.aborted).toBe(false);
    expect(controller.getState().submission.phase).toBe('unknown');
    void retry;
  });
});

describe('reconciliation lock terminal/manual controls', () => {
  it('control: a rejected status after expired is still accepted as terminal', async () => {
    const provider = new ReviewProvider();
    const scheduler = new HookScheduler();
    const controller = raceController(provider, scheduler);
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_rejected_after_expired')] }));
    const { submitting, second } = await startConcurrentTwoLookups(controller, provider, scheduler);

    provider.submitCalls[0]!.deferred.resolve({ status: 'expired' });
    await submitting;
    await flush();
    expect(controller.getState().submission.phase).toBe('expired');

    provider.statusCalls[1]!.deferred.resolve({
      status: 'rejected',
      code: 'LATE_REJECTION',
      message: 'late terminal rejection',
    });
    await second;
    await flush();

    const state = controller.getState();
    expect(state.submission.phase).toBe('rejected');
    expect(state.submission.rejection?.code).toBe('LATE_REJECTION');
    expect(state.submission.receipt).toBeNull();
    expect(state.submission.body).toBeNull();
    expect(state.submission.reconciliationRequired).toBe(false);
  });

  it('control: a new manual lookup after the invalid-receipt lock keeps the lock', async () => {
    const provider = new ReviewProvider();
    const controller = createController(provider);
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_manual_lock')] }));

    const submitting = controller.submit({
      audience: 'internal',
      body: { format: 'plain', text: 'manual lock body' },
    });
    await flush();
    provider.submitCalls[0]!.deferred.resolve(committedStatus('submission_other'));
    await submitting;
    const locked = controller.getState().submission;
    expect(locked.phase).toBe('unknown');
    expect(locked.reconciliationRequired).toBe(true);
    expect(locked.body).not.toBeNull();

    const lookup = controller.resolveSubmission();
    await flush();
    expect(provider.statusCalls).toHaveLength(1);
    provider.statusCalls[0]!.deferred.resolve({ status: 'pending' });
    await lookup;
    await flush();

    const state = controller.getState();
    expect(state.submission.phase).toBe('unknown');
    expect(state.submission.body).not.toBeNull();
    expect(state.submission.reconciliationRequired).toBe(true);
    expect(state.submission.checking).toBe(false);
    expect(state.contractViolation).toBe('SUBMISSION_RECEIPT_INVALID');
  });
});

/**
 * Provider whose Nth status request throws synchronously. The override exists
 * before controller construction so the controller binds this method.
 */
class SyncThrowingStatusProvider extends ReviewProvider {
  throwOnStatusCall: number | null = null;

  private statusCallCount = 0;

  override getSubmissionStatus(
    request: GetSubmissionStatusRequest,
  ): Promise<SubmissionStatus> {
    this.statusCallCount += 1;
    if (this.statusCallCount === this.throwOnStatusCall) {
      throw providerError('UNAVAILABLE');
    }
    return super.getSubmissionStatus(request);
  }
}

describe('retrySubmission own-token guard on sync status throw', () => {
  it('a stale outer retry does not clear the timer armed by the nested failure', async () => {
    const provider = new SyncThrowingStatusProvider();
    provider.throwOnStatusCall = 2;
    const scheduler = new HookScheduler();
    const controller = createController(provider, {
      submissionScheduler: scheduler,
      submissionPollIntervalMs: 2000,
    });
    await startReady(controller, provider, makePage({ entries: [makeEntry('evt_retry_sync_throw')] }));

    const submitting = controller.submit({
      audience: 'internal',
      body: { format: 'plain', text: 'sync throw body' },
    });
    await flush();
    provider.submitCalls[0]!.deferred.resolve({ status: 'unknown' });
    await submitting;
    expect(scheduler.pendingCount()).toBe(1);

    const outer = controller.retrySubmission();
    await flush();
    expect(provider.statusCalls).toHaveLength(1);

    let nested: Promise<void> | null = null;
    let hookCalls = 0;
    scheduler.clearHook = () => {
      hookCalls += 1;
      nested = controller.retrySubmission();
    };
    provider.statusCalls[0]!.deferred.resolve({ status: 'unknown' });
    await flush();

    // The nested status call threw synchronously, so statusInFlight is back to
    // false; only the advanced autoTimer token proves the nested failure owns
    // the new timer. The stale outer retry must not clear it or send.
    expect(hookCalls).toBe(1);
    expect(nested).not.toBeNull();
    expect(provider.submitCalls).toHaveLength(1);
    expect(scheduler.pendingCount()).toBe(1);
    const state = controller.getState();
    expect(state.submission.phase).toBe('unknown');
    expect(state.submission.checking).toBe(false);
    void outer;
    void nested;
  });
});
