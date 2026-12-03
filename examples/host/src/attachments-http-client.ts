/** Browser-only M3 client. The reference host must never redirect upload routes. */
import type {
  Audience,
  ReadonlyScope,
  ReadonlySubmissionStatus,
} from '@timelinekit/core';
import { validateSubmissionStatus } from '../../../packages/core/src/index.js';
import {
  ATTACHMENT_POLICY,
  validateAttachmentProjection,
  validateAttachmentSubmission,
  validateDownloadRequest,
  validateMentionCandidateRequest,
  validateMentionCandidateResponse,
  validateUploadCreate,
  validateUploadRequest,
  validateUploadState,
  type AttachmentSubmission,
  type AttachmentProjection,
  type FileMetadata,
  type MentionCandidateResponse,
  type UploadState,
} from '../../../packages/core/src/v2/attachments/index.js';
// @ts-ignore Node type stripping requires explicit .ts.
import { HostError, type HostErrorCode } from './errors.ts';

type Options = {
  scope: ReadonlyScope;
  accessVersion: string;
  csrfToken: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  xhrFactory?: () => XMLHttpRequest;
};
type SubmitInput = Omit<AttachmentSubmission, 'schemaVersion' | 'scope'>;
const sameScope = (a: ReadonlyScope, b: ReadonlyScope) =>
  a.tenantId === b.tenantId &&
  a.subject.type === b.subject.type &&
  a.subject.id === b.subject.id;
const error = (code: HostErrorCode) => new HostError(code);
function statusError(status: number): HostError {
  return error(
    status === 401
      ? 'SESSION_EXPIRED'
      : status === 403
        ? 'ACCESS_DENIED'
        : status === 409
          ? 'IDEMPOTENCY_CONFLICT'
          : status === 410
            ? 'CURSOR_EXPIRED'
            : status === 429
              ? 'RATE_LIMITED'
              : status === 400 || status === 422
                ? 'CONTRACT_INVALID'
                : 'UNAVAILABLE',
  );
}
function abortError(): Error {
  const e = new Error('The request was aborted.');
  e.name = 'AbortError';
  return e;
}
function safeSegment(id: string): string {
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    [...id].length > 256 ||
    id === '.' ||
    id === '..' ||
    /[\u0000-\u001f\u007f]/u.test(id)
  )
    throw error('CONTRACT_INVALID');
  try {
    return encodeURIComponent(id);
  } catch {
    throw error('CONTRACT_INVALID');
  }
}
async function bytes(response: Response, max: number): Promise<Uint8Array> {
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/u.test(length) || Number(length) > max))
    throw error('CONTRACT_INVALID');
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > max) {
        await reader.cancel();
        throw error('CONTRACT_INVALID');
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}
async function json(response: Response): Promise<unknown> {
  const body = await bytes(response, 1024 * 1024);
  if (
    !/^application\/json(?:\s*;|\s*$)/i.test(
      response.headers.get('content-type') ?? '',
    )
  )
    throw error('CONTRACT_INVALID');
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    throw error('CONTRACT_INVALID');
  }
}

/**
 * A pending reserve/commit snapshot stays in memory until terminal status or
 * clear(). lookup() is read-only. To continue pending work, call submit again
 * with the exact same request. No external delivery is inferred from a status.
 */
