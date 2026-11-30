import { describe, expect, it } from 'vitest';
import { LIMITS, type TimelineEntry } from '@timelinekit/core';
import {
  createTimelineController,
  TimelineSubmissionUnavailableError,
  type TimelineContext,
  type TimelineController,
  type TimelineControllerState,
} from '@timelinekit/core/controller';
import {
  ManualProvider,
  flush,
  makeEntry,
  makePage,
  providerError,
  scopeA,
  scopeB,
} from './t1-helpers.js';

const defaultContext: TimelineContext = {
  scope: scopeA,
  viewerKey: 'viewer_a',
};

function createController(
  provider: ManualProvider,
  options: Partial<Parameters<typeof createTimelineController>[0]> = {},
): TimelineController {
  return createTimelineController({
    provider,
    context: defaultContext,
    createSubmissionId: () => 'submission_t1',
    ...options,
  });
}

function ids(state: TimelineControllerState): string[] {
  return state.entries.map((entry: TimelineEntry) => entry.id);
}

async function startRefresh(
  controller: TimelineController,
  provider: ManualProvider,
): Promise<void> {
  const pending = controller.refresh();
  await flush();
  expect(provider.calls).toHaveLength(1);
  await pending;
}

describe('T1 controller options and state isolation', () => {
  it('performs no I/O at construction and copies context/filter options', async () => {
    const provider = new ManualProvider();
    const context = { scope: structuredClone(scopeA), viewerKey: 'viewer_a' };
    const filter: { eventTypes?: string[] } = { eventTypes: ['b', 'a', 'a'] };
    const controller = createController(provider, { context, filter });

    expect(provider.calls).toHaveLength(0);
    expect(controller.getState().phase).toBe('idle');
    expect(controller.getState().filter.eventTypes).toEqual(['a', 'b']);

    context.scope.tenantId = 'tampered';
    filter.eventTypes!.push('tampered');
    expect(controller.getState().context.scope.tenantId).toBe(
      defaultContext.scope.tenantId,
    );
    expect(controller.getState().filter.eventTypes).toEqual(['a', 'b']);

    const originalList = provider.list;
    const refresh = startRefresh(controller, provider);
    provider.list = () => Promise.reject(new Error('replaced provider'));
    provider.calls[0]!.deferred.resolve(makePage());
    await refresh;
    expect(provider.calls).toHaveLength(1);
    expect(provider.list).not.toBe(originalList);
  });

  it('rejects invalid options and unsupported submission methods', async () => {
    const provider = new ManualProvider();
    expect(() => createController(provider, { pageSize: 0 })).toThrow(TypeError);
    expect(() => createController(provider, { pageSize: 101 })).toThrow(TypeError);
    expect(() => createController(provider, { retentionLimit: 501 })).toThrow(
      TypeError,
    );
    expect(() =>
      createController(provider, {
        maxRetainedBytes: LIMITS.retainedDtoBytesMax + 1,
      }),
    ).toThrow(TypeError);
    expect(() =>
      createController(provider, {
        maxRetainedBytes: LIMITS.pageResponseBytesMax - 1,
      }),
    ).toThrow(TypeError);
    expect(() =>
      createController(provider, {
        maxRetainedBytes: LIMITS.pageResponseBytesMax,
      }),
    ).not.toThrow();
    expect(() =>
      createController(provider, {
        filter: { eventTypes: Array.from({ length: 101 }, (_, i) => `e${i}`) },
      }),
    ).toThrow(TypeError);
    expect(() =>
      createController(provider, {
        filter: { eventTypes: ['bad\u0001type'] },
      }),
    ).toThrow(TypeError);

    const controller = createController(provider);
    // A provider without submitComment + getSubmissionStatus cannot post.
    await expect(
      controller.submit({
        audience: 'participants',
        body: { format: 'plain', text: 'hello' },
      }),
    ).rejects.toBeInstanceOf(TimelineSubmissionUnavailableError);
    // Status/retry without an unresolved submission are safe no-ops.
    await expect(controller.resolveSubmission()).resolves.toBeUndefined();
    await expect(controller.retrySubmission()).resolves.toBeUndefined();
    expect(provider.calls).toHaveLength(0);
    expect(controller.getState().submission.phase).toBe('editing');
  });

  it('exposes a frozen, isolated state snapshot', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const refresh = startRefresh(controller, provider);
    const entry = makeEntry('evt_frozen');
    provider.calls[0]!.deferred.resolve(makePage({ entries: [entry] }));
    await refresh;

    const state = controller.getState();
    expect(Object.isFrozen(state)).toBe(true);
    expect(Object.isFrozen(state.entries)).toBe(true);
    expect(() => {
      (state.entries as TimelineEntry[]).push(makeEntry('evt_other'));
    }).toThrow(TypeError);
    try {
      (state.entries[0] as unknown as { summary: string }).summary = 'tampered';
    } catch {
      // Frozen snapshots may throw; either way the next snapshot is unchanged.
    }
    expect(controller.getState().entries[0]?.summary).toBe(entry.summary);
  });
});

