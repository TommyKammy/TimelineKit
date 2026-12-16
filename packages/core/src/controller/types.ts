/**
 * `@timelinekit/core/controller` — G0 headless contract.
 *
 * This subpath describes I/O orchestration (list, submit, status lookup) and
 * controller state. It may import types from the pure entry point; the pure
 * entry point must never import this subpath. The controller does not use DOM
 * APIs, but it does receive an `AbortSignal` from the host environment.
 *
 * T1 (TK-03/TK-04) implements the read-only viewer here. T3 (TK-10) implements
 * the comment submission state machine, including the frozen snapshot, same-ID
 * lookup/retry, terminal guards, generation discard, and optional automatic
 * status follow-up through an injected scheduler.
 */

import type {
  Audience,
  PlainBody,
  ReadonlyCapabilities,
  ReadonlyPlainBody,
  ReadonlyScope,
  ReadonlySubmissionReceipt,
  ReadonlyTimelineEntry,
  ReadonlyTimelineFilter,
  Scope,
  SubmissionStatus,
  TimelineFilter,
  TimelinePage,
} from '../model.js';

/** Viewer context. `viewerKey` is a host-defined key used to detect session changes. */
export type TimelineContext = {
  scope: Scope;
  viewerKey: string;
};

/** Deep-read-only view of {@link TimelineContext} returned in controller state. */
export type ReadonlyTimelineContext = {
  readonly scope: ReadonlyScope;
  readonly viewerKey: string;
};

export const PROVIDER_ERROR_CODES = Object.freeze([
  'ACCESS_DENIED',
  'SESSION_EXPIRED',
  'VIEW_CHANGED',
  'CURSOR_EXPIRED',
  'RATE_LIMITED',
  'UNAVAILABLE',
  'CONTRACT_INVALID',
  'IDEMPOTENCY_CONFLICT',
  'RECONCILIATION_REQUIRED',
] as const);
export type ProviderErrorCode = (typeof PROVIDER_ERROR_CODES)[number];

/**
 * Normalized provider failure. `message` is untrusted text, displayed as text
 * only, limited to `LIMITS.errorMessageBytesMax` UTF-8 bytes, and replaced by a
 * fixed fallback when longer or unsafe. Raw responses, stacks, and bodies are
 * never attached or echoed.
 */
export type TimelineProviderError = {
  name: 'TimelineProviderError';
  code: ProviderErrorCode;
  message: string;
  retryAfterMs?: number;
  diagnosticId?: string;
};

/** Deep-read-only view of {@link TimelineProviderError} returned in state. */
export type ReadonlyTimelineProviderError = {
  readonly name: 'TimelineProviderError';
  readonly code: ProviderErrorCode;
  readonly message: string;
  readonly retryAfterMs?: number;
  readonly diagnosticId?: string;
};

/** Request to fetch one authorized page. `cursor` is opaque to the client. */
export type TimelineListRequest = {
  readonly scope: ReadonlyScope;
  readonly filter: ReadonlyTimelineFilter;
  readonly cursor?: string;
  readonly limit: number;
  /** Live WebIDL abort signal; never deep-frozen or deep-read-only. */
  readonly signal: AbortSignal;
};

/** A fresh series starting at the authorized target, followed by older rows. */
export type TimelineAroundRequest = Omit<TimelineListRequest, 'cursor'> & {
  readonly entryId: string;
};

export type EntryTarget = {
  readonly entryId: string;
  readonly parentEntryId?: string;
  readonly projectionVersion?: number;
};

export type RevealResult =
  | { readonly status: 'shown'; readonly changed: boolean }
  | { readonly status: 'unavailable' | 'unsupported' | 'cancelled' | 'blocked' | 'failed' };

export type RevealOptions = {
  signal?: AbortSignal;
  focus?: boolean;
  highlight?: boolean;
  /** Explicitly allow a lookup outside the current v1 filter. */
  clearFilter?: boolean;
  /** Require a fresh authorized lookup even if the row is already visible. */
  revalidate?: boolean;
};

export type NewerResult = RevealResult | { readonly status: 'end' };
export type NewerOptions = { signal?: AbortSignal; parentEntryId?: string };

