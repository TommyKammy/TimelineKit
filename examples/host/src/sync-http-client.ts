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
import { scopedRoutes, error, sameScope, statusError, checkpoint, readJson } from './browser-http.ts';
import { consumeFrames } from './sse-parser.js';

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

/** No credential or checkpoint is logged or persisted by this transport. */
export function createSyncHttpClient(options: Options) {
  const fetcher = options.fetchImpl ?? fetch;
  const { scope, url: routeUrl, query } = scopedRoutes(options);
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
  function url(route: string, extra: Record<string, string> = {}) {
    return routeUrl(route, { ...query(), ...extra });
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
    await consumeFrames(response, lastAppliedCheckpoint, options, {
      scope, ...activeContext, readers, current: () => context === activeContext,
      revoke: invalidate, validate: validateSyncFrame,
    });
  }

  return Object.freeze({ snapshot, page, stream, clear: invalidate });
}