export function createAttachmentHttpClient(options: Options) {
  const fetcher = options.fetchImpl ?? fetch;
  const origin =
    typeof location === 'undefined' ? options.baseUrl : location.origin;
  if (!origin || !options.csrfToken || !options.accessVersion)
    throw error('CONTRACT_INVALID');
  const base = new URL(options.baseUrl ?? origin, origin);
  if (
    base.origin !== new URL(origin).origin ||
    base.pathname !== '/' ||
    base.search ||
    base.hash ||
    base.username ||
    base.password
  )
    throw error('CONTRACT_INVALID');
  const scope = Object.freeze({
    tenantId: options.scope.tenantId,
    subject: Object.freeze({ ...options.scope.subject }),
  });
  const accessVersion = options.accessVersion;
  let pending: { id: string; wire: string } | null = null;
  let submitting = false;
  const clear = () => {
    pending = null;
  };
  function path(route: string, query?: Record<string, string>): string {
    const url = new URL(route, base);
    if (url.origin !== base.origin) throw error('CONTRACT_INVALID');
    if (query)
      for (const [key, value] of Object.entries(query))
        url.searchParams.set(key, value);
    return url.href;
  }
  const query = () => ({
    tenantId: scope.tenantId,
    subjectType: scope.subject.type,
    subjectId: scope.subject.id,
  });
  async function request(
    url: string,
    method: string,
    body?: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const headers: Record<string, string> = {};
    if (method !== 'GET') headers['x-timeline-csrf'] = options.csrfToken;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const init: RequestInit = {
      method,
      headers,
      credentials: 'same-origin',
      redirect: 'error',
      signal: signal ?? null,
    };
    if (body !== undefined) init.body = body;
    const response = await fetcher(url, init);
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) clear();
      throw statusError(response.status);
    }
    return json(response);
  }
  function checkedState(
    raw: unknown,
    audience: Audience,
    id?: string,
  ): UploadState {
    const parsed = validateUploadState(raw);
    if (
      !parsed.ok ||
      !sameScope(parsed.value.scope, scope) ||
      parsed.value.audience !== audience ||
      (id !== undefined && parsed.value.uploadId !== id)
    )
      throw error('CONTRACT_INVALID');
    return parsed.value;
  }
  function checkedStatus(raw: unknown, id: string): ReadonlySubmissionStatus {
    if (
      !raw ||
      typeof raw !== 'object' ||
      Array.isArray(raw) ||
      Object.keys(raw).length !== 2 ||
      !Object.hasOwn(raw, 'schemaVersion') ||
      !Object.hasOwn(raw, 'status') ||
      (raw as { schemaVersion: unknown }).schemaVersion !== 2
    )
      throw error('CONTRACT_INVALID');
    const result = validateSubmissionStatus(
      (raw as { status: unknown }).status,
    );
    if (
      !result.ok ||
      (result.value.status === 'committed' &&
        (result.value.receipt.submissionId !== id ||
          !sameScope(result.value.receipt.scope, scope)))
    )
      throw error('CONTRACT_INVALID');
    if (
      pending?.id === id &&
      (result.value.status === 'committed' ||
        result.value.status === 'rejected' ||
        result.value.status === 'expired')
    )
      clear();
    return result.value;
  }
  async function create(
    file: FileMetadata,
    audience: Audience,
    signal?: AbortSignal,
  ): Promise<UploadState> {
    const input = validateUploadCreate({
      schemaVersion: 2,
      scope,
      audience,
      file,
    });
    if (!input.ok) throw error('CONTRACT_INVALID');
    return checkedState(
      await request(
        path('/api/v2/timeline/uploads'),
        'POST',
        JSON.stringify(input.value),
        signal,
      ),
      audience,
    );
  }
  async function state(
    uploadId: string,
    audience: Audience,
    signal?: AbortSignal,
  ): Promise<UploadState> {
    if (
      !validateUploadRequest({ schemaVersion: 2, scope, audience, uploadId }).ok
    )
      throw error('CONTRACT_INVALID');
    return checkedState(
      await request(
        path(`/api/v2/timeline/uploads/${safeSegment(uploadId)}`, {
          ...query(),
          audience,
        }),
        'GET',
        undefined,
        signal,
      ),
      audience,
      uploadId,
    );
  }
  async function cancel(
    uploadId: string,
    audience: Audience,
    signal?: AbortSignal,
  ): Promise<UploadState> {
    if (
      !validateUploadRequest({ schemaVersion: 2, scope, audience, uploadId }).ok
    )
      throw error('CONTRACT_INVALID');
    return checkedState(
      await request(
        path(`/api/v2/timeline/uploads/${safeSegment(uploadId)}`, {
          ...query(),
          audience,
        }),
        'DELETE',
        undefined,
        signal,
      ),
      audience,
      uploadId,
    );
  }
  function upload(
    uploadId: string,
    file: File,
    audience: Audience,
    signal?: AbortSignal,
    onProgress?: (loaded: number, total: number) => void,
  ): Promise<UploadState> {
    if (signal?.aborted) return Promise.reject(abortError());
    if (
      !validateUploadRequest({ schemaVersion: 2, scope, audience, uploadId }).ok
    )
      return Promise.reject(error('CONTRACT_INVALID'));
    if (file.size > ATTACHMENT_POLICY.maxFileBytes)
      return Promise.reject(error('CONTRACT_INVALID'));
    const url = path(`/api/v2/timeline/uploads/${safeSegment(uploadId)}`, {
      ...query(),
      audience,
    });
    return new Promise((resolve, reject) => {
      const xhr = options.xhrFactory?.() ?? new XMLHttpRequest();
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', abort);
        fn();
      };
      const abort = () => {
        xhr.abort();
        finish(() => reject(abortError()));
      };
      xhr.open('PUT', url, true);
      xhr.withCredentials = false;
      xhr.setRequestHeader('x-timeline-csrf', options.csrfToken);
      xhr.setRequestHeader('content-type', 'application/octet-stream');
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) onProgress?.(event.loaded, event.total);
      };
      xhr.onprogress = (event) => {
        if (event.loaded > 1024 * 1024)
          finish(() => {
            xhr.abort();
            reject(error('CONTRACT_INVALID'));
          });
      };
      xhr.onerror = () => finish(() => reject(error('UNAVAILABLE')));
      xhr.onabort = () => finish(() => reject(abortError()));
      xhr.onload = () =>
        finish(() => {
          try {
            if (xhr.status < 200 || xhr.status >= 300) {
              if (xhr.status === 401 || xhr.status === 403) clear();
              throw statusError(xhr.status);
            }
            if (
              xhr.responseURL &&
              new URL(xhr.responseURL).origin !== base.origin
            )
              throw error('CONTRACT_INVALID');
            if (
              !/^application\/json(?:\s*;|\s*$)/i.test(
                xhr.getResponseHeader('content-type') ?? '',
              ) ||
              new TextEncoder().encode(xhr.responseText).length > 1024 * 1024
            )
              throw error('CONTRACT_INVALID');
            resolve(
              checkedState(JSON.parse(xhr.responseText), audience, uploadId),
            );
          } catch (e) {
            reject(e instanceof SyntaxError ? error('CONTRACT_INVALID') : e);
          }
        });
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) {
        abort();
        return;
      }
      xhr.send(file);
    });
  }
  async function candidates(
    audience: Audience,
    search: string,
    signal?: AbortSignal,
  ): Promise<MentionCandidateResponse> {
    if (
      !validateMentionCandidateRequest({
        schemaVersion: 2,
        scope,
        audience,
        query: search,
      }).ok
    )
      throw error('CONTRACT_INVALID');
    const value = await request(
      path('/api/v2/timeline/mention-candidates', {
        ...query(),
        audience,
        query: search,
      }),
      'GET',
      undefined,
      signal,
    );
    const result = validateMentionCandidateResponse(value);
    if (
      !result.ok ||
      !sameScope(result.value.scope, scope) ||
      result.value.audience !== audience
    )
      throw error('CONTRACT_INVALID');
    if (result.value.accessVersion !== accessVersion) {
      clear();
      throw error('VIEW_CHANGED');
    }
    return result.value;
  }
  async function submit(
    input: SubmitInput,
    signal?: AbortSignal,
  ): Promise<ReadonlySubmissionStatus> {
    let parts: Record<string, unknown>;
    try {
      const descriptors = Object.getOwnPropertyDescriptors(input);
      const keys = [
        'submissionId',
        'audience',
        'body',
        'attachments',
        'mentions',
      ];
      if (
        Reflect.ownKeys(descriptors).length !== keys.length ||
        keys.some(
          (key) =>
            !descriptors[key] ||
            !('value' in descriptors[key]!) ||
            !descriptors[key]!.enumerable,
        )
      )
        throw error('CONTRACT_INVALID');
      parts = Object.fromEntries(
        keys.map((key) => [key, descriptors[key]!.value]),
      );
    } catch {
      throw error('CONTRACT_INVALID');
    }
    const valid = validateAttachmentSubmission({
      schemaVersion: 2,
      scope,
      ...parts,
    });
    if (!valid.ok || !sameScope(valid.value.scope, scope))
      throw error('CONTRACT_INVALID');
    const wire = JSON.stringify(valid.value);
    const id = valid.value.submissionId;
    if (pending && (pending.id !== id || pending.wire !== wire))
      throw error('IDEMPOTENCY_CONFLICT');
    if (submitting) throw error('UNAVAILABLE');
    pending = { id, wire };
    submitting = true;
    try {
      const reserved = checkedStatus(
        await request(
          path('/api/v2/timeline/attachment-reservations'),
          'POST',
          wire,
          signal,
        ),
        id,
      );
      if (reserved.status !== 'pending') return reserved;
      return checkedStatus(
        await request(
          path('/api/v2/timeline/attachment-comments'),
          'POST',
          wire,
          signal,
        ),
        id,
      );
    } finally {
      submitting = false;
    }
  }
  async function lookup(
    submissionId: string,
    signal?: AbortSignal,
  ): Promise<ReadonlySubmissionStatus> {
    return checkedStatus(
      await request(
        path(
          `/api/v2/timeline/attachment-submissions/${safeSegment(submissionId)}`,
          query(),
        ),
        'GET',
        undefined,
        signal,
      ),
      submissionId,
    );
  }
  async function projection(
    entryId: string,
    signal?: AbortSignal,
  ): Promise<AttachmentProjection> {
    const raw = await request(
      path(
        `/api/v2/timeline/attachment-projections/${safeSegment(entryId)}`,
        query(),
      ),
      'GET',
      undefined,
      signal,
    );
    const result = validateAttachmentProjection(raw);
    if (
      !result.ok ||
      !sameScope(result.value.scope, scope) ||
      result.value.entryId !== entryId
    ) {
      clear();
      throw error('CONTRACT_INVALID');
    }
    if (result.value.accessVersion !== accessVersion) {
      clear();
      throw error('VIEW_CHANGED');
    }
    return result.value;
  }
  async function download(
    entryId: string,
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<Blob> {
    if (
      !validateDownloadRequest({
        schemaVersion: 2,
        scope,
        entryId,
        attachmentId,
      }).ok
    )
      throw error('CONTRACT_INVALID');
    const response = await fetcher(
      path(`/api/v2/timeline/attachments/${safeSegment(attachmentId)}`, {
        ...query(),
        entryId,
      }),
      {
        method: 'GET',
        credentials: 'same-origin',
        redirect: 'error',
        signal: signal ?? null,
      },
    );
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) clear();
      throw statusError(response.status);
    }
    if (
      !/^application\/octet-stream(?:\s*;|\s*$)/i.test(
        response.headers.get('content-type') ?? '',
      )
    )
      throw error('CONTRACT_INVALID');
    const data = await bytes(response, ATTACHMENT_POLICY.maxFileBytes);
    return new Blob([data.buffer as ArrayBuffer], {
      type: 'application/octet-stream',
    });
  }
  return Object.freeze({
    create,
    upload,
    state,
    cancel,
    candidates,
    submit,
    lookup,
    download,
    projection,
    clear,
  });
}
