import { describe, expect, it } from 'vitest';
import type { TimelineControllerState } from '@timelinekit/core/controller';
import {
  dayKey,
  formatDayLabel,
  formatExactDateTime,
  groupByDay,
  resolveLocale,
  resolveTimeZone,
} from '../src/format.js';
import {
  createTranslator,
  en,
  lookupMessage,
  type MessageKey,
} from '../src/i18n.js';
import { ja } from '../src/locales/ja.js';
import { buildTimelineStatus } from '../src/status.js';

describe('element date formatting', () => {
  it('routes every date through the host locale and time zone', () => {
    const iso = '2026-11-30T05:30:00.000Z';
    expect(formatExactDateTime(iso, 'en', 'Asia/Tokyo')).toBe(
      new Intl.DateTimeFormat('en', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        timeZoneName: 'short',
        timeZone: 'Asia/Tokyo',
      }).format(new Date(iso)),
    );
    expect(formatDayLabel(iso, 'ja-JP', 'Asia/Tokyo')).toBe(
      new Intl.DateTimeFormat('ja-JP', {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        timeZone: 'Asia/Tokyo',
      }).format(new Date(iso)),
    );
  });

  it('keys days in the display time zone, not the device zone', () => {
    const lateUtc = '2026-11-29T23:40:00.000Z';
    expect(dayKey(lateUtc, 'Asia/Tokyo')).toBe('2026-11-30');
    expect(dayKey(lateUtc, 'UTC')).toBe('2026-11-29');
    expect(dayKey(lateUtc, 'America/Los_Angeles')).toBe('2026-11-29');
  });

  it('falls back to en/UTC for invalid or hostile formatting inputs', () => {
    expect(resolveLocale('not a locale !')).toBe('en');
    expect(resolveLocale(null)).toBe('en');
    expect(resolveTimeZone('Mars/Olympus')).toBe('UTC');
    expect(resolveTimeZone(42)).toBe('UTC');
    expect(formatExactDateTime('not-a-date', 'en', 'UTC')).toBe('not-a-date');
    expect(formatDayLabel('2026-13-99T99:99:99Z', 'en', 'UTC')).toBe(
      '2026-13-99T99:99:99Z',
    );
  });

  it('groups only consecutive runs of the same local day', () => {
    const rows = [
      { id: 'a', recordedAt: '2026-11-30T05:00:00.000Z' },
      { id: 'b', recordedAt: '2026-11-30T04:00:00.000Z' },
      { id: 'c', recordedAt: '2026-11-29T23:40:00.000Z' },
      { id: 'd', recordedAt: '2026-11-28T14:00:00.000Z' },
      { id: 'e', recordedAt: '2026-11-30T01:00:00.000Z' },
    ];
    const groups = groupByDay(rows, (row) => row.recordedAt, 'en', 'Asia/Tokyo');
    expect(groups.map((group) => group.items.map((item) => item.id))).toEqual([
      ['a', 'b', 'c'],
      ['d'],
      ['e'],
    ]);
    expect(groups.map((group) => group.key)).toEqual([
      '2026-11-30',
      '2026-11-28',
      '2026-11-30',
    ]);
  });
});

describe('element dictionary', () => {
  it('looks up own properties only and falls back to English', () => {
    expect(lookupMessage(ja, 'timeline.refresh')).toBe('更新');
    expect(lookupMessage({}, 'timeline.refresh')).toBe('Refresh');
    const inherited = Object.create({ 'timeline.refresh': 'PROTO' }) as Record<
      string,
      string
    >;
    expect(lookupMessage(inherited, 'timeline.refresh')).toBe('Refresh');
    const own = { 'timeline.refresh': 'Reload' };
    expect(lookupMessage(own, 'timeline.refresh')).toBe('Reload');
    expect(lookupMessage(undefined, 'timeline.label')).toBe('Activity');
  });

  it('exposes the same message keys in ja as in the English fallback', () => {
    expect(Object.keys(ja).sort()).toEqual(Object.keys(en).sort());
    for (const key of Object.keys(en) as MessageKey[]) {
      expect(ja[key], `ja.${key}`).toBeTruthy();
    }
  });

  it('substitutes placeholders literally without evaluating expressions', () => {
    const t = createTranslator({
      'timeline.status.count': '{count} rows for {name} {unknown}',
    });
    expect(t('timeline.status.count', { count: 3, name: '<b>x</b>' })).toBe(
      '3 rows for <b>x</b> {unknown}',
    );
    const empty = createTranslator({});
    expect(empty('timeline.refresh')).toBe('Refresh');
    expect(empty('not.a.key')).toBe('not.a.key');
  });
});

