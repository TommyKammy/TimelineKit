/**
 * Headless timeline controller.
 *
 * T1 implements the read-only list series. T3 adds the comment submission state
 * machine. The controller performs I/O only through the injected provider and
 * never fetches, touches the DOM, reads an ambient clock, or uses randomness.
 * Late provider results are discarded by internal request serials and
 * submission generations even when the provider ignores the abort signal.
 * Automatic status follow-up is optional and requires an injected scheduler.
 */

import {
  AUDIENCES,
  LIMITS,
  type Audience,
  type Capabilities,
  type PlainBody,
  type Scope,
  type SubmissionReceipt,
  type SubmissionStatus,
  type TimelineEntry,
  type TimelineFilter,
  type TimelinePage,
} from '../model.js';
import { createNavigationLookup } from './navigation.js';
import { validateSubmissionStatus, validateTimelinePage } from '../validate.js';
import {
  canonicalJson,
  codePointLength,
  deepFreeze,
  hasControlCharacters,
  hasOnlyValidUnicode,
  isPlainObject,
  jsonUtf8ByteLength,
  utf8ByteLength,
} from '../internal/json.js';
import {
  PROVIDER_ERROR_CODES,
  TimelineSubmissionUnavailableError,
  type ControllerContractViolation,
  type NewerOptions, type NewerResult,
  type EntryTarget,
  type GetSubmissionStatusRequest,
  type InvalidateInput,
  type ProviderErrorCode,
  type SubmissionDetachedInfo,
  type SubmissionDetachedReason,
  type SubmissionState,
  type SubmitCommentRequest,
  type TimelineContext,
  type TimelineController,
  type TimelineControllerOptions,
  type TimelineControllerState,
  type TimelineGenerations,
  type TimelineListRequest,
  type TimelinePaginationState,
  type TimelineProviderError,
  type TimelineStateListener,
  type TimelineSubmitInput,
  type TimelineSubmissionScheduler,
} from './types.js';

const EMPTY_ENTRIES: readonly TimelineEntry[] = Object.freeze([]);

const FALLBACK_MESSAGE = 'The timeline request failed.';
const CONTRACT_MESSAGE = 'The timeline response did not satisfy the contract.';
const REJECTION_FALLBACK_MESSAGE = 'The comment was rejected.';

const TERMINAL_PHASES: ReadonlySet<string> = new Set(['committed', 'rejected']);

type EntryIndex = Map<string, { version: number; canonical: string }>;

/** Handles captured before host code runs; teardown happens after commit. */
type DetachedSubmissionWork = {
  readonly submission: AbortController | null;
  readonly status: AbortController | null;
  readonly timer: unknown;
};

type ListOutcome =
  | { readonly token: number; readonly ok: true; readonly page: unknown }
  | { readonly token: number; readonly ok: false; readonly error: unknown };

type PageMerge =
  | {
      readonly kind: 'append';
      readonly entries: readonly TimelineEntry[];
      readonly bytes: number;
      readonly added: readonly TimelineEntry[];
      readonly displayWindow: 'latest' | 'older';
      readonly retentionReached: boolean;
    }
  | {
      readonly kind: 'replace';
      readonly entries: readonly TimelineEntry[];
      readonly bytes: number;
      readonly displayWindow: 'older';
      readonly retentionReached: boolean;
    }
  | { readonly kind: 'overflow' }
  | { readonly kind: 'conflict'; readonly violation: ControllerContractViolation };

function ownValue(value: unknown, key: string): unknown {
  if (!isPlainObject(value)) {
    return undefined;
  }
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

/** Reads a provider member, including class prototype methods. Host code is trusted here. */
function memberValue(value: unknown, key: string): unknown {
  if (
    value === null ||
    (typeof value !== 'object' && typeof value !== 'function')
  ) {
    return undefined;
  }
  return (value as Record<string, unknown>)[key];
}

function isIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    codePointLength(value) <= LIMITS.identifierCharsMax &&
    hasOnlyValidUnicode(value) &&
    !hasControlCharacters(value)
  );
}

function normalizeScope(value: unknown): Scope {
  const tenantId = ownValue(value, 'tenantId');
  const subject = ownValue(value, 'subject');
  const type = ownValue(subject, 'type');
  const id = ownValue(subject, 'id');
  if (
    !isIdentifier(tenantId) ||
    !isIdentifier(type) ||
    !isIdentifier(id)
  ) {
    throw new TypeError('context.scope is not a valid Scope');
  }
  return deepFreeze({ tenantId, subject: { type, id } });
}

function normalizeContext(value: unknown): TimelineContext {
  if (!isPlainObject(value)) {
    throw new TypeError('context must be a plain object');
  }
  const viewerKey = ownValue(value, 'viewerKey');
  if (
    typeof viewerKey !== 'string' ||
    viewerKey.length === 0 ||
    !hasOnlyValidUnicode(viewerKey) ||
    hasControlCharacters(viewerKey)
  ) {
    throw new TypeError('context.viewerKey must be a non-empty string');
  }
  return deepFreeze({
    scope: normalizeScope(ownValue(value, 'scope')),
    viewerKey,
  });
}

function contextEquals(left: TimelineContext, right: TimelineContext): boolean {
  return (
    left.viewerKey === right.viewerKey &&
    left.scope.tenantId === right.scope.tenantId &&
    left.scope.subject.type === right.scope.subject.type &&
    left.scope.subject.id === right.scope.subject.id
  );
}

function normalizeFilter(value: unknown): TimelineFilter {
  if (value === undefined) {
    return deepFreeze({});
  }
  if (!isPlainObject(value)) {
    throw new TypeError('filter must be a plain object');
  }
  const eventTypes = ownValue(value, 'eventTypes');
  if (eventTypes === undefined) {
    return deepFreeze({});
  }
  if (!Array.isArray(eventTypes)) {
    throw new TypeError('filter.eventTypes must be an array');
  }
  const unique = new Set<string>();
  for (const eventType of eventTypes) {
    if (!isIdentifier(eventType)) {
      throw new TypeError('filter.eventTypes must contain identifiers');
    }
    unique.add(eventType);
  }
  if (unique.size > LIMITS.filterEventTypesMax) {
    throw new TypeError('filter contains too many event types');
  }
  if (unique.size === 0) {
    return deepFreeze({});
  }
  return deepFreeze({
    eventTypes: [...unique].sort(),
  });
}

function filterKey(filter: TimelineFilter): string {
  return filter.eventTypes ? filter.eventTypes.join('\u0000') : '';
}

function readLimit(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
  name: string,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    throw new TypeError(`${name} must be an integer within its supported LIMITS range`);
  }
  return value;
}

function initialSubmissionState(): SubmissionState {
  return deepFreeze({
    phase: 'editing',
    audience: 'internal',
    submissionId: null,
    body: null,
    receipt: null,
    rejection: null,
    retryAfterMs: null,
    reconciliationRequired: false,
    error: null,
    checking: false,
    autoFollowCount: 0,
    autoFollowStopped: false,
  });
}

function isUnresolvedSubmission(submission: SubmissionState): boolean {
  return (
    submission.submissionId !== null &&
    (submission.phase === 'sending' ||
      submission.phase === 'pending' ||
      submission.phase === 'unknown')
  );
}

function isTerminalSubmission(submission: SubmissionState): boolean {
  return TERMINAL_PHASES.has(submission.phase);
}

/** CRLF / CR -> LF. The text is otherwise preserved verbatim (no trim). */
function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

function normalizeSubmitInput(
  input: unknown,
  capabilities: Capabilities | null,
): { audience: Audience; body: PlainBody } {
  if (!isPlainObject(input)) {
    throw new TypeError('submit input must be a plain object');
  }
  const audience = ownValue(input, 'audience');
  if (
    typeof audience !== 'string' ||
    !(AUDIENCES as readonly string[]).includes(audience)
  ) {
    throw new TypeError('submit.audience must be "participants" or "internal"');
  }
  const body = ownValue(input, 'body');
  if (!isPlainObject(body)) {
    throw new TypeError('submit.body must be a plain object');
  }
  if (ownValue(body, 'format') !== 'plain') {
    throw new TypeError('submit.body.format must be "plain"');
  }
  const rawText = ownValue(body, 'text');
  if (typeof rawText !== 'string') {
    throw new TypeError('submit.body.text must be a string');
  }
  if (!hasOnlyValidUnicode(rawText)) {
    throw new TypeError('submit.body.text must be valid Unicode text');
  }
  const text = normalizeLineEndings(rawText);
  if (text.trim().length === 0) {
    throw new TypeError('submit.body.text must not be empty or whitespace only');
  }
  // Fail closed: submission requires the current capability hints. This is a
  // UI hint for authorization, not a substitute for the host's per-request
  // check, but the SDK must not start a logical submission before it knows the
  // record's posting surface.
  if (capabilities === null) {
    throw new TypeError('capabilities are not loaded; refresh before submitting');
  }
  if (!capabilities.commentAudiences.includes(audience as Audience)) {
    throw new TypeError('submit.audience is not offered by the current capabilities');
  }
  if (capabilities.maxCommentBytes <= 0) {
    throw new TypeError('comment submission is not offered by the current capabilities');
  }
  const limit = Math.min(LIMITS.plainTextBytesMax, capabilities.maxCommentBytes);
  if (utf8ByteLength(text) > limit) {
    throw new TypeError('submit.body.text exceeds the maximum comment size');
  }
  return {
    audience: audience as Audience,
    body: deepFreeze({ format: 'plain', text }) as PlainBody,
  };
}

function receiptsEqual(
  left: SubmissionReceipt | null,
  right: SubmissionReceipt,
): boolean {
  return left !== null && canonicalJson(left) === canonicalJson(right);
}

function normalizeRejection(
  code: string,
  message: string,
): { code: string; message: string } {
  const safeCode =
    code.length > 0 &&
    codePointLength(code) <= LIMITS.identifierCharsMax &&
    hasOnlyValidUnicode(code) &&
    !hasControlCharacters(code)
      ? code
      : 'REJECTED';
  const safeMessage =
    message.length > 0 &&
    hasOnlyValidUnicode(message) &&
    utf8ByteLength(message) <= LIMITS.errorMessageBytesMax
      ? message
      : REJECTION_FALLBACK_MESSAGE;
  return { code: safeCode, message: safeMessage };
}

