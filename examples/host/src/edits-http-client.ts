/** Browser-safe M4 transport; lookup is read-only, continuation is explicit. */
import type { ReadonlyScope } from '@timelinekit/core';
import type { V2OperationResult } from '../../../packages/core/src/v2/index.js';
import { validateV2OperationResult } from '../../../packages/core/src/v2/index.js';
import {
  validateEditCommand,
  validateEditProjection,
  type EditCommand,
  type EditProjection,
} from '../../../packages/core/src/v2/edits/index.js';
// @ts-ignore Node type stripping requires an explicit .ts path.
import { scopedRoutes, safeSegment, readJson, error, sameScope, writeStatusError as statusError } from './browser-http.ts';
// @ts-ignore Node type stripping requires explicit .ts.
import { type HostErrorCode } from './errors.ts';

type Options = {
  scope: ReadonlyScope;
  accessVersion: string;
  csrfToken: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
};
export type EditRequest =
  | Omit<Extract<EditCommand, { action: 'edit' }>, 'schemaVersion' | 'scope'>
  | Omit<Extract<EditCommand, { action: 'delete' }>, 'schemaVersion' | 'scope'>;
/**
 * One unresolved immutable request is retained until terminal result or clear.
 * A pending lookup never commits; the caller explicitly calls submit again.
 */
export function createEditHttpClient(options: Options) {
  const fetcher = options.fetchImpl ?? fetch;
  if (!options.csrfToken || !options.accessVersion) throw error('CONTRACT_INVALID');
  const { scope, url, query } = scopedRoutes(options);
  const accessVersion = options.accessVersion;
  let pending: { operationId: string; targetId: string; wire: string } | null =
    null;
  let submitting = false;
  const clear = () => {
    pending = null;
  };
  async function request(
    path: string,
    method: 'GET' | 'POST',
    body?: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const headers: Record<string, string> = {};
    if (method === 'POST') {
      headers['x-timeline-csrf'] = options.csrfToken;
      headers['content-type'] = 'application/json';
    }
    const init: RequestInit = {
      method,
      headers,
      credentials: 'same-origin',
      redirect: 'error',
      signal: signal ?? null,
    };
    if (body !== undefined) init.body = body;
    const response = await fetcher(path, init);
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        clear();
        throw statusError(response.status);
      }
      if (response.status === 409) {
        let code: HostErrorCode = 'UNAVAILABLE';
        try {
          const payload = await readJson(response, 4096);
          if (
            payload &&
            typeof payload === 'object' &&
            !Array.isArray(payload) &&
            Object.keys(payload).length === 1 &&
            Object.hasOwn(payload, 'error')
          ) {
            const item = (payload as { error: unknown }).error;
            if (
              item &&
              typeof item === 'object' &&
              !Array.isArray(item) &&
              Object.keys(item).length === 2 &&
              Object.hasOwn(item, 'code') &&
              Object.hasOwn(item, 'message') &&
              typeof (item as { message: unknown }).message === 'string'
            ) {
              const candidate = (item as { code: unknown }).code;
              if (
                candidate === 'VIEW_CHANGED' ||
                candidate === 'IDEMPOTENCY_CONFLICT' ||
                candidate === 'RECONCILIATION_REQUIRED'
              )
                code = candidate;
            }
          }
        } catch {
          if (signal?.aborted) throw signal.reason;
          /* A malformed error never turns an unknown result into success. */
        }
        if (code === 'VIEW_CHANGED') clear();
        throw error(code);
      }
      throw statusError(response.status);
    }
    return readJson(response);
  }
  function result(
    raw: unknown,
    operationId: string,
    targetId: string,
  ): V2OperationResult {
    const parsed = validateV2OperationResult(raw);
    if (
      !parsed.ok ||
      parsed.value.operationId !== operationId ||
      (parsed.value.status === 'committed' &&
        (!sameScope(parsed.value.scope, scope) ||
          parsed.value.targetId !== targetId))
    ) {
      clear();
      throw error('CONTRACT_INVALID');
    }
    if (
      pending?.operationId === operationId &&
      pending.targetId === targetId &&
      (parsed.value.status === 'committed' ||
        parsed.value.status === 'rejected' ||
        parsed.value.status === 'expired')
    )
      clear();
    return parsed.value;
  }
  async function projection(
    entryId: string,
    signal?: AbortSignal,
  ): Promise<EditProjection> {
    const raw = await request(
      url(`/api/v2/timeline/edit-projections/${safeSegment(entryId)}`, query()),
      'GET',
      undefined,
      signal,
    );
    const parsed = validateEditProjection(raw);
    if (
      !parsed.ok ||
      !sameScope(parsed.value.scope, scope) ||
      parsed.value.entryId !== entryId
    ) {
      clear();
      throw error('CONTRACT_INVALID');
    }
    if (parsed.value.accessVersion !== accessVersion) {
      clear();
      throw error('VIEW_CHANGED');
    }
    return parsed.value;
  }
  async function submit(
    input: EditRequest,
    signal?: AbortSignal,
  ): Promise<V2OperationResult> {
    let parts: Record<string, unknown>;
    try {
      const descriptors = Object.getOwnPropertyDescriptors(input);
      const action = descriptors.action?.value;
      const keys = [
        'operationId',
        'targetId',
        'expectedWriteRevision',
        'audience',
        'action',
        ...(action === 'edit' ? ['body', 'attachments', 'mentions'] : []),
      ];
      if (action === 'delete' && descriptors.reason) keys.push('reason');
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
    const valid = validateEditCommand({ schemaVersion: 2, scope, ...parts });
    if (!valid.ok || !sameScope(valid.value.scope, scope))
      throw error('CONTRACT_INVALID');
    const wire = JSON.stringify(valid.value);
    const { operationId, targetId } = valid.value;
    if (
      pending &&
      (pending.operationId !== operationId ||
        pending.targetId !== targetId ||
        pending.wire !== wire)
    )
      throw error('IDEMPOTENCY_CONFLICT');
    if (submitting) throw error('UNAVAILABLE');
    pending = { operationId, targetId, wire };
    submitting = true;
    try {
      const reserved = result(
        await request(
          url('/api/v2/timeline/edit-reservations'),
          'POST',
          wire,
          signal,
        ),
        operationId,
        targetId,
      );
      if (reserved.status !== 'pending') return reserved;
      return result(
        await request(
          url('/api/v2/timeline/edit-commands'),
          'POST',
          wire,
          signal,
        ),
        operationId,
        targetId,
      );
    } finally {
      submitting = false;
    }
  }
  async function lookup(
    operationId: string,
    targetId: string,
    signal?: AbortSignal,
  ): Promise<V2OperationResult> {
    safeSegment(targetId);
    return result(
      await request(
        url(`/api/v2/timeline/operations/${safeSegment(operationId)}`, query()),
        'GET',
        undefined,
        signal,
      ),
      operationId,
      targetId,
    );
  }
  return Object.freeze({ projection, submit, lookup, clear });
}