export interface NewerNavigation {
  showNewer(options?: NewerOptions): Promise<NewerResult>;
}

export interface TimelineNavigation {
  revealEntry(target: EntryTarget, options?: RevealOptions): Promise<RevealResult>;
  restorePosition(options?: { signal?: AbortSignal }): Promise<RevealResult>;
}

/**
 * Request to commit one logical comment submission.
 *
 * The controller captures `submissionId`, `audience`, and the frozen body at
 * submit time. The provider must not derive the actor from the payload; the
 * transport supplies credentials. The host normalizes line endings to LF and
 * fingerprints `scope`, `audience`, body format, and normalized text as a
 * fixed ordered UTF-8 sequence.
 */
export type SubmitCommentRequest = {
  readonly scope: ReadonlyScope;
  readonly submissionId: string;
  readonly audience: Audience;
  readonly body: ReadonlyPlainBody;
  /** Live WebIDL abort signal; never deep-frozen or deep-read-only. */
  readonly signal: AbortSignal;
};

/** Request to look up the result of one logical submission. */
export type GetSubmissionStatusRequest = {
  readonly scope: ReadonlyScope;
  readonly submissionId: string;
  /** Live WebIDL abort signal; never deep-frozen or deep-read-only. */
  readonly signal: AbortSignal;
};

/**
 * Host-owned provider boundary. A read-only provider implements `list` only.
 * A provider that offers comment posting must implement both `submitComment`
 * and `getSubmissionStatus`; the controller never invents a status result.
 * `Capabilities.commentAudiences` must be non-empty for posting to be enabled,
 * and the host must re-check the current permission when accepting a request.
 */
export interface TimelineProvider {
  list(request: TimelineListRequest): Promise<TimelinePage>;

  /** Optional. Apply the same authorization and filters as list. */
  listAround?(request: TimelineAroundRequest): Promise<TimelinePage>;

  /** Fresh window in host order, nearest newer entries followed by the anchor. */
  listNewer?(request: TimelineAroundRequest): Promise<{
    readonly page: TimelinePage;
    readonly hasNewer: boolean;
  }>;

  submitComment?(request: SubmitCommentRequest): Promise<SubmissionStatus>;

  getSubmissionStatus?(
    request: GetSubmissionStatusRequest,
  ): Promise<SubmissionStatus>;
}

/**
 * Narrowing helper for hosts and controller code: posting requires both
 * methods, not just `submitComment`.
 */
export type CommentingTimelineProvider = TimelineProvider & {
  submitComment: NonNullable<TimelineProvider['submitComment']>;
  getSubmissionStatus: NonNullable<TimelineProvider['getSubmissionStatus']>;
};

export const TIMELINE_LOAD_PHASES = Object.freeze([
  'idle',
  'loading',
  'ready',
  'error',
  'destroyed',
] as const);
export type TimelineLoadPhase = (typeof TIMELINE_LOAD_PHASES)[number];

export const SUBMISSION_PHASES = Object.freeze([
  'editing',
  'sending',
  'pending',
  'unknown',
  'committed',
  'rejected',
  'expired',
] as const);
export type SubmissionPhase = (typeof SUBMISSION_PHASES)[number];

/** `committed` and `rejected` never regress to `pending`, `unknown`, or `editing`. */
export const TERMINAL_SUBMISSION_PHASES = Object.freeze(['committed', 'rejected'] as const);
export type TerminalSubmissionPhase = (typeof TERMINAL_SUBMISSION_PHASES)[number];

/**
 * Internal contract violations surfaced as safe diagnostic codes. They are not
 * user-facing copy and never carry a payload. The public provider error remains
 * `CONTRACT_INVALID`; these codes let the host and tests distinguish causes.
 */