describe('T1 controller list, filter, refresh', () => {
  it('does not observe provider mutations of a resolved page', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const entry = makeEntry('evt_mutation');
    const page = makePage({ entries: [entry] });
    const refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(page);
    await refresh;

    (page.entries as TimelineEntry[]).push(makeEntry('evt_injected'));
    (entry as unknown as { summary: string }).summary = 'tampered';
    page.viewId = 'tampered-view';

    const state = controller.getState();
    expect(ids(state)).toEqual(['evt_mutation']);
    expect(state.entries[0]?.summary).not.toBe('tampered');
    expect(state.viewId).not.toBe('tampered-view');
  });

  it('uses the default page limit, preserves server order, and replaces atomically', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const first = makeEntry('evt_first');
    const second = makeEntry('evt_second');
    const refresh = startRefresh(controller, provider);
    expect(provider.calls[0]!.request.limit).toBe(LIMITS.pageSizeDefault);
    expect(provider.calls[0]!.request.scope).toEqual(scopeA);
    provider.calls[0]!.deferred.resolve(
      makePage({ entries: [second, first], nextCursor: 'cursor_1' }),
    );
    await refresh;
    expect(ids(controller.getState())).toEqual([second.id, first.id]);
    expect(controller.getState().nextCursor).toBe('cursor_1');

    const replacing = controller.refresh();
    await flush();
    provider.calls[1]!.deferred.resolve(
      makePage({ entries: [makeEntry('evt_new')], nextCursor: null }),
    );
    await replacing;
    expect(ids(controller.getState())).toEqual(['evt_new']);
    expect(controller.getState().nextCursor).toBeNull();
  });

  it('caps the Provider request limit at retentionLimit when it is smaller than pageSize', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider, {
      pageSize: 5,
      retentionLimit: 3,
    });
    const refresh = controller.refresh();
    await flush();
    expect(provider.calls[0]!.request.limit).toBe(3);
    provider.calls[0]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_limit_1'), makeEntry('evt_limit_2')],
        nextCursor: 'limit_c1',
      }),
    );
    await refresh;
    expect(ids(controller.getState())).toEqual(['evt_limit_1', 'evt_limit_2']);
  });

  it('retains display only for transient failures and clears it on access errors', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const entry = makeEntry('evt_retained');
    let refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(
      makePage({ entries: [entry], nextCursor: 'cursor_retained' }),
    );
    await refresh;

    refresh = controller.refresh();
    await flush();
    provider.calls[1]!.deferred.reject(providerError('UNAVAILABLE'));
    await refresh;
    let state = controller.getState();
    expect(ids(state)).toEqual([entry.id]);
    expect(state.nextCursor).toBe('cursor_retained');
    expect(state.stale).toBe(true);
    expect(state.error?.code).toBe('UNAVAILABLE');

    refresh = controller.refresh();
    await flush();
    provider.calls[2]!.deferred.reject(providerError('ACCESS_DENIED'));
    await refresh;
    state = controller.getState();
    expect(state.entries).toEqual([]);
    expect(state.nextCursor).toBeNull();
    expect(state.capabilities).toBeNull();
    expect(state.stale).toBe(false);
    expect(state.error?.code).toBe('ACCESS_DENIED');
  });

  it('normalizes unknown provider exceptions to a safe UNAVAILABLE message', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.reject(new Error('secret internal stack'));
    await refresh;
    const state = controller.getState();
    expect(state.error?.code).toBe('UNAVAILABLE');
    expect(state.error?.message).not.toContain('secret');
    expect(JSON.stringify(state.error)).not.toContain('secret');
  });

  it('deduplicates an unchanged filter and starts a new generation for a changed one', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider, {
      filter: { eventTypes: ['a', 'b', 'a'] },
    });
    const refresh = controller.refresh();
    await flush();
    provider.calls[0]!.deferred.resolve(
      makePage({ entries: [makeEntry('evt_all')] }),
    );
    await refresh;
    expect(controller.getState().filter.eventTypes).toEqual(['a', 'b']);
    const listGeneration = controller.getState().generations.list;

    await controller.setFilter({ eventTypes: ['a', 'b'] });
    expect(provider.calls).toHaveLength(1);

    const filtered = controller.setFilter({ eventTypes: ['record.fieldsChanged'] });
    await flush();
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[1]!.request.filter.eventTypes).toEqual([
      'record.fieldsChanged',
    ]);
    expect(controller.getState().generations.list).toBeGreaterThan(listGeneration);
    provider.calls[1]!.deferred.resolve(
      makePage({ entries: [makeEntry('evt_filtered')], viewId: 'view_filtered' }),
    );
    await filtered;

    await controller.setFilter({ eventTypes: ['record.fieldsChanged'] });
    expect(provider.calls).toHaveLength(2);
  });

  it('recovers from an accessVersion change with one new first page', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    let refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_access_1')],
        accessVersion: 'access_v1',
      }),
    );
    await refresh;
    const accessGeneration = controller.getState().generations.access;

    refresh = controller.refresh();
    await flush();
    provider.calls[1]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_access_2')],
        accessVersion: 'access_v2',
      }),
    );
    await flush();
    expect(provider.calls).toHaveLength(3);
    provider.calls[2]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_access_3')],
        accessVersion: 'access_v3',
      }),
    );
    await refresh;

    const state = controller.getState();
    expect(ids(state)).toEqual(['evt_access_3']);
    expect(state.accessVersion).toBe('access_v3');
    expect(state.generations.access).toBeGreaterThan(accessGeneration);
  });

  it('recovers from VIEW_CHANGED without looping', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    let refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(makePage({ entries: [makeEntry('evt_before')] }));
    await refresh;

    refresh = controller.refresh();
    await flush();
    provider.calls[1]!.deferred.reject(providerError('VIEW_CHANGED'));
    await flush();
    expect(provider.calls).toHaveLength(3);
    provider.calls[2]!.deferred.resolve(
      makePage({ entries: [makeEntry('evt_after')], accessVersion: 'access_new' }),
    );
    await refresh;
    expect(ids(controller.getState())).toEqual(['evt_after']);
  });

  it('discards a previous context and starts the new scope request', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    let refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(makePage({ entries: [makeEntry('evt_a')] }));
    await refresh;
    const before = controller.getState();

    const changed = controller.setContext({ scope: scopeB, viewerKey: 'viewer_b' });
    await flush();
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[1]!.request.scope).toEqual(scopeB);
    provider.calls[1]!.deferred.resolve(
      makePage({
        scope: scopeB,
        entries: [makeEntry('evt_b', { scope: scopeB })],
        viewId: 'view_b',
      }),
    );
    await changed;
    const state = controller.getState();
    expect(ids(state)).toEqual(['evt_b']);
    expect(state.generations.session).toBeGreaterThan(before.generations.session);
    expect(state.generations.access).toBeGreaterThan(before.generations.access);

    const noChange = controller.setContext({ scope: scopeB, viewerKey: 'viewer_b' });
    await noChange;
    expect(provider.calls).toHaveLength(2);
  });
});

