/**
 * Independent T1 adversarial contract tests (viewer-only).
 *
 * These tests are written against the frozen G0 contracts, the design v0.1
 * (sections 5, 7, 9, 12, 14), and the G0 synthetic fixtures. They intentionally
 * do not depend on any T1-internal helper or on submission behavior.
 *
 * The tests are expected to be un-runnable until flash-t1 exports
 * `validateTimelineEntry`, `validateTimelinePage`, and
 * `createTimelineController`. Expectations encode the contract, not the
 * implementation: no expectation was relaxed by reading `src`.
 *
 * Relevant contract anchors:
 * - docs/contracts.md sections 2-5, 7.
 * - design v0.1 sections 5.1, 7.2-7.5, 9.1, 12.1, 14.1-14.2.
 * - acceptance D04, D07, D10, U04, U06, A04, C10.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  LIMITS,
  validateTimelineEntry,
  validateTimelinePage,
  type JsonValue,
  type Scope,
  type TimelineEntry,
  type TimelinePage,
  type ValidationIssue,
  type ValidationIssueCode,
  type ValidationResult,
} from '../packages/core/src/index.js';
import {
  createTimelineController,
  type ProviderErrorCode,
  type TimelineContext,
  type TimelineControllerState,
  type TimelineListRequest,
  type TimelineProvider,
  type TimelineProviderError,
} from '../packages/core/src/controller/index.js';

const fixtureRoot = new URL('../packages/core/fixtures/', import.meta.url);

const readFixture = (relativePath: string): unknown =>
  JSON.parse(readFileSync(new URL(relativePath, fixtureRoot), 'utf8')) as unknown;

const clone = <T>(value: unknown): T => structuredClone(value) as T;

const entryFixtures = {
  activity: readFixture('entries/activity-approval.json'),
  change: readFixture('entries/change-status.json'),
  comment: readFixture('entries/comment-participants.json'),
  structured: readFixture('entries/comment-structured.json'),
} as const;

const pageFixtures = {
  first: readFixture('pages/first-page.json'),
} as const;

const entryOf = (name: keyof typeof entryFixtures): TimelineEntry =>
  clone<TimelineEntry>(entryFixtures[name]);

const basePage = clone<TimelinePage>(pageFixtures.first);
const scopeA = clone<Scope>(basePage.scope);
const scopeB: Scope = {
  tenantId: 'tenant_example_b',
  subject: { type: 'incident', id: 'INC-EXAMPLE-002' },
};

const makePage = (overrides: Partial<TimelinePage> = {}): TimelinePage =>
  ({
    ...structuredClone(basePage),
    entries: [],
    nextCursor: null,
    ...overrides,
  }) as TimelinePage;

/** A page whose page scope and every entry scope are rebound to `scope`. */
const rebasePage = (
  page: TimelinePage,
  scope: Scope,
  overrides: Partial<TimelinePage> = {},
): TimelinePage => {
  const cloned = structuredClone(page);
  return {
    ...cloned,
    scope,
    entries: cloned.entries.map((entry) => ({ ...entry, scope }) as TimelineEntry),
    ...overrides,
  } as TimelinePage;
};

const manyEntries = (count: number, template: TimelineEntry): TimelineEntry[] =>
  Array.from(
    { length: count },
    (_, index) =>
      ({
        ...structuredClone(template),
        id: `evt_many_${index}`,
      }) as TimelineEntry,
  );

const structuredEntry = (data: unknown): TimelineEntry => {
  const entry = clone<TimelineEntry>(entryFixtures.structured) as unknown as {
    content: { body: { data: unknown } };
  };
  entry.content.body.data = data;
  return entry as unknown as TimelineEntry;
};

const nestedJson = (objectDepth: number): JsonValue => {
  let value: JsonValue = { leaf: true };
  for (let index = 0; index < objectDepth; index += 1) {
    value = { child: value };
  }
  return value;
};

const deepFreeze = <T>(value: T): T => {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
    Object.freeze(value);
  }
  return value;
};

const expectValid = <T>(result: ValidationResult<T>): T => {
  if (!result.ok) {
    throw new Error(
      `expected a valid value, got issues: ${JSON.stringify(result.issues)}`,
    );
  }
  return result.value;
};