function readScheduler(value: unknown): TimelineSubmissionScheduler | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    value === null ||
    (typeof value !== 'object' && typeof value !== 'function') ||
    typeof memberValue(value, 'now') !== 'function' ||
    typeof memberValue(value, 'setTimeout') !== 'function' ||
    typeof memberValue(value, 'clearTimeout') !== 'function'
  ) {
    throw new TypeError('submissionScheduler must provide now, setTimeout, and clearTimeout');
  }
  const scheduler = value as TimelineSubmissionScheduler;
  return {
    now: () => scheduler.now(),
    setTimeout: (callback, delayMs) =>
      scheduler.setTimeout(callback, delayMs),
    clearTimeout: (handle) => scheduler.clearTimeout(handle),
  };
}

function errorMember(value: object, key: string): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && 'value' in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function normalizeProviderError(error: unknown): TimelineProviderError {
  let code: ProviderErrorCode = 'UNAVAILABLE';
  let message = FALLBACK_MESSAGE;
  let retryAfterMs: number | undefined;
  let diagnosticId: string | undefined;
  if (error !== null && typeof error === 'object') {
    const rawCode = errorMember(error, 'code');
    const isProviderError = errorMember(error, 'name') === 'TimelineProviderError';
    if (
      typeof rawCode === 'string' &&
      (PROVIDER_ERROR_CODES as readonly string[]).includes(rawCode)
    ) {
      code = rawCode as ProviderErrorCode;
    }
    const rawMessage = errorMember(error, 'message');
    if (
      isProviderError &&
      typeof rawMessage === 'string' &&
      rawMessage.length > 0 &&
      hasOnlyValidUnicode(rawMessage) &&
      !hasControlCharacters(rawMessage) &&
      utf8ByteLength(rawMessage) <= LIMITS.errorMessageBytesMax
    ) {
      message = rawMessage;
    }
    const rawRetryAfter = errorMember(error, 'retryAfterMs');
    if (
      typeof rawRetryAfter === 'number' &&
      Number.isSafeInteger(rawRetryAfter) &&
      rawRetryAfter >= 0
    ) {
      retryAfterMs = rawRetryAfter;
    }
    const rawDiagnostic = errorMember(error, 'diagnosticId');
    if (isIdentifier(rawDiagnostic)) {
      diagnosticId = rawDiagnostic;
    }
  }
  const normalized: TimelineProviderError = {
    name: 'TimelineProviderError',
    code,
    message,
  };
  if (retryAfterMs !== undefined) {
    normalized.retryAfterMs = retryAfterMs;
  }
  if (diagnosticId !== undefined) {
    normalized.diagnosticId = diagnosticId;
  }
  return deepFreeze(normalized);
}

function contractError(): TimelineProviderError {
  return deepFreeze({
    name: 'TimelineProviderError',
    code: 'CONTRACT_INVALID',
    message: CONTRACT_MESSAGE,
  });
}

function resetPagination(): TimelinePaginationState {
  return deepFreeze({
    loadingMore: false,
    autoFollowStopped: false,
    displayWindow: 'latest',
    retentionReached: false,
  });
}

function sumEntryBytes(entries: readonly TimelineEntry[]): number {
  let bytes = 0;
  for (const entry of entries) {
    bytes += jsonUtf8ByteLength(entry);
  }
  return bytes;
}

function violationForPage(issues: readonly { code: string }[]): ControllerContractViolation {
  return issues.some((issue) => issue.code === 'PROJECTION_CONFLICT')
    ? 'PROJECTION_CONFLICT'
    : 'PAGE_SERIES_BROKEN';
}

// The cache and scheduler regression probes use reflection on a few TS-private
// members. Keep their names stable while allowing native private names elsewhere.
class HeadlessTimelineController implements TimelineController {
  readonly #navigation: ReturnType<typeof createNavigationLookup>;
  readonly #listCall: (request: TimelineListRequest) => Promise<unknown>;

  readonly #submitCall:
    | ((request: SubmitCommentRequest) => Promise<unknown>)
    | null;

  readonly #statusCall:
    | ((request: GetSubmissionStatusRequest) => Promise<unknown>)
    | null;

  readonly #createSubmissionId: () => string;

  readonly #pageSize: number;

  readonly #retentionLimit: number;

  readonly #maxRetainedBytes: number;

  readonly #onSubmissionDetached:
    | ((info: SubmissionDetachedInfo) => void)
    | undefined;

  readonly #submissionScheduler: TimelineSubmissionScheduler | undefined;

  readonly #submissionPollIntervalMs: number;

  readonly #listeners = new Set<TimelineStateListener>();

  #state: TimelineControllerState;

  private entryIndex: EntryIndex = new Map();

  private seenCursors = new Set<string>();

  /**
   * Access-version comparison baseline.
   *
   * `state.accessVersion` is display state and is cleared whenever the display
   * range is discarded. The comparison baseline has a longer life: it survives
   * a new list series for the same scope (filter change, page-series recovery,
   * first-page contract failure) so a new first page cannot silently introduce
   * a different disclosure context. It is reset only when the scope/access
   * context itself is replaced or explicitly discarded, and when destroyed.
   */
  #accessBaseline: string | null = null;

  #requestSerial = 0;

  /** Monotonic token for one list operation, including its recovery fetches. */
  #operationSerial = 0;
  #dataRevision = 0;

  #activeAbort: AbortController | null = null;

  #destroyed = false;

  /**
   * Submission work is bound to one logical submission attempt: the frozen
   * scope/ID, a generation, and separate submit/status request serials. A
   * context or access discard bumps the generation so late results cannot
   * resurrect a discarded body or result.
   */
  private submissionEpoch = 0;

  #submitSerial = 0;

  #statusSerial = 0;

  #submitInFlight = false;

  #statusInFlight = false;

  /** True while a host ID generator runs; re-entrant submits are ignored. */
  #submissionStarting = false;

  #submissionAbort: AbortController | null = null;

  #statusAbort: AbortController | null = null;

  #submissionScope: Scope | null = null;

  #detachedSubmissionId: string | null = null;

  private autoTimerHandle: unknown = null;

  #autoTimerToken = 0;