describe('T1 controller loadMore, retention, and series guards', () => {
  it('auto-follows empty pages at most three times and keeps an explicit cursor', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const entry = makeEntry('evt_head');
    let refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(
      makePage({ entries: [entry], nextCursor: 'cursor_0' }),
    );
    await refresh;

    const load = controller.loadMore();
    await flush();
    for (let index = 1; index <= 3; index += 1) {
      provider.calls[index]!.deferred.resolve(
        makePage({ entries: [], nextCursor: `cursor_${index}` }),
      );
      await flush();
    }
    provider.calls[4]!.deferred.resolve(
      makePage({ entries: [], nextCursor: 'cursor_stop' }),
    );
    await load;
    const state = controller.getState();
    expect(provider.calls).toHaveLength(5);
    expect(ids(state)).toEqual([entry.id]);
    expect(state.nextCursor).toBe('cursor_stop');
    expect(state.pagination.autoFollowStopped).toBe(true);
    expect(state.pagination.loadingMore).toBe(false);
  });

  it('stops on a cursor cycle and keeps the valid prefix', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const first = makeEntry('evt_c1');
    const second = makeEntry('evt_c2');
    let refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(
      makePage({ entries: [first], nextCursor: 'cursor_a' }),
    );
    await refresh;

    let load = controller.loadMore();
    await flush();
    provider.calls[1]!.deferred.resolve(
      makePage({ entries: [second], nextCursor: 'cursor_b' }),
    );
    await load;
    expect(ids(controller.getState())).toEqual([first.id, second.id]);

    load = controller.loadMore();
    await flush();
    provider.calls[2]!.deferred.resolve(
      makePage({ entries: [], nextCursor: 'cursor_a' }),
    );
    await load;
    const state = controller.getState();
    expect(state.contractViolation).toBe('CURSOR_REPEATED');
    expect(state.nextCursor).toBeNull();
    expect(ids(state)).toEqual([first.id, second.id]);
  });

  it('replaces the display range at the retention limit and keeps the same series', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider, {
      pageSize: 2,
      retentionLimit: 3,
    });
    const entries = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6'].map((id) =>
      makeEntry(id),
    );
    let refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(
      makePage({ entries: [entries[0]!, entries[1]!], nextCursor: 'c1' }),
    );
    await refresh;

    let load = controller.loadMore();
    await flush();
    provider.calls[1]!.deferred.resolve(
      makePage({ entries: [entries[2]!, entries[3]!], nextCursor: 'c2' }),
    );
    await load;
    let state = controller.getState();
    expect(ids(state)).toEqual(['e3', 'e4']);
    expect(state.pagination.displayWindow).toBe('older');
    expect(state.nextCursor).toBe('c2');

    load = controller.loadMore();
    await flush();
    provider.calls[2]!.deferred.resolve(
      makePage({ entries: [entries[4]!], nextCursor: 'c3' }),
    );
    await load;
    state = controller.getState();
    expect(ids(state)).toEqual(['e3', 'e4', 'e5']);
    expect(state.pagination.retentionReached).toBe(true);
    expect(state.pagination.displayWindow).toBe('older');

    load = controller.loadMore();
    await flush();
    provider.calls[3]!.deferred.resolve(
      makePage({ entries: [entries[5]!], nextCursor: null }),
    );
    await load;
    state = controller.getState();
    expect(ids(state)).toEqual(['e6']);
    expect(state.pagination.displayWindow).toBe('older');

    refresh = controller.refresh();
    await flush();
    provider.calls[4]!.deferred.resolve(
      makePage({ entries: [entries[0]!, entries[1]!], nextCursor: 'c1' }),
    );
    await refresh;
    state = controller.getState();
    expect(ids(state)).toEqual(['e1', 'e2']);
    expect(state.pagination.displayWindow).toBe('latest');
  });

  it('replaces the window when the retained byte budget is reached', async () => {
    const provider = new ManualProvider();
    const text = 'b'.repeat(62_000);
    const firstPageEntries = Array.from({ length: 16 }, (_, index) =>
      makeEntry(`evt_big_${index}`, {
        content: {
          kind: 'comment',
          body: { format: 'plain', text },
        },
      }),
    );
    const nextEntry = makeEntry('evt_big_next', {
      content: {
        kind: 'comment',
        body: { format: 'plain', text },
      },
    });
    const controller = createController(provider, {
      pageSize: 16,
      maxRetainedBytes: LIMITS.pageResponseBytesMax,
    });
    const refresh = controller.refresh();
    await flush();
    provider.calls[0]!.deferred.resolve(
      makePage({
        entries: firstPageEntries,
        nextCursor: 'byte_c1',
      }),
    );
    await refresh;
    expect(controller.getState().entries).toHaveLength(16);
    expect(controller.getState().retainedBytes).toBeLessThanOrEqual(
      LIMITS.pageResponseBytesMax,
    );

    const load = controller.loadMore();
    await flush();
    provider.calls[1]!.deferred.resolve(
      makePage({ entries: [nextEntry], nextCursor: null }),
    );
    await load;
    const state = controller.getState();
    expect(ids(state)).toEqual([nextEntry.id]);
    expect(state.pagination.displayWindow).toBe('older');
    expect(state.retainedBytes).toBeLessThanOrEqual(
      LIMITS.pageResponseBytesMax,
    );
  });

  it('deduplicates unchanged rows across pages and recovers from a version change', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider, { pageSize: 10 });
    const first = makeEntry('evt_shared');
    let refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(
      makePage({ entries: [first], nextCursor: 'cursor_shared' }),
    );
    await refresh;

    let load = controller.loadMore();
    await flush();
    provider.calls[1]!.deferred.resolve(
      makePage({
        entries: [structuredClone(first), makeEntry('evt_new')],
        nextCursor: null,
      }),
    );
    await load;
    expect(ids(controller.getState())).toEqual(['evt_shared', 'evt_new']);

    load = controller.loadMore();
    expect(controller.getState().nextCursor).toBeNull();
    await load;
  });

  it('recovers access first when loadMore changes both accessVersion and viewId', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    let refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_access_view_1')],
        nextCursor: 'both_c1',
        viewId: 'view_v1',
        accessVersion: 'access_a1',
      }),
    );
    await refresh;
    const before = controller.getState();

    const load = controller.loadMore();
    await flush();
    provider.calls[1]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_access_view_2')],
        nextCursor: null,
        viewId: 'view_v2',
        accessVersion: 'access_a2',
      }),
    );
    await flush();
    expect(provider.calls).toHaveLength(3);
    provider.calls[2]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_access_view_3')],
        nextCursor: null,
        viewId: 'view_v2',
        accessVersion: 'access_a2',
      }),
    );
    await load;

    const state = controller.getState();
    expect(ids(state)).toEqual(['evt_access_view_3']);
    expect(state.viewId).toBe('view_v2');
    expect(state.accessVersion).toBe('access_a2');
    expect(state.generations.access).toBeGreaterThan(
      before.generations.access,
    );
    expect(state.contractViolation).toBeNull();
    expect(state.phase).toBe('ready');
  });

  it('does not treat an uncommitted cursor as repeated after a transient auto-follow failure', async () => {
    for (const code of ['UNAVAILABLE', 'RATE_LIMITED'] as const) {
      const provider = new ManualProvider();
      const controller = createController(provider);
      let refresh = startRefresh(controller, provider);
      provider.calls[0]!.deferred.resolve(
        makePage({
          entries: [makeEntry(`evt_retry_head_${code}`)],
          nextCursor: 'c1',
        }),
      );
      await refresh;

      let load = controller.loadMore();
      await flush();
      provider.calls[1]!.deferred.resolve(
        makePage({ entries: [], nextCursor: 'c2' }),
      );
      await flush();
      provider.calls[2]!.deferred.reject(providerError(code));
      await load;
      let state = controller.getState();
      expect(state.nextCursor).toBe('c1');
      expect(state.contractViolation).toBeNull();

      load = controller.loadMore();
      await flush();
      provider.calls[3]!.deferred.resolve(
        makePage({ entries: [], nextCursor: 'c2' }),
      );
      await flush();
      provider.calls[4]!.deferred.resolve(
        makePage({
          entries: [makeEntry(`evt_retry_tail_${code}`)],
          nextCursor: 'c3',
        }),
      );
      await load;
      state = controller.getState();
      expect(state.contractViolation).toBeNull();
      expect(state.nextCursor).toBe('c3');
      expect(ids(state)).toEqual([
        `evt_retry_head_${code}`,
        `evt_retry_tail_${code}`,
      ]);
    }
  });

  it('starts a new series when a later page carries a new projection version', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const shared = makeEntry('evt_shared');
    let refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(
      makePage({ entries: [shared], nextCursor: 'cursor_old' }),
    );
    await refresh;

    const load = controller.loadMore();
    await flush();
    provider.calls[1]!.deferred.resolve(
      makePage({
        entries: [{ ...structuredClone(shared), projectionVersion: 2 }],
        nextCursor: null,
        viewId: 'view_old',
      }),
    );
    await flush();
    expect(provider.calls).toHaveLength(3);
    provider.calls[2]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_fresh')],
        nextCursor: null,
        viewId: 'view_new',
      }),
    );
    await load;
    const state = controller.getState();
    expect(ids(state)).toEqual(['evt_fresh']);
    expect(state.viewId).toBe('view_new');
    expect(state.contractViolation).toBeNull();
  });

  it('keeps the cursor on a transient loadMore failure and drops it on CURSOR_EXPIRED', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const entry = makeEntry('evt_more');
    let refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(
      makePage({ entries: [entry], nextCursor: 'cursor_more' }),
    );
    await refresh;

    let load = controller.loadMore();
    await flush();
    provider.calls[1]!.deferred.reject(providerError('UNAVAILABLE'));
    await load;
    let state = controller.getState();
    expect(ids(state)).toEqual([entry.id]);
    expect(state.nextCursor).toBe('cursor_more');
    expect(state.stale).toBe(true);

    load = controller.loadMore();
    await flush();
    provider.calls[2]!.deferred.reject(providerError('CURSOR_EXPIRED'));
    await load;
    state = controller.getState();
    expect(ids(state)).toEqual([entry.id]);
    expect(state.nextCursor).toBeNull();
    expect(state.pagination.autoFollowStopped).toBe(true);
  });

  it('treats an invalid page as a contract error without displaying it', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_wrong_scope', { scope: scopeB })],
      }),
    );
    await refresh;
    const state = controller.getState();
    expect(state.phase).toBe('error');
    expect(state.error?.code).toBe('CONTRACT_INVALID');
    expect(state.entries).toEqual([]);
    expect(state.contractViolation).toBe('PAGE_SERIES_BROKEN');
  });
});

