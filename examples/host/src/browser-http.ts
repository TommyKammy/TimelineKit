/** Shared, bounded response handling for the browser reference transports. */
import type { ReadonlyScope } from '@timelinekit/core';
// @ts-ignore Node type stripping requires explicit .ts.
import { HostError, type HostErrorCode } from './errors.ts';

const MAX_BYTES = 1024 * 1024;
export const error = (code: HostErrorCode) => new HostError(code);
export const sameScope = (a: ReadonlyScope, b: ReadonlyScope) =>
  a.tenantId === b.tenantId &&
  a.subject.type === b.subject.type &&
  a.subject.id === b.subject.id;
export function statusError(status: number): HostError {
  return error(
    status === 401
      ? 'SESSION_EXPIRED'
      : status === 403
        ? 'ACCESS_DENIED'
        : status === 410
          ? 'CURSOR_EXPIRED'
          : status === 429
            ? 'RATE_LIMITED'
            : status === 400 || status === 422
              ? 'CONTRACT_INVALID'
              : 'UNAVAILABLE',
  );
}
export function checkpoint(value: string): boolean {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    !/[\u0000-\u001f\u007f]/u.test(value) &&
    [...value].every((character) => {
      const cp = character.codePointAt(0)!;
      return cp < 0xd800 || cp > 0xdfff;
    }) &&
    new TextEncoder().encode(value).length <= 8192
  );
}
export function safeSegment(id: string): string {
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
export async function bytes(response: Response, max: number): Promise<Uint8Array> {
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
export async function readJson(response: Response, max = MAX_BYTES): Promise<unknown> {
  if (!/^application\/json(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '') || !response.body)
    throw error('CONTRACT_INVALID');
  const data = await bytes(response, max);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  } catch {
    throw error('CONTRACT_INVALID');
  }
}
// Only write transports interpret HTTP 409 as an idempotency conflict.
export function writeStatusError(status: number): HostError {
  return status === 409 ? error('IDEMPOTENCY_CONFLICT') : statusError(status);
}

/** Same-origin root and immutable scope shared by the v2 reference clients. */
export function scopedRoutes(options: { baseUrl?: string; scope: ReadonlyScope }, allowPrefix = false) {
  const origin = typeof location === 'undefined' ? options.baseUrl : location.origin;
  if (!origin) throw error('CONTRACT_INVALID');
  const base = new URL(options.baseUrl ?? origin, origin);
  if (base.origin === 'null' || base.origin !== new URL(origin).origin ||
      (allowPrefix ? !base.pathname.endsWith('/') : base.pathname !== '/') || base.search || base.hash || base.username || base.password)
    throw error('CONTRACT_INVALID');
  const scope = Object.freeze({
    tenantId: options.scope.tenantId,
    subject: Object.freeze({ ...options.scope.subject }),
  });
  function url(route: string, params: Record<string, string> = {}) {
    const value = new URL(route, base);
    if (value.origin !== base.origin) throw error('CONTRACT_INVALID');
    for (const [key, item] of Object.entries(params)) value.searchParams.set(key, item);
    return value.href;
  }
  const query = () => ({
    tenantId: scope.tenantId,
    subjectType: scope.subject.type,
    subjectId: scope.subject.id,
  });
  return { base, scope, query, url };
}

/** Attachment and edit writes share the transport but have distinct 409 contracts. */
export function writeRequest(
  fetcher: typeof fetch,
  options: { csrfToken: string },
  clear: () => void,
  conflict?: (response: Response, signal?: AbortSignal) => Promise<never>,
) {
  return async function request(
    url: string,
    method: 'GET' | 'POST' | 'DELETE',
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
      if (response.status === 409 && conflict) return conflict(response, signal);
      throw writeStatusError(response.status);
    }
    return readJson(response);
  };
}

/** Copy only expected data properties. Never invoke getters in a submission. */
export function submissionFields(
  input: object,
  expected: (fields: Record<string, PropertyDescriptor>) => string[],
): Record<string, unknown> {
  try {
    const fields = Object.getOwnPropertyDescriptors(input);
    const keys = expected(fields);
    if (Reflect.ownKeys(fields).length !== keys.length)
      throw error('CONTRACT_INVALID');
    const parts: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      const descriptor = fields[key];
      if (!descriptor?.enumerable || !('value' in descriptor))
        throw error('CONTRACT_INVALID');
      parts[key] = descriptor.value;
    }
    return parts;
  } catch {
    throw error('CONTRACT_INVALID');
  }
}
