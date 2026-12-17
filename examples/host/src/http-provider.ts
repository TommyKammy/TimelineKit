import type { HistoryProvider, ActivitySummary, SummaryRequest } from '@timelinekit/core/controller/history';
/**
 * Browser-safe HTTP `TimelineProvider` adapter for the reference host.
 *
 * This module intentionally has **no** `node:*` import and does not import the
 * server entry (`index.ts`), so a browser application can import just
 * `examples/host/src/http-provider.ts` without pulling in `node:sqlite`,
 * `node:http`, or `node:crypto`.
 *
 * Two credential modes:
 * - Node/service client: pass `sessionToken` (and optionally `origin`). The
 *   adapter sends an explicit Cookie header and an Origin header. This is the
 *   mode used by the host's Node tests.
 * - Browser client: omit `sessionToken`; the adapter uses
 *   `credentials: 'include'` so the browser attaches the host-managed,
 *   HttpOnly session cookie. It never sets Cookie or Origin manually. Pass only
 *   the CSRF token obtained from the host page/login response.
 *
 * The adapter is transport-only. For `SubmissionStatus` it performs a strict
 * closed-shape check and returns the original parsed object; it never
 * reconstructs a value by dropping unknown keys or an invalid `retryAfterMs`.
 * Page JSON is returned as-is for the SDK validator to judge.
 */

import type { SubmissionStatus, TimelinePage } from '@timelinekit/core';
import type {
  CommentingTimelineProvider,
  TimelineListRequest,
  TimelineProviderError,
} from '@timelinekit/core/controller';

// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { messageForCode, type HostErrorCode } from './errors.ts';

/**
 * Options for the browser-safe HTTP provider.
 *
 * Node/service mode: set `sessionToken`; Cookie and Origin are sent explicitly.
 * Browser mode: omit `sessionToken`; the browser sends the HttpOnly cookie via
 * `credentials: 'include'` and sets Origin itself. Only `csrfToken` is needed
 * for posting.
 */
export type HttpTimelineProviderOptions = {
  /** Set only after the host has advertised the newer endpoint. */
  newer?: boolean;
  /** Requires newer and explicit host support. */
  summary?: boolean;
  /** Origin only, e.g. `http://127.0.0.1:43210`. */
  baseUrl: string;
  /** Node/service cookie mode. Omit for browser-managed cookies. */
  sessionToken?: string;
  /** Required for posting; obtain it from the host login response/page. */
  csrfToken?: string;
  /** Node cookie mode only. */
  cookieName?: string;
  /** Node cookie mode only. Rejected in browser mode. */
  origin?: string;
  /** Defaults to `omit` in Node mode and `include` in browser mode. */
  credentials?: RequestCredentials;
  fetchImpl?: typeof fetch;
};

const PAGE_BYTES_MAX = 1024 * 1024;
/** Error bodies are bounded to the 4 KiB message/status contract. */
const ERROR_BODY_BYTES_MAX = 4 * 1024;
/**
 * Successful list / submit / status wire bodies keep the 1 MiB transport
 * budget. 4 KiB is a message-field limit, not the whole SubmissionStatus DTO.
 */
const STATUS_BYTES_MAX = 1024 * 1024;
const utf8Encoder = new TextEncoder();

const ERROR_CODES: readonly HostErrorCode[] = Object.freeze([
  'ACCESS_DENIED',
  'SESSION_EXPIRED',
  'VIEW_CHANGED',
  'CURSOR_EXPIRED',
  'RATE_LIMITED',
  'UNAVAILABLE',
  'CONTRACT_INVALID',
  'IDEMPOTENCY_CONFLICT',
  'RECONCILIATION_REQUIRED',
]);

function providerError(code: HostErrorCode): TimelineProviderError {
  return Object.freeze({
    name: 'TimelineProviderError',
    code,
    message: messageForCode(code),
  });
}

function abortError(): Error {
  const error = new Error('The request was aborted.');
  error.name = 'AbortError';
  return error;
}