export const CONTROLLER_CONTRACT_VIOLATIONS = Object.freeze([
  /** The provider returned the same opaque cursor twice in one page series. */
  'CURSOR_REPEATED',
  /** A page broke viewId/accessVersion/projection ordering (new series required). */
  'PAGE_SERIES_BROKEN',
  /** Same entry ID and projectionVersion carried different content. */
  'PROJECTION_CONFLICT',
  /** A late response tried to move a terminal submission back to a non-terminal phase. */
  'SUBMISSION_TERMINAL_REGRESSION',
  /** Two terminal results for one submission disagree. */
  'SUBMISSION_TERMINAL_CONFLICT',
  /** A submit receipt or status value violated the response contract. */
  'SUBMISSION_RECEIPT_INVALID',
] as const);
export type ControllerContractViolation =
  (typeof CONTROLLER_CONTRACT_VIOLATIONS)[number];

/**
 * Operations that the built controller intentionally does not provide yet.
 * T1 is a read-only viewer; the submission state machine lands in T3.
 */
export const CONTROLLER_UNSUPPORTED_CODES = Object.freeze([
  'SUBMISSION_UNAVAILABLE',
] as const);
export type ControllerUnsupportedCode =
  (typeof CONTROLLER_UNSUPPORTED_CODES)[number];

/**
 * Rejection used by `submit` when the injected provider does not implement both
 * `submitComment` and `getSubmissionStatus`. This is a local configuration
 * condition: no provider I/O happens and no `submissionId` is created. Once a
 * commenting provider is configured, T3 implements the state machine and this
 * error is not used for request failures (those resolve with state instead).
 */
export class TimelineSubmissionUnavailableError extends Error {
  readonly code: ControllerUnsupportedCode = 'SUBMISSION_UNAVAILABLE';

  constructor() {
    super('Comment submission is unavailable: the provider does not implement submitComment and getSubmissionStatus.');
    this.name = 'TimelineSubmissionUnavailableError';
  }
}

/**
 * Monotonic generations used to discard late responses.
 *
 * - `list` advances on refresh/filter changes and guards list responses.
 * - `session` advances on scope/viewerKey changes and guards submit/status.
 * - `access` advances on access-context invalidation and guards both.
 *
 * Submit/status tracking is bound to the original scope and submission ID. A
 * list refresh alone must not detach or discard an unresolved submission.
 */
export type TimelineGenerations = {
  readonly session: number;
  readonly access: number;
  readonly list: number;
};

export type TimelinePaginationState = {
  readonly loadingMore: boolean;
  /**
   * True when the bounded empty-page auto-follow stopped (design limit: at
   * most three automatic follow-ups). The UI must offer an explicit action
   * instead of polling forever.
   */
  readonly autoFollowStopped: boolean;
  /**
   * Which window of the same page series is displayed.
   *
   * - `latest`: the display range starts at the newest confirmed row.
   * - `older`: the retention limit forced the display range to be replaced by
   *   a later page (`retentionLimit` entries or `maxRetainedBytes` reached).
   *   The UI must offer an explicit "newest" action; `loadMore` continues the
   *   same `viewId` / cursor series toward older history.
   *
   * Added in T1. Additive: G0 consumers never received a value.
   */
  readonly displayWindow: 'latest' | 'older';
  /**
   * True while the current display range is at or above the configured
   * retention limit. The next explicit `loadMore` replaces the range with the
   * next page of the same series instead of appending.
   *
   * Added in T1. Additive: G0 consumers never received a value.
   */
  readonly retentionReached: boolean;
};

export type SubmissionRejection = {
  /** Host-defined rejection code, treated as untrusted text. */
  code: string;
  /**
   * Host-defined message, treated as untrusted text. At most
   * `LIMITS.errorMessageBytesMax` UTF-8 bytes; longer or unsafe values use a
   * fixed fallback. The submitted body is never echoed.
   */
  message: string;
};

/** Deep-read-only view of {@link SubmissionRejection} returned in state. */
export type ReadonlySubmissionRejection = {
  readonly code: string;
  readonly message: string;
};

/**
 * Host-injected timing source for automatic submission-status follow-up.
 *
 * The controller never reads an ambient clock or installs its own timer. Without
 * a scheduler it performs no automatic lookups; hosts (and the standard element
 * in a browser) may supply one. The scheduler contract is deliberately small so
 * tests can use a deterministic fake clock: `now()` returns milliseconds,
 * `setTimeout` schedules one callback, and `clearTimeout` cancels it.
 */
