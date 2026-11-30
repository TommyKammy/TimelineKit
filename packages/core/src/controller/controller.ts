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

class HeadlessTimelineController implements TimelineController {
  private readonly listCall: (request: TimelineListRequest) => Promise<unknown>;

  private readonly submitCall:
    | ((request: SubmitCommentRequest) => Promise<unknown>)
    | null;

  private readonly statusCall:
    | ((request: GetSubmissionStatusRequest) => Promise<unknown>)
    | null;

  private readonly createSubmissionId: () => string;

  private readonly pageSize: number;

  private readonly retentionLimit: number;

  private readonly maxRetainedBytes: number;

  private readonly onSubmissionDetached:
    | ((info: SubmissionDetachedInfo) => void)
    | undefined;

  private readonly submissionScheduler: TimelineSubmissionScheduler | undefined;

  private readonly submissionPollIntervalMs: number;

  private readonly listeners = new Set<TimelineStateListener>();

  private state: TimelineControllerState;

  private entryIndex: EntryIndex = new Map();

  private seenCursors = new Set<string>();

  private requestSerial = 0;

  /** Monotonic token for one list operation, including its recovery fetches. */
  private operationSerial = 0;

  private activeAbort: AbortController | null = null;

  private destroyed = false;

  /**
   * Submission work is bound to one logical submission attempt: the frozen
   * scope/ID, a generation, and separate submit/status request serials. A
   * context or access discard bumps the generation so late results cannot
   * resurrect a discarded body or result.
   */
  private submissionEpoch = 0;

  private submitSerial = 0;

  private statusSerial = 0;

  private submitInFlight = false;

  private statusInFlight = false;

  /** True while a host ID generator runs; re-entrant submits are ignored. */
  private submissionStarting = false;

  private submissionAbort: AbortController | null = null;

  private statusAbort: AbortController | null = null;

  private submissionScope: Scope | null = null;

  private detachedSubmissionId: string | null = null;

  private autoTimerHandle: unknown = null;