function isErrorCode(value: unknown): value is HostErrorCode {
  return (
    typeof value === 'string' &&
    (ERROR_CODES as readonly string[]).includes(value)
  );
}

function statusToCode(status: number): HostErrorCode {
  if (status === 401) {
    return 'SESSION_EXPIRED';
  }
  if (status === 403) {
    return 'ACCESS_DENIED';
  }
  if (status === 410) {
    return 'CURSOR_EXPIRED';
  }
  if (status === 429) {
    return 'RATE_LIMITED';
  }
  if (status === 409) {
    return 'IDEMPOTENCY_CONFLICT';
  }
  if (status === 422) {
    return 'CONTRACT_INVALID';
  }
  return 'UNAVAILABLE';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function own(record: Record<string, unknown>, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  return descriptor !== undefined && 'value' in descriptor
    ? descriptor.value
    : undefined;
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.getOwnPropertyDescriptor(record, key) !== undefined;
}

/** Reject accessors, symbols and properties outside the closed shape. */
function assertOnlyKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
): void {
  for (const key of Object.getOwnPropertyNames(record)) {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined || !('value' in descriptor)) {
      throw providerError('CONTRACT_INVALID');
    }
    if (!allowed.includes(key)) {
      throw providerError('CONTRACT_INVALID');
    }
  }
  if (Object.getOwnPropertySymbols(record).length > 0) {
    throw providerError('CONTRACT_INVALID');
  }
}

/**
 * Strictly validate a submission-status response without rewriting it.
 *
 * Unlike the previous version, an unknown key (including one inside
 * `receipt` / `receipt.scope`), an unknown status string, or a present but
 * invalid `retryAfterMs` is a contract error. The original object is returned
 * so the SDK's public validator remains the authority on its wire limits.
 */
function readSubmissionStatus(
  value: unknown,
  submissionId: string,
): SubmissionStatus {
  if (!isRecord(value)) {
    throw providerError('CONTRACT_INVALID');
  }
  const status = own(value, 'status');
  if (status === 'unknown' || status === 'expired') {
    assertOnlyKeys(value, ['status']);
    return value as SubmissionStatus;
  }
  if (status === 'pending') {
    assertOnlyKeys(value, ['status', 'retryAfterMs']);
    if (hasOwn(value, 'retryAfterMs')) {
      const retryAfterMs = own(value, 'retryAfterMs');
      if (
        typeof retryAfterMs !== 'number' ||
        !Number.isSafeInteger(retryAfterMs) ||
        retryAfterMs < 0
      ) {
        throw providerError('CONTRACT_INVALID');
      }
    }
    return value as SubmissionStatus;
  }
  if (status === 'rejected') {
    assertOnlyKeys(value, ['status', 'code', 'message']);
    if (
      typeof own(value, 'code') !== 'string' ||
      typeof own(value, 'message') !== 'string'
    ) {
      throw providerError('CONTRACT_INVALID');
    }
    return value as SubmissionStatus;
  }
  if (status === 'committed') {
    assertOnlyKeys(value, ['status', 'receipt']);
    const receipt = own(value, 'receipt');
    if (!isRecord(receipt)) {
      throw providerError('CONTRACT_INVALID');
    }
    assertOnlyKeys(receipt, [
      'submissionId',
      'scope',
      'entryId',
      'committedAt',
      'projection',
    ]);
    const scope = own(receipt, 'scope');
    if (!isRecord(scope)) {
      throw providerError('CONTRACT_INVALID');
    }
    assertOnlyKeys(scope, ['tenantId', 'subject']);
    const subject = own(scope, 'subject');
    if (!isRecord(subject)) {
      throw providerError('CONTRACT_INVALID');
    }
    assertOnlyKeys(subject, ['type', 'id']);
    const receiptSubmissionId = own(receipt, 'submissionId');
    const projection = own(receipt, 'projection');
    if (
      typeof receiptSubmissionId !== 'string' ||
      receiptSubmissionId !== submissionId ||
      typeof own(scope, 'tenantId') !== 'string' ||
      typeof own(subject, 'type') !== 'string' ||
      typeof own(subject, 'id') !== 'string' ||
      typeof own(receipt, 'entryId') !== 'string' ||
      typeof own(receipt, 'committedAt') !== 'string' ||
      (projection !== 'ready' && projection !== 'pending')
    ) {
      throw providerError('CONTRACT_INVALID');
    }
    return value as SubmissionStatus;
  }
  throw providerError('CONTRACT_INVALID');
}

