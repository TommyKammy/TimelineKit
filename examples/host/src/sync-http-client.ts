/**
 * Browser-bundler source: resolve relative `.js` imports to their TypeScript
 * sources (or use the built `@timelinekit/core/v2/sync` subpath in a packaged
 * application). This example is not a direct Node type-stripping entry point.
 * The reducer, not SSE receipt, owns the applied checkpoint.
 */
import type { ReadonlyScope } from '@timelinekit/core';
import {
  validateSyncSnapshot,
  validateSyncPage,
  validateSyncFrame,
  type SyncSnapshot,
  type SyncPage,
  type SyncFrame,
} from '../../../packages/core/src/v2/sync/index.js';
// @ts-ignore Node type stripping requires an explicit .ts path.
import { HostError, type HostErrorCode } from './errors.ts';
import { consumeSse } from './sse-parser.js';

type Options = {
  scope: ReadonlyScope;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  limit?: number;
};
export type SyncFrameDecision = Readonly<
  { status: 'applied' | 'duplicate'; checkpoint: string } | { status: 'stop' }
>;
type StreamOptions = {
  signal?: AbortSignal;
  onOpen?: () => void;
  onFrame: (frame: SyncFrame) => SyncFrameDecision | Promise<SyncFrameDecision>;
};
const MAX_BYTES = 1024 * 1024;
const error = (code: HostErrorCode) => new HostError(code);
const sameScope = (a: ReadonlyScope, b: ReadonlyScope) =>
  a.tenantId === b.tenantId &&
  a.subject.type === b.subject.type &&
  a.subject.id === b.subject.id;