const expectInvalid = (
  result: ValidationResult<unknown>,
  expectedCodes: readonly ValidationIssueCode[] = [],
): readonly ValidationIssue[] => {
  if (result.ok) {
    throw new Error('expected validation to fail');
  }
  expect(result.issues.length).toBeGreaterThan(0);
  for (const code of expectedCodes) {
    expect(result.issues.map((issue) => issue.code)).toContain(code);
  }
  return result.issues;
};

const expectIssueAt = (
  issues: readonly ValidationIssue[],
  path: string,
): void => {
  expect(issues.some((issue) => issue.path === path)).toBe(true);
};

describe('T1 validator adversarial contracts', () => {
  it('accepts the G0 positive entry/page fixtures without mutating frozen input', () => {
    const rawEntry = entryFixtures.comment;
    const frozenEntry = deepFreeze(clone<TimelineEntry>(rawEntry));
    const entryBefore = JSON.stringify(frozenEntry);
    const entryResult = validateTimelineEntry(frozenEntry);
    const validatedEntry = expectValid<TimelineEntry>(entryResult);
    expect(validatedEntry.id).toBe('evt_example_comment_01');
    expect(JSON.stringify(frozenEntry)).toBe(entryBefore);

    const frozenPage = deepFreeze(clone<TimelinePage>(pageFixtures.first));
    const pageBefore = JSON.stringify(frozenPage);
    const pageResult = validateTimelinePage(frozenPage);
    const validatedPage = expectValid<TimelinePage>(pageResult);
    expect(validatedPage.entries.map((entry) => entry.id)).toEqual([
      'evt_example_comment_01',
      'evt_example_01',
    ]);
    expect(JSON.stringify(frozenPage)).toBe(pageBefore);
  });

  it('rejects an unsupported schemaVersion instead of partially interpreting it (D07)', () => {
    const unknownVersion = entryOf('comment') as unknown as Record<
      string,
      unknown
    >;
    unknownVersion['schemaVersion'] = 2;

    expectInvalid(validateTimelineEntry(unknownVersion), [
      'SCHEMA_VERSION_UNSUPPORTED',
    ]);
  });

  it('rejects an empty cursor and a non-ASCII cursor over 8 KiB of UTF-8 (D04, U06)', () => {
    const emptyCursor = makePage();
    emptyCursor.nextCursor = '';
    expectIssueAt(expectInvalid(validateTimelinePage(emptyCursor)), '/nextCursor');

    const byteBomb = 'あ'.repeat(8192);
    expect(Buffer.byteLength(byteBomb, 'utf8')).toBeGreaterThan(
      LIMITS.cursorBytesMax,
    );
    const overByteCursor = makePage();
    overByteCursor.nextCursor = byteBomb;
    expectIssueAt(
      expectInvalid(validateTimelinePage(overByteCursor)),
      '/nextCursor',
    );
  });

  it('merges exact same-ID/same-version duplicates rather than rejecting them', () => {
    const entry = entryOf('comment');
    const page = makePage({
      entries: [entry, structuredClone(entry)],
      nextCursor: null,
    });

    const validated = expectValid<TimelinePage>(validateTimelinePage(page));
    expect(validated.entries).toHaveLength(1);
    expect(validated.entries[0]?.id).toBe(entry.id);
  });

  it('rejects same-ID/same-version rows with different content (D07)', () => {
    const first = entryOf('comment');
    const conflicting = {
      ...structuredClone(first),
      summary: 'same projection version, different content',
    } as TimelineEntry;
    const page = makePage({
      entries: [first, conflicting],
      nextCursor: null,
    });

    expectInvalid(validateTimelinePage(page), ['PROJECTION_CONFLICT']);
  });

  it('rejects JSON nested beyond the documented depth without recursing without bound (U06)', () => {
    const entry = structuredEntry(nestedJson(LIMITS.jsonDepthMax + 4));
    expectInvalid(validateTimelineEntry(entry), ['LIMIT']);
  });

  it('rejects a cycle in structured data with CYCLE instead of overflowing', () => {
    const cycle: Record<string, unknown> = { label: 'cycle' };
    cycle['self'] = cycle;

    expectInvalid(validateTimelineEntry(structuredEntry(cycle)), ['CYCLE']);
  });

  it('rejects non-finite numbers in JSON values', () => {
    const entry = structuredEntry({
      values: [Number.NaN, Number.POSITIVE_INFINITY],
    });

    expectInvalid(validateTimelineEntry(entry), ['NON_FINITE_NUMBER']);
  });

  it('rejects unsafe object keys inside structured data', () => {
    const unsafe = JSON.parse(
      '{"__proto__":{"polluted":true},"safe":1}',
    ) as unknown;

    expectInvalid(validateTimelineEntry(structuredEntry(unsafe)), ['UNSAFE_KEY']);
  });

  it('rejects a sparse entry array rather than treating holes as JSON values', () => {
    const page = makePage();
    const sparseEntries: TimelineEntry[] = new Array(2);
    sparseEntries[0] = entryOf('comment');
    (page as unknown as { entries: TimelineEntry[] }).entries = sparseEntries;

    const result = validateTimelinePage(page);
    if (result.ok) {
      throw new Error('expected a sparse entries array to fail validation');
    }
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it('rejects a page above the 100-entry contract maximum (U06)', () => {
    const page = makePage({
      entries: manyEntries(LIMITS.pageSizeMax + 1, entryOf('comment')),
      nextCursor: null,
    });

    expectInvalid(validateTimelinePage(page), ['LIMIT']);
  });
});

// ---------------------------------------------------------------------------
// Controller harness
// ---------------------------------------------------------------------------

type Deferred<T> = {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
};

const deferred = <T>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  // Prevent an ignored late rejection from becoming a process-level unhandled
  // rejection; the controller still receives the original rejected promise.
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
};

type PendingCall = {
  readonly request: TimelineListRequest;
  readonly deferred: Deferred<TimelinePage>;
};

class ManualProvider implements TimelineProvider {
  readonly calls: PendingCall[] = [];

  list(request: TimelineListRequest): Promise<TimelinePage> {
    const pending = deferred<TimelinePage>();
    this.calls.push({ request, deferred: pending });
    return pending.promise;
  }
}

const flush = async (): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

const createController = (
  provider: TimelineProvider,
  context: TimelineContext = { scope: scopeA, viewerKey: 'viewer_a' },
) =>
  createTimelineController({
    provider,
    context,
    createSubmissionId: () => 'submission_test_1',
  });

const resolveCall = (
  provider: ManualProvider,
  index: number,
  page: TimelinePage,
): void => {
  provider.calls[index]!.deferred.resolve(page);
};

const rejectCall = (
  provider: ManualProvider,
  index: number,
  error: TimelineProviderError,
): void => {
  provider.calls[index]!.deferred.reject(error);
};

const providerError = (
  code: ProviderErrorCode,
  message = 'synthetic provider failure',
): TimelineProviderError => ({
  name: 'TimelineProviderError',
  code,
  message,
});

const ids = (state: TimelineControllerState): string[] =>
  state.entries.map((entry) => entry.id);

describe('T1 controller adversarial contracts (viewer-only)', () => {
  it('performs no I/O at construction and starts in idle (design 9.1)', () => {
    const provider = new ManualProvider();
    const controller = createController(provider);

    expect(provider.calls).toHaveLength(0);
    const state = controller.getState();
    expect(state.phase).toBe('idle');
    expect(state.entries).toEqual([]);
    expect(state.nextCursor).toBeNull();
  });

  it('uses the default first-page limit and preserves the server order (D01, design 7.2)', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const change = entryOf('change');
    const comment = entryOf('comment');
    // The change entry is older by recordedAt but deliberately returned first.
    const page = makePage({
      entries: [change, comment],
      nextCursor: 'cursor_page_1',
    });

    const refresh = controller.refresh();
    await flush();
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]!.request.limit).toBe(LIMITS.pageSizeDefault);
    expect(provider.calls[0]!.request.scope).toEqual(scopeA);

    resolveCall(provider, 0, page);
    await refresh;

    const state = controller.getState();
    expect(state.phase).toBe('ready');
    expect(ids(state)).toEqual([change.id, comment.id]);
    expect(state.viewId).toBe(page.viewId);
    expect(state.accessVersion).toBe(page.accessVersion);
    expect(state.nextCursor).toBe('cursor_page_1');
    expect(state.capabilities).toEqual(page.capabilities);
  });

  it('allows only one in-flight loadMore and appends without duplicates (design 7.3)', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const first = entryOf('comment');
    const second = entryOf('change');
    const firstPage = makePage({
      entries: [first],
      nextCursor: 'cursor_load_more',
    });
    const secondPage = makePage({ entries: [second], nextCursor: null });

    const refresh = controller.refresh();
    await flush();
    resolveCall(provider, 0, firstPage);
    await refresh;

    const firstLoad = controller.loadMore();
    await flush();
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[1]!.request.cursor).toBe('cursor_load_more');

    const secondLoad = controller.loadMore().catch(() => undefined);
    await flush();
    // The second request must coalesce or be refused; it must never issue a
    // second concurrent provider request.
    expect(provider.calls).toHaveLength(2);

    resolveCall(provider, 1, secondPage);
    await firstLoad;
    await secondLoad;

    const state = controller.getState();
    expect(ids(state)).toEqual([first.id, second.id]);
    expect(state.nextCursor).toBeNull();
    expect(state.pagination.loadingMore).toBe(false);
  });

  it('stops on a repeated cursor and reports CURSOR_REPEATED (D04)', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const first = entryOf('comment');
    const firstPage = makePage({
      entries: [first],
      nextCursor: 'cursor_repeat',
    });

    const refresh = controller.refresh();
    await flush();
    resolveCall(provider, 0, firstPage);
    await refresh;

    const load = controller.loadMore().catch(() => undefined);
    await flush();
    expect(provider.calls).toHaveLength(2);
    resolveCall(
      provider,
      1,
      makePage({ entries: [], nextCursor: 'cursor_repeat' }),
    );
    await load;

    const state = controller.getState();
    expect(state.contractViolation).toBe('CURSOR_REPEATED');
    expect(state.pagination.loadingMore).toBe(false);
    expect(ids(state)).toEqual([first.id]);
  });

  it('bounds automatic empty-page follow-ups and records that it stopped (U06)', async () => {
    const calls: TimelineListRequest[] = [];
    let pageCount = 0;
    const provider: TimelineProvider = {
      list(request) {
        calls.push(request);
        pageCount += 1;
        return Promise.resolve(
          makePage({
            entries: [],
            nextCursor: `cursor_follow_${pageCount}`,
          }),
        );
      },
    };
    const controller = createController(provider);

    await controller.refresh();

    expect(calls.length).toBeGreaterThan(1);
    expect(calls.length).toBeLessThanOrEqual(
      1 + LIMITS.emptyPageAutoFollowMax,
    );
    expect(controller.getState().pagination.autoFollowStopped).toBe(true);
    expect(controller.getState().entries).toEqual([]);
  });

  it('discards an older refresh response when responses arrive in reverse order (design 7.5)', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const staleEntry = entryOf('comment');
    const freshEntry = entryOf('activity');

    const olderRefresh = controller.refresh();
    await flush();
    const newerRefresh = controller.refresh();
    await flush();
    expect(provider.calls).toHaveLength(2);

    const newerPage = makePage({
      entries: [freshEntry],
      nextCursor: null,
      viewId: 'view_example_newer',
    });
    resolveCall(provider, 1, newerPage);
    await newerRefresh;

    resolveCall(
      provider,
      0,
      makePage({
        entries: [staleEntry],
        nextCursor: 'cursor_stale',
        viewId: 'view_example_older',
      }),
    );
    await olderRefresh.catch(() => undefined);

    const state = controller.getState();
    expect(ids(state)).toEqual([freshEntry.id]);
    expect(state.viewId).toBe('view_example_newer');
    expect(state.nextCursor).toBeNull();
  });

  it('keeps the newest filter generation when an old filter response arrives late (C10)', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const initial = entryOf('comment');

    const refresh = controller.refresh();
    await flush();
    resolveCall(provider, 0, makePage({ entries: [initial], nextCursor: null }));
    await refresh;

    const oldRefresh = controller.refresh().catch(() => undefined);
    await flush();
    expect(provider.calls).toHaveLength(2);

    const filterRefresh = controller.setFilter({
      eventTypes: ['record.fieldsChanged'],
    });
    await flush();
    expect(provider.calls).toHaveLength(3);
    expect(provider.calls[2]!.request.filter.eventTypes).toEqual([
      'record.fieldsChanged',
    ]);

    const filteredEntry = entryOf('change');
    // The returned fixture must actually satisfy the filter it is used to test.
    expect(filteredEntry.eventType).toBe('record.fieldsChanged');
    const filteredPage = makePage({
      entries: [filteredEntry],
      nextCursor: null,
      viewId: 'view_example_filtered',
    });
    resolveCall(provider, 2, filteredPage);
    await filterRefresh;

    resolveCall(
      provider,
      1,
      makePage({
        entries: [initial],
        nextCursor: 'cursor_old_filter',
        viewId: 'view_example_unfiltered',
      }),
    );
    await oldRefresh;
    await flush();

    const state = controller.getState();
    expect(state.filter.eventTypes).toEqual(['record.fieldsChanged']);
    expect(ids(state)).toEqual([filteredEntry.id]);
    expect(state.viewId).toBe('view_example_filtered');
  });

  it('retains the old display and marks it stale after a transient failure (design 7.4)', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const first = entryOf('comment');

    const refresh = controller.refresh();
    await flush();
    resolveCall(
      provider,
      0,
      makePage({ entries: [first], nextCursor: 'cursor_retained' }),
    );
    await refresh;

    const failedRefresh = controller.refresh().catch(() => undefined);
    await flush();
    rejectCall(provider, 1, providerError('UNAVAILABLE'));
    await failedRefresh;
    await flush();

    const state = controller.getState();
    expect(ids(state)).toEqual([first.id]);
    expect(state.nextCursor).toBe('cursor_retained');
    expect(state.stale).toBe(true);
    expect(state.error?.code).toBe('UNAVAILABLE');
  });

  it('discards old entries, cursor, and capabilities on ACCESS_DENIED (A04)', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);

    const refresh = controller.refresh();
    await flush();
    resolveCall(
      provider,
      0,
      makePage({
        entries: [entryOf('comment')],
        nextCursor: 'cursor_old',
      }),
    );
    await refresh;

    const deniedRefresh = controller.refresh().catch(() => undefined);
    await flush();
    rejectCall(provider, 1, providerError('ACCESS_DENIED'));
    await deniedRefresh;
    await flush();

    const state = controller.getState();
    expect(state.entries).toEqual([]);
    expect(state.nextCursor).toBeNull();
    expect(state.stale).toBe(false);
    expect(state.error?.code).toBe('ACCESS_DENIED');
  });

  it('ignores a late success from the previous context after setContext (A04, design 7.5)', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const contextAEntry = entryOf('comment');
    const contextBEntry = entryOf('activity');

    const refresh = controller.refresh();
    await flush();
    resolveCall(
      provider,
      0,
      makePage({ entries: [contextAEntry], nextCursor: null }),
    );
    await refresh;
    const before = controller.getState();

    const staleRefresh = controller.refresh().catch(() => undefined);
    await flush();
    expect(provider.calls).toHaveLength(2);

    const setContext = controller.setContext({
      scope: scopeB,
      viewerKey: 'viewer_b',
    });
    await flush();
    expect(provider.calls).toHaveLength(3);
    expect(provider.calls[2]!.request.scope).toEqual(scopeB);

    const pageB = rebasePage(
      makePage({
        entries: [contextBEntry],
        nextCursor: 'cursor_b',
      }),
      scopeB,
      { viewId: 'view_example_b', accessVersion: 'access_example_b' },
    );
    resolveCall(provider, 2, pageB);
    await setContext;

    resolveCall(
      provider,
      1,
      makePage({
        entries: [entryOf('change')],
        nextCursor: 'cursor_late',
        viewId: 'view_example_late',
      }),
    );
    await staleRefresh;
    await flush();

    const state = controller.getState();
    expect(state.context.scope).toEqual(scopeB);
    expect(state.context.viewerKey).toBe('viewer_b');
    expect(ids(state)).toEqual([contextBEntry.id]);
    expect(state.nextCursor).toBe('cursor_b');
    expect(state.viewId).toBe('view_example_b');
    expect(state.generations.session).toBeGreaterThan(
      before.generations.session,
    );
    expect(state.generations.access).toBeGreaterThan(before.generations.access);
  });

  it('ignores a late failure from the previous context after setContext (A04)', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const contextAEntry = entryOf('comment');
    const contextBEntry = entryOf('activity');

    const refresh = controller.refresh();
    await flush();
    resolveCall(
      provider,
      0,
      makePage({ entries: [contextAEntry], nextCursor: null }),
    );
    await refresh;

    const staleRefresh = controller.refresh().catch(() => undefined);
    await flush();
    expect(provider.calls).toHaveLength(2);

    const setContext = controller.setContext({
      scope: scopeB,
      viewerKey: 'viewer_b',
    });
    await flush();
    const pageB = rebasePage(
      makePage({ entries: [contextBEntry], nextCursor: null }),
      scopeB,
      { viewId: 'view_example_b', accessVersion: 'access_example_b' },
    );
    resolveCall(provider, 2, pageB);
    await setContext;

    rejectCall(provider, 1, providerError('UNAVAILABLE'));
    await staleRefresh;
    await flush();

    const state = controller.getState();
    expect(ids(state)).toEqual([contextBEntry.id]);
    expect(state.error).toBeNull();
    expect(state.stale).toBe(false);
  });

  it('discards content on access invalidation and rejects a late in-flight page (A04, design 7.4)', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const initial = entryOf('comment');

    const refresh = controller.refresh();
    await flush();
    resolveCall(
      provider,
      0,
      makePage({ entries: [initial], nextCursor: 'cursor_before_access' }),
    );
    await refresh;
    const before = controller.getState();

    const lateRefresh = controller.refresh().catch(() => undefined);
    await flush();
    expect(provider.calls).toHaveLength(2);

    controller.invalidate({ reason: 'access' });
    await flush();

    let state = controller.getState();
    expect(state.entries).toEqual([]);
    expect(state.nextCursor).toBeNull();
    expect(state.capabilities).toBeNull();
    expect(state.generations.access).toBeGreaterThan(before.generations.access);

    resolveCall(
      provider,
      1,
      makePage({
        entries: [entryOf('activity')],
        nextCursor: 'cursor_late_access',
      }),
    );
    await lateRefresh;
    await flush();

    state = controller.getState();
    expect(state.entries).toEqual([]);
    expect(state.error).toBeNull();
  });

  it('is idempotent on destroy and stops notifications for a late response (design 9.1)', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const states: TimelineControllerState[] = [];
    controller.subscribe((state: TimelineControllerState) => states.push(state));

    const lateEntry = entryOf('comment');
    void controller.refresh().catch(() => undefined);
    await flush();
    expect(provider.calls).toHaveLength(1);

    controller.destroy();
    controller.destroy();
    await flush();

    expect(controller.getState().phase).toBe('destroyed');
    const notifiedAtDestroy = states.length;

    resolveCall(
      provider,
      0,
      makePage({ entries: [lateEntry], nextCursor: null }),
    );
    await flush();

    expect(states.length).toBe(notifiedAtDestroy);
    expect(ids(controller.getState())).not.toContain(lateEntry.id);
  });

  it('exposes frozen, isolated entry snapshots from getState (design 9.1)', async () => {
    const provider = new ManualProvider();
    const controller = createController(provider);
    const first = entryOf('comment');
    const second = entryOf('change');

    const refresh = controller.refresh();
    await flush();
    resolveCall(
      provider,
      0,
      makePage({ entries: [first, second], nextCursor: null }),
    );
    await refresh;

    const snapshot = controller.getState();
    const initialIds = ids(snapshot);
    expect(Object.isFrozen(snapshot.entries)).toBe(true);

    expect(() => {
      (snapshot.entries as unknown as TimelineEntry[]).push(
        entryOf('activity'),
      );
    }).toThrow();

    const firstEntry = snapshot.entries[0]!;
    const originalSummary = firstEntry.summary;
    try {
      (firstEntry as unknown as { summary: string }).summary = 'tampered';
    } catch {
      // A frozen snapshot may throw; otherwise the mutation must be isolated.
    }

    const after = controller.getState();
    expect(ids(after)).toEqual(initialIds);
    expect(after.entries[0]?.summary).toBe(originalSummary);
  });
});
