import type {
  Audience,
  Capabilities,
  PlainBody,
  Scope,
  SubmissionStatus,
  TimelineEntry,
  TimelinePage,
} from '@timelinekit/core';
import type {
  GetSubmissionStatusRequest,
  SubmitCommentRequest,
  TimelineListRequest,
  TimelineProvider,
  TimelineSubmissionScheduler,
} from '@timelinekit/core/controller';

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

export async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

export type PendingSubmit = {
  readonly request: SubmitCommentRequest;
  readonly deferred: Deferred<SubmissionStatus>;
};

export type PendingStatus = {
  readonly request: GetSubmissionStatusRequest;
  readonly deferred: Deferred<SubmissionStatus>;
};

/** Provider whose list, submit, and status responses the test resolves explicitly. */
export class SubmissionProvider implements TimelineProvider {
  readonly listCalls: TimelineListRequest[] = [];

  readonly submitCalls: PendingSubmit[] = [];

  readonly statusCalls: PendingStatus[] = [];

  entries: TimelineEntry[] = [];

  capabilities: Capabilities = {
    commentAudiences: ['participants', 'internal'],
    maxCommentBytes: 16 * 1024,
  };

  list(request: TimelineListRequest): Promise<TimelinePage> {
    this.listCalls.push(request);
    return Promise.resolve({
      scope: request.scope,
      viewId: 'view-submission',
      accessVersion: 'access-submission',
      entries: this.entries,
      nextCursor: null,
      capabilities: this.capabilities,
    });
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

export function providerError(
  code:
    | 'ACCESS_DENIED'
    | 'SESSION_EXPIRED'
    | 'VIEW_CHANGED'
    | 'CURSOR_EXPIRED'
    | 'RATE_LIMITED'
    | 'UNAVAILABLE'
    | 'CONTRACT_INVALID'
    | 'IDEMPOTENCY_CONFLICT'
    | 'RECONCILIATION_REQUIRED',
  message = 'synthetic failure',
): { name: 'TimelineProviderError'; code: string; message: string } {
  return { name: 'TimelineProviderError', code, message };
}

export function receipt(
  scope: Scope,
  submissionId: string,
  overrides: Partial<{
    entryId: string;
    committedAt: string;
    projection: 'ready' | 'pending';
  }> = {},
): {
  submissionId: string;
  scope: Scope;
  entryId: string;
  committedAt: string;
  projection: 'ready' | 'pending';
} {
  return {
    submissionId,
    scope,
    entryId: 'evt_committed_1',
    committedAt: '2026-11-30T06:00:00.000Z',
    projection: 'ready',
    ...overrides,
  };
}

export type FakeTimer = {
  readonly id: number;
  readonly at: number;
  readonly callback: () => void;
};

/** Deterministic scheduler: time only moves when a test calls `advance()`. */
export class FakeScheduler implements TimelineSubmissionScheduler {
  nowMs = 0;

  readonly timers: FakeTimer[] = [];

  private serial = 0;

  now(): number {
    return this.nowMs;
  }

  setTimeout(callback: () => void, delayMs: number): unknown {
    this.serial += 1;
    const timer: FakeTimer = {
      id: this.serial,
      at: this.nowMs + Math.max(0, delayMs),
      callback,
    };
    this.timers.push(timer);
    return timer.id;
  }

  clearTimeout(handle: unknown): void {
    const index = this.timers.findIndex((timer) => timer.id === handle);
    if (index >= 0) {
      this.timers.splice(index, 1);
    }
  }

  pendingCount(): number {
    return this.timers.length;
  }

  /** Advances time and runs every timer that becomes due (including reschedules). */
  advance(ms: number): void {
    const target = this.nowMs + ms;
    for (;;) {
      const due = this.timers
        .filter((timer) => timer.at <= target)
        .sort((left, right) => left.at - right.at || left.id - right.id)[0];
      if (!due) {
        break;
      }
      this.timers.splice(this.timers.indexOf(due), 1);
      this.nowMs = due.at;
      due.callback();
    }
    this.nowMs = target;
  }
}

export const sampleCapabilities: Capabilities = {
  commentAudiences: ['participants', 'internal'],
  maxCommentBytes: 16 * 1024,
};

export function plainBody(text: string): PlainBody {
  return { format: 'plain', text };
}

export function commentAudience(value: Audience): Audience {
  return value;
}
