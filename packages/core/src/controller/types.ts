/**
 * `@timelinekit/core/controller` — G0 headless contract.
 *
 * This subpath describes I/O orchestration (list, submit, status lookup) and
 * controller state. It may import types from the pure entry point; the pure
 * entry point must never import this subpath. The controller does not use DOM
 * APIs, but it does receive an `AbortSignal` from the host environment.
 *
 * T1 (TK-03/TK-04) implements the read-only viewer here. The submission state
 * machine (TK-10) remains a T3 deliverable: the public submission methods exist
 * so the contract does not change, but this version rejects them with
 * `TimelineSubmissionUnavailableError` instead of performing I/O.
 */

import type {
  Audience,
  Capabilities,
  PlainBody,
  Scope,
  SubmissionReceipt,
  SubmissionStatus,
  TimelineEntry,
  TimelineFilter,
  TimelinePage,
} from '../model.js';

/** Viewer context. `viewerKey` is a host-defined key used to detect session changes. */
export type TimelineContext = {
  scope: Scope;
  viewerKey: string;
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

/** Request to fetch one authorized page. `cursor` is opaque to the client. */
export type TimelineListRequest = {
  scope: Scope;
  filter: TimelineFilter;
  cursor?: string;
  limit: number;
  signal: AbortSignal;
};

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
  scope: Scope;
  submissionId: string;
  audience: Audience;
  body: PlainBody;
  signal: AbortSignal;
};

/** Request to look up the result of one logical submission. */
export type GetSubmissionStatusRequest = {
  scope: Scope;
  submissionId: string;
  signal: AbortSignal;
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
 * Rejection used by `submit`, `resolveSubmission`, and `retrySubmission` in
 * this version. It performs no provider I/O, does not create a `submissionId`,
 * and does not change the controller state. The frozen submission body and the
 * T3 state machine are intentionally absent.
 *
 * Callers must catch this rejection. Hosts that need posting keep using the
 * `TimelineProvider` contract directly until T3 provides the state machine.
 */
export class TimelineSubmissionUnavailableError extends Error {
  readonly code: ControllerUnsupportedCode = 'SUBMISSION_UNAVAILABLE';

  constructor() {
    super('Comment submission is not available in this read-only version.');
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
  readonly body: PlainBody | null;
  readonly receipt: SubmissionReceipt | null;
  readonly rejection: SubmissionRejection | null;
  readonly retryAfterMs: number | null;
  /**
   * True when the host must reconcile the logical submission manually, for
   * example after an invalid receipt. Automatic retry with a new ID is forbidden.
   */
  readonly reconciliationRequired: boolean;
};

/**
 * Read-only state snapshot. The controller never exposes its internal arrays;
 * `entries` is a frozen snapshot for the current display range.
 */
export type TimelineControllerState = {
  readonly context: TimelineContext;
  readonly filter: TimelineFilter;
  readonly phase: TimelineLoadPhase;
  readonly generations: TimelineGenerations;
  readonly entries: readonly TimelineEntry[];
  readonly nextCursor: string | null;
  readonly capabilities: Capabilities | null;
  /** Page-series ID, or `null` before the first successful page / after discard. */
  readonly viewId: string | null;
  readonly accessVersion: string | null;
  /** Sum of retained DTO JSON UTF-8 bytes, bounded by limits. */
  readonly retainedBytes: number;
  readonly pagination: TimelinePaginationState;
  /** Old entries are retained after a transient fetch failure. */
  readonly stale: boolean;
  readonly error: TimelineProviderError | null;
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
  readonly scope: Scope;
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
   * terminal result. Never called after `destroy()` completes.
   */
  onSubmissionDetached?: (info: SubmissionDetachedInfo) => void;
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

  /** Next page from the current cursor; at most one request at a time. */
  loadMore(): Promise<void>;

  /** Discards stale reads, display, drafts, and cursor; then starts the new scope. */
  setContext(context: TimelineContext): Promise<void>;

  /** Starts a new list generation; an unresolved submission stays tracked. */
  setFilter(filter: TimelineFilter): Promise<void>;

  /** Freezes the payload and submission ID, then submits. */
  submit(input: TimelineSubmitInput): Promise<void>;

  /** Queries an unresolved submission using the same submission ID. */
  resolveSubmission(): Promise<void>;

  /** Re-sends the stored payload with the same submission ID. */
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
