/**
 * Review 3 C6 cursor-history regressions (owner: c6-cursors).
 *
 * The C6 investigation measured that every `loadMore()` call copied the whole
 * committed `seenCursors` set twice (at attempt start and at commit), so the
 * cumulative copied-element count over one page series was `4N² + 8N` for `N`
 * calls. The empty-page auto-follow makes each request commit four cursors, so
 * the measured baseline is:
 *
 *   N=20 → 40 copies / 1760 elements (4·20² + 8·20)
 *   N=40 → 80 copies / 6720 elements (4·40² + 8·40)
 *
 * These tests are source-bound to the controller and use a counting `Set`
 * subclass to count only constructions from an existing Set, i.e. full history
 * copies. The required behaviour is:
 *
 *  - no full Set copy per attempt (request-local additions stay small and are
 *    reflected into the committed history only at a valid commit point),
 *  - the complete cursor history is still retained for cycle detection, so a
 *    cycle spanning earlier `loadMore` calls is still rejected,
 *  - a transient page failure, a malformed page, a superseded (stale) page, or
 *    a host callback re-entering with a new list operation never pollutes the
 *    current history,
 *  - filter/access/destroy boundaries still replace the history collection with
 *    a fresh Set and never clear a collection a host may have captured.
 *
 * The fixture family is self-contained; the test only mutates the observable
 * controller API and the global Set constructor is restored after each
 * measurement.
 */
import { describe, expect, it } from 'vitest';

import type {
  Capabilities,
  Scope,
  TimelineEntry,
  TimelinePage,
} from '@timelinekit/core';
import {
  createTimelineController,
  type ProviderErrorCode,
  type TimelineContext,
  type TimelineController,
  type TimelineListRequest,
  type TimelineProvider,
  type TimelineProviderError,
} from '@timelinekit/core/controller';

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const scope: Scope = {
  tenantId: 'tenant_review3_cursor',
  subject: { type: 'incident', id: 'INC-R3-CURSOR' },
};

const context: TimelineContext = {
  scope,
  viewerKey: 'viewer_review3_cursor',
};

const capabilities: Capabilities = {
  commentAudiences: ['participants', 'internal'],
  maxCommentBytes: 16 * 1024,
};

const viewId = 'view_r3_cursor';
const accessVersion = 'access_r3_cursor';

function makeEntry(id: string): TimelineEntry {
  return {
    schemaVersion: 1,
    id,
    scope,
    projectionVersion: 1,
    family: 'comment',
    eventType: 'comment.created',
    recordedAt: '2026-11-30T03:04:05.000Z',
    audience: 'participants',
    actor: { kind: 'user', label: 'Review 3 C6' },
    summary: `entry ${id}`,
    source: { name: 'review3-cursor-history-fixture' },
    contentState: 'visible',
    content: { kind: 'comment', body: { format: 'plain', text: `body ${id}` } },
  };
}

function makePage(overrides: Partial<TimelinePage> = {}): TimelinePage {
  return {
    viewId,
    accessVersion,
    scope,
    entries: [],
    nextCursor: null,
    capabilities,
    ...overrides,
  };
}

function providerError(code: ProviderErrorCode): TimelineProviderError {
  return {
    name: 'TimelineProviderError',
    code,
    message: `review3 cursor history: ${code}`,
  };
}

function createController(provider: TimelineProvider): TimelineController {
  return createTimelineController({
    provider,
    context,
    createSubmissionId: () => 'submission_r3_cursor',
  });
}

/**
 * A provider whose response is scripted per request. The script may return a
 * page, return a promise, or throw a `TimelineProviderError`.
 */
type ListScript = (
  request: TimelineListRequest,
  index: number,
) => TimelinePage | Promise<TimelinePage>;

function createScriptedProvider(script: ListScript): {
  readonly provider: TimelineProvider;
  readonly requests: TimelineListRequest[];
} {
  const requests: TimelineListRequest[] = [];
  const provider: TimelineProvider = {
    list(request) {
      const index = requests.length;
      requests.push(request);
      return Promise.resolve().then(() => script(request, index));
    },
  };
  return { provider, requests };
}

/* ------------------------------------------------------------------ */
/* Counting Set                                                        */
/* ------------------------------------------------------------------ */