function statusError(status: number): HostError {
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
function checkpoint(value: string): boolean {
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
async function readJson(response: Response): Promise<unknown> {
  const length = response.headers.get('content-length');
  if (length !== null && (!/^\d+$/u.test(length) || Number(length) > MAX_BYTES))
    throw error('CONTRACT_INVALID');
  if (
    !/^application\/json(?:\s*;|\s*$)/i.test(
      response.headers.get('content-type') ?? '',
    ) ||
    !response.body
  )
    throw error('CONTRACT_INVALID');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.length;
      if (size > MAX_BYTES) {
        await reader.cancel();
        throw error('CONTRACT_INVALID');
      }
      chunks.push(item.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw error('CONTRACT_INVALID');
  }
}

/** No credential or checkpoint is logged or persisted by this transport. */
export function createSyncHttpClient(options: Options) {
  const fetcher = options.fetchImpl ?? fetch;
  const origin =
    typeof location === 'undefined' ? options.baseUrl : location.origin;
  if (!origin) throw error('CONTRACT_INVALID');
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
  const limit = options.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw error('CONTRACT_INVALID');
  let context: { viewId: string; accessVersion: string } | null = null;
  let snapshotGeneration = 0;
  const readers = new Set<ReadableStreamDefaultReader<Uint8Array>>();
  function invalidate(): void {
    context = null;
    snapshotGeneration++;
    for (const reader of readers) void reader.cancel().catch(() => {});
  }
  function url(route: string, extra: Record<string, string> = {}): string {
    const value = new URL(route, base);
    if (value.origin !== base.origin) throw error('CONTRACT_INVALID');
    for (const [key, item] of Object.entries({
      tenantId: scope.tenantId,
      subjectType: scope.subject.type,
      subjectId: scope.subject.id,
      ...extra,
    }))
      value.searchParams.set(key, item);
    return value.href;
  }
  async function get(
    path: string,
    signal: AbortSignal | undefined,
    isCurrent: () => boolean,
  ): Promise<Response> {
    const response = await fetcher(path, {
      method: 'GET',
      credentials: 'same-origin',
      redirect: 'error',
      signal: signal ?? null,
      headers: { accept: 'application/json' },
    });
    if (!response.ok) {
      if ((response.status === 401 || response.status === 403) && isCurrent())
        invalidate();
      throw statusError(response.status);
    }
    return response;
  }
  async function snapshot(signal?: AbortSignal): Promise<SyncSnapshot> {
    invalidate();
    const generation = snapshotGeneration;
    const response = await get(
      url('/api/v2/timeline/sync-snapshot', { limit: String(limit) }),
      signal,
      () => generation === snapshotGeneration,
    );
    const parsed = validateSyncSnapshot(await readJson(response));
    if (generation !== snapshotGeneration) throw error('VIEW_CHANGED');
    if (!parsed.ok || !sameScope(parsed.value.page.scope, scope))
      throw error('CONTRACT_INVALID');
    context = {
      viewId: parsed.value.page.viewId,
      accessVersion: parsed.value.page.accessVersion,
    };
    return parsed.value;
  }
  async function page(cursor: string, signal?: AbortSignal): Promise<SyncPage> {
    if (!context || !checkpoint(cursor)) throw error('CONTRACT_INVALID');
    const activeContext = context;
    const response = await get(
      url('/api/v2/timeline/sync-page', { limit: String(limit), cursor }),
      signal,
      () => context === activeContext,
    );
    const parsed = validateSyncPage(await readJson(response));
    if (context !== activeContext) throw error('VIEW_CHANGED');
    if (
      !parsed.ok ||
      !sameScope(parsed.value.page.scope, scope) ||
      parsed.value.page.viewId !== activeContext.viewId
    ) {
      invalidate();
      throw error('CONTRACT_INVALID');
    }
    if (parsed.value.page.accessVersion !== activeContext.accessVersion) {
      invalidate();
      throw error('VIEW_CHANGED');
    }
    return parsed.value;
  }
  async function stream(
    lastAppliedCheckpoint: string,
    options: StreamOptions,
  ): Promise<void> {
    if (
      !context ||
      !checkpoint(lastAppliedCheckpoint) ||
      typeof options.onFrame !== 'function'
    )
      throw error('CONTRACT_INVALID');
    const activeContext = context;
    const response = await fetcher(
      url('/api/v2/timeline/sync-stream', {
        checkpoint: lastAppliedCheckpoint,
      }),
      {
        method: 'GET',
        credentials: 'same-origin',
        redirect: 'error',
        signal: options.signal ?? null,
        headers: { accept: 'text/event-stream' },
      },
    );
    if (!response.ok) {
      if (
        (response.status === 401 || response.status === 403) &&
        context === activeContext
      )
        invalidate();
      throw statusError(response.status);
    }
    if (
      !/^text\/event-stream(?:\s*;|\s*$)/i.test(
        response.headers.get('content-type') ?? '',
      ) ||
      !response.body
    )
      throw error('CONTRACT_INVALID');
    if (context !== activeContext) {
      await response.body.cancel();
      return;
    }
    let appliedCheckpoint = lastAppliedCheckpoint;
    try {
      await consumeSse(response.body, {
        signal: options.signal,
        current: () => context === activeContext,
        onOpen: options.onOpen,
        onReader: (reader, add) => {
          if (add) readers.add(reader);
          else readers.delete(reader);
        },
        onEvent: async (event) => {
          let payload: unknown;
          try {
            payload = JSON.parse(event.data);
          } catch {
            throw error('CONTRACT_INVALID');
          }
          const parsed = validateSyncFrame(payload);
          if (!parsed.ok || parsed.value.kind !== event.name)
            throw error('CONTRACT_INVALID');
          const frame = parsed.value;
          if (frame.kind === 'delta') {
            if (
              event.id !== frame.next ||
              !sameScope(frame.scope, scope) ||
              frame.viewId !== activeContext.viewId
            ) {
              invalidate();
              throw error('CONTRACT_INVALID');
            }
            if (frame.accessVersion !== activeContext.accessVersion) {
              invalidate();
              throw error('VIEW_CHANGED');
            }
            const adopted = await options.onFrame(frame);
            if (context !== activeContext) return false;
            if (adopted.status === 'stop') {
              invalidate();
              return false;
            }
            if (
              adopted.status === 'applied' &&
              adopted.checkpoint === frame.next
            )
              appliedCheckpoint = adopted.checkpoint;
            else if (
              adopted.status !== 'duplicate' ||
              adopted.checkpoint !== appliedCheckpoint
            ) {
              invalidate();
              throw error('CONTRACT_INVALID');
            }
            return true;
          }
          if (event.id !== null) throw error('CONTRACT_INVALID');
          invalidate();
          await options.onFrame(frame);
          return false;
        },
      });
    } catch (cause) {
      if (
        context === activeContext &&
        cause instanceof HostError &&
        (cause.code === 'CONTRACT_INVALID' || cause.code === 'VIEW_CHANGED')
      )
        invalidate();
      throw cause;
    }
  }

  return Object.freeze({ snapshot, page, stream, clear: invalidate });
}
