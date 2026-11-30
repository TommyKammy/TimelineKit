/**
 * T1 memory Provider example (demo only).
 *
 * This file is NOT a persistence implementation, an authorization boundary, or
 * a cursor-security reference. It keeps a caller-supplied array in process
 * memory, returns every matching entry regardless of viewer, and uses an
 * in-memory cursor map that reveals nothing more than a demo needs to page.
 *
 * A production host must:
 * - decide the authorized set in the database (ACL in the WHERE clause),
 * - return only the current viewer's projection,
 * - issue opaque server-side cursors bound to viewer / scope / filter / view /
 *   accessVersion, with a TTL and a scan budget,
 * - implement submitComment and getSubmissionStatus together if posting is
 *   offered (T3).
 *
 * The example is intentionally read-only: it implements `list` only, so the
 * controller must keep submission disabled.
 */

import {
  LIMITS,
  validateTimelineEntry,
  type Audience,
  type Capabilities,
  type TimelineEntry,
  type TimelinePage,
} from '@timelinekit/core';
import type {
  TimelineListRequest,
  TimelineProvider,
} from '@timelinekit/core/controller';

export type MemoryTimelineProviderOptions = {
  /** Newest-first entries. They must already be authorized projections. */
  entries: readonly TimelineEntry[];
  /** UI capability hints. Defaults to read-only. */
  capabilities?: Capabilities;
  viewId?: string;
  accessVersion?: string;
};

export type MemoryTimelineProvider = TimelineProvider & {
  readonly kind: 'memory-demo';
};

type ProviderError = {
  name: 'TimelineProviderError';
  code: 'CONTRACT_INVALID';
  message: string;
};

const readOnlyCapabilities: Capabilities = Object.freeze({
  commentAudiences: Object.freeze([] as Audience[]),
  maxCommentBytes: 0,
});

function fail(message: string): ProviderError {
  return {
    name: 'TimelineProviderError',
    code: 'CONTRACT_INVALID',
    message,
  };
}

function aborted(): Error {
  const error = new Error('The list request was aborted.');
  error.name = 'AbortError';
  return error;
}

/**
 * Creates a non-persistent, viewer-agnostic Provider for examples and tests.
 * Never use it to claim persistence, tenant isolation, or production cursor
 * secrecy.
 */
export function createMemoryTimelineProvider(
  options: MemoryTimelineProviderOptions,
): MemoryTimelineProvider {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('options must be an object');
  }
  if (!Array.isArray(options.entries)) {
    throw new TypeError('options.entries must be an array');
  }
  const entries: TimelineEntry[] = options.entries.map((entry) => {
    const result = validateTimelineEntry(entry);
    if (!result.ok) {
      throw new TypeError('options.entries contains an invalid TimelineEntry');
    }
    return result.value;
  });
  const capabilities = options.capabilities ?? readOnlyCapabilities;
  const viewId = options.viewId ?? 'memory-view';
  const accessVersion = options.accessVersion ?? 'memory-access';
  const cursorOffsets = new Map<string, number>();
  let cursorSerial = 0;

  const provider: MemoryTimelineProvider = {
    kind: 'memory-demo',
    async list(request: TimelineListRequest): Promise<TimelinePage> {
      if (request.signal.aborted) {
        throw aborted();
      }
      if (
        !Number.isSafeInteger(request.limit) ||
        request.limit < 1 ||
        request.limit > LIMITS.pageSizeMax
      ) {
        throw fail('limit must be within LIMITS');
      }
      let offset = 0;
      if (request.cursor !== undefined) {
        const found = cursorOffsets.get(request.cursor);
        if (found === undefined) {
          throw fail('unknown cursor');
        }
        offset = found;
      }
      const filter = request.filter.eventTypes;
      const selected =
        filter === undefined || filter.length === 0
          ? entries
          : entries.filter((entry) => filter.includes(entry.eventType));
      const slice = selected.slice(offset, offset + request.limit);
      const nextOffset = offset + slice.length;
      let nextCursor: string | null = null;
      if (nextOffset < selected.length) {
        cursorSerial += 1;
        nextCursor = `memory-cursor-${cursorSerial}`;
        cursorOffsets.set(nextCursor, nextOffset);
      }
      if (request.signal.aborted) {
        throw aborted();
      }
      return {
        scope: request.scope,
        viewId,
        accessVersion,
        entries: slice,
        nextCursor,
        capabilities,
      };
    },
  };
  return provider;
}