export type TimelineSubmissionScheduler = {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
};

/**
 * State of the single unresolved submission that a controller may track.
 *
 * `body` is the frozen payload captured at submit time. It is present only
 * while the submission is unresolved (`sending`, `pending`, `unknown`), and
 * must be cleared when the submission reaches a terminal phase, when the
 * viewer key or scope changes, or when access is invalidated. It is sensitive
 * and must not be copied into DOM event details.
 */
export type SubmissionState = {
  readonly phase: SubmissionPhase;
  readonly audience: Audience;
  readonly submissionId: string | null;
  readonly body: ReadonlyPlainBody | null;
  readonly receipt: ReadonlySubmissionReceipt | null;
  readonly rejection: ReadonlySubmissionRejection | null;
  readonly retryAfterMs: number | null;
  /**
   * True when the host must reconcile the logical submission manually, for
   * example after an invalid receipt. Automatic retry with a new ID is forbidden.
   */
  readonly reconciliationRequired: boolean;
  /**
   * Safe, normalized provider error from the latest submit or status request
   * (for example `UNAVAILABLE` after a lost response). It never contains a raw
   * response, stack, or body. The list error remains in
   * `TimelineControllerState.error`; this field describes the submission only.
   *
   * Added in T3. Additive: T1/T2 consumers never received a value.
   */
  readonly error: ReadonlyTimelineProviderError | null;
  /**
   * True while a `getSubmissionStatus` request is in flight. A concurrent
   * status lookup is suppressed; one submit request and one status request may
   * be in flight at the same time.
   *
   * Added in T3. Additive.
   */
  readonly checking: boolean;
  /**
   * Automatic status lookups already performed for the current logical
   * submission (bounded by `LIMITS.statusPollMax`). Manual
   * `resolveSubmission()` calls are not included and are not limited.
   *
   * Added in T3. Additive.
   */
  readonly autoFollowCount: number;
  /**
   * True when automatic status follow-up stopped (three automatic attempts, or
   * a state that needs host reconciliation). Manual `resolveSubmission()`
   * remains available for pending/unknown while the submission is unresolved.
   *
   * Added in T3. Additive.
   */
  readonly autoFollowStopped: boolean;
};

/**
 * Read-only state snapshot. The controller never exposes its internal arrays;
 * `entries` is a frozen snapshot for the current display range.
 */
export type TimelineControllerState = {
  readonly context: ReadonlyTimelineContext;
  readonly filter: ReadonlyTimelineFilter;
  readonly phase: TimelineLoadPhase;
  readonly generations: TimelineGenerations;
  readonly entries: readonly ReadonlyTimelineEntry[];
  readonly nextCursor: string | null;
  readonly capabilities: ReadonlyCapabilities | null;
  /** Page-series ID, or `null` before the first successful page / after discard. */
  readonly viewId: string | null;
  readonly accessVersion: string | null;
  /** Sum of retained DTO JSON UTF-8 bytes, bounded by limits. */
  readonly retainedBytes: number;
  readonly pagination: TimelinePaginationState;
  /** Old entries are retained after a transient fetch failure. */
  readonly stale: boolean;
  readonly error: ReadonlyTimelineProviderError | null;
  readonly contractViolation: ControllerContractViolation | null;
  readonly submission: SubmissionState;
};

export type TimelineSubmitInput = {
  audience: Audience;
  body: PlainBody;
};

export type InvalidateReason = 'access' | 'data';

export type InvalidateInput = {
  reason: InvalidateReason;
};

export type SubmissionDetachedReason = 'context-change' | 'access' | 'destroy';

/** Deliberately excludes the body. Host owns any later reconciliation. */
export type SubmissionDetachedInfo = {
  readonly scope: ReadonlyScope;
  readonly submissionId: string;
  readonly reason: SubmissionDetachedReason;
};

export type TimelineStateListener = (state: TimelineControllerState) => void;