  private autoTimerToken = 0;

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
    this.listCall = (request: TimelineListRequest): Promise<unknown> =>
      (list as (this: unknown, request: TimelineListRequest) => Promise<unknown>).call(
        provider,
        request,
      );
    const submitComment = memberValue(provider, 'submitComment');
    const getSubmissionStatus = memberValue(provider, 'getSubmissionStatus');
    this.submitCall =
      typeof submitComment === 'function' && typeof getSubmissionStatus === 'function'
        ? (request: SubmitCommentRequest): Promise<unknown> =>
            (
              submitComment as (
                this: unknown,
                request: SubmitCommentRequest,
              ) => Promise<unknown>
            ).call(provider, request)
        : null;
    this.statusCall =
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
    this.createSubmissionId = createSubmissionId as () => string;
    this.submissionScheduler = readScheduler(
      ownValue(optionRecord, 'submissionScheduler'),
    );
    this.submissionPollIntervalMs = readLimit(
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
    this.onSubmissionDetached = detach as
      | ((info: SubmissionDetachedInfo) => void)
      | undefined;
    this.pageSize = readLimit(
      ownValue(optionRecord, 'pageSize'),
      LIMITS.pageSizeDefault,
      1,
      LIMITS.pageSizeMax,
      'pageSize',
    );
    this.retentionLimit = readLimit(
      ownValue(optionRecord, 'retentionLimit'),
      LIMITS.retainedEntriesMax,
      1,
      LIMITS.retainedEntriesMax,
      'retentionLimit',
    );
    this.maxRetainedBytes = readLimit(
      ownValue(optionRecord, 'maxRetainedBytes'),
      LIMITS.retainedDtoBytesMax,
      LIMITS.pageResponseBytesMax,
      LIMITS.retainedDtoBytesMax,
      'maxRetainedBytes',
    );

    this.state = Object.freeze({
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
    return this.state;
  }

  subscribe(listener: TimelineStateListener): () => void {
    if (this.destroyed || typeof listener !== 'function') {
      return () => undefined;
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async refresh(): Promise<void> {
    if (this.destroyed) {
      return;
    }
    const operation = this.beginOperation();
    this.update({
      phase: 'loading',
      generations: this.generations({ list: 1 }),
      error: null,
      contractViolation: null,
      pagination: this.pagination({
        loadingMore: false,
        autoFollowStopped: false,
      }),
    });
    if (!this.isOperationCurrent(operation)) {
      return;
    }
    await this.fetchFirstPageSeries(operation, true);
  }

  async loadMore(): Promise<void> {
    if (this.destroyed) {
      return;
    }
    const state = this.state;
    if (
      state.pagination.loadingMore ||
      state.phase === 'loading' ||
      state.nextCursor === null
    ) {
      return;
    }
    const operation = this.beginOperation();
    const startCursor = state.nextCursor;
    // Cursors discovered by this attempt stay local until a page is committed.
    // A transient failure must not make the next retry look like a cycle.
    const seenCursors = new Set(this.seenCursors);
    seenCursors.add(startCursor);
    this.update({
      error: null,
      contractViolation: null,
      pagination: this.pagination({
        loadingMore: true,
        autoFollowStopped: false,
      }),
    });
    if (!this.isOperationCurrent(operation)) {
      return;
    }
    let cursor: string = startCursor;
    let followCount = 0;
    for (;;) {
      if (!this.isOperationCurrent(operation)) {
        return;
      }
      const outcome = await this.requestPage(cursor);
      if (
        !this.isCurrent(outcome.token) ||
        !this.isOperationCurrent(operation)
      ) {
        return;
      }
      if (!outcome.ok) {
        await this.handleListError(operation, outcome.error, false, true);
        return;
      }
      const validated = this.validatePage(outcome.page);
      if (validated === null) {
        await this.seriesBroken(operation, 'PAGE_SERIES_BROKEN', true);
        return;
      }
      if (!validated.ok) {
        await this.seriesBroken(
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
        this.state.accessVersion !== null &&
        page.accessVersion !== this.state.accessVersion
      ) {
        await this.recoverAccess(operation, true);
        return;
      }
      if (this.state.viewId !== null && page.viewId !== this.state.viewId) {
        await this.seriesBroken(operation, 'PAGE_SERIES_BROKEN', true);
        return;
      }
      if (page.nextCursor !== null && seenCursors.has(page.nextCursor)) {
        this.cursorRepeated(operation);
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
      const merge = this.mergePage(page);
      if (merge.kind === 'conflict') {
        await this.seriesBroken(operation, merge.violation, true);
        return;
      }
      if (merge.kind === 'overflow') {
        this.update({
          phase: 'error',
          error: contractError(),
          contractViolation: 'PAGE_SERIES_BROKEN',
          pagination: this.pagination({ loadingMore: false }),
          stale: false,
        });
        return;
      }
      this.applyLoadMore(
        operation,
        page,
        merge,
        page.entries.length === 0 && page.nextCursor !== null,
        seenCursors,
      );
      return;
    }
  }

  async setContext(context: TimelineContext): Promise<void> {
    if (this.destroyed) {
      return;
    }
    const normalized = normalizeContext(context);
    if (contextEquals(normalized, this.state.context)) {
      return;
    }
    const operation = this.beginOperation();
    this.seenCursors = new Set();
    this.rebuildIndex(EMPTY_ENTRIES);
    this.cancelSubmissionWork();
    this.detachSubmission('context-change');
    if (!this.isOperationCurrent(operation)) {
      return;
    }
    this.update({
      context: normalized,
      generations: this.generations({ session: 1, access: 1, list: 1 }),
      ...this.clearedDisplay(),
      phase: 'loading',
      stale: false,
      error: null,
      contractViolation: null,
      pagination: resetPagination(),
      submission: initialSubmissionState(),
    });
    if (!this.isOperationCurrent(operation)) {
      return;
    }
    await this.fetchFirstPageSeries(operation, true);
  }

  async setFilter(filter: TimelineFilter): Promise<void> {
    if (this.destroyed) {
      return;
    }
    const normalized = normalizeFilter(filter);
    if (filterKey(normalized) === filterKey(this.state.filter)) {
      return;
    }
    const operation = this.beginOperation();
    this.seenCursors = new Set();
    this.rebuildIndex(EMPTY_ENTRIES);
    this.update({
      filter: normalized,
      generations: this.generations({ list: 1 }),
      ...this.clearedDisplay(),
      phase: 'loading',
      stale: false,
      error: null,
      contractViolation: null,
      pagination: resetPagination(),
    });
    if (!this.isOperationCurrent(operation)) {
      return;
    }
    await this.fetchFirstPageSeries(operation, true);
  }

  async submit(input: TimelineSubmitInput): Promise<void> {
    if (this.destroyed) {
      return;
    }
    // A second submit while one is unresolved stops without I/O, a new ID, or
    // a state change. The UI disables the control; this guard is the contract.
    if (isUnresolvedSubmission(this.state.submission)) {
      return;
    }
    if (this.submissionStarting) {
      return;
    }
    if (this.submitCall === null || this.statusCall === null) {
      throw new TimelineSubmissionUnavailableError();
    }
    const normalized = normalizeSubmitInput(input, this.state.capabilities);
    const epochBefore = this.submissionEpoch;
    this.submissionStarting = true;
    let submissionId: string;
    try {
      submissionId = this.createSubmissionId();
    } finally {
      this.submissionStarting = false;
    }
    if (this.destroyed || epochBefore !== this.submissionEpoch) {
      // The host ID generator re-entered and invalidated/destroyed the
      // controller. The generated ID is discarded and no request is sent.
      return;
    }
    if (!isIdentifier(submissionId)) {
      throw new TypeError('createSubmissionId() must return a valid identifier');
    }
    // A previous logical submission may still have a late request in flight.
    // Starting a new one aborts it and invalidates its serials; the generation
    // bump below also keeps any late terminal result out of this submission.
    this.submissionAbort?.abort();
    this.submissionAbort = null;
    this.statusAbort?.abort();
    this.statusAbort = null;
    this.submitInFlight = false;
    this.statusInFlight = false;
    this.submitSerial += 1;
    this.statusSerial += 1;
    const scope = deepFreeze({
      tenantId: this.state.context.scope.tenantId,
      subject: deepFreeze({
        type: this.state.context.scope.subject.type,
        id: this.state.context.scope.subject.id,
      }),
    }) as Scope;
    const epoch = (this.submissionEpoch += 1);
    this.submissionScope = scope;
    this.detachedSubmissionId = null;
    this.update({
      contractViolation: this.state.contractViolation?.startsWith('SUBMISSION_')
        ? null
        : this.state.contractViolation,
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
    if (!this.isSubmissionAttemptCurrent(epoch, submissionId)) {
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
    if (this.destroyed) {
      return;
    }
    const submission = this.state.submission;
    if (!isUnresolvedSubmission(submission) || submission.submissionId === null) {
      return;
    }
    if (this.statusInFlight || this.statusCall === null) {
      return;
    }
    await this.performStatusLookup();
  }

  async retrySubmission(): Promise<void> {
    if (this.destroyed) {
      return;
    }
    const submission = this.state.submission;
    if (
      submission.phase !== 'unknown' ||
      submission.submissionId === null ||
      submission.body === null ||
      submission.reconciliationRequired
    ) {
      return;
    }
    if (this.statusInFlight || this.submitInFlight) {
      return;
    }
    if (this.submitCall === null || this.statusCall === null) {
      return;
    }
    const retryEpoch = this.submissionEpoch;
    const retryId = submission.submissionId;
    const outcome = await this.performStatusLookup();
    if (
      this.destroyed ||
      outcome !== 'unknown' ||
      !this.isSubmissionAttemptCurrent(retryEpoch, retryId)
    ) {
      return;
    }
    // Lookup-first contract: only an `unknown` lookup result permits an
    // explicit re-send of the stored payload with the same ID. It is not proof
    // that nothing was saved. Re-check the logical submission after the lookup
    // notification could have re-entered the controller.
    const current = this.state.submission;
    if (
      current.submissionId === null ||
      current.submissionId !== retryId ||
      current.body === null ||
      current.phase !== 'unknown' ||
      current.reconciliationRequired ||
      this.submissionScope === null
    ) {
      return;
    }
    this.clearAutoTimer();
    await this.sendSubmission({
      epoch: this.submissionEpoch,
      submissionId: current.submissionId,
      scope: this.submissionScope,
      audience: current.audience,
      body: current.body,
    });
  }

  invalidate(input: InvalidateInput): void {
    if (this.destroyed) {
      return;
    }
    const reason = ownValue(input, 'reason');
    if (reason !== 'access' && reason !== 'data') {
      throw new TypeError('invalidate.reason must be "access" or "data"');
    }
    if (reason === 'data') {
      if (!this.state.stale) {
        this.update({ stale: true });
      } else {
        this.notify();
      }
      return;
    }
    this.invalidateRequest();
    this.operationSerial += 1;
    this.seenCursors = new Set();
    this.rebuildIndex(EMPTY_ENTRIES);
    this.cancelSubmissionWork();
    const stateBeforeDetach = this.state;
    this.detachSubmission('access');
    // The detach callback is host code. If it destroyed the controller or
    // started a newer operation, that operation owns the state.
    if (this.destroyed || this.state !== stateBeforeDetach) {
      return;
    }
    this.update({
      ...this.clearedDisplay(),
      generations: this.generations({ access: 1 }),
      phase: 'idle',
      stale: false,
      error: null,
      contractViolation: null,
      pagination: resetPagination(),
      submission: initialSubmissionState(),
    });
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.activeAbort?.abort();
    this.activeAbort = null;
    this.requestSerial += 1;
    this.operationSerial += 1;
    this.cancelSubmissionWork();
    this.detachSubmission('destroy');
    this.listeners.clear();
    this.state = Object.freeze({
      ...this.state,
      ...this.clearedDisplay(),
      phase: 'destroyed',
      stale: false,
      error: null,
      contractViolation: null,
      pagination: resetPagination(),
      submission: initialSubmissionState(),
    });
  }

  private generations(
    bump: Partial<Omit<TimelineGenerations, never>>,
  ): TimelineGenerations {
    return deepFreeze({
      session: this.state.generations.session + (bump.session ?? 0),
      access: this.state.generations.access + (bump.access ?? 0),
      list: this.state.generations.list + (bump.list ?? 0),
    });
  }

  private pagination(
    patch: Partial<TimelinePaginationState>,
  ): TimelinePaginationState {
    return deepFreeze({ ...this.state.pagination, ...patch });
  }

  /** Providers never receive a limit larger than the retention budget. */
  private effectivePageSize(): number {
    return Math.min(this.pageSize, this.retentionLimit);
  }

  private validatePage(page: unknown): ReturnType<typeof validateTimelinePage> | null {
    try {
      return validateTimelinePage(page, {
        expectedScope: this.state.context.scope,
        limits: { pageSizeMax: this.effectivePageSize() },
      });
    } catch {
      return null;
    }
  }

  private update(patch: Partial<TimelineControllerState>): void {
    this.state = Object.freeze({ ...this.state, ...patch });
    this.notify();
  }

  private notify(): void {
    if (this.destroyed) {
      return;
    }
    for (const listener of [...this.listeners]) {
      if (this.destroyed) {
        return;
      }
      try {
        listener(this.state);
      } catch {
        // One faulty subscriber must not stop the others or the controller.
      }
    }
  }

  private invalidateRequest(): void {
    this.activeAbort?.abort();
    this.activeAbort = null;
    this.requestSerial += 1;
  }

  /**
   * Starts a new list operation. Any older operation becomes stale before the
   * first state notification, so a subscriber that re-enters (refresh,
   * setContext, invalidate, destroy...) cancels the outer operation.
   */
  private beginOperation(): number {
    // Advance the operation token before aborting: an abort listener that
    // re-enters the controller must win over this operation, not be cancelled
    // by a token bump that happens after its re-entry.
    this.operationSerial += 1;
    const operation = this.operationSerial;
    this.invalidateRequest();
    return operation;
  }

  private isOperationCurrent(operation: number): boolean {
    return !this.destroyed && operation === this.operationSerial;
  }

  private isCurrent(token: number): boolean {
    return !this.destroyed && token === this.requestSerial;
  }

  private async requestPage(cursor: string | undefined): Promise<ListOutcome> {
    this.activeAbort?.abort();
    const abort = new AbortController();
    this.activeAbort = abort;
    const token = (this.requestSerial += 1);
    const request: TimelineListRequest = {
      scope: this.state.context.scope,
      filter: this.state.filter,
      limit: this.effectivePageSize(),
      signal: abort.signal,
      ...(cursor === undefined ? {} : { cursor }),
    };
    try {
      const page = await this.listCall(Object.freeze(request));
      return { token, ok: true, page };
    } catch (error) {
      return { token, ok: false, error };
    }
  }

  private async fetchFirstPageSeries(
    operation: number,
    allowRecovery: boolean,
  ): Promise<void> {
    let cursor: string | undefined;
    let followCount = 0;
    let seriesViewId: string | null = null;
    let seriesAccessVersion: string | null = null;
    const seenCursors = new Set<string>();
    for (;;) {
      if (!this.isOperationCurrent(operation)) {
        return;
      }
      const outcome = await this.requestPage(cursor);
      if (
        !this.isCurrent(outcome.token) ||
        !this.isOperationCurrent(operation)
      ) {
        return;
      }
      if (!outcome.ok) {
        await this.handleListError(
          operation,
          outcome.error,
          true,
          allowRecovery,
        );
        return;
      }
      const validated = this.validatePage(outcome.page);
      if (validated === null) {
        this.firstPageInvalid(operation, 'PAGE_SERIES_BROKEN');
        return;
      }
      if (!validated.ok) {
        this.firstPageInvalid(operation, violationForPage(validated.issues));
        return;
      }
      const page = validated.value;
      if (
        (this.state.accessVersion !== null &&
          page.accessVersion !== this.state.accessVersion) ||
        (seriesAccessVersion !== null &&
          page.accessVersion !== seriesAccessVersion)
      ) {
        await this.recoverAccess(operation, allowRecovery);
        return;
      }
      if (seriesViewId !== null && page.viewId !== seriesViewId) {
        await this.seriesBroken(operation, 'PAGE_SERIES_BROKEN', allowRecovery);
        return;
      }
      seriesViewId = page.viewId;
      seriesAccessVersion = page.accessVersion;
      if (page.nextCursor !== null && seenCursors.has(page.nextCursor)) {
        this.cursorRepeated(operation);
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
      this.acceptFirstPage(
        operation,
        page,
        page.entries.length === 0 && page.nextCursor !== null,
        seenCursors,
      );
      return;
    }
  }

  private acceptFirstPage(
    operation: number,
    page: TimelinePage,
    autoFollowStopped: boolean,
    seenCursors: ReadonlySet<string>,
  ): void {
    if (!this.isOperationCurrent(operation)) {
      return;
    }
    const bytes = sumEntryBytes(page.entries);
    if (page.entries.length > this.retentionLimit || bytes > this.maxRetainedBytes) {
      // The host configured a retention limit smaller than the page it
      // returned. Do not silently trim an authorized page.
      this.firstPageInvalid(operation, 'PAGE_SERIES_BROKEN');
      return;
    }
    this.seenCursors = new Set(seenCursors);
    this.rebuildIndex(page.entries);
    this.update({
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
        displayWindow: 'latest',
        retentionReached: this.retentionReached(page.entries.length, bytes),
      }),
    });
  }

  private firstPageInvalid(
    operation: number,
    violation: ControllerContractViolation,
  ): void {
    if (!this.isOperationCurrent(operation)) {
      return;
    }
    this.seenCursors = new Set();
    this.rebuildIndex(EMPTY_ENTRIES);
    this.update({
      ...this.clearedDisplay(),
      phase: 'error',
      stale: false,
      error: contractError(),
      contractViolation: violation,
      pagination: resetPagination(),
    });
  }

  private async handleListError(
    operation: number,
    error: unknown,
    firstPage: boolean,
    allowRecovery: boolean,
  ): Promise<void> {
    if (!this.isOperationCurrent(operation)) {
      return;
    }
    const normalized = normalizeProviderError(error);
    if (normalized.code === 'VIEW_CHANGED' && allowRecovery) {
      await this.recoverAccess(operation, true);
      return;
    }
    if (
      normalized.code === 'ACCESS_DENIED' ||
      normalized.code === 'SESSION_EXPIRED' ||
      normalized.code === 'VIEW_CHANGED'
    ) {
      this.invalidateRequest();
      this.seenCursors = new Set();
      this.cancelSubmissionWork();
      this.detachSubmission('access');
      this.rebuildIndex(EMPTY_ENTRIES);
      if (!this.isOperationCurrent(operation)) {
        return;
      }
      this.update({
        ...this.clearedDisplay(),
        generations: this.generations({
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
      return;
    }
    if (normalized.code === 'CURSOR_EXPIRED') {
      this.seenCursors = new Set();
      this.update({
        phase: 'error',
        stale: false,
        error: normalized,
        contractViolation: null,
        nextCursor: null,
        pagination: this.pagination({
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
      this.update({
        phase: 'error',
        stale: this.state.entries.length > 0,
        error: normalized,
        contractViolation: null,
        pagination: this.pagination({ loadingMore: false }),
      });
      return;
    }
    if (!firstPage) {
      this.seenCursors = new Set();
      this.update({
        phase: 'error',
        stale: false,
        error: normalized,
        contractViolation:
          normalized.code === 'CONTRACT_INVALID'
            ? 'PAGE_SERIES_BROKEN'
            : null,
        nextCursor: null,
        pagination: this.pagination({
          loadingMore: false,
          autoFollowStopped: true,
        }),
      });
      return;
    }
    this.seenCursors = new Set();
    this.rebuildIndex(EMPTY_ENTRIES);
    this.update({
      ...this.clearedDisplay(),
      phase: 'error',
      stale: false,
      error: normalized,
      contractViolation: null,
      pagination: resetPagination(),
    });
  }

  private async recoverAccess(
    operation: number,
    allowRecovery: boolean,
  ): Promise<void> {
    if (!this.isOperationCurrent(operation)) {
      return;
    }
    this.invalidateRequest();
    this.seenCursors = new Set();
    this.cancelSubmissionWork();
    this.detachSubmission('access');
    this.rebuildIndex(EMPTY_ENTRIES);
    if (!this.isOperationCurrent(operation)) {
      return;
    }
    this.update({
      ...this.clearedDisplay(),
      generations: this.generations({ access: 1, list: 1 }),
      phase: 'loading',
      stale: false,
      error: null,
      contractViolation: null,
      pagination: resetPagination(),
      submission: initialSubmissionState(),
    });
    if (!this.isOperationCurrent(operation)) {
      return;
    }
    if (!allowRecovery) {
      this.update({
        phase: 'error',
        error: contractError(),
        contractViolation: null,
      });
      return;
    }
    await this.fetchFirstPageSeries(operation, false);
  }

  private async seriesBroken(
    operation: number,
    violation: ControllerContractViolation,
    allowRecovery: boolean,
  ): Promise<void> {
    if (!this.isOperationCurrent(operation)) {
      return;
    }
    this.invalidateRequest();
    this.seenCursors = new Set();
    this.rebuildIndex(EMPTY_ENTRIES);
    if (!this.isOperationCurrent(operation)) {
      return;
    }
    this.update({
      ...this.clearedDisplay(),
      generations: this.generations({ list: 1 }),
      phase: 'loading',
      stale: false,
      error: null,
      contractViolation: violation,
      pagination: resetPagination(),
    });
    if (!this.isOperationCurrent(operation)) {
      return;
    }
    if (!allowRecovery) {
      this.update({
        phase: 'error',
        error: contractError(),
        nextCursor: null,
        pagination: this.pagination({
          loadingMore: false,
          autoFollowStopped: true,
        }),
      });
      return;
    }
    await this.fetchFirstPageSeries(operation, false);
  }

  private cursorRepeated(operation: number): void {
    if (!this.isOperationCurrent(operation)) {
      return;
    }
    this.seenCursors = new Set();
    this.update({
      phase: 'error',
      stale: false,
      error: contractError(),
      contractViolation: 'CURSOR_REPEATED',
      nextCursor: null,
      pagination: this.pagination({
        loadingMore: false,
        autoFollowStopped: true,
      }),
    });
  }

  private mergePage(page: TimelinePage): PageMerge {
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
      page.entries.length > this.retentionLimit ||
      pageBytes > this.maxRetainedBytes
    ) {
      return { kind: 'overflow' };
    }
    const merged = [...this.state.entries, ...newEntries];
    const bytes = this.state.retainedBytes + newBytes;
    if (
      merged.length > this.retentionLimit ||
      bytes > this.maxRetainedBytes
    ) {
      return {
        kind: 'replace',
        entries: page.entries,
        bytes: pageBytes,
        displayWindow: 'older',
        retentionReached: this.retentionReached(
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
      displayWindow: this.state.pagination.displayWindow,
      retentionReached: this.retentionReached(merged.length, bytes),
    };
  }

  private applyLoadMore(
    operation: number,
    page: TimelinePage,
    merge: Extract<PageMerge, { kind: 'append' | 'replace' }>,
    autoFollowStopped: boolean,
    seenCursors: ReadonlySet<string>,
  ): void {
    if (!this.isOperationCurrent(operation)) {
      return;
    }
    this.seenCursors = new Set(seenCursors);
    if (merge.kind === 'replace') {
      this.rebuildIndex(merge.entries);
    } else {
      for (const entry of merge.added) {
        this.entryIndex.set(entry.id, {
          version: entry.projectionVersion,
          canonical: canonicalJson(entry),
        });
      }
    }
    this.update({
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

  private retentionReached(entries: number, bytes: number): boolean {
    return (
      entries >= this.retentionLimit || bytes >= this.maxRetainedBytes
    );
  }

  private rebuildIndex(entries: readonly TimelineEntry[]): void {
    this.entryIndex = new Map();
    for (const entry of entries) {
      this.entryIndex.set(entry.id, {
        version: entry.projectionVersion,
        canonical: canonicalJson(entry),
      });
    }
  }

  private clearedDisplay(): Partial<TimelineControllerState> {
    return {
      entries: EMPTY_ENTRIES,
      nextCursor: null,
      capabilities: null,
      viewId: null,
      accessVersion: null,
      retainedBytes: 0,
    };
  }

  private isSubmissionAttemptCurrent(
    epoch: number,
    submissionId: string,
  ): boolean {
    return (
      !this.destroyed &&
      epoch === this.submissionEpoch &&
      this.state.submission.submissionId === submissionId
    );
  }

  private isStatusCurrent(
    epoch: number,
    submissionId: string,
    serial: number,
  ): boolean {
    return (
      this.isSubmissionAttemptCurrent(epoch, submissionId) &&
      serial === this.statusSerial
    );
  }

  private updateSubmission(patch: Partial<SubmissionState>): void {
    this.update({
      submission: deepFreeze({ ...this.state.submission, ...patch }),
    });
  }

  private async sendSubmission(input: {
    readonly epoch: number;
    readonly submissionId: string;
    readonly scope: Scope;
    readonly audience: Audience;
    readonly body: PlainBody;
  }): Promise<void> {
    if (this.destroyed || this.submitCall === null) {
      return;
    }
    if (!this.isSubmissionAttemptCurrent(input.epoch, input.submissionId)) {
      return;
    }
    this.clearAutoTimer();
    const serial = (this.submitSerial += 1);
    const abort = new AbortController();
    this.submissionAbort = abort;
    this.submitInFlight = true;
    const request: SubmitCommentRequest = Object.freeze({
      scope: input.scope,
      submissionId: input.submissionId,
      audience: input.audience,
      body: input.body,
      signal: abort.signal,
    });
    let value: unknown;
    try {
      value = await this.submitCall(request);
    } catch (error) {
      if (
        !this.isSubmissionAttemptCurrent(input.epoch, input.submissionId) ||
        serial !== this.submitSerial
      ) {
        return;
      }
      this.submitInFlight = false;
      this.submissionAbort = null;
      if (isTerminalSubmission(this.state.submission)) {
        // The terminal result was already accepted from the concurrent lookup;
        // a request failure (including an abort we issued at terminal time)
        // must not turn it back into unknown.
        return;
      }
      this.handleSubmissionFailure(
        error,
        'submit',
        input.epoch,
        input.submissionId,
      );
      return;
    }
    if (
      !this.isSubmissionAttemptCurrent(input.epoch, input.submissionId) ||
      serial !== this.submitSerial
    ) {
      return;
    }
    this.submitInFlight = false;
    this.submissionAbort = null;
    let validated: ReturnType<typeof validateSubmissionStatus>;
    try {
      validated = validateSubmissionStatus(value, {
        expectedScope: input.scope,
        expectedSubmissionId: input.submissionId,
      });
    } catch {
      this.applyInvalidReceipt(input.epoch, input.submissionId);
      return;
    }
    if (!validated.ok) {
      this.applyInvalidReceipt(input.epoch, input.submissionId);
      return;
    }
    this.applyStatus(
      validated.value,
      'submit',
      input.epoch,
      input.submissionId,
    );
  }

  private async performStatusLookup(): Promise<
    SubmissionStatus['status'] | 'superseded' | 'invalid' | 'error'
  > {
    const submission = this.state.submission;
    const submissionId = submission.submissionId;
    if (
      submissionId === null ||
      !isUnresolvedSubmission(submission) ||
      this.statusCall === null ||
      this.destroyed
    ) {
      return 'superseded';
    }
    if (this.statusInFlight) {
      return 'superseded';
    }
    const epoch = this.submissionEpoch;
    const scope = this.submissionScope ?? this.state.context.scope;
    this.clearAutoTimer();
    const serial = (this.statusSerial += 1);
    const abort = new AbortController();
    this.statusAbort = abort;
    this.statusInFlight = true;
    this.updateSubmission({ checking: true, error: null });
    if (!this.isStatusCurrent(epoch, submissionId, serial)) {
      this.statusInFlight = false;
      this.statusAbort = null;
      return 'superseded';
    }
    let value: unknown;
    try {
      value = await this.statusCall(
        Object.freeze({
          scope,
          submissionId,
          signal: abort.signal,
        }),
      );
    } catch (error) {
      if (!this.isStatusCurrent(epoch, submissionId, serial)) {
        return 'superseded';
      }
      this.statusInFlight = false;
      this.statusAbort = null;
      if (isTerminalSubmission(this.state.submission)) {
        return 'superseded';
      }
      this.handleSubmissionFailure(error, 'status', epoch, submissionId);
      return 'error';
    }
    if (!this.isStatusCurrent(epoch, submissionId, serial)) {
      return 'superseded';
    }
    this.statusInFlight = false;
    this.statusAbort = null;
    let validated: ReturnType<typeof validateSubmissionStatus>;
    try {
      validated = validateSubmissionStatus(value, {
        expectedScope: scope,
        expectedSubmissionId: submissionId,
      });
    } catch {
      this.applyInvalidReceipt(epoch, submissionId);
      return 'invalid';
    }
    if (!validated.ok) {
      this.applyInvalidReceipt(epoch, submissionId);
      return 'invalid';
    }
    return this.applyStatus(validated.value, 'status', epoch, submissionId);
  }

  /**
   * Applies one validated status. Terminal phases never regress; conflicting
   * terminal results keep the first result and demand manual reconciliation.
   * A late non-terminal result is discarded without changing the terminal state.
   */
  private applyStatus(
    status: SubmissionStatus,
    origin: 'submit' | 'status',
    epoch: number,
    submissionId: string,
  ): SubmissionStatus['status'] | 'superseded' {
    if (!this.isSubmissionAttemptCurrent(epoch, submissionId)) {
      return 'superseded';
    }
    const current = this.state.submission;
    const terminal = isTerminalSubmission(current);
    if (status.status === 'committed') {
      if (terminal) {
        if (current.phase === 'committed' && receiptsEqual(current.receipt, status.receipt)) {
          this.finishLateResult(epoch, submissionId);
          return 'committed';
        }
        this.terminalConflict(epoch, submissionId);
        return 'committed';
      }
      this.updateSubmission({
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
      this.afterTerminal(origin, epoch, submissionId);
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
          this.finishLateResult(epoch, submissionId);
          return 'rejected';
        }
        this.terminalConflict(epoch, submissionId);
        return 'rejected';
      }
      this.updateSubmission({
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
      this.afterTerminal(origin, epoch, submissionId);
      return 'rejected';
    }
    if (terminal) {
      // A response from an older concurrent request must not move a terminal
      // submission back to pending/unknown/expired.
      this.finishLateResult(epoch, submissionId);
      return current.phase === 'committed' ? 'committed' : 'rejected';
    }
    if (status.status === 'pending') {
      this.updateSubmission({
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
      this.updateSubmission({
        phase: 'unknown',
        retryAfterMs: null,
        error: null,
        checking: false,
      });
      this.scheduleAutoFollow(0, epoch, submissionId);
      return 'unknown';
    }
    this.clearAutoTimer();
    this.updateSubmission({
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

  private finishLateResult(epoch: number, submissionId: string): void {
    if (!this.isSubmissionAttemptCurrent(epoch, submissionId)) {
      return;
    }
    if (this.state.submission.checking && !this.statusInFlight) {
      this.updateSubmission({ checking: false });
    }
  }

  private terminalConflict(epoch: number, submissionId: string): void {
    if (!this.isSubmissionAttemptCurrent(epoch, submissionId)) {
      return;
    }
    this.clearAutoTimer();
    const submission = this.state.submission;
    this.update({
      contractViolation: 'SUBMISSION_TERMINAL_CONFLICT',
      submission: deepFreeze({
        ...submission,
        checking: false,
        reconciliationRequired: true,
        autoFollowStopped: true,
      }),
    });
  }

  private applyInvalidReceipt(epoch: number, submissionId: string): void {
    if (!this.isSubmissionAttemptCurrent(epoch, submissionId)) {
      return;
    }
    if (isTerminalSubmission(this.state.submission)) {
      this.finishLateResult(epoch, submissionId);
      return;
    }
    this.clearAutoTimer();
    this.update({
      contractViolation: 'SUBMISSION_RECEIPT_INVALID',
      submission: deepFreeze({
        ...this.state.submission,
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

  private handleSubmissionFailure(
    error: unknown,
    origin: 'submit' | 'status',
    epoch: number,
    submissionId: string,
  ): void {
    if (!this.isSubmissionAttemptCurrent(epoch, submissionId)) {
      return;
    }
    const normalized = normalizeProviderError(error);
    if (
      normalized.code === 'ACCESS_DENIED' ||
      normalized.code === 'SESSION_EXPIRED' ||
      normalized.code === 'VIEW_CHANGED'
    ) {
      this.handleSubmissionAccessFailure(
        normalized,
        normalized.code === 'SESSION_EXPIRED',
      );
      return;
    }
    if (
      normalized.code === 'RECONCILIATION_REQUIRED' ||
      normalized.code === 'IDEMPOTENCY_CONFLICT' ||
      normalized.code === 'CONTRACT_INVALID'
    ) {
      this.clearAutoTimer();
      this.updateSubmission({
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
        : this.state.submission.phase === 'pending'
          ? 'pending'
          : 'unknown';
    const retryAfterMs =
      normalized.retryAfterMs ??
      (origin === 'status' ? this.state.submission.retryAfterMs : null);
    this.updateSubmission({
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
  private handleSubmissionAccessFailure(
    error: TimelineProviderError,
    sessionExpired: boolean,
  ): void {
    this.cancelSubmissionWork();
    this.invalidateRequest();
    this.operationSerial += 1;
    this.seenCursors = new Set();
    this.rebuildIndex(EMPTY_ENTRIES);
    const stateBeforeDetach = this.state;
    this.detachSubmission('access');
    // The detach callback is host code. If it started a newer operation
    // (destroy, setContext, invalidate, refresh), that operation owns the state;
    // the old access failure must not overwrite it.
    if (this.destroyed || this.state !== stateBeforeDetach) {
      return;
    }
    this.update({
      ...this.clearedDisplay(),
      generations: this.generations({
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
  }

  /**
   * Cancels submission work and invalidates late results. The current state is
   * left for the caller to clear after detaching the original scope/ID.
   */
  private cancelSubmissionWork(): void {
    this.submissionEpoch += 1;
    this.submitSerial += 1;
    this.statusSerial += 1;
    this.submitInFlight = false;
    this.statusInFlight = false;
    this.submissionAbort?.abort();
    this.submissionAbort = null;
    this.statusAbort?.abort();
    this.statusAbort = null;
    this.clearAutoTimer();
  }

  private afterTerminal(
    origin: 'submit' | 'status',
    epoch: number,
    submissionId: string,
  ): void {
    // A subscriber may synchronously start a new logical submission, switch
    // context, or invalidate access from the terminal notification. In that
    // case the old operation must not touch the new operation's timer or abort
    // controller.
    if (!this.isSubmissionAttemptCurrent(epoch, submissionId)) {
      return;
    }
    this.clearAutoTimer();
    // Ask the concurrent request for the same logical submission to stop, but
    // keep its generation and serial valid. A provider that ignores the abort
    // may still return a contradictory terminal result, which must be detected
    // as SUBMISSION_TERMINAL_CONFLICT for the same session/access/ID. A provider
    // that honors the abort ends in an ignored request failure (the state is
    // already terminal). Context/access/destroy detach uses
    // cancelSubmissionWork, which does invalidate the generation instead.
    if (origin === 'status') {
      this.submissionAbort?.abort();
    } else {
      this.statusAbort?.abort();
    }
  }

  private clearAutoTimer(): number {
    this.autoTimerToken += 1;
    const handle = this.autoTimerHandle;
    this.autoTimerHandle = null;
    if (handle !== null && this.submissionScheduler !== undefined) {
      try {
        this.submissionScheduler.clearTimeout(handle);
      } catch {
        // A host scheduler defect cannot break controller teardown.
      }
    }
    return this.autoTimerToken;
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
    const scheduler = this.submissionScheduler;
    if (scheduler === undefined || this.destroyed) {
      return;
    }
    const submission = this.state.submission;
    if (
      !isUnresolvedSubmission(submission) ||
      submission.submissionId !== submissionId ||
      submission.reconciliationRequired
    ) {
      return;
    }
    if (submission.autoFollowCount >= LIMITS.statusPollMax) {
      if (!submission.autoFollowStopped) {
        this.updateSubmission({ autoFollowStopped: true });
      }
      return;
    }
    const token = this.clearAutoTimer();
    const delay = Math.max(this.submissionPollIntervalMs, retryAfterMs, 0);
    let now: number;
    try {
      now = scheduler.now();
    } catch {
      return;
    }
    const scheduledAt = now + delay;
    let handle: unknown;
    try {
      handle = scheduler.setTimeout(() => {
        this.fireAutoFollow(token, scheduledAt, epoch, submissionId);
      }, delay);
    } catch {
      return;
    }
    this.autoTimerHandle = handle;
  }

  private fireAutoFollow(
    token: number,
    scheduledAt: number,
    epoch: number,
    submissionId: string,
  ): void {
    if (this.destroyed || token !== this.autoTimerToken) {
      return;
    }
    this.autoTimerHandle = null;
    const scheduler = this.submissionScheduler;
    if (scheduler === undefined) {
      return;
    }
    let now: number;
    try {
      now = scheduler.now();
    } catch {
      return;
    }
    if (now < scheduledAt) {
      // A scheduler fired early (or its clock moved backwards): wait out the
      // remaining cooldown instead of issuing a too-short repeated request.
      try {
        this.autoTimerHandle = scheduler.setTimeout(
          () => this.fireAutoFollow(token, scheduledAt, epoch, submissionId),
          scheduledAt - now,
        );
      } catch {
        // Ignore a host scheduler defect; manual resolution remains possible.
      }
      return;
    }
    const submission = this.state.submission;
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
        this.updateSubmission({ autoFollowStopped: true });
      }
      return;
    }
    this.updateSubmission({
      autoFollowCount: submission.autoFollowCount + 1,
    });
    if (
      this.destroyed ||
      epoch !== this.submissionEpoch ||
      this.state.submission.submissionId !== submissionId
    ) {
      return;
    }
    void this.performStatusLookup().catch(() => {
      // Request failures are reported through state; nothing is thrown.
    });
  }

  private detachSubmission(reason: SubmissionDetachedReason): void {
    const submission = this.state.submission;
    if (!isUnresolvedSubmission(submission) || submission.submissionId === null) {
      return;
    }
    if (this.detachedSubmissionId === submission.submissionId) {
      return;
    }
    this.detachedSubmissionId = submission.submissionId;
    const scope = this.submissionScope ?? this.state.context.scope;
    const info: SubmissionDetachedInfo = Object.freeze({
      scope,
      submissionId: submission.submissionId,
      reason,
    });
    this.submissionScope = null;
    if (!this.onSubmissionDetached) {
      return;
    }
    try {
      this.onSubmissionDetached(info);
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