describe('T1 controller subscriber reentrancy', () => {
  it('does not revive loadMore after access invalidation from its loading notification', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const first = makeEntry('evt_reentry_head');
    const refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(
      makePage({ entries: [first], nextCursor: 'cursor-one' }),
    );
    await refresh;

    let once = false;
    controller.subscribe((state) => {
      if (state.pagination.loadingMore && !once) {
        once = true;
        controller.invalidate({ reason: 'access' });
      }
    });

    const load = controller.loadMore();
    await flush();
    expect(provider.calls).toHaveLength(1);
    await load;

    const state = controller.getState();
    expect(state.phase).toBe('idle');
    expect(state.entries).toEqual([]);
    expect(state.nextCursor).toBeNull();
    expect(provider.calls).toHaveLength(1);
  });

  it('stops refresh before its request when a subscriber invalidates during loading', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    let once = false;
    controller.subscribe((state) => {
      if (state.phase === 'loading' && !once) {
        once = true;
        controller.invalidate({ reason: 'access' });
      }
    });

    const refresh = controller.refresh();
    await flush();
    expect(provider.calls).toHaveLength(0);
    await refresh;
    expect(controller.getState().phase).toBe('idle');
    expect(controller.getState().entries).toEqual([]);
  });

  it('keeps a final invalidation when a subscriber re-enters on the ready notification', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    let once = false;
    controller.subscribe((state) => {
      if (state.phase === 'ready' && state.entries.length === 2 && !once) {
        once = true;
        controller.invalidate({ reason: 'access' });
      }
    });

    const refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_ready_1'), makeEntry('evt_ready_2')],
        nextCursor: null,
      }),
    );
    await refresh;
    const state = controller.getState();
    expect(state.phase).toBe('idle');
    expect(state.entries).toEqual([]);
    expect(provider.calls).toHaveLength(1);
  });

  it('stops an access recovery when a subscriber invalidates during its loading notification', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    let refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(makePage({ entries: [makeEntry('evt_recover')] }));
    await refresh;

    let once = false;
    controller.subscribe((state) => {
      if (
        state.phase === 'loading' &&
        state.entries.length === 0 &&
        !once
      ) {
        once = true;
        controller.invalidate({ reason: 'access' });
      }
    });

    refresh = controller.refresh();
    await flush();
    provider.calls[1]!.deferred.reject(providerError('VIEW_CHANGED'));
    await refresh;
    await flush();
    expect(provider.calls).toHaveLength(2);
    expect(controller.getState().phase).toBe('idle');
    expect(controller.getState().entries).toEqual([]);
  });

  it('stops a series recovery when a subscriber invalidates during its loading notification', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const shared = makeEntry('evt_series_reentry');
    let refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(
      makePage({ entries: [shared], nextCursor: 'series-old' }),
    );
    await refresh;

    let once = false;
    controller.subscribe((state) => {
      if (
        state.phase === 'loading' &&
        state.contractViolation === 'PAGE_SERIES_BROKEN' &&
        !once
      ) {
        once = true;
        controller.invalidate({ reason: 'access' });
      }
    });

    const load = controller.loadMore();
    await flush();
    provider.calls[1]!.deferred.resolve(
      makePage({
        entries: [{ ...structuredClone(shared), projectionVersion: 2 }],
        nextCursor: null,
        viewId: 'series-old',
      }),
    );
    await load;
    await flush();
    expect(provider.calls).toHaveLength(2);
    expect(controller.getState().phase).toBe('idle');
    expect(controller.getState().entries).toEqual([]);
  });

  it('stops setFilter before its request when a subscriber invalidates during loading', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    let once = false;
    controller.subscribe((state) => {
      if (state.phase === 'loading' && !once) {
        once = true;
        controller.invalidate({ reason: 'access' });
      }
    });

    const filtered = controller.setFilter({ eventTypes: ['comment.created'] });
    await flush();
    expect(provider.calls).toHaveLength(0);
    await filtered;
    expect(controller.getState().phase).toBe('idle');
    expect(controller.getState().entries).toEqual([]);
  });

  it('lets a subscriber refresh supersede an outer loadMore and destroy cancels it', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const first = makeEntry('evt_reentry_first');
    const refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(
      makePage({ entries: [first], nextCursor: 'outer-cursor' }),
    );
    await refresh;

    let reentrant: Promise<void> | undefined;
    let once = false;
    controller.subscribe((state) => {
      if (state.pagination.loadingMore && !once) {
        once = true;
        reentrant = controller.refresh();
      }
    });

    const load = controller.loadMore();
    await flush();
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[1]!.request.cursor).toBeUndefined();
    provider.calls[1]!.deferred.resolve(
      makePage({
        entries: [makeEntry('evt_reentrant_refresh')],
        nextCursor: 'after-refresh',
      }),
    );
    await reentrant;
    await load;
    expect(ids(controller.getState())).toEqual(['evt_reentrant_refresh']);

    let destroyOnce = false;
    controller.subscribe((state) => {
      if (state.pagination.loadingMore && !destroyOnce) {
        destroyOnce = true;
        controller.destroy();
      }
    });
    const destroyedLoad = controller.loadMore();
    await flush();
    await destroyedLoad;
    expect(controller.getState().phase).toBe('destroyed');
    expect(provider.calls).toHaveLength(2);
  });
});