  constructor(options: TimelineControllerOptions) {
    const optionRecord: unknown = options;
    if (!isPlainObject(optionRecord)) {
      throw new TypeError('options must be a plain object');
    }
    const provider = ownValue(optionRecord, 'provider');
    if (
      provider === null ||
      (typeof provider !== 'object' && typeof provider !== 'function')
    ) {
      throw new TypeError('options.provider must be a TimelineProvider');
    }
    const list = memberValue(provider, 'list');
    if (typeof list !== 'function') {
      throw new TypeError('options.provider.list must be a function');
    }
    this.#listCall = (request: TimelineListRequest): Promise<unknown> =>
      (list as (this: unknown, request: TimelineListRequest) => Promise<unknown>).call(
        provider,
        request,
      );
    this.#navigation = createNavigationLookup(options.provider, () => this.invalidate({ reason: 'access' }));
    const submitComment = memberValue(provider, 'submitComment');
    const getSubmissionStatus = memberValue(provider, 'getSubmissionStatus');
    this.#submitCall =
      typeof submitComment === 'function' && typeof getSubmissionStatus === 'function'
        ? (request: SubmitCommentRequest): Promise<unknown> =>
            (
              submitComment as (
                this: unknown,
                request: SubmitCommentRequest,
              ) => Promise<unknown>
            ).call(provider, request)
        : null;
    this.#statusCall =
      typeof getSubmissionStatus === 'function' && typeof submitComment === 'function'
        ? (request: GetSubmissionStatusRequest): Promise<unknown> =>
            (
              getSubmissionStatus as (
                this: unknown,
                request: GetSubmissionStatusRequest,
              ) => Promise<unknown>
            ).call(provider, request)
        : null;

    const context = normalizeContext(ownValue(optionRecord, 'context'));
    const filter = normalizeFilter(ownValue(optionRecord, 'filter'));
    const createSubmissionId = ownValue(optionRecord, 'createSubmissionId');
    if (typeof createSubmissionId !== 'function') {
      throw new TypeError('options.createSubmissionId must be a function');
    }
    this.#createSubmissionId = createSubmissionId as () => string;
    this.#submissionScheduler = readScheduler(
      ownValue(optionRecord, 'submissionScheduler'),
    );
    this.#submissionPollIntervalMs = readLimit(
      ownValue(optionRecord, 'submissionPollIntervalMs'),
      2000,
      0,
      600_000,
      'submissionPollIntervalMs',
    );
    const detach = ownValue(optionRecord, 'onSubmissionDetached');
    if (detach !== undefined && typeof detach !== 'function') {
      throw new TypeError('options.onSubmissionDetached must be a function');
    }
    this.#onSubmissionDetached = detach as
      | ((info: SubmissionDetachedInfo) => void)
      | undefined;
    this.#pageSize = readLimit(
      ownValue(optionRecord, 'pageSize'),
      LIMITS.pageSizeDefault,
      1,
      LIMITS.pageSizeMax,
      'pageSize',
    );
    this.#retentionLimit = readLimit(
      ownValue(optionRecord, 'retentionLimit'),
      LIMITS.retainedEntriesMax,
      1,
      LIMITS.retainedEntriesMax,
      'retentionLimit',
    );
    this.#maxRetainedBytes = readLimit(
      ownValue(optionRecord, 'maxRetainedBytes'),
      LIMITS.retainedDtoBytesMax,
      LIMITS.pageResponseBytesMax,
      LIMITS.retainedDtoBytesMax,
      'maxRetainedBytes',
    );

    this.#state = Object.freeze({
      context,
      filter,
      phase: 'idle',
      generations: deepFreeze({ session: 0, access: 0, list: 0 }),
      entries: EMPTY_ENTRIES,
      nextCursor: null,
      capabilities: null,
      viewId: null,
      accessVersion: null,
      retainedBytes: 0,
      pagination: resetPagination(),
      stale: false,
      error: null,
      contractViolation: null,
      submission: initialSubmissionState(),
    });
  }

  getState(): TimelineControllerState {
    return this.#state;
  }

  subscribe(listener: TimelineStateListener): () => void {
    if (this.#destroyed || typeof listener !== 'function') {
      return () => undefined;
    }
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async refresh(): Promise<void> {
    if (this.#destroyed) {
      return;
    }
    const operation = this.#nextOperation();
    const previousRequest = this.#detachActiveRequest();
    // Commit the new list generation before any host abort listener can run.
    this.#commit({
      phase: 'loading',
      generations: this.#generations({ list: 1 }),
      error: null,
      contractViolation: null,
      pagination: this.#pagination({
        loadingMore: false,
        autoFollowStopped: false,
      }),
    });
    this.#abortListRequest(previousRequest);
    if (!this.#isOperationCurrent(operation)) {
      return;
    }
    this.#notify();
    if (!this.#isOperationCurrent(operation)) {
      return;
    }
    await this.#fetchFirstPageSeries(operation, true);
  }

  #end: string | null = null;

  canShowNewer() {
    const state = this.#state;
    return !this.#destroyed && state.pagination.displayWindow === 'older' && !state.stale &&
      this.#effectivePageSize() >= 2 && this.#navigation.supportsNewer() &&
      state.entries[0]?.contentState === 'visible' && state.entries[0].id !== this.#end;
  }

  async showNewer({ signal = new AbortController().signal, parentEntryId }: NewerOptions = {}): Promise<NewerResult> {
    if (this.#destroyed || signal.aborted) return { status: 'cancelled' };
    if (parentEntryId !== undefined || !this.#navigation.supportsNewer() || this.#effectivePageSize() < 2)
      return { status: 'unsupported' };
    const { entries, filter } = this.#state;
    if (!this.canShowNewer()) return { status: this.#end && entries[0]?.id === this.#end ? 'end' : 'unavailable' };
    const first = entries[0]!;
    const status = await this.#loadWindow({ entryId: first.id, projectionVersion: first.projectionVersion }, filter, signal, true);
    if (status !== 'ready') return { status };
    return this.#state.entries === entries ? { status: 'end' } : { status: 'shown', changed: false };
  }

  loadAround(target: EntryTarget | null, filter: TimelineFilter, signal: AbortSignal) {
    return this.#loadWindow(target, filter, signal, false);
  }

  async #loadWindow(target: EntryTarget | null, filter: TimelineFilter, signal: AbortSignal, newer: boolean) {
    if (this.#destroyed || signal.aborted) return 'cancelled' as const;
    const { accessVersion, context, pagination, phase } = this.#state;
    const revision = this.#dataRevision;
    if (phase === 'loading' || pagination.loadingMore) return 'blocked' as const;
    if (!accessVersion || (target !== null && !isIdentifier(target.entryId))) return 'unavailable' as const;
    const normalized = normalizeFilter(filter);
    const operation = this.#nextOperation();
    if (target === null) {
      // Keep the current window usable while a missing/empty origin is restored.
      // The provider can ignore abort, so guard the commit as well as the request.
      const cancelled = () => signal.aborted || revision !== this.#dataRevision;
      const ready = await this.#fetchFirstPageSeries(operation, false, { filter: normalized, signal, cancelled });
      if (cancelled() || !this.#isOperationCurrent(operation)) return 'cancelled' as const;
      return ready ? 'ready' as const : 'failed' as const;
    }
    const previous = this.#detachActiveRequest();
    const abort = new AbortController();
    this.#activeAbort = abort;
    const cancel = () => abort.abort();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      this.#abortListRequest(previous);
      if (abort.signal.aborted) return 'cancelled' as const;
      const result = await this.#navigation.around(
        { scope: context.scope, filter: normalized, limit: this.#effectivePageSize() },
        target, accessVersion, { signal: abort.signal, newer },
      );
      if (abort.signal.aborted || !this.#isOperationCurrent(operation)) return 'cancelled' as const;
      if (revision !== this.#dataRevision) return 'cancelled' as const;
      if (result.status !== 'ready') return result.status;
      const page = result.page;
      if (sumEntryBytes(page.entries) > this.#maxRetainedBytes) return 'failed' as const;
      if (newer) {
        if (page.viewId === this.#state.viewId || (page.nextCursor && this.seenCursors.has(page.nextCursor)) ||
            page.entries.slice(0, -1).some(row => this.#state.entries.some(old => old.id === row.id)))
          return 'failed' as const;
        if (page.entries.length === 1) {
          this.#end = target.entryId;
          this.#notify();
          return this.#isOperationCurrent(operation) ? 'ready' as const : 'cancelled' as const;
        }
      }
      this.#end = newer && !result.hasNewer ? page.entries[0]!.id : null;
      this.#commit({ filter: normalized, generations: this.#generations({ list: 1 }) });
      this.#acceptFirstPage(operation, page, false, new Set(page.nextCursor ? [page.nextCursor] : []), 'older');
      return this.#isOperationCurrent(operation) ? 'ready' as const : 'cancelled' as const;
    } finally {
      signal.removeEventListener('abort', cancel);
      if (this.#activeAbort === abort) this.#activeAbort = null;
    }
  }

  async loadMore(): Promise<void> {
    if (this.#destroyed) {
      return;
    }
    const state = this.#state;
    if (
      state.pagination.loadingMore ||
      state.phase === 'loading' ||
      state.nextCursor === null
    ) {
      return;
    }
    const operation = this.#nextOperation();
    const previousRequest = this.#detachActiveRequest();
    this.#commit({
      error: null,
      contractViolation: null,
      pagination: this.#pagination({
        loadingMore: true,
        autoFollowStopped: false,
      }),
    });
    this.#abortListRequest(previousRequest);
    if (!this.#isOperationCurrent(operation)) {
      return;
    }
    const startCursor = state.nextCursor;
    // Cursors discovered by this attempt stay in this small request-local
    // overlay until a page is committed. The committed history is neither
    // copied per call nor mutated by a failed/superseded attempt: a transient
    // failure must not make the next retry look like a cycle. Cycle detection
    // still covers the complete committed history plus this overlay.
    const newCursors = new Set<string>();
    newCursors.add(startCursor);
    this.#notify();
    if (!this.#isOperationCurrent(operation)) {
      return;
    }
    let cursor: string = startCursor;
    let followCount = 0;
    for (;;) {
      if (!this.#isOperationCurrent(operation)) {
        return;
      }
      const outcome = await this.#requestPage(operation, cursor);
      if (
        !this.#isCurrent(outcome.token) ||
        !this.#isOperationCurrent(operation)
      ) {
        return;
      }
      if (!outcome.ok) {
        await this.#handleListError(operation, outcome.error, false, true);
        return;
      }
      const validated = this.#validatePage(outcome.page);
      if (validated === null) {
        await this.#seriesBroken(operation, 'PAGE_SERIES_BROKEN', true);
        return;
      }
      if (!validated.ok) {
        await this.#seriesBroken(
          operation,
          violationForPage(validated.issues),
          true,
        );
        return;
      }
      const page = validated.value;
      // Access is compared before viewId. A page can change both at once, and
      // the access context must be discarded/re-fetched (with detach) rather
      // than being rejected as a mere series break.
      if (
        this.#state.accessVersion !== null &&
        page.accessVersion !== this.#state.accessVersion
      ) {
        await this.#recoverAccess(operation, true);
        return;
      }
      if (this.#state.viewId !== null && page.viewId !== this.#state.viewId) {
        await this.#seriesBroken(operation, 'PAGE_SERIES_BROKEN', true);
        return;
      }
      if (
        page.nextCursor !== null &&
        this.#isCursorSeen(page.nextCursor, newCursors)
      ) {
        this.#cursorRepeated(operation);
        return;
      }
      if (page.nextCursor !== null) {
        newCursors.add(page.nextCursor);
      }
      if (
        page.entries.length === 0 &&
        page.nextCursor !== null &&
        followCount < LIMITS.emptyPageAutoFollowMax
      ) {
        followCount += 1;
        cursor = page.nextCursor;
        continue;
      }
      const merge = this.#mergePage(page);
      if (merge.kind === 'conflict') {
        await this.#seriesBroken(operation, merge.violation, true);
        return;
      }
      if (merge.kind === 'overflow') {
        this.#update({
          phase: 'error',
          error: contractError(),
          contractViolation: 'PAGE_SERIES_BROKEN',
          pagination: this.#pagination({ loadingMore: false }),
          stale: false,
        });
        return;
      }
      this.#applyLoadMore(
        operation,
        page,
        merge,
        page.entries.length === 0 && page.nextCursor !== null,
        newCursors,
      );
      return;
    }
  }

  async setContext(context: TimelineContext): Promise<void> {
    if (this.#destroyed) {
      return;
    }
    const normalized = normalizeContext(context);
    if (contextEquals(normalized, this.#state.context)) {
      return;
    }
    const operation = this.#nextOperation();
    const previousRequest = this.#detachActiveRequest();
    const submissionWork = this.#detachSubmissionWork();
    const detached = this.#takeDetachment('context-change');
    this.seenCursors = new Set();
    this.#rebuildIndex(EMPTY_ENTRIES);
    this.#accessBaseline = null;
    // Commit the new context, empty display/session state, and the release of
    // the old request/submission ownership before any host code can run.
    this.#commit({
      context: normalized,
      generations: this.#generations({ session: 1, access: 1, list: 1 }),
      ...this.#clearedDisplay(),
      phase: 'loading',
      stale: false,
      error: null,
      contractViolation: null,
      pagination: resetPagination(),
      submission: initialSubmissionState(),
    });
    // The detach callback runs against the committed new state and owns any
    // operation it starts. Old handles are aborted afterwards, so a re-entrant
    // refresh/setContext cannot have its own request or timer cancelled here.
    this.#notifyDetachment(detached);
    this.#abortListRequest(previousRequest);
    this.#disposeSubmissionWork(submissionWork);
    if (!this.#isOperationCurrent(operation)) {
      return;
    }
    this.#notify();
    if (!this.#isOperationCurrent(operation)) {
      return;
    }
    await this.#fetchFirstPageSeries(operation, true);
  }

  async setFilter(filter: TimelineFilter): Promise<void> {
    if (this.#destroyed) {
      return;
    }
    const normalized = normalizeFilter(filter);
    if (filterKey(normalized) === filterKey(this.#state.filter)) {
      return;
    }
    const operation = this.#nextOperation();
    const previousRequest = this.#detachActiveRequest();
    this.seenCursors = new Set();
    this.#rebuildIndex(EMPTY_ENTRIES);
    // The access comparison baseline deliberately survives a filter change:
    // state.accessVersion is display state, not the access context identity.
    this.#commit({
      filter: normalized,
      generations: this.#generations({ list: 1 }),
      ...this.#clearedDisplay(),
      phase: 'loading',
      stale: false,
      error: null,
      contractViolation: null,
      pagination: resetPagination(),
    });
    this.#abortListRequest(previousRequest);
    if (!this.#isOperationCurrent(operation)) {
      return;
    }
    this.#notify();
    if (!this.#isOperationCurrent(operation)) {
      return;
    }
    await this.#fetchFirstPageSeries(operation, true);
  }

  async submit(input: TimelineSubmitInput): Promise<void> {
    if (this.#destroyed) {
      return;
    }
    // A second submit while one is unresolved stops without I/O, a new ID, or
    // a state change. The UI disables the control; this guard is the contract.
    if (isUnresolvedSubmission(this.#state.submission)) {
      return;
    }
    if (this.#submissionStarting) {
      return;
    }
    if (this.#submitCall === null || this.#statusCall === null) {
      throw new TimelineSubmissionUnavailableError();
    }
    const normalized = normalizeSubmitInput(input, this.#state.capabilities);
    const epochBefore = this.submissionEpoch;
    this.#submissionStarting = true;
    let submissionId: string;
    try {
      submissionId = this.#createSubmissionId();
    } finally {
      this.#submissionStarting = false;
    }
    if (this.#destroyed || epochBefore !== this.submissionEpoch) {
      // The host ID generator re-entered and invalidated/destroyed the
      // controller. The generated ID is discarded and no request is sent.
      return;
    }
    if (!isIdentifier(submissionId)) {
      throw new TypeError('createSubmissionId() must return a valid identifier');
    }
    // A previous logical submission may still have a late request in flight.
    // Detach its handles internally first; the host abort runs only after the
    // new sending state is committed and a re-entry has been re-checked.
    const previousSubmissionAbort = this.#submissionAbort;
    const previousStatusAbort = this.#statusAbort;
    this.#submissionAbort = null;
    this.#statusAbort = null;
    this.#submitInFlight = false;
    this.#statusInFlight = false;
    this.#submitSerial += 1;
    this.#statusSerial += 1;
    const scope = deepFreeze({
      tenantId: this.#state.context.scope.tenantId,
      subject: deepFreeze({
        type: this.#state.context.scope.subject.type,
        id: this.#state.context.scope.subject.id,
      }),
    }) as Scope;
    const epoch = (this.submissionEpoch += 1);
    this.#submissionScope = scope;
    this.#detachedSubmissionId = null;
    this.#update({
      contractViolation: this.#state.contractViolation?.startsWith('SUBMISSION_')
        ? null
        : this.#state.contractViolation,
      submission: deepFreeze({
        phase: 'sending',
        audience: normalized.audience,
        submissionId,
        body: normalized.body,
        receipt: null,
        rejection: null,
        retryAfterMs: null,
        reconciliationRequired: false,
        error: null,
        checking: false,
        autoFollowCount: 0,
        autoFollowStopped: false,
      }),
    });
    // Host abort boundary after the committed sending state. Only the captured
    // old handles are aborted, never a newer operation's controller.
    this.#abortQuietly(previousSubmissionAbort);
    this.#abortQuietly(previousStatusAbort);
    if (
      this.#destroyed ||
      !this.#isSubmissionAttemptCurrent(epoch, submissionId)
    ) {
      return;
    }
    await this.sendSubmission({
      epoch,
      submissionId,
      scope,
      audience: normalized.audience,
      body: normalized.body,
    });
  }

  async resolveSubmission(): Promise<void> {
    if (this.#destroyed) {
      return;
    }
    const submission = this.#state.submission;
    if (!isUnresolvedSubmission(submission) || submission.submissionId === null) {
      return;
    }
    if (this.#statusInFlight || this.#statusCall === null) {
      return;
    }
    await this.#performStatusLookup();
  }

  async retrySubmission(): Promise<void> {
    if (this.#destroyed) {
      return;
    }
    const submission = this.#state.submission;
    if (
      submission.phase !== 'unknown' ||
      submission.submissionId === null ||
      submission.body === null ||
      submission.reconciliationRequired
    ) {
      return;
    }
    if (this.#statusInFlight || this.#submitInFlight) {
      return;
    }
    if (this.#submitCall === null || this.#statusCall === null) {
      return;
    }
    const retryEpoch = this.submissionEpoch;
    const retryId = submission.submissionId;
    const outcome = await this.#performStatusLookup();
    if (
      this.#destroyed ||
      outcome !== 'unknown' ||
      !this.#isSubmissionAttemptCurrent(retryEpoch, retryId)
    ) {
      return;
    }
    // Lookup-first contract: only an `unknown` lookup result permits an
    // explicit re-send of the stored payload with the same ID. It is not proof
    // that nothing was saved. Re-check the logical submission after the lookup
    // notification could have re-entered the controller.
    const current = this.#state.submission;
    if (
      current.submissionId === null ||
      current.submissionId !== retryId ||
      current.body === null ||
      current.phase !== 'unknown' ||
      current.reconciliationRequired ||
      this.#statusInFlight ||
      this.#submitInFlight ||
      this.#submissionScope === null
    ) {
      return;
    }
    // Capture the logical resend identity before the host clearTimeout. The
    // clear must not lend a newer operation's epoch or scope to this payload.
    const capturedScope = this.#submissionScope;
    if (capturedScope === null) {
      return;
    }
    const capturedEpoch = this.submissionEpoch;
    const capturedSubmissionId = current.submissionId;
    const capturedAudience = current.audience;
    const capturedBody = current.body;
    const timerToken = this.#clearAutoTimer();
    if (
      this.#destroyed ||
      this.#statusInFlight ||
      this.#submitInFlight ||
      timerToken !== this.#autoTimerToken ||
      capturedEpoch !== this.submissionEpoch ||
      capturedSubmissionId !== this.#state.submission.submissionId
    ) {
      return;
    }
    await this.sendSubmission({
      epoch: capturedEpoch,
      submissionId: capturedSubmissionId,
      scope: capturedScope,
      audience: capturedAudience,
      body: capturedBody,
    });
  }

  invalidate(input: InvalidateInput): void {
    if (this.#destroyed) {
      return;
    }
    const reason = ownValue(input, 'reason');
    if (reason !== 'access' && reason !== 'data') {
      throw new TypeError('invalidate.reason must be "access" or "data"');
    }
    if (reason === 'data') {
      this.#end = null;
      this.#dataRevision++;
      if (!this.#state.stale) {
        this.#update({ stale: true });
      } else {
        this.#notify();
      }
      return;
    }
    this.#nextOperation();
    const previousRequest = this.#detachActiveRequest();
    const submissionWork = this.#detachSubmissionWork();
    const detached = this.#takeDetachment('access');
    this.seenCursors = new Set();
    this.#rebuildIndex(EMPTY_ENTRIES);
    this.#accessBaseline = null;
    // Commit the mandatory discard before the host detach callback, subscriber
    // notifications, or the old request's abort listeners run.
    this.#commit({
      ...this.#clearedDisplay(),
      generations: this.#generations({ access: 1 }),
      phase: 'idle',
      stale: false,
      error: null,
      contractViolation: null,
      pagination: resetPagination(),
      submission: initialSubmissionState(),
    });
    this.#notifyDetachment(detached);
    this.#abortListRequest(previousRequest);
    this.#disposeSubmissionWork(submissionWork);
    this.#notify();
  }

  destroy(): void {
    if (this.#destroyed) {
      return;
    }
    this.#destroyed = true;
    this.#nextOperation();
    const previousRequest = this.#detachActiveRequest();
    const submissionWork = this.#detachSubmissionWork();
    const detached = this.#takeDetachment('destroy');
    this.#listeners.clear();
    this.#accessBaseline = null;
    // Release the controller-owned display caches (canonical entry copies and
    // seen cursors) before the host detach callback. This cannot clear a
    // Map/Set a host may have retained, and no heap/GC guarantee is claimed.
    this.#rebuildIndex(EMPTY_ENTRIES);
    this.seenCursors = new Set();
    this.#state = Object.freeze({
      ...this.#state,
      ...this.#clearedDisplay(),
      phase: 'destroyed',
      stale: false,
      error: null,
      contractViolation: null,
      pagination: resetPagination(),
      submission: initialSubmissionState(),
    });
    // A destroy detach is delivered before destroy() completes, as documented.
    this.#notifyDetachment(detached);
    this.#abortListRequest(previousRequest);
    this.#disposeSubmissionWork(submissionWork);
  }

  #generations(
    bump: Partial<Omit<TimelineGenerations, never>>,
  ): TimelineGenerations {
    return deepFreeze({
      session: this.#state.generations.session + (bump.session ?? 0),
      access: this.#state.generations.access + (bump.access ?? 0),
      list: this.#state.generations.list + (bump.list ?? 0),
    });
  }

  #pagination(
    patch: Partial<TimelinePaginationState>,
  ): TimelinePaginationState {
    return deepFreeze({ ...this.#state.pagination, ...patch });
  }

  /** Providers never receive a limit larger than the retention budget. */
  #effectivePageSize(): number {
    return Math.min(this.#pageSize, this.#retentionLimit);
  }

  #validatePage(page: unknown): ReturnType<typeof validateTimelinePage> | null {
    try {
      return validateTimelinePage(page, {
        expectedScope: this.#state.context.scope,
        limits: { pageSizeMax: this.#effectivePageSize() },
      });
    } catch {
      return null;
    }
  }

  /** Internal state commit only. Host code must run after this returns. */
  #commit(patch: Partial<TimelineControllerState>): void {
    this.#state = Object.freeze({ ...this.#state, ...patch });
  }

  #update(patch: Partial<TimelineControllerState>): void {
    this.#commit(patch);
    this.#notify();
  }

  #notify(): void {
    if (this.#destroyed) {
      return;
    }
    for (const listener of [...this.#listeners]) {
      if (this.#destroyed) {
        return;
      }
      try {
        listener(this.#state);
      } catch {
        // One faulty subscriber must not stop the others or the controller.
      }
    }
  }

  /**
   * Advances the list operation token. Callers commit their required state and
   * re-check `isOperationCurrent` before invoking any host code (abort,
   * scheduler, subscriber, or detach callback).
   */
  #nextOperation(): number {
    this.#operationSerial += 1;
    return this.#operationSerial;
  }

  /**
   * Removes the current list request handle and invalidates its token without
   * calling host code. The captured handle is aborted by the caller after the
   * new state is committed, so an abort listener that re-enters cannot clobber
   * a newer request handle or serial.
   */
  #detachActiveRequest(): AbortController | null {
    const abort = this.#activeAbort;
    this.#activeAbort = null;
    this.#requestSerial += 1;
    return abort;
  }

  /** Aborts one handle captured by an earlier internal ownership step. */
  #abortListRequest(abort: AbortController | null): void {
    this.#abortQuietly(abort);
  }

  /** Host boundary; only ever called with a captured (old-owned) handle. */
  #abortQuietly(abort: AbortController | null): void {
    if (abort === null) {
      return;
    }
    try {
      abort.abort();
    } catch {
      // A host abort listener cannot break controller teardown.
    }
  }

  /**
   * Captures and invalidates the submission work owned by the current context:
   * generations, request serials, in-flight flags, abort handles, and the
   * scheduled timer. No host code runs here.
   */
  #detachSubmissionWork(): DetachedSubmissionWork {
    this.submissionEpoch += 1;
    this.#submitSerial += 1;
    this.#statusSerial += 1;
    this.#submitInFlight = false;
    this.#statusInFlight = false;
    const submission = this.#submissionAbort;
    const status = this.#statusAbort;
    this.#submissionAbort = null;
    this.#statusAbort = null;
    const timer = this.autoTimerHandle;
    this.autoTimerHandle = null;
    this.#autoTimerToken += 1;
    return { submission, status, timer };
  }

  /** Aborts/cancels captured submission work after the new state is committed. */
  #disposeSubmissionWork(work: DetachedSubmissionWork): void {
    this.#abortQuietly(work.submission);
    this.#abortQuietly(work.status);
    if (this.#submissionScheduler !== undefined && work.timer !== null) {
      try {
        this.#submissionScheduler.clearTimeout(work.timer);
      } catch {
        // A host scheduler defect cannot break controller teardown.
      }
    }
  }

  #isOperationCurrent(operation: number): boolean {
    return !this.#destroyed && operation === this.#operationSerial;
  }

  #isCurrent(token: number): boolean {
    return !this.#destroyed && token === this.#requestSerial;
  }

  async #requestPage(
    operation: number,
    cursor: string | undefined,
    restore?: { filter: TimelineFilter; signal: AbortSignal },
  ): Promise<ListOutcome> {
    const previousRequest = this.#detachActiveRequest();
    this.#abortListRequest(previousRequest);
    // An abort listener may have started a newer operation. In that case this
    // attempt is stale and must not install its handle/token over the newer
    // request (empty-page follow-up and completed-signal listeners included).
    if (!this.#isOperationCurrent(operation) || restore?.signal.aborted) {
      return { token: -1, ok: false, error: null };
    }
    const abort = new AbortController();
    this.#activeAbort = abort;
    const token = (this.#requestSerial += 1);
    const request: TimelineListRequest = {
      scope: this.#state.context.scope,
      filter: restore?.filter ?? this.#state.filter,
      limit: this.#effectivePageSize(),
      signal: restore ? AbortSignal.any([abort.signal, restore.signal]) : abort.signal,
      ...(cursor === undefined ? {} : { cursor }),
    };
    try {
      const page = await this.#listCall(Object.freeze(request));
      return { token, ok: true, page };
    } catch (error) {
      return { token, ok: false, error };
    }
  }

  async #fetchFirstPageSeries(
    operation: number,
    allowRecovery: boolean,
    restore?: { filter: TimelineFilter; signal: AbortSignal; cancelled: () => boolean },
  ): Promise<true | undefined> {
    let cursor: string | undefined;
    let followCount = 0;
    let seriesViewId: string | null = null;
    let seriesAccessVersion: string | null = null;
    const seenCursors = new Set<string>();
    for (;;) {
      if (!this.#isOperationCurrent(operation)) {
        return;
      }
      const outcome = await this.#requestPage(operation, cursor, restore);
      if (
        !this.#isCurrent(outcome.token) ||
        !this.#isOperationCurrent(operation) ||
        restore?.cancelled()
      ) {
        return;
      }
      if (!outcome.ok) {
        await this.#handleListError(
          operation,
          outcome.error,
          true,
          allowRecovery,
        );
        return;
      }
      const validated = this.#validatePage(outcome.page);
      if (validated === null) {
        this.#firstPageInvalid(operation, 'PAGE_SERIES_BROKEN');
        return;
      }
      if (!validated.ok) {
        this.#firstPageInvalid(operation, violationForPage(validated.issues));
        return;
      }
      const page = validated.value;
      if (
        (this.#accessBaseline !== null &&
          page.accessVersion !== this.#accessBaseline) ||
        (seriesAccessVersion !== null &&
          page.accessVersion !== seriesAccessVersion)
      ) {
        await this.#recoverAccess(operation, allowRecovery);
        return;
      }
      if (seriesViewId !== null && page.viewId !== seriesViewId) {
        await this.#seriesBroken(operation, 'PAGE_SERIES_BROKEN', allowRecovery);
        return;
      }
      seriesViewId = page.viewId;
      seriesAccessVersion = page.accessVersion;
      if (page.nextCursor !== null && seenCursors.has(page.nextCursor)) {
        this.#cursorRepeated(operation);
        return;
      }
      if (page.nextCursor !== null) {
        seenCursors.add(page.nextCursor);
      }
      if (
        page.entries.length === 0 &&
        page.nextCursor !== null &&
        followCount < LIMITS.emptyPageAutoFollowMax
      ) {
        followCount += 1;
        cursor = page.nextCursor;
        continue;
      }
      if (restore) {
        if (restore.cancelled() || !this.#isOperationCurrent(operation)) return;
        this.#commit({ filter: restore.filter, generations: this.#generations({ list: 1 }) });
      }
      this.#acceptFirstPage(
        operation,
        page,
        page.entries.length === 0 && page.nextCursor !== null,
        seenCursors,
      );
      return this.#state.phase === 'ready' ? true : undefined;
    }
  }

  #acceptFirstPage(
    operation: number,
    page: TimelinePage,
    autoFollowStopped: boolean,
    seenCursors: Set<string>,
    displayWindow: 'latest' | 'older' = 'latest',
  ): void {
    if (!this.#isOperationCurrent(operation)) {
      return;
    }
    const bytes = sumEntryBytes(page.entries);
    if (page.entries.length > this.#retentionLimit || bytes > this.#maxRetainedBytes) {
      // The host configured a retention limit smaller than the page it
      // returned. Do not silently trim an authorized page.
      this.#firstPageInvalid(operation, 'PAGE_SERIES_BROKEN');
      return;
    }
    // The caller hands over its request-local set: it is not referenced after
    // this call, so adopting it is the commit instead of copying it again.
    this.seenCursors = seenCursors;
    this.#rebuildIndex(page.entries);
    if (displayWindow === 'latest') this.#end = null;
    this.#accessBaseline = page.accessVersion;
    this.#update({
      entries: page.entries,
      nextCursor: page.nextCursor,
      capabilities: page.capabilities,
      viewId: page.viewId,
      accessVersion: page.accessVersion,
      retainedBytes: bytes,
      phase: 'ready',
      stale: false,
      error: null,
      contractViolation: null,
      pagination: deepFreeze({
        loadingMore: false,
        autoFollowStopped,
        displayWindow,
        retentionReached: this.#retentionReached(page.entries.length, bytes),
      }),
    });
  }

  #firstPageInvalid(
    operation: number,
    violation: ControllerContractViolation,
  ): void {
    if (!this.#isOperationCurrent(operation)) {
      return;
    }
    this.seenCursors = new Set();
    this.#rebuildIndex(EMPTY_ENTRIES);
    this.#update({
      ...this.#clearedDisplay(),
      phase: 'error',
      stale: false,
      error: contractError(),
      contractViolation: violation,
      pagination: resetPagination(),
    });
  }

  async #handleListError(
    operation: number,
    error: unknown,
    firstPage: boolean,
    allowRecovery: boolean,
  ): Promise<void> {
    if (!this.#isOperationCurrent(operation)) {
      return;
    }
    const normalized = normalizeProviderError(error);
    if (normalized.code === 'VIEW_CHANGED' && allowRecovery) {
      await this.#recoverAccess(operation, true);
      return;
    }
    if (
      normalized.code === 'ACCESS_DENIED' ||
      normalized.code === 'SESSION_EXPIRED' ||
      normalized.code === 'VIEW_CHANGED'
    ) {
      const previousRequest = this.#detachActiveRequest();
      const submissionWork = this.#detachSubmissionWork();
      const detached = this.#takeDetachment('access');
      this.seenCursors = new Set();
      this.#rebuildIndex(EMPTY_ENTRIES);
      this.#accessBaseline = null;
      this.#commit({
        ...this.#clearedDisplay(),
        generations: this.#generations({
          access: 1,
          ...(normalized.code === 'SESSION_EXPIRED' ? { session: 1 } : {}),
        }),
        phase: 'error',
        stale: false,
        error: normalized,
        contractViolation: null,
        pagination: resetPagination(),
        submission: initialSubmissionState(),
      });
      this.#notifyDetachment(detached);
      this.#abortListRequest(previousRequest);
      this.#disposeSubmissionWork(submissionWork);
      if (!this.#isOperationCurrent(operation)) {
        return;
      }
      this.#notify();
      return;
    }
    if (normalized.code === 'CURSOR_EXPIRED') {
      this.seenCursors = new Set();
      this.#update({
        phase: 'error',
        stale: false,
        error: normalized,
        contractViolation: null,
        nextCursor: null,
        pagination: this.#pagination({
          loadingMore: false,
          autoFollowStopped: true,
        }),
      });
      return;
    }
    if (
      normalized.code === 'UNAVAILABLE' ||
      normalized.code === 'RATE_LIMITED'
    ) {
      this.#update({
        phase: 'error',
        stale: this.#state.entries.length > 0,
        error: normalized,
        contractViolation: null,
        pagination: this.#pagination({ loadingMore: false }),
      });
      return;
    }
    if (!firstPage) {
      this.seenCursors = new Set();
      this.#update({
        phase: 'error',
        stale: false,
        error: normalized,
        contractViolation:
          normalized.code === 'CONTRACT_INVALID'
            ? 'PAGE_SERIES_BROKEN'
            : null,
        nextCursor: null,
        pagination: this.#pagination({
          loadingMore: false,
          autoFollowStopped: true,
        }),
      });
      return;
    }
    this.seenCursors = new Set();
    this.#rebuildIndex(EMPTY_ENTRIES);
    this.#update({
      ...this.#clearedDisplay(),
      phase: 'error',
      stale: false,
      error: normalized,
      contractViolation: null,
      pagination: resetPagination(),
    });
  }

  async #recoverAccess(
    operation: number,
    allowRecovery: boolean,
  ): Promise<void> {
    if (!this.#isOperationCurrent(operation)) {
      return;
    }
    const previousRequest = this.#detachActiveRequest();
    const submissionWork = this.#detachSubmissionWork();
    const detached = this.#takeDetachment('access');
    this.seenCursors = new Set();
    this.#rebuildIndex(EMPTY_ENTRIES);
    this.#accessBaseline = null;
    this.#commit({
      ...this.#clearedDisplay(),
      generations: this.#generations({ access: 1, list: 1 }),
      phase: 'loading',
      stale: false,
      error: null,
      contractViolation: null,
      pagination: resetPagination(),
      submission: initialSubmissionState(),
    });
    this.#notifyDetachment(detached);
    this.#abortListRequest(previousRequest);
    this.#disposeSubmissionWork(submissionWork);
    if (!this.#isOperationCurrent(operation)) {
      return;
    }
    this.#notify();
    if (!this.#isOperationCurrent(operation)) {
      return;
    }
    if (!allowRecovery) {
      this.#update({
        phase: 'error',
        error: contractError(),
        contractViolation: null,
      });
      return;
    }
    await this.#fetchFirstPageSeries(operation, false);
  }

  async #seriesBroken(
    operation: number,
    violation: ControllerContractViolation,
    allowRecovery: boolean,
  ): Promise<void> {
    if (!this.#isOperationCurrent(operation)) {
      return;
    }
    const previousRequest = this.#detachActiveRequest();
    this.seenCursors = new Set();
    this.#rebuildIndex(EMPTY_ENTRIES);
    // A page-series break is a list-only identity change: keep the access
    // comparison baseline so a changed accessVersion in the recovery page is
    // still detected.
    this.#commit({
      ...this.#clearedDisplay(),
      generations: this.#generations({ list: 1 }),
      phase: 'loading',
      stale: false,
      error: null,
      contractViolation: violation,
      pagination: resetPagination(),
    });
    this.#abortListRequest(previousRequest);
    if (!this.#isOperationCurrent(operation)) {
      return;
    }
    this.#notify();
    if (!this.#isOperationCurrent(operation)) {
      return;
    }
    if (!allowRecovery) {
      this.#update({
        phase: 'error',
        error: contractError(),
        nextCursor: null,
        pagination: this.#pagination({
          loadingMore: false,
          autoFollowStopped: true,
        }),
      });
      return;
    }
    await this.#fetchFirstPageSeries(operation, false);
  }

  /**
   * Cycle check over the complete committed history plus the current
   * attempt's request-local overlay. A cursor discovered only by a failed or
   * superseded attempt is not committed, so it stays reusable by a retry.
   */
  #isCursorSeen(
    cursor: string,
    pending: ReadonlySet<string>,
  ): boolean {
    return this.seenCursors.has(cursor) || pending.has(cursor);
  }

  #cursorRepeated(operation: number): void {
    if (!this.#isOperationCurrent(operation)) {
      return;
    }
    this.seenCursors = new Set();
    this.#update({
      phase: 'error',
      stale: false,
      error: contractError(),
      contractViolation: 'CURSOR_REPEATED',
      nextCursor: null,
      pagination: this.#pagination({
        loadingMore: false,
        autoFollowStopped: true,
      }),
    });
  }

  #mergePage(page: TimelinePage): PageMerge {
    const newEntries: TimelineEntry[] = [];
    let newBytes = 0;
    for (const entry of page.entries) {
      const existing = this.entryIndex.get(entry.id);
      if (existing) {
        const canonical = canonicalJson(entry);
        if (existing.version !== entry.projectionVersion) {
          return { kind: 'conflict', violation: 'PAGE_SERIES_BROKEN' };
        }
        if (existing.canonical !== canonical) {
          return { kind: 'conflict', violation: 'PROJECTION_CONFLICT' };
        }
        continue;
      }
      newEntries.push(entry);
      newBytes += jsonUtf8ByteLength(entry);
    }
    const pageBytes = sumEntryBytes(page.entries);
    if (
      page.entries.length > this.#retentionLimit ||
      pageBytes > this.#maxRetainedBytes
    ) {
      return { kind: 'overflow' };
    }
    const merged = [...this.#state.entries, ...newEntries];
    const bytes = this.#state.retainedBytes + newBytes;
    if (
      merged.length > this.#retentionLimit ||
      bytes > this.#maxRetainedBytes
    ) {
      return {
        kind: 'replace',
        entries: page.entries,
        bytes: pageBytes,
        displayWindow: 'older',
        retentionReached: this.#retentionReached(
          page.entries.length,
          pageBytes,
        ),
      };
    }
    return {
      kind: 'append',
      entries: Object.freeze(merged),
      bytes,
      added: newEntries,
      displayWindow: this.#state.pagination.displayWindow,
      retentionReached: this.#retentionReached(merged.length, bytes),
    };
  }

  #applyLoadMore(
    operation: number,
    page: TimelinePage,
    merge: Extract<PageMerge, { kind: 'append' | 'replace' }>,
    autoFollowStopped: boolean,
    newCursors: ReadonlySet<string>,
  ): void {
    if (!this.#isOperationCurrent(operation)) {
      return;
    }
    // Commit point: the accepted page's request-local cursors join the
    // complete committed history in place. No host code runs between the
    // currency check above and this loop, and a superseded or failed attempt
    // never reaches it, so a stale callback cannot write the current history.
    // The history itself is never evicted: O(N) retention remains.
    for (const cursor of newCursors) {
      this.seenCursors.add(cursor);
    }
    if (merge.kind === 'replace') {
      this.#rebuildIndex(merge.entries);
    } else {
      for (const entry of merge.added) {
        this.entryIndex.set(entry.id, {
          version: entry.projectionVersion,
          canonical: canonicalJson(entry),
        });
      }
    }
    this.#update({
      entries: merge.entries,
      nextCursor: page.nextCursor,
      capabilities: page.capabilities,
      retainedBytes: merge.bytes,
      phase: 'ready',
      stale: false,
      error: null,
      contractViolation: null,
      pagination: deepFreeze({
        loadingMore: false,
        autoFollowStopped,
        displayWindow: merge.displayWindow,
        retentionReached: merge.retentionReached,
      }),
    });
  }

  #retentionReached(entries: number, bytes: number): boolean {
    return (
      entries >= this.#retentionLimit || bytes >= this.#maxRetainedBytes
    );
  }

  #rebuildIndex(entries: readonly TimelineEntry[]): void {
    this.entryIndex = new Map();
    for (const entry of entries) {
      this.entryIndex.set(entry.id, {
        version: entry.projectionVersion,
        canonical: canonicalJson(entry),
      });
    }
  }

  #clearedDisplay(): Partial<TimelineControllerState> {
    this.#end = null;
    return {
      entries: EMPTY_ENTRIES,
      nextCursor: null,
      capabilities: null,
      viewId: null,
      accessVersion: null,
      retainedBytes: 0,
    };
  }

  #isSubmissionAttemptCurrent(
    epoch: number,
    submissionId: string,
  ): boolean {
    return (
      !this.#destroyed &&
      epoch === this.submissionEpoch &&
      this.#state.submission.submissionId === submissionId
    );
  }

  #isStatusCurrent(
    epoch: number,
    submissionId: string,
    serial: number,
  ): boolean {
    return (
      this.#isSubmissionAttemptCurrent(epoch, submissionId) &&
      serial === this.#statusSerial
    );
  }

  #updateSubmission(patch: Partial<SubmissionState>): void {
    this.#update({
      submission: deepFreeze({ ...this.#state.submission, ...patch }),
    });
  }

  private async sendSubmission(input: {
    readonly epoch: number;
    readonly submissionId: string;
    readonly scope: Scope;
    readonly audience: Audience;
    readonly body: PlainBody;
  }): Promise<void> {
    if (this.#destroyed || this.#submitCall === null) {
      return;
    }
    if (!this.#isSubmissionAttemptCurrent(input.epoch, input.submissionId)) {
      return;
    }
    this.#clearAutoTimer();
    // clearTimeout is a host boundary; a re-entry may have invalidated or
    // replaced this attempt. Never install a request for a superseded attempt.
    if (
      this.#destroyed ||
      !this.#isSubmissionAttemptCurrent(input.epoch, input.submissionId)
    ) {
      return;
    }
    const serial = (this.#submitSerial += 1);
    const abort = new AbortController();
    this.#submissionAbort = abort;
    this.#submitInFlight = true;
    const request: SubmitCommentRequest = Object.freeze({
      scope: input.scope,
      submissionId: input.submissionId,
      audience: input.audience,
      body: input.body,
      signal: abort.signal,
    });
    let value: unknown;
    try {
      value = await this.#submitCall(request);
    } catch (error) {
      if (
        !this.#isSubmissionAttemptCurrent(input.epoch, input.submissionId) ||
        serial !== this.#submitSerial
      ) {
        return;
      }
      this.#submitInFlight = false;
      this.#submissionAbort = null;
      if (isTerminalSubmission(this.#state.submission)) {
        // The terminal result was already accepted from the concurrent lookup;
        // a request failure (including an abort we issued at terminal time)
        // must not turn it back into unknown.
        return;
      }
      this.#handleSubmissionFailure(
        error,
        'submit',
        input.epoch,
        input.submissionId,
      );
      return;
    }
    if (
      !this.#isSubmissionAttemptCurrent(input.epoch, input.submissionId) ||
      serial !== this.#submitSerial
    ) {
      return;
    }
    this.#submitInFlight = false;
    this.#submissionAbort = null;
    let validated: ReturnType<typeof validateSubmissionStatus>;
    try {
      validated = validateSubmissionStatus(value, {
        expectedScope: input.scope,
        expectedSubmissionId: input.submissionId,
      });
    } catch {
      this.#applyInvalidReceipt(input.epoch, input.submissionId);
      return;
    }
    if (!validated.ok) {
      this.#applyInvalidReceipt(input.epoch, input.submissionId);
      return;
    }
    this.#applyStatus(
      validated.value,
      'submit',
      input.epoch,
      input.submissionId,
    );
  }

  async #performStatusLookup(): Promise<
    SubmissionStatus['status'] | 'superseded' | 'invalid' | 'error'
  > {
    const submission = this.#state.submission;
    const submissionId = submission.submissionId;
    if (
      submissionId === null ||
      !isUnresolvedSubmission(submission) ||
      this.#statusCall === null ||
      this.#destroyed
    ) {
      return 'superseded';
    }
    if (this.#statusInFlight) {
      return 'superseded';
    }
    const epoch = this.submissionEpoch;
    const scope = this.#submissionScope ?? this.#state.context.scope;
    this.#clearAutoTimer();
    // A clearTimeout re-entry may have started a nested lookup for the same
    // attempt (or invalidated/destroyed it). The nested operation owns the
    // status fields then; do not overwrite them from this stale attempt.
    if (
      this.#destroyed ||
      this.#statusInFlight ||
      !this.#isSubmissionAttemptCurrent(epoch, submissionId)
    ) {
      return 'superseded';
    }
    const serial = (this.#statusSerial += 1);
    const abort = new AbortController();
    this.#statusAbort = abort;
    this.#statusInFlight = true;
    this.#updateSubmission({ checking: true, error: null });
    if (!this.#isStatusCurrent(epoch, submissionId, serial)) {
      // Only release fields this attempt still owns; a notifying subscriber may
      // have replaced them with a newer operation's state.
      if (serial === this.#statusSerial) {
        this.#statusInFlight = false;
        this.#statusAbort = null;
      }
      return 'superseded';
    }
    let value: unknown;
    try {
      value = await this.#statusCall(
        Object.freeze({
          scope,
          submissionId,
          signal: abort.signal,
        }),
      );
    } catch (error) {
      if (!this.#isStatusCurrent(epoch, submissionId, serial)) {
        return 'superseded';
      }
      this.#statusInFlight = false;
      this.#statusAbort = null;
      if (isTerminalSubmission(this.#state.submission)) {
        return 'superseded';
      }
      this.#handleSubmissionFailure(error, 'status', epoch, submissionId);
      return 'error';
    }
    if (!this.#isStatusCurrent(epoch, submissionId, serial)) {
      return 'superseded';
    }
    this.#statusInFlight = false;
    this.#statusAbort = null;
    let validated: ReturnType<typeof validateSubmissionStatus>;
    try {
      validated = validateSubmissionStatus(value, {
        expectedScope: scope,
        expectedSubmissionId: submissionId,
      });
    } catch {
      this.#applyInvalidReceipt(epoch, submissionId);
      return 'invalid';
    }
    if (!validated.ok) {
      this.#applyInvalidReceipt(epoch, submissionId);
      return 'invalid';
    }
    return this.#applyStatus(validated.value, 'status', epoch, submissionId);
  }

  /**
   * Applies one validated status. Terminal phases never regress; conflicting
   * terminal results keep the first result and demand manual reconciliation.
   * A late non-terminal result is discarded without changing the terminal state.
   */
  #applyStatus(
    status: SubmissionStatus,
    origin: 'submit' | 'status',
    epoch: number,
    submissionId: string,
  ): SubmissionStatus['status'] | 'superseded' {
    if (!this.#isSubmissionAttemptCurrent(epoch, submissionId)) {
      return 'superseded';
    }
    const current = this.#state.submission;
    const terminal = isTerminalSubmission(current);
    if (status.status === 'committed') {
      if (terminal) {
        if (current.phase === 'committed' && receiptsEqual(current.receipt, status.receipt)) {
          this.#finishLateResult(epoch, submissionId);
          return 'committed';
        }
        this.#terminalConflict(epoch, submissionId);
        return 'committed';
      }
      this.#updateSubmission({
        phase: 'committed',
        receipt: status.receipt,
        rejection: null,
        body: null,
        retryAfterMs: null,
        reconciliationRequired: false,
        error: null,
        checking: false,
        autoFollowStopped: false,
      });
      this.#afterTerminal(origin, epoch, submissionId);
      return 'committed';
    }
    if (status.status === 'rejected') {
      const rejection = deepFreeze(normalizeRejection(status.code, status.message));
      if (terminal) {
        if (
          current.phase === 'rejected' &&
          current.rejection !== null &&
          current.rejection.code === rejection.code &&
          current.rejection.message === rejection.message
        ) {
          this.#finishLateResult(epoch, submissionId);
          return 'rejected';
        }
        this.#terminalConflict(epoch, submissionId);
        return 'rejected';
      }
      this.#updateSubmission({
        phase: 'rejected',
        receipt: null,
        rejection,
        body: null,
        retryAfterMs: null,
        reconciliationRequired: false,
        error: null,
        checking: false,
        autoFollowStopped: false,
      });
      this.#afterTerminal(origin, epoch, submissionId);
      return 'rejected';
    }
    if (terminal) {
      // A response from an older concurrent request must not move a terminal
      // submission back to pending/unknown/expired.
      this.#finishLateResult(epoch, submissionId);
      return current.phase === 'committed' ? 'committed' : 'rejected';
    }
    if (current.reconciliationRequired) {
      // Manual reconciliation (expired result or invalid receipt) is a host
      // obligation, not a transient provider phase. A non-terminal response
      // must not clear the lock, the expired phase, or the saved body.
      // Terminal results above still win; terminal-conflict detection is above.
      this.#finishLateResult(epoch, submissionId);
      return current.phase === 'expired'
        ? 'expired'
        : current.phase === 'pending'
          ? 'pending'
          : 'unknown';
    }
    if (status.status === 'pending') {
      this.#updateSubmission({
        phase: 'pending',
        retryAfterMs: status.retryAfterMs ?? null,
        reconciliationRequired: false,
        error: null,
        checking: false,
      });
      this.scheduleAutoFollow(
        status.retryAfterMs ?? 0,
        epoch,
        submissionId,
      );
      return 'pending';
    }
    if (status.status === 'unknown') {
      this.#updateSubmission({
        phase: 'unknown',
        retryAfterMs: null,
        error: null,
        checking: false,
      });
      this.scheduleAutoFollow(0, epoch, submissionId);
      return 'unknown';
    }
    this.#clearAutoTimer();
    if (!this.#isSubmissionAttemptCurrent(epoch, submissionId)) {
      return 'superseded';
    }
    this.#updateSubmission({
      phase: 'expired',
      body: null,
      retryAfterMs: null,
      error: null,
      checking: false,
      reconciliationRequired: true,
      autoFollowStopped: true,
    });
    return 'expired';
  }

  #finishLateResult(epoch: number, submissionId: string): void {
    if (!this.#isSubmissionAttemptCurrent(epoch, submissionId)) {
      return;
    }
    if (this.#state.submission.checking && !this.#statusInFlight) {
      this.#updateSubmission({ checking: false });
    }
  }

  #terminalConflict(epoch: number, submissionId: string): void {
    if (!this.#isSubmissionAttemptCurrent(epoch, submissionId)) {
      return;
    }
    this.#clearAutoTimer();
    if (!this.#isSubmissionAttemptCurrent(epoch, submissionId)) {
      return;
    }
    const submission = this.#state.submission;
    this.#update({
      contractViolation: 'SUBMISSION_TERMINAL_CONFLICT',
      submission: deepFreeze({
        ...submission,
        checking: false,
        reconciliationRequired: true,
        autoFollowStopped: true,
      }),
    });
  }

  #applyInvalidReceipt(epoch: number, submissionId: string): void {
    if (!this.#isSubmissionAttemptCurrent(epoch, submissionId)) {
      return;
    }
    if (isTerminalSubmission(this.#state.submission)) {
      this.#finishLateResult(epoch, submissionId);
      return;
    }
    if (this.#state.submission.reconciliationRequired) {
      // The submission already needs host reconciliation (for example an
      // expired result). A concurrent invalid receipt must not replace that
      // locked state with unknown/body-lost or add a stale violation.
      this.#finishLateResult(epoch, submissionId);
      return;
    }
    this.#clearAutoTimer();
    if (!this.#isSubmissionAttemptCurrent(epoch, submissionId)) {
      return;
    }
    this.#update({
      contractViolation: 'SUBMISSION_RECEIPT_INVALID',
      submission: deepFreeze({
        ...this.#state.submission,
        phase: 'unknown',
        receipt: null,
        rejection: null,
        retryAfterMs: null,
        reconciliationRequired: true,
        error: contractError(),
        checking: false,
        autoFollowStopped: true,
      }),
    });
  }

  #handleSubmissionFailure(
    error: unknown,
    origin: 'submit' | 'status',
    epoch: number,
    submissionId: string,
  ): void {
    if (!this.#isSubmissionAttemptCurrent(epoch, submissionId)) {
      return;
    }
    const normalized = normalizeProviderError(error);
    if (
      normalized.code === 'ACCESS_DENIED' ||
      normalized.code === 'SESSION_EXPIRED' ||
      normalized.code === 'VIEW_CHANGED'
    ) {
      this.#handleSubmissionAccessFailure(
        normalized,
        normalized.code === 'SESSION_EXPIRED',
      );
      return;
    }
    if (this.#state.submission.reconciliationRequired) {
      // Access/session/view failures above keep their priority. Any other
      // non-terminal failure must not demote an expired result or an invalid
      // receipt, nor grow a reconciliation-required body invariant breach.
      this.#finishLateResult(epoch, submissionId);
      return;
    }
    if (
      normalized.code === 'RECONCILIATION_REQUIRED' ||
      normalized.code === 'IDEMPOTENCY_CONFLICT' ||
      normalized.code === 'CONTRACT_INVALID'
    ) {
      this.#clearAutoTimer();
      if (!this.#isSubmissionAttemptCurrent(epoch, submissionId)) {
        return;
      }
      this.#updateSubmission({
        phase: 'unknown',
        retryAfterMs: null,
        error: normalized,
        checking: false,
        reconciliationRequired: true,
        autoFollowStopped: true,
      });
      return;
    }
    const phase =
      origin === 'submit'
        ? 'unknown'
        : this.#state.submission.phase === 'pending'
          ? 'pending'
          : 'unknown';
    const retryAfterMs =
      normalized.retryAfterMs ??
      (origin === 'status' ? this.#state.submission.retryAfterMs : null);
    this.#updateSubmission({
      phase,
      retryAfterMs,
      error: normalized,
      checking: false,
    });
    this.scheduleAutoFollow(retryAfterMs ?? 0, epoch, submissionId);
  }

  /**
   * An access denial while posting is not a terminal rejection. The submission
   * is handed to the host with its original scope/ID, old display is discarded,
   * and the generation advances so a late result cannot revive it.
   */
  #handleSubmissionAccessFailure(
    error: TimelineProviderError,
    sessionExpired: boolean,
  ): void {
    const previousRequest = this.#detachActiveRequest();
    const submissionWork = this.#detachSubmissionWork();
    const detached = this.#takeDetachment('access');
    this.#nextOperation();
    this.seenCursors = new Set();
    this.#rebuildIndex(EMPTY_ENTRIES);
    this.#accessBaseline = null;
    this.#commit({
      ...this.#clearedDisplay(),
      generations: this.#generations({
        access: 1,
        ...(sessionExpired ? { session: 1 } : {}),
      }),
      phase: 'error',
      stale: false,
      error,
      contractViolation: null,
      pagination: resetPagination(),
      submission: initialSubmissionState(),
    });
    this.#notifyDetachment(detached);
    this.#abortListRequest(previousRequest);
    this.#disposeSubmissionWork(submissionWork);
    this.#notify();
  }

  #afterTerminal(
    origin: 'submit' | 'status',
    epoch: number,
    submissionId: string,
  ): void {
    // A subscriber may synchronously start a new logical submission, switch
    // context, or invalidate access from the terminal notification. In that
    // case the old operation must not touch the new operation's timer or abort
    // controller.
    if (!this.#isSubmissionAttemptCurrent(epoch, submissionId)) {
      return;
    }
    // Capture the opposite handle before the host clearTimeout can re-enter.
    // A terminal-notification subscriber may then start a new logical
    // submission that installs a fresh abort controller; this old operation
    // must abort only the handle it captured.
    const oppositeAbort =
      origin === 'status' ? this.#submissionAbort : this.#statusAbort;
    this.#clearAutoTimer();
    // Ask the concurrent request for the same logical submission to stop, but
    // keep its generation and serial valid. A provider that ignores the abort
    // may still return a contradictory terminal result, which must be detected
    // as SUBMISSION_TERMINAL_CONFLICT for the same session/access/ID. A provider
    // that honors the abort ends in an ignored request failure (the state is
    // already terminal). Context/access/destroy detach uses
    // detachSubmissionWork, which does invalidate the generation instead.
    this.#abortQuietly(oppositeAbort);
  }

  #clearAutoTimer(): number {
    this.#autoTimerToken += 1;
    // Keep this attempt's own token: host clearTimeout may synchronously
    // re-enter (manual lookup, invalidate, destroy) and advance the field.
    const token = this.#autoTimerToken;
    const handle = this.autoTimerHandle;
    this.autoTimerHandle = null;
    this.#clearSchedulerHandle(handle);
    return token;
  }

  /** Host boundary; the handle was already detached from controller state. */
  #clearSchedulerHandle(handle: unknown): void {
    if (handle === null || this.#submissionScheduler === undefined) {
      return;
    }
    try {
      this.#submissionScheduler.clearTimeout(handle);
    } catch {
      // A host scheduler defect cannot break controller teardown.
    }
  }

  /**
   * Schedules one automatic status lookup. It never installs an ambient timer:
   * without an injected scheduler, follow-up stays manual. `retryAfterMs` and
   * the configured minimum interval are both honored.
   */
  private scheduleAutoFollow(
    retryAfterMs: number,
    epoch: number,
    submissionId: string,
  ): void {
    const scheduler = this.#submissionScheduler;
    if (scheduler === undefined || this.#destroyed) {
      return;
    }
    const submission = this.#state.submission;
    if (
      !isUnresolvedSubmission(submission) ||
      submission.submissionId !== submissionId ||
      submission.reconciliationRequired
    ) {
      return;
    }
    if (submission.autoFollowCount >= LIMITS.statusPollMax) {
      if (!submission.autoFollowStopped) {
        this.#updateSubmission({ autoFollowStopped: true });
      }
      return;
    }
    if (this.#statusInFlight) {
      // A subscriber started a manual lookup from the notification that led
      // here. The manual request owns the next attempt; do not arm a timer.
      return;
    }
    const token = this.#clearAutoTimer();
    // clearTimeout above is a host boundary. If it re-entered, this attempt no
    // longer owns the timer field and must not call now()/setTimeout().
    if (this.#destroyed || token !== this.#autoTimerToken || this.#statusInFlight) {
      return;
    }
    const delay = Math.max(this.#submissionPollIntervalMs, retryAfterMs, 0);
    let now: number;
    try {
      now = scheduler.now();
    } catch {
      return;
    }
    // now() is also a host boundary and may have advanced the token or
    // destroyed the controller; do not create a timer for this stale attempt.
    if (this.#destroyed || token !== this.#autoTimerToken || this.#statusInFlight) {
      return;
    }
    const scheduledAt = now + delay;
    let handle: unknown;
    try {
      handle = scheduler.setTimeout(() => {
        this.#fireAutoFollow(token, scheduledAt, epoch, submissionId);
      }, delay);
    } catch {
      return;
    }
    if (this.#destroyed || token !== this.#autoTimerToken) {
      // A scheduler method re-entered the controller and started a newer
      // operation/timer (or destroy); this attempt owns nothing.
      this.#clearSchedulerHandle(handle);
      return;
    }
    this.autoTimerHandle = handle;
  }

  #fireAutoFollow(
    token: number,
    scheduledAt: number,
    epoch: number,
    submissionId: string,
  ): void {
    if (this.#destroyed || token !== this.#autoTimerToken) {
      return;
    }
    this.autoTimerHandle = null;
    const scheduler = this.#submissionScheduler;
    if (scheduler === undefined) {
      return;
    }
    let now: number;
    try {
      now = scheduler.now();
    } catch {
      return;
    }
    // now() may synchronously start a manual lookup, invalidate access, or
    // destroy. The timer that fired here must stand down without counting a
    // poll or touching the newer operation's state.
    if (this.#destroyed || token !== this.#autoTimerToken) {
      return;
    }
    if (now < scheduledAt) {
      // A scheduler fired early (or its clock moved backwards): wait out the
      // remaining cooldown instead of issuing a too-short repeated request.
      let handle: unknown;
      try {
        handle = scheduler.setTimeout(
          () => this.#fireAutoFollow(token, scheduledAt, epoch, submissionId),
          scheduledAt - now,
        );
      } catch {
        // Ignore a host scheduler defect; manual resolution remains possible.
        return;
      }
      if (this.#destroyed || token !== this.#autoTimerToken) {
        this.#clearSchedulerHandle(handle);
        return;
      }
      this.autoTimerHandle = handle;
      return;
    }
    const submission = this.#state.submission;
    if (
      epoch !== this.submissionEpoch ||
      submission.submissionId !== submissionId ||
      !isUnresolvedSubmission(submission) ||
      submission.reconciliationRequired
    ) {
      return;
    }
    if (submission.autoFollowCount >= LIMITS.statusPollMax) {
      if (!submission.autoFollowStopped) {
        this.#updateSubmission({ autoFollowStopped: true });
      }
      return;
    }
    this.#updateSubmission({
      autoFollowCount: submission.autoFollowCount + 1,
    });
    if (
      this.#destroyed ||
      epoch !== this.submissionEpoch ||
      this.#state.submission.submissionId !== submissionId
    ) {
      return;
    }
    if (this.#statusInFlight || token !== this.#autoTimerToken) {
      // A subscriber started a manual lookup (or replaced the timer) from the
      // count notification. No automatic request was issued, so this attempt
      // must not keep a poll credit.
      if (this.#state.submission.autoFollowCount === submission.autoFollowCount + 1) {
        this.#updateSubmission({ autoFollowCount: submission.autoFollowCount });
      }
      return;
    }
    void this.#performStatusLookup().catch(() => {
      // Request failures are reported through state; nothing is thrown.
    });
  }

  /**
   * Captures the detachment obligation of the unresolved submission and
   * releases its original scope immediately. The returned value must be
   * delivered exactly once by the caller with `notifyDetachment`, after the
   * mandatory new state has been committed.
   */
  #takeDetachment(
    reason: SubmissionDetachedReason,
  ): SubmissionDetachedInfo | null {
    const submission = this.#state.submission;
    if (!isUnresolvedSubmission(submission) || submission.submissionId === null) {
      return null;
    }
    if (this.#detachedSubmissionId === submission.submissionId) {
      return null;
    }
    this.#detachedSubmissionId = submission.submissionId;
    const scope = this.#submissionScope ?? this.#state.context.scope;
    this.#submissionScope = null;
    return Object.freeze({
      scope,
      submissionId: submission.submissionId,
      reason,
    });
  }

  /** Host detach callback. Synchronous, exactly once per captured obligation. */
  #notifyDetachment(info: SubmissionDetachedInfo | null): void {
    if (info === null || !this.#onSubmissionDetached) {
      return;
    }
    try {
      this.#onSubmissionDetached(info);
    } catch {
      // The host callback cannot break controller teardown.
    }
  }
}

export function createTimelineController(
  options: TimelineControllerOptions,
): TimelineController {
  return new HeadlessTimelineController(options);
}