export type TimelineControllerOptions = {
  provider: TimelineProvider;
  context: TimelineContext;
  /**
   * Host-injected identity generator (for example `crypto.randomUUID`).
   * Required even for a read-only controller so that enabling posting never
   * silently falls back to a clock or random dependency inside the library.
   */
  createSubmissionId: () => string;
  filter?: TimelineFilter;
  /**
   * Requested first-page size and upper bound for `loadMore`; defaults are in
   * `LIMITS`. The effective request limit is
   * `min(pageSize, retentionLimit)` so a smaller retention budget never makes
   * a conforming provider response invalid.
   */
  pageSize?: number;
  /** Maximum retained entries; defaults are in `LIMITS`. */
  retentionLimit?: number;
  /**
   * Maximum retained DTO bytes. Defaults to `LIMITS.retainedDtoBytesMax` and
   * must be between `LIMITS.pageResponseBytesMax` and
   * `LIMITS.retainedDtoBytesMax`; smaller values cannot hold a legal page.
   */
  maxRetainedBytes?: number;
  /**
   * Called at most once when an unresolved submission is detached without a
   * terminal result. Never called after `destroy()` completes. It receives the
   * submission's original scope and ID only, never the frozen body.
   */
  onSubmissionDetached?: (info: SubmissionDetachedInfo) => void;
  /**
   * Optional scheduler for automatic status follow-up after a submission is
   * `pending` or `unknown`. Without it the controller performs no automatic
   * lookups (`resolveSubmission()` stays manual). The standard element supplies
   * a browser scheduler.
   */
  submissionScheduler?: TimelineSubmissionScheduler;
  /**
   * Minimum delay in milliseconds between automatic status lookups. Defaults to
   * 2000. A provider `retryAfterMs` always wins when it is longer. Manual
   * lookups are not throttled by this option.
   */
  submissionPollIntervalMs?: number;
};

/**
 * Headless controller contract.
 *
 * `refresh()` starts the first fetch; construction does not perform I/O.
 * `destroy()` is idempotent and stops callbacks and user-facing notifications.
 */
export interface TimelineController {
  getState(): TimelineControllerState;

  subscribe(listener: TimelineStateListener): () => void;

  /** New first page; on success replaces the current display range. */
  refresh(): Promise<void>;

  /** Navigate atomically to an anchor, or to the filtered first page for a null anchor. */
  loadAround(target: EntryTarget | null, filter: TimelineFilter, signal: AbortSignal):
    Promise<'ready' | Exclude<RevealResult['status'], 'shown'>>;

  /** Available for a retained historical range with a usable boundary. */
  canShowNewer(): boolean;
  showNewer(options?: NewerOptions): Promise<NewerResult>;

  /** Next page from the current cursor; at most one request at a time. */
  loadMore(): Promise<void>;

  /** Discards stale reads, display, drafts, and cursor; then starts the new scope. */
  setContext(context: TimelineContext): Promise<void>;

  /** Starts a new list generation; an unresolved submission stays tracked. */
  setFilter(filter: TimelineFilter): Promise<void>;

  /**
   * Freezes a normalized (LF) copy of the payload and one submission ID, then
   * submits. A second submit while a submission is unresolved resolves without
   * I/O and without a new ID. Local invalid input rejects with `TypeError`;
   * provider and contract failures resolve and are reported through
   * `submission` / `error` / `contractViolation`.
   */
  submit(input: TimelineSubmitInput): Promise<void>;

  /**
   * Queries an unresolved submission using the same submission ID. Concurrent
   * status lookups are suppressed. Provider and contract failures resolve and
   * are reported through state; terminal phases never regress.
   */
  resolveSubmission(): Promise<void>;

  /**
   * Looks up the stored submission first. Only a lookup result of `unknown`
   * allows an explicit re-send of the stored payload with the same submission
   * ID; `pending` is never re-sent. A new ID is never generated here.
   */
  retrySubmission(): Promise<void>;

  /**
   * `access` discards entries, cursor, capabilities, drafts, and the frozen
   * submission body, then stops operations; `data` marks refreshable state
   * without discarding content.
   */
  invalidate(input: InvalidateInput): void;

  destroy(): void;
}

/** Contract for the T1 factory. */
export type CreateTimelineController = (
  options: TimelineControllerOptions,
) => TimelineController;
