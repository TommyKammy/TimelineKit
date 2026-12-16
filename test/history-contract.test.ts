import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { TimelineKitElement } from '@timelinekit/element';
import type { mountActivitySummary } from '@timelinekit/element/history';
import type { TimelineProvider } from '@timelinekit/core/controller';
import { readActivitySummary } from '@timelinekit/core/controller/activity-summary';
import { historyFeatures, type HistoryProvider } from '@timelinekit/core/controller/history';

describe('opt-in history capabilities', () => {
  it('accepts a custom element bridge without exposing controller mutations', () => {
    type Handle = NonNullable<TimelineKitElement['submissionController']>;
    type Options = Extract<Parameters<typeof mountActivitySummary>[2], { provider: HistoryProvider }>;
    type Bridge = {
      signal: AbortSignal;
      revealEntry: TimelineKitElement['revealEntry'];
      controller: Pick<Handle, 'getState' | 'subscribe'> & { invalidate(): void };
    };
    expectTypeOf<Bridge>().toMatchTypeOf<Options['view']>();
    expectTypeOf<Omit<Bridge, 'signal'>>().not.toMatchTypeOf<Options['view']>();
    expectTypeOf<Pick<Handle, 'getState' | 'subscribe'>>().not.toMatchTypeOf<Options['view']['controller']>();
  });

  it('accepts the original provider type, never probes and respects prerequisites', () => {
    const unexpected = vi.fn(async () => { throw new Error('unexpected request'); });
    const legacy: TimelineProvider = { list: unexpected };
    const provider: HistoryProvider = { ...legacy, getActivitySummary: unexpected };
    const none = { reveal: false, newer: false, summary: false };
    expect(historyFeatures(legacy, 3)).toEqual(none);
    expect(historyFeatures(provider, 3)).toEqual(none);
    provider.listNewer = unexpected;
    expect(historyFeatures(provider, 3)).toEqual(none);
    provider.listAround = unexpected;
    expect(historyFeatures(provider, 2)).toEqual({ reveal: true, newer: true, summary: true });
    for (const limit of [-1, 0, 1, 1.5, NaN, Infinity]) {
      expect(historyFeatures(provider, limit)).toEqual({ ...none, reveal: true });
    }
    delete provider.getActivitySummary;
    expect(historyFeatures(provider, 3)).toEqual({ reveal: true, newer: true, summary: false });
    delete provider.listNewer;
    expect(historyFeatures(provider, 3)).toEqual({ ...none, reveal: true });
    expect(unexpected).not.toHaveBeenCalled();
  });
});

describe('summary payload', () => {
  const scope = { tenantId: 'tenant', subject: { type: 'task', id: '1' } };
  const request = { scope, periodHours: 24, signal: new AbortController().signal } as const;
  const bucket = { family: 'comment', count: 1, first: { entryId: 'id' } };
  const response = {
    scope, accessVersion: 'a', from: '2026-12-15T00:00:00.000Z', until: '2026-12-16T00:00:00.000Z',
    buckets: [bucket, { family: 'activity', count: 0, first: null }],
  };
  it('allows a host subset, with replies only in a conversation', () => {
    expect(readActivitySummary(response, request)).toEqual(response);
    const reply = { ...bucket, family: 'reply', first: { entryId: 'id', parentEntryId: 'root' } };
    const v2 = { ...response, buckets: [reply] };
    expect(readActivitySummary(v2, request, true)).toEqual(v2);
    expect(() => readActivitySummary(v2, request)).toThrow();
  });
  it('rejects inconsistent intervals, scope leaks, unknown fields and impossible targets', () => {
    for (const change of [
      { scope: { ...scope, tenantId: 'other' } }, { accessVersion: '' }, { hidden: 3 },
      { from: response.until }, { until: '2026-12-16T01:00:00+01:00' }, { buckets: [] },
      { buckets: [bucket, bucket] }, { buckets: [bucket, { ...bucket, family: 'change' }] },
      ...[
        { count: 0 }, { count: -1 }, { count: 0.5 }, { count: 2 ** 53 }, { first: null },
        { family: 'internal' }, { family: 'reply' }, { text: 'private' },
        { first: { entryId: 'x', parentEntryId: 'p' } }, { first: { entryId: 'x', text: 'private' } },
        { first: { entryId: 'x', projectionVersion: 0 } }, { first: { entryId: '' } },
      ].map(item => ({ buckets: [{ ...bucket, ...item }] })),
    ]) expect(() => readActivitySummary({ ...response, ...change }, request, true)).toThrow();
  });
});