type FakeState = Partial<TimelineControllerState> & {
  phase: TimelineControllerState['phase'];
};

function state(overrides: FakeState): TimelineControllerState {
  const base = {
    context: {
      scope: { tenantId: 't', subject: { type: 'incident', id: 'i' } },
      viewerKey: 'v',
    },
    filter: {},
    generations: { session: 0, access: 0, list: 0 },
    entries: [],
    nextCursor: null,
    capabilities: null,
    viewId: null,
    accessVersion: null,
    retainedBytes: 0,
    pagination: {
      loadingMore: false,
      autoFollowStopped: false,
      displayWindow: 'latest',
      retentionReached: false,
    },
    stale: false,
    error: null,
    contractViolation: null,
    submission: {
      phase: 'editing',
      audience: 'participants',
      submissionId: null,
      body: null,
      receipt: null,
      rejection: null,
      retryAfterMs: null,
      reconciliationRequired: false,
    },
    ...overrides,
  } as unknown as TimelineControllerState;
  return base;
}

describe('element status copy', () => {
  const t = createTranslator(ja);

  it('keeps loading visible but out of the live region', () => {
    const status = buildTimelineStatus(state({ phase: 'loading' }), t, (type) => type);
    expect(status.visible).toBe('履歴を読み込んでいます。');
    expect(status.announce).toBeNull();
  });

  it('announces completion with count and respects singular copy', () => {
    const entries = [{ id: 'one' }] as unknown as TimelineControllerState['entries'];
    const status = buildTimelineStatus(
      state({ phase: 'ready', entries, nextCursor: null }),
      t,
      (type) => type,
    );
    expect(status.visible).toContain('1 件を新しい順に表示しています。');
    expect(status.visible).toContain('この表示範囲に、さらに古い履歴はありません。');
    expect(status.announce).toBe(status.visible);
  });

  it('reports stale failures and cursor expiry without payloads', () => {
    const stale = buildTimelineStatus(
      state({
        phase: 'error',
        stale: true,
        entries: [{ id: 'one' }, { id: 'two' }] as unknown as TimelineControllerState['entries'],
        error: {
          name: 'TimelineProviderError',
          code: 'UNAVAILABLE',
          message: 'network down',
        },
      }),
      t,
      (type) => type,
    );
    expect(stale.visible).toContain('更新できませんでした。前に読み込んだ履歴を表示しています。');
    expect(stale.visible).toContain('network down');
    expect(stale.visible).toContain('(UNAVAILABLE)');

    const expired = buildTimelineStatus(
      state({
        phase: 'error',
        error: {
          name: 'TimelineProviderError',
          code: 'CURSOR_EXPIRED',
          message: 'cursor expired',
        },
      }),
      t,
      (type) => type,
    );
    expect(expired.visible).toContain('続きの有効期限が切れました。');
    expect(expired.visible).not.toContain('cursor expired');
  });

  it('uses host labels for the filter sentence', () => {
    const status = buildTimelineStatus(
      state({
        phase: 'ready',
        filter: { eventTypes: ['comment.created'] },
        entries: [{ id: 'one' }] as unknown as TimelineControllerState['entries'],
      }),
      t,
      (type) => (type === 'comment.created' ? 'コメント' : type),
    );
    expect(status.visible).toContain('コメント で絞り込んでいます。');
  });
});