/**
 * Page JSON is returned unchanged. The SDK page validator is responsible for
 * closed-shape checks; the transport only rejects grossly malformed/oversized
 * responses and cursor misuse.
 */
function readTimelinePage(value: unknown): TimelinePage {
  if (!isRecord(value)) {
    throw providerError('CONTRACT_INVALID');
  }
  const scope = own(value, 'scope');
  const capabilities = own(value, 'capabilities');
  if (!isRecord(scope) || !isRecord(capabilities)) {
    throw providerError('CONTRACT_INVALID');
  }
  const subject = own(scope, 'subject');
  const entries = own(value, 'entries');
  const nextCursor = own(value, 'nextCursor');
  if (
    !isRecord(subject) ||
    typeof own(scope, 'tenantId') !== 'string' ||
    typeof own(subject, 'type') !== 'string' ||
    typeof own(subject, 'id') !== 'string' ||
    typeof own(value, 'viewId') !== 'string' ||
    typeof own(value, 'accessVersion') !== 'string' ||
    !Array.isArray(entries) ||
    entries.length > 100 ||
    (nextCursor !== null && typeof nextCursor !== 'string') ||
    !Array.isArray(own(capabilities, 'commentAudiences')) ||
    typeof own(capabilities, 'maxCommentBytes') !== 'number'
  ) {
    throw providerError('CONTRACT_INVALID');
  }
  return value as TimelinePage;
}