type CopyTotals = {
  copies: number;
  elements: number;
  widest: number;
};

/**
 * Runs `action` with the global `Set` replaced by a subclass that counts every
 * construction from an existing Set. Only full-history copies are counted; an
 * empty `new Set()` or a construction from an array is not a copy.
 *
 * A calibration copy proves that the counter can observe the pattern, so a zero
 * result after the fix is not vacuous.
 */
async function measureHistoryCopies<T>(
  action: () => Promise<T>,
): Promise<{ readonly value: T; readonly totals: CopyTotals }> {
  const totals: CopyTotals = { copies: 0, elements: 0, widest: 0 };
  const NativeSet = Set;
  let counting = false;

  class CountingSet<TItem> extends Set<TItem> {
    constructor(iterable?: Iterable<TItem> | null) {
      super(iterable);
      if (counting && iterable instanceof NativeSet) {
        const size = Array.from(iterable).length;
        totals.copies += 1;
        totals.elements += size;
        if (size > totals.widest) {
          totals.widest = size;
        }
      }
    }
  }

  const established = globalThis.Set;
  (globalThis as unknown as { Set: SetConstructor }).Set =
    CountingSet as unknown as SetConstructor;
  try {
    counting = true;
    const sample = new CountingSet(['alpha', 'beta']);
    new CountingSet(sample);
    counting = false;
    if (totals.copies !== 1 || totals.elements !== 2) {
      throw new Error('cursor copy counter calibration failed');
    }
    totals.copies = 0;
    totals.elements = 0;
    totals.widest = 0;

    counting = true;
    let value: T;
    try {
      value = await action();
    } finally {
      counting = false;
    }
    return { value, totals };
  } finally {
    (globalThis as unknown as { Set: SetConstructor }).Set = established;
  }
}

/* ------------------------------------------------------------------ */
/* Copy budget and history completeness                                */
/* ------------------------------------------------------------------ */

describe('review3 C6 cursor history copy budget', () => {
  for (const pageCalls of [20, 40]) {
    it(`retains the complete history without copying the whole Set for N=${pageCalls} loadMore calls`, async () => {
      // Empty pages auto-follow three times, so every refresh/loadMore commits
      // four cursors: after N loadMore calls the baseline copies 4N² + 8N
      // elements over 2N Set constructions.
      const { provider, requests } = createScriptedProvider((_request, index) => {
        const committedCalls = 4 + 4 * pageCalls;
        if (index < committedCalls) {
          return makePage({ nextCursor: `cursor-${index + 1}` });
        }
        // The call after the measured series repeats the very first cursor.
        return makePage({ nextCursor: 'cursor-1' });
      });
      const controller = createController(provider);

      await controller.refresh();
      expect(controller.getState().phase).toBe('ready');
      expect(controller.getState().nextCursor).toBe('cursor-4');

      const measured = await measureHistoryCopies(async () => {
        for (let index = 0; index < pageCalls; index += 1) {
          await controller.loadMore();
        }
      });

      // RED baseline is { copies: 2N, elements: 4N² + 8N, widest: 4N + 4 }.
      expect(
        measured.totals,
        'full-history Set copies per loadMore must be eliminated',
      ).toEqual({ copies: 0, elements: 0, widest: 0 });
      expect(controller.getState().nextCursor).toBe(
        `cursor-${4 + 4 * pageCalls}`,
      );
      expect(requests).toHaveLength(4 + 4 * pageCalls);

      // The retained history is still complete: the first cursor repeats and
      // must be rejected as a cycle (not silently accepted as a new cursor).
      await controller.loadMore();
      const state = controller.getState();
      expect(state.contractViolation).toBe('CURSOR_REPEATED');
      expect(state.nextCursor).toBeNull();
      expect(requests).toHaveLength(4 + 4 * pageCalls + 1);

      controller.destroy();
    });
  }

  it('rejects a cycle whose repeated cursor was committed by an earlier loadMore', async () => {
    const { provider, requests } = createScriptedProvider((_request, index) => {
      const series: Record<number, TimelinePage> = {
        0: makePage({ nextCursor: 'cursor-1' }),
        1: makePage({ nextCursor: 'cursor-2' }),
        2: makePage({ nextCursor: 'cursor-3' }),
        3: makePage({ nextCursor: 'cursor-4' }),
        4: makePage({ entries: [makeEntry('e-cycle')], nextCursor: 'cursor-5' }),
        5: makePage({ nextCursor: 'cursor-2' }),
        6: makePage({
          entries: [makeEntry('e-cycle-reset')],
          nextCursor: 'cursor-2',
        }),
      };
      const page = series[index];
      if (page === undefined) {
        throw new Error(`unexpected request ${String(index)}`);
      }
      return page;
    });
    const controller = createController(provider);

    await controller.refresh();
    expect(controller.getState().nextCursor).toBe('cursor-4');
    await controller.loadMore();
    expect(controller.getState().nextCursor).toBe('cursor-5');
    expect(controller.getState().entries.map((entry) => entry.id)).toEqual([
      'e-cycle',
    ]);

    // The next attempt returns cursor-2, which was committed by the refresh
    // two calls earlier. The whole history must reject it.
    await controller.loadMore();
    const state = controller.getState();
    expect(state.contractViolation).toBe('CURSOR_REPEATED');
    expect(state.nextCursor).toBeNull();
    expect(state.pagination.loadingMore).toBe(false);
    expect(requests.map((request) => request.cursor)).toEqual([
      undefined,
      'cursor-1',
      'cursor-2',
      'cursor-3',
      'cursor-4',
      'cursor-5',
    ]);

    // The rejection resets the history, so the same cursor is usable in a new
    // series.
    await controller.refresh();
    const reset = controller.getState();
    expect(reset.phase).toBe('ready');
    expect(reset.contractViolation).toBeNull();
    expect(reset.nextCursor).toBe('cursor-2');
    expect(reset.entries.map((entry) => entry.id)).toEqual(['e-cycle-reset']);
  });
});