describe('T1 controller malformed input recovery', () => {
  it('turns a revoked Proxy page into a safe contract error instead of hanging', async () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const provider = new ManualProvider();
    const controller = createController(provider);
    const refresh = controller.refresh();
    await flush();
    provider.calls[0]!.deferred.resolve(makePage({ entries: proxy as unknown as TimelineEntry[] }));
    await refresh;
    const state = controller.getState();
    expect(state.phase).toBe('error');
    expect(state.error?.code).toBe('CONTRACT_INVALID');
    expect(state.entries).toEqual([]);
    expect(state.pagination.loadingMore).toBe(false);
  });

  it('recovers from a revoked Proxy in loadMore without leaving loadingMore stuck', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const head = makeEntry('evt_proxy_head');
    const refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(
      makePage({ entries: [head], nextCursor: 'proxy_c1' }),
    );
    await refresh;

    const load = controller.loadMore();
    await flush();
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    provider.calls[1]!.deferred.resolve(makePage({ entries: proxy as unknown as TimelineEntry[] }));
    await flush();
    expect(provider.calls).toHaveLength(3);
    provider.calls[2]!.deferred.resolve(
      makePage({ entries: [makeEntry('evt_proxy_recovered')] }),
    );
    await load;
    const state = controller.getState();
    expect(state.pagination.loadingMore).toBe(false);
    expect(ids(state)).toEqual(['evt_proxy_recovered']);
    expect(state.phase).toBe('ready');
  });
});

