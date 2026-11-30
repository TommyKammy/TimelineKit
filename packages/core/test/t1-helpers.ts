import type {
  TimelineEntry,
  TimelinePage,
  TimelineFilter,
  Scope,
} from '@timelinekit/core';
import type {
  TimelineListRequest,
  TimelineProvider,
} from '@timelinekit/core/controller';

export const scopeA: Scope = {
  tenantId: 'tenant_t1',
  subject: { type: 'incident', id: 'INC-T1-1' },
};

export const scopeB: Scope = {
  tenantId: 'tenant_t1',
  subject: { type: 'incident', id: 'INC-T1-2' },
};

export function makeEntry(
  id: string,
  overrides: Partial<TimelineEntry> = {},
): TimelineEntry {
  return {
    schemaVersion: 1,
    id,
    scope: scopeA,
    projectionVersion: 1,
    family: 'comment',
    eventType: 'comment.created',
    recordedAt: '2026-11-30T00:00:00.000Z',
    audience: 'participants',
    actor: { kind: 'user', label: 'Viewer' },
    summary: `entry ${id}`,
    source: { name: 'test-host' },
    contentState: 'visible',
    content: {
      kind: 'comment',
      body: { format: 'plain', text: `body ${id}` },
    },
    ...overrides,
  } as TimelineEntry;
}

export function makePage(
  overrides: Partial<TimelinePage> = {},
): TimelinePage {
  return {
    scope: scopeA,
    viewId: 'view_t1',
    accessVersion: 'access_t1',
    entries: [],
    nextCursor: null,
    capabilities: {
      commentAudiences: ['participants'],
      maxCommentBytes: 16384,
    },
    ...overrides,
  };
}

export function makeFilter(eventTypes: readonly string[]): TimelineFilter {
  return { eventTypes };
}

export type Deferred<T> = {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
};

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}

export type PendingCall = {
  readonly request: TimelineListRequest;
  readonly deferred: Deferred<TimelinePage>;
};

/** Provider whose responses the test resolves explicitly. */
export class ManualProvider implements TimelineProvider {
  readonly calls: PendingCall[] = [];

  list(request: TimelineListRequest): Promise<TimelinePage> {
    const pending = deferred<TimelinePage>();
    this.calls.push({ request, deferred: pending });
    return pending.promise;
  }
}

/** Flushes pending microtasks and a macrotask. */
export async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

export function providerError(
  code: Parameters<typeof makeProviderError>[0],
  message = 'synthetic failure',
) {
  return makeProviderError(code, message);
}

function makeProviderError(
  code:
    | 'ACCESS_DENIED'
    | 'SESSION_EXPIRED'
    | 'VIEW_CHANGED'
    | 'CURSOR_EXPIRED'
    | 'RATE_LIMITED'
    | 'UNAVAILABLE'
    | 'CONTRACT_INVALID',
  message: string,
) {
  return {
    name: 'TimelineProviderError' as const,
    code,
    message,
  };
}