/* ------------------------------------------------------------------ */
/* Failed, malformed, and superseded pages                             */
/* ------------------------------------------------------------------ */

describe('review3 C6 failed and stale pages never poison the history', () => {
  it('does not commit cursors discovered before a transient page failure', async () => {
    const { provider, requests } = createScriptedProvider((_request, index) => {
      if (index <= 3) {
        return makePage({ nextCursor: `cursor-${index + 1}` });
      }
      if (index === 4) {
        // First page of the attempt: cursor-5 is discovered and followed.
        return makePage({ nextCursor: 'cursor-5' });
      }
      if (index === 5) {
        throw providerError('UNAVAILABLE');
      }
      // Retry accepts cursor-5. If the failed attempt had committed it, this
      // page would be misread as a cursor cycle.
      return makePage({
        entries: [makeEntry('e-retry')],
        nextCursor: 'cursor-5',
      });
    });
    const controller = createController(provider);

    await controller.refresh();
    expect(controller.getState().nextCursor).toBe('cursor-4');

    await controller.loadMore();
    const failed = controller.getState();
    expect(failed.error?.code).toBe('UNAVAILABLE');
    expect(failed.nextCursor).toBe('cursor-4');
    expect(failed.entries).toHaveLength(0);

    await controller.loadMore();
    const retried = controller.getState();
    expect(retried.contractViolation).toBeNull();
    expect(retried.phase).toBe('ready');
    expect(retried.nextCursor).toBe('cursor-5');
    expect(retried.entries.map((entry) => entry.id)).toEqual(['e-retry']);
    expect(requests).toHaveLength(7);
  });

  it('recovers from a malformed page without inheriting the attempt cursors', async () => {
    const { provider, requests } = createScriptedProvider((_request, index) => {
      if (index <= 3) {
        return makePage({ nextCursor: `cursor-${index + 1}` });
      }
      if (index === 4) {
        return makePage({ nextCursor: 'cursor-5' });
      }
      if (index === 5) {
        // Malformed page: entries are not valid timeline entries.
        return makePage({
          entries: [null as unknown as TimelineEntry],
          nextCursor: 'cursor-5',
        });
      }
      // Recovery first page reuses cursor-5 from the malformed attempt. The
      // discard must have reset the history so this is a new cursor.
      return makePage({
        entries: [makeEntry('e-recovered')],
        nextCursor: 'cursor-5',
      });
    });
    const controller = createController(provider);

    await controller.refresh();
    await controller.loadMore();
    const state = controller.getState();
    expect(state.contractViolation).toBeNull();
    expect(state.phase).toBe('ready');
    expect(state.nextCursor).toBe('cursor-5');
    expect(state.entries.map((entry) => entry.id)).toEqual(['e-recovered']);
    expect(requests[6]?.cursor).toBeUndefined();
  });

  it('never reflects a superseded attempt into the current history after host re-entry', async () => {
    let reentry: Promise<void> | null = null;
    const requests: TimelineListRequest[] = [];
    const controllerRef: { current?: TimelineController } = {};

    const provider: TimelineProvider = {
      list(request) {
        const index = requests.length;
        requests.push(request);
        if (index === 4) {
          // Host callback re-enters with a complete new refresh while the outer
          // loadMore request is still unresolved, then resolves the outer page
          // with a cursor that belongs only to the superseded attempt.
          reentry = controllerRef.current?.refresh() ?? null;
          return Promise.resolve(makePage({ nextCursor: 'cursor-outer' }));
        }
        if (index === 5) {
          return Promise.resolve(
            makePage({
              entries: [makeEntry('e-reentered')],
              nextCursor: 'cursor-new',
            }),
          );
        }
        if (index === 6) {
          // The current series may accept the stale attempt's cursor: it was
          // never committed to this history.
          return Promise.resolve(
            makePage({
              entries: [makeEntry('e-second')],
              nextCursor: 'cursor-outer',
            }),
          );
        }
        return Promise.resolve(makePage({ nextCursor: `cursor-${index + 1}` }));
      },
    };

    const controller = createController(provider);
    controllerRef.current = controller;
    await controller.refresh();
    expect(controller.getState().nextCursor).toBe('cursor-4');

    await controller.loadMore();
    await reentry;
    const afterReentry = controller.getState();
    expect(afterReentry.phase).toBe('ready');
    expect(afterReentry.contractViolation).toBeNull();
    expect(afterReentry.nextCursor).toBe('cursor-new');
    expect(afterReentry.entries.map((entry) => entry.id)).toEqual([
      'e-reentered',
    ]);

    await controller.loadMore();
    const state = controller.getState();
    expect(state.contractViolation).toBeNull();
    expect(state.nextCursor).toBe('cursor-outer');
    expect(state.entries.map((entry) => entry.id)).toEqual([
      'e-reentered',
      'e-second',
    ]);
    expect(requests).toHaveLength(7);
  });
});