describe('T1 controller access invalidation and destroy', () => {
  it('clears content and callbacks on access invalidation and ignores late pages', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);

    let refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(
      makePage({ entries: [makeEntry('evt_access')], nextCursor: 'cursor_access' }),
    );
    await refresh;
    const before = controller.getState();
    const late = controller.refresh();
    await flush();
    controller.invalidate({ reason: 'access' });
    expect(controller.getState().entries).toEqual([]);
    expect(controller.getState().capabilities).toBeNull();
    expect(controller.getState().generations.access).toBeGreaterThan(
      before.generations.access,
    );
    provider.calls[1]!.deferred.resolve(
      makePage({ entries: [makeEntry('evt_late')], nextCursor: 'cursor_late' }),
    );
    await late;
    expect(controller.getState().entries).toEqual([]);
    expect(controller.getState().error).toBeNull();
  });

  it('marks data as refreshable without discarding content', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(makePage({ entries: [makeEntry('evt_d')] }));
    await refresh;
    controller.invalidate({ reason: 'data' });
    expect(ids(controller.getState())).toEqual(['evt_d']);
    expect(controller.getState().stale).toBe(true);
  });

  it('destroys idempotently, stops notifications, and ignores late results', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const states: TimelineControllerState[] = [];
    controller.subscribe((state) => states.push(state));
    const refresh = controller.refresh();
    await flush();
    controller.destroy();
    controller.destroy();
    await flush();
    expect(controller.getState().phase).toBe('destroyed');
    expect(controller.getState().entries).toEqual([]);
    const count = states.length;
    provider.calls[0]!.deferred.resolve(makePage({ entries: [makeEntry('evt_late')] }));
    await refresh;
    await flush();
    expect(states.length).toBe(count);
    expect(controller.getState().entries).toEqual([]);

    await controller.refresh();
    await controller.loadMore();
    await controller.setFilter({ eventTypes: ['comment.created'] });
    expect(states.length).toBe(count);
  });

  it('unsubscribes listeners and isolates listener exceptions', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const seen: string[] = [];
    controller.subscribe(() => {
      throw new Error('bad listener');
    });
    const unsubscribe = controller.subscribe((state) => {
      seen.push(state.phase);
    });
    const refresh = startRefresh(controller, provider);
    provider.calls[0]!.deferred.resolve(makePage());
    await refresh;
    expect(seen).toContain('ready');
    unsubscribe();
    const before = seen.length;
    const second = controller.refresh();
    await flush();
    provider.calls[1]!.deferred.resolve(makePage());
    await second;
    expect(seen.length).toBe(before);
  });
});
