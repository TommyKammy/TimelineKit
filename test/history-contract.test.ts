import { describe, expect, it, vi } from 'vitest';
import type { TimelineProvider } from '@timelinekit/core/controller';
import { historyFeatures, type HistoryProvider } from '@timelinekit/core/controller/history';

describe('opt-in history capabilities', () => {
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