/* ------------------------------------------------------------------ */
/* Boundary resets and captured collections                            */
/* ------------------------------------------------------------------ */

describe('review3 C6 history boundaries', () => {
  it('resets the history at filter and access boundaries', async () => {
    const { provider } = createScriptedProvider((_request, index) => {
      if (index <= 3) {
        return makePage({ nextCursor: `cursor-${index + 1}` });
      }
      if (index === 4) {
        // setFilter first page reuses cursor-1 from the discarded series.
        return makePage({
          entries: [makeEntry('e-filter')],
          nextCursor: 'cursor-1',
        });
      }
      if (index === 5) {
        return makePage({
          entries: [makeEntry('e-filter-2')],
          nextCursor: 'cursor-2',
        });
      }
      if (index === 6) {
        // Within the new series cursor-1 is now a real repeat.
        return makePage({
          entries: [makeEntry('e-filter-3')],
          nextCursor: 'cursor-1',
        });
      }
      if (index === 7) {
        // invalidate('access') then refresh: the old cursor is new again.
        return makePage({
          entries: [makeEntry('e-access')],
          nextCursor: 'cursor-1',
        });
      }
      throw new Error(`unexpected request ${String(index)}`);
    });
    const controller = createController(provider);

    await controller.refresh();
    expect(controller.getState().nextCursor).toBe('cursor-4');

    await controller.setFilter({ eventTypes: ['comment.created'] });
    const filtered = controller.getState();
    expect(filtered.contractViolation).toBeNull();
    expect(filtered.nextCursor).toBe('cursor-1');
    expect(filtered.filter.eventTypes).toEqual(['comment.created']);

    await controller.loadMore();
    expect(controller.getState().nextCursor).toBe('cursor-2');

    await controller.loadMore();
    expect(controller.getState().contractViolation).toBe('CURSOR_REPEATED');

    controller.invalidate({ reason: 'access' });
    expect(controller.getState().phase).toBe('idle');
    expect(controller.getState().nextCursor).toBeNull();

    await controller.refresh();
    const reset = controller.getState();
    expect(reset.phase).toBe('ready');
    expect(reset.contractViolation).toBeNull();
    expect(reset.nextCursor).toBe('cursor-1');
    expect(reset.entries.map((entry) => entry.id)).toEqual(['e-access']);
  });

  it('replaces the committed history Set at filter/destroy boundaries instead of clearing it', async () => {
    const tracked: Set<unknown>[] = [];
    let tracking = false;

    class TrackingSet<TItem> extends Set<TItem> {
      constructor(iterable?: Iterable<TItem> | null) {
        super(iterable);
        if (tracking) {
          tracked.push(this as Set<unknown>);
        }
      }
    }

    const established = globalThis.Set;
    (globalThis as unknown as { Set: SetConstructor }).Set =
      TrackingSet as unknown as SetConstructor;
    tracking = true;

    const { provider } = createScriptedProvider((_request, index) => {
      if (index <= 3) {
        return makePage({ nextCursor: `cursor-${index + 1}` });
      }
      return makePage({
        entries: [makeEntry('e-boundary')],
        nextCursor: 'cursor-1',
      });
    });
    const controller = createController(provider);

    let captured: Set<unknown> | undefined;
    let sizeAfterFilter = -1;
    let hasCursor1AfterFilter = false;
    let sizeAfterDestroy = -1;
    let hasCursor1AfterDestroy = false;
    let phaseAfterDestroy = '';
    let entriesAfterDestroy = -1;
    let nextCursorAfterDestroy: string | null = null;
    try {
      await controller.refresh();
      captured = tracked.find(
        (candidate) =>
          candidate.size === 4 &&
          [...candidate].every(
            (value) => typeof value === 'string' && value.startsWith('cursor-'),
          ),
      );

      await controller.setFilter({ eventTypes: ['comment.created'] });
      sizeAfterFilter = captured?.size ?? -1;
      hasCursor1AfterFilter = captured?.has('cursor-1') ?? false;

      controller.destroy();
      sizeAfterDestroy = captured?.size ?? -1;
      hasCursor1AfterDestroy = captured?.has('cursor-1') ?? false;
      phaseAfterDestroy = controller.getState().phase;
      entriesAfterDestroy = controller.getState().entries.length;
      nextCursorAfterDestroy = controller.getState().nextCursor;
    } finally {
      tracking = false;
      (globalThis as unknown as { Set: SetConstructor }).Set = established;
    }

    expect(captured).toBeDefined();
    // A discard boundary replaces the Set; a captured old collection keeps its
    // contents (SDK04 independent regression: no in-place clear).
    expect(sizeAfterFilter).toBe(4);
    expect(hasCursor1AfterFilter).toBe(true);
    expect(sizeAfterDestroy).toBe(4);
    expect(hasCursor1AfterDestroy).toBe(true);
    expect(phaseAfterDestroy).toBe('destroyed');
    expect(entriesAfterDestroy).toBe(0);
    expect(nextCursorAfterDestroy).toBeNull();
  });

  it('clears the public state and performs no I/O after destroy', async () => {
    const { provider, requests } = createScriptedProvider((_request, index) =>
      makePage({ nextCursor: `cursor-${index + 1}` }),
    );
    const controller = createController(provider);

    await controller.refresh();
    expect(controller.getState().nextCursor).toBe('cursor-4');

    controller.destroy();
    const destroyed = controller.getState();
    expect(destroyed.phase).toBe('destroyed');
    expect(destroyed.nextCursor).toBeNull();
    expect(destroyed.entries).toHaveLength(0);
    expect(destroyed.pagination.loadingMore).toBe(false);

    const callsAfterDestroy = requests.length;
    await controller.loadMore();
    await controller.refresh();
    expect(requests).toHaveLength(callsAfterDestroy);

    controller.destroy();
    expect(controller.getState().phase).toBe('destroyed');
  });
});