// Keep bounded reads, abort handling and wire errors identical for v1 list and bookmark requests.
function createTransport(options: HttpTimelineProviderOptions) {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('options must be an object');
  }
  const base = String(options.baseUrl ?? '').replace(/\/+$/u, '');
  let parsedBase: URL;
  try {
    parsedBase = new URL(base);
  } catch {
    throw new TypeError('baseUrl must be an http(s) URL');
  }
  if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
    throw new TypeError('baseUrl must be an http(s) URL');
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('a fetch implementation is required');
  }
  const nodeMode =
    typeof options.sessionToken === 'string' &&
    options.sessionToken.length > 0;
  if (!nodeMode && options.origin !== undefined) {
    throw new TypeError(
      'origin is only supported in Node cookie mode (sessionToken)',
    );
  }
  const cookie = nodeMode
    ? `${options.cookieName ?? 'tk_session'}=${encodeURIComponent(
        options.sessionToken!,
      )}`
    : null;
  const originHeader = nodeMode
    ? (options.origin ?? parsedBase.origin)
    : undefined;
  const credentials: RequestCredentials =
    options.credentials ?? (nodeMode ? 'omit' : 'include');
  const csrf = options.csrfToken;

  function url(path: string): URL {
    return new URL(path.replace(/^\/+/u, ''), `${base}/`);
  }

  function baseHeaders(): Record<string, string> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (cookie !== null) {
      headers.cookie = cookie;
    }
    if (originHeader !== undefined) {
      headers.origin = originHeader;
    }
    return headers;
  }

  function abortLike(error: unknown, signal: AbortSignal): boolean {
    return (
      signal.aborted ||
      (error !== null &&
        typeof error === 'object' &&
        (error as { name?: unknown }).name === 'AbortError')
    );
  }

  function providerFailure(error: unknown): boolean {
    return (
      error !== null &&
      typeof error === 'object' &&
      (error as { name?: unknown }).name === 'TimelineProviderError'
    );
  }

  function toBytes(value: unknown): Uint8Array {
    if (value instanceof Uint8Array) {
      return value;
    }
    if (value instanceof ArrayBuffer) {
      return new Uint8Array(value);
    }
    if (ArrayBuffer.isView(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    if (typeof value === 'string') {
      return utf8Encoder.encode(value);
    }
    // Do not silently skip an unreadable chunk: that would under-count the
    // received body and defeat the byte limit.
    throw providerError('CONTRACT_INVALID');
  }

  function cancelBestEffort(
    reader: ReadableStreamDefaultReader<Uint8Array>,
  ): void {
    // A malicious / never-settling stream must not make the provider wait for
    // cancellation. Fire-and-forget; releaseLock still happens in `finally`.
    try {
      void reader.cancel('timelinekit bounded read').catch(() => {});
    } catch {
      // Best effort only.
    }
  }

  /**
   * Read a response body with a hard raw-byte ceiling and UTF-8 validation.
   *
   * The reader counts actual stream bytes, not Content-Length. On the first
   * chunk that would exceed `maxBytes`, the stream is cancelled without
   * draining it and `CONTRACT_INVALID` is raised before JSON parsing. A UTF-8
   * sequence split across chunks is reconstructed by a streaming TextDecoder;
   * invalid UTF-8 is a contract error rather than a silently skipped byte.
   */
  async function readBoundedText(
    response: Response,
    maxBytes: number,
    signal: AbortSignal,
  ): Promise<string> {
    if (signal.aborted) {
      throw abortError();
    }
    const body = response.body;
    if (body === null || body === undefined) {
      return '';
    }
    if (typeof body.getReader !== 'function') {
      throw providerError('UNAVAILABLE');
    }
    let reader: ReadableStreamDefaultReader<Uint8Array>;
    try {
      reader = body.getReader();
    } catch {
      throw providerError('UNAVAILABLE');
    }
    let total = 0;
    let text = '';
    const decoder = new TextDecoder('utf-8', { fatal: true });
    // One pending-read rejection slot instead of racing every chunk against a
    // shared never-settling abort promise. Racing each read against the same
    // pending promise leaves one reaction attached to it per chunk for the
    // lifetime of the request (work proportional to the chunk count). A single
    // slot preserves abort interruption without accumulating those reactions.
    let rejectPendingRead: ((reason: unknown) => void) | null = null;
    const onAbort = (): void => {
      cancelBestEffort(reader);
      const reject = rejectPendingRead;
      rejectPendingRead = null;
      reject?.(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      for (;;) {
        if (signal.aborted) {
          throw abortError();
        }
        // Install the pending-read rejection slot and invoke read() inside the
        // same executor. A defensive/duck stream can abort synchronously
        // inside read(); installing the slot afterwards would lose that abort
        // and could leave the await pending forever. A null / non-thenable
        // return value is rejected explicitly instead of being confused with
        // the "read() threw synchronously" path.
        const readResult = new Promise<ReadableStreamReadResult<Uint8Array>>(
          (resolve, reject) => {
            rejectPendingRead = reject;
            let read: unknown;
            try {
              read = reader.read();
            } catch (error) {
              // A synchronous read failure must still release the slot; the
              // listener and reader lock are released by the outer finally.
              rejectPendingRead = null;
              reject(error);
              return;
            }
            if (
              read === null ||
              (typeof read !== 'object' && typeof read !== 'function') ||
              typeof (read as { then?: unknown }).then !== 'function'
            ) {
              rejectPendingRead = null;
              reject(new TypeError('reader.read() did not return a promise'));
              return;
            }
            try {
              (read as Promise<ReadableStreamReadResult<Uint8Array>>).then(
                resolve,
                reject,
              );
            } catch (error) {
              rejectPendingRead = null;
              reject(error);
            }
          },
        );
        const result = await readResult;
        rejectPendingRead = null;
        if (signal.aborted) {
          throw abortError();
        }
        if (result.done) {
          break;
        }
        const bytes = toBytes(result.value);
        total += bytes.byteLength;
        if (total > maxBytes) {
          cancelBestEffort(reader);
          throw providerError('CONTRACT_INVALID');
        }
        try {
          text += decoder.decode(bytes, { stream: true });
        } catch {
          cancelBestEffort(reader);
          throw providerError('CONTRACT_INVALID');
        }
      }
      if (signal.aborted) {
        throw abortError();
      }
      try {
        text += decoder.decode();
      } catch {
        cancelBestEffort(reader);
        throw providerError('CONTRACT_INVALID');
      }
      if (signal.aborted) {
        throw abortError();
      }
      return text;
    } catch (error) {
      if (abortLike(error, signal)) {
        throw abortError();
      }
      if (providerFailure(error)) {
        throw error;
      }
      throw providerError('UNAVAILABLE');
    } finally {
      rejectPendingRead = null;
      signal.removeEventListener('abort', onAbort);
      try {
        reader.releaseLock();
      } catch {
        // The reader may have been released/cancelled by the stream itself.
      }
    }
  }

  async function readError(
    response: Response,
    signal: AbortSignal,
  ): Promise<never> {
    let code: HostErrorCode | null = null;
    let text: string | null = null;
    try {
      // Error bodies are bounded by the 4 KiB budget. Content-Length is
      // deliberately not trusted; the stream counter is authoritative.
      text = await readBoundedText(response, ERROR_BODY_BYTES_MAX, signal);
    } catch (error) {
      if (abortLike(error, signal)) {
        throw abortError();
      }
      const providerCode =
        error !== null && typeof error === 'object'
          ? (error as { code?: unknown }).code
          : undefined;
      if (providerCode !== 'CONTRACT_INVALID') {
        // A transport/stream failure is UNAVAILABLE, not a status guess.
        throw providerError('UNAVAILABLE');
      }
      // Oversize / invalid-UTF-8 error bodies use the safe HTTP status
      // fallback below.
    }
    if (text !== null) {
      try {
        const parsed = JSON.parse(text) as {
          error?: { code?: unknown };
        };
        if (isErrorCode(parsed.error?.code)) {
          code = parsed.error.code;
        }
      } catch {
        // Malformed error body: use the HTTP status fallback.
      }
    }
    throw providerError(code ?? statusToCode(response.status));
  }

  async function requestJson(
    target: URL,
    init: RequestInit,
    signal: AbortSignal,
    maxBytes: number,
  ): Promise<unknown> {
    if (signal.aborted) {
      throw abortError();
    }
    let response: Response;
    try {
      response = await fetchImpl(target, {
        ...init,
        signal,
        cache: 'no-store',
        credentials,
      });
    } catch (error) {
      if (abortLike(error, signal)) {
        throw abortError();
      }
      throw providerError('UNAVAILABLE');
    }
    if (!response.ok) {
      await readError(response, signal);
    }
    const text = await readBoundedText(response, maxBytes, signal);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw providerError('CONTRACT_INVALID');
    }
  }

  return { url, csrf, baseHeaders, requestJson };
}

/** Same-origin browser binding for the optional bookmark store. No session token is exposed. */
export function createBookmarkRequest(baseUrl: string, csrfToken?: string) {
  const { url: endpoint, requestJson } = createTransport({ baseUrl });
  const path = endpoint('api/timeline/bookmark').pathname;
  return (url: string, method: 'GET' | 'POST', body: string | undefined, signal: AbortSignal) => {
    const target = new URL(url);
    if (target.origin !== location.origin || target.pathname !== path) throw providerError('CONTRACT_INVALID');
    const init = body === undefined ? {} : {
      headers: { 'x-timeline-csrf': csrfToken ?? '', 'content-type': 'application/json' }, body,
    };
    return requestJson(target, { method, ...init, redirect: 'error' }, signal, 16384);
  };
}

/**
 * Create an HTTP provider.
 *
 * Node/service mode: pass `sessionToken`; Cookie and Origin are set explicitly.
 * Browser mode: omit `sessionToken`; the browser attaches the host cookie
 * (`credentials: 'include'`) and sets Origin itself. Only `csrfToken` is needed
 * for posting.
 */
export function createHttpTimelineProvider(
  options: HttpTimelineProviderOptions,
): CommentingTimelineProvider & HistoryProvider {
  const { url, csrf, baseHeaders, requestJson } = createTransport(options);

  async function fetchWindow(request: TimelineListRequest & { entryId?: string }, newer: boolean) {
    const target = url(newer ? 'api/timeline/newer' : 'api/timeline');
    target.searchParams.set('tenantId', request.scope.tenantId);
    target.searchParams.set('subjectType', request.scope.subject.type);
    target.searchParams.set('subjectId', request.scope.subject.id);
    target.searchParams.set('limit', String(request.limit));
    if (request.entryId !== undefined) target.searchParams.set('entryId', request.entryId);
    if (request.cursor !== undefined) {
      target.searchParams.set('cursor', request.cursor);
    }
    for (const eventType of request.filter.eventTypes ?? []) {
      target.searchParams.append('eventType', eventType);
    }
    const value = await requestJson(
      target,
      {
        method: 'GET',
        headers: baseHeaders(),
      },
      request.signal,
      PAGE_BYTES_MAX + (newer ? 64 : 0),
    );
    return value;
  }
  async function list(request: TimelineListRequest & { entryId?: string }): Promise<TimelinePage> {
    return readTimelinePage(await fetchWindow(request, false));
  }

  return {
    list,
    listAround: list,
    ...(options.newer && options.summary && {
      async getActivitySummary({ scope, periodHours, signal }: SummaryRequest) {
        const target = url('api/timeline/summary');
        target.searchParams.set('tenantId', scope.tenantId);
        target.searchParams.set('subjectType', scope.subject.type);
        target.searchParams.set('subjectId', scope.subject.id);
        target.searchParams.set('periodHours', String(periodHours));
        // Like list(), the SDK validates the bounded JSON before use.
        return await requestJson(target, { method: 'GET', headers: baseHeaders() }, signal, 32768) as ActivitySummary;
      },
    }),
    ...(options.newer && {
      async listNewer(request: TimelineListRequest & { entryId: string }) {
        const value = await fetchWindow(request, true);
        if (!isRecord(value) || typeof value.hasNewer !== 'boolean' || Object.keys(value).length !== 2)
          throw providerError('CONTRACT_INVALID');
        return { page: readTimelinePage(value.page), hasNewer: value.hasNewer };
      },
    }),
    async submitComment(request) {
      if (typeof csrf !== 'string' || csrf.length === 0) {
        throw providerError('CONTRACT_INVALID');
      }
      const value = await requestJson(
        url('api/timeline/comments'),
        {
          method: 'POST',
          headers: {
            ...baseHeaders(),
            accept: 'application/json',
            'content-type': 'application/json',
            'x-timeline-csrf': csrf,
          },
          body: JSON.stringify({
            scope: request.scope,
            submissionId: request.submissionId,
            audience: request.audience,
            body: request.body,
          }),
        },
        request.signal,
        STATUS_BYTES_MAX,
      );
      return readSubmissionStatus(value, request.submissionId);
    },

    async getSubmissionStatus(request) {
      const target = url(
        `api/timeline/submissions/${encodeURIComponent(request.submissionId)}`,
      );
      target.searchParams.set('tenantId', request.scope.tenantId);
      target.searchParams.set('subjectType', request.scope.subject.type);
      target.searchParams.set('subjectId', request.scope.subject.id);
      const value = await requestJson(
        target,
        {
          method: 'GET',
          headers: baseHeaders(),
        },
        request.signal,
        STATUS_BYTES_MAX,
      );
      return readSubmissionStatus(value, request.submissionId);
    },
  };
}
