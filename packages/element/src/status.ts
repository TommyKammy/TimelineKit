/**
 * Status copy for the standard timeline.
 *
 * Pure string composition: no DOM, no state mutation. The view writes
 * `visible` to the always-visible status line and only writes `announce` to the
 * single polite live region when a fetch finishes, a filter/range changes, or
 * a failure occurs. Interstitial loading text is visible but never announced.
 */

import type {
  TimelineControllerState,
  TimelineProviderError,
} from '@timelinekit/core/controller';
import type { Translate } from './i18n.js';

export type TimelineStatus = {
  readonly visible: string;
  /** Short announcement for the single polite live region, or null. */
  readonly announce: string | null;
  readonly announceKey: string | null;
};

function filterTypes(state: TimelineControllerState): readonly string[] {
  return state.filter.eventTypes ?? [];
}

function hasFilter(state: TimelineControllerState): boolean {
  return filterTypes(state).length > 0;
}

function errorText(
  error: TimelineProviderError,
  t: Translate,
): string {
  if (error.code === 'CURSOR_EXPIRED') {
    return t('timeline.status.cursorExpired');
  }
  return `${t('timeline.status.error', { message: error.message })} (${error.code})`;
}

/**
 * Builds the visible status line and the optional announcement.
 *
 * `eventTypeLabel` resolves host-specific labels for filter values; it returns
 * the raw identifier when no dictionary entry exists.
 */
export function buildTimelineStatus(
  state: TimelineControllerState | null,
  t: Translate,
  eventTypeLabel: (eventType: string) => string,
): TimelineStatus {
  if (state === null) {
    return {
      visible: t('timeline.status.unconfigured'),
      announce: null,
      announceKey: null,
    };
  }
  if (state.phase === 'destroyed') {
    return { visible: '', announce: null, announceKey: null };
  }
  if (state.phase === 'idle') {
    return { visible: '', announce: null, announceKey: null };
  }

  const parts: string[] = [];

  if (state.phase === 'loading') {
    parts.push(
      state.entries.length > 0
        ? t('timeline.status.refreshing')
        : t('timeline.status.loading'),
    );
    if (state.pagination.loadingMore) {
      parts.push(t('timeline.status.loadingMore'));
    }
    return {
      visible: parts.join(' '),
      announce: null,
      announceKey: null,
    };
  }

  if (state.phase === 'error') {
    if (state.stale) {
      parts.push(t('timeline.status.stale'));
    }
    if (state.error) {
      parts.push(errorText(state.error, t));
    } else if (state.contractViolation) {
      parts.push(
        t('timeline.status.contractViolation', { code: state.contractViolation }),
      );
    } else {
      parts.push(t('timeline.status.error', { message: '' }));
    }
    if (state.entries.length > 0) {
      parts.push(
        state.entries.length === 1
          ? t('timeline.status.countOne')
          : t('timeline.status.count', { count: state.entries.length }),
      );
    }
    if (state.pagination.loadingMore) {
      parts.push(t('timeline.status.loadingMore'));
    }
    const visible = parts.join(' ').trim();
    const key = `error|${state.phase}|${state.error?.code ?? ''}|${state.error?.message ?? ''}|${state.contractViolation ?? ''}|${state.entries.length}|${state.stale}`;
    return { visible, announce: visible || null, announceKey: visible ? key : null };
  }

  // phase === 'ready'
  const filtered = hasFilter(state);
  if (state.entries.length === 0) {
    parts.push(
      filtered
        ? t('timeline.status.emptyFiltered')
        : t('timeline.status.empty'),
    );
  } else {
    parts.push(
      state.entries.length === 1
        ? t('timeline.status.countOne')
        : t('timeline.status.count', { count: state.entries.length }),
    );
    if (filtered) {
      const labels = filterTypes(state).map(eventTypeLabel).join(', ');
      parts.push(t('timeline.status.filtered', { filter: labels }));
    }
    if (state.stale) {
      parts.push(t('timeline.status.stale'));
    }
    if (state.pagination.displayWindow === 'older') {
      parts.push(t('timeline.status.olderRange'));
    }
    if (state.pagination.retentionReached) {
      parts.push(t('timeline.status.retention'));
    }
    if (state.pagination.autoFollowStopped) {
      parts.push(t('timeline.status.autoFollowStopped'));
    }
    if (state.nextCursor === null) {
      parts.push(t('timeline.endOfHistory'));
    }
  }
  if (state.pagination.loadingMore) {
    parts.push(t('timeline.status.loadingMore'));
  }

  const visible = parts.join(' ').trim();
  const announce = visible;
  const key = [
    'ready',
    state.entries.length,
    filtered ? filterTypes(state).join(',') : '',
    state.pagination.displayWindow,
    state.pagination.retentionReached ? '1' : '0',
    state.pagination.autoFollowStopped ? '1' : '0',
    state.stale ? '1' : '0',
    state.nextCursor === null ? '1' : '0',
  ].join('|');
  return {
    visible,
    announce: state.pagination.loadingMore ? null : announce || null,
    announceKey: state.pagination.loadingMore ? null : key,
  };
}
