/**
 * T1 headless, read-only timeline controller.
 *
 * The controller performs list I/O only through the injected provider. It
 * never fetches, touches the DOM, reads the clock, or uses randomness. Late
 * provider results are discarded by an internal request serial even when the
 * provider ignores the abort signal.
 */

import {
  LIMITS,
  type Scope,
  type TimelineEntry,
  type TimelineFilter,
  type TimelinePage,
} from '../model.js';
import { validateTimelinePage } from '../validate.js';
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
  type InvalidateInput,
  type ProviderErrorCode,
  type SubmissionDetachedInfo,
  type SubmissionDetachedReason,
  type SubmissionState,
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
} from './types.js';

const EMPTY_ENTRIES: readonly TimelineEntry[] = Object.freeze([]);

const FALLBACK_MESSAGE = 'The timeline request failed.';
const CONTRACT_MESSAGE = 'The timeline response did not satisfy the contract.';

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

  private readonly pageSize: number;

  private readonly retentionLimit: number;

  private readonly maxRetainedBytes: number;

  private readonly onSubmissionDetached:
    | ((info: SubmissionDetachedInfo) => void)
    | undefined;

  private readonly listeners = new Set<TimelineStateListener>();

  private readonly detachedSubmissions = new Set<string>();

  private state: TimelineControllerState;

  private entryIndex: EntryIndex = new Map();

  private seenCursors = new Set<string>();

  private requestSerial = 0;

  /** Monotonic token for one list operation, including its recovery fetches. */
  private operationSerial = 0;

  private activeAbort: AbortController | null = null;

  private destroyed = false;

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

    const context = normalizeContext(ownValue(optionRecord, 'context'));
    const filter = normalizeFilter(ownValue(optionRecord, 'filter'));
    const createSubmissionId = ownValue(optionRecord, 'createSubmissionId');
    if (typeof createSubmissionId !== 'function') {
      throw new TypeError('options.createSubmissionId must be a function');
    }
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

  submit(_input: TimelineSubmitInput): Promise<void> {
    return Promise.reject(new TimelineSubmissionUnavailableError());
  }

  resolveSubmission(): Promise<void> {
    return Promise.reject(new TimelineSubmissionUnavailableError());
  }

  retrySubmission(): Promise<void> {
    return Promise.reject(new TimelineSubmissionUnavailableError());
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
    this.detachSubmission('access');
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

  private detachSubmission(reason: SubmissionDetachedReason): void {
    const submission = this.state.submission;
    if (!isUnresolvedSubmission(submission) || submission.submissionId === null) {
      return;
    }
    if (this.detachedSubmissions.has(submission.submissionId)) {
      return;
    }
    this.detachedSubmissions.add(submission.submissionId);
    if (!this.onSubmissionDetached) {
      return;
    }
    try {
      this.onSubmissionDetached({
        scope: this.state.context.scope,
        submissionId: submission.submissionId,
        reason,
      });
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
