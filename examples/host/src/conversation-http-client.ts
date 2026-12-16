/** Same-origin negotiated conversation transport. Browser bundlers resolve core .js imports to TypeScript. */
import { readActivitySummary } from '../../../packages/core/src/controller/activity-summary.js';
import type { ConversationHistory, SummaryRequest } from '../../../packages/core/src/controller/history.js';
import type { ReadonlyScope } from '@timelinekit/core';
import {
  validateConversationSnapshot,
  validateConversationPage,
  validateConversationFrame,
  validateReactionCommand,
  validateReactionLookup,
  validateReactionResult,
  validateReadMarkerRequest,
  validateReadMarkerResponse,
  validateMarkReadCommand,
  validateMarkReadLookup,
  validateMarkReadResult,
  validateReplySubmission,
  validateReplyLookup,
  validateReplyResult,
  type ConversationSurface,
  type ConversationFrame,
  type ConversationSnapshot,
  type ConversationPage,
  type ReactionResult,
  type MarkReadResult,
  type ReadMarkerResponse,
  type ReplyResult,
  type ReactionCommand,
  type ReactionLookup,
  type MarkReadCommand,
  type MarkReadLookup,
  type ReadMarkerRequest,
  type ReplySubmission,
  type ReplyLookup,
} from '../../../packages/core/src/v2/conversation/index.js';
// @ts-ignore Node type stripping requires an explicit .ts path.
import { scopedRoutes, safeSegment as segment, error, sameScope, statusError, checkpoint, readJson } from './browser-http.ts';
// @ts-ignore Node type stripping requires explicit .ts.
import { HostError, TargetUnavailableError, type HostErrorCode } from './errors.ts';
import type { SyncFrameDecision } from './sync-http-client.js';
import { consumeFrames } from './sse-parser.js';

type Options = {
  scope: ReadonlyScope;
  accessVersion: string;
  csrfToken: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  limit?: number;
  /** Enable only for a host advertising conversation-newer. */
  newer?: boolean;
  summary?: boolean;
};
type Context = {
  surface: ConversationSurface;
  viewId: string;
  viewGeneration: symbol;
  accessVersion: string;
  readers: Set<ReadableStreamDefaultReader<Uint8Array>>;
};
type StreamOptions = {
  signal: AbortSignal;
  onOpen?: () => void;
  onFrame: (
    frame: ConversationFrame,
  ) => SyncFrameDecision | Promise<SyncFrameDecision>;
};
const surfaceKey = (s: ConversationSurface) =>
  s.kind === 'main' ? 'main' : JSON.stringify(['thread', s.rootId, s.audience]);
const sameSurface = (a: ConversationSurface, b: ConversationSurface) =>
  surfaceKey(a) === surfaceKey(b);
export interface ConversationHttpClient extends ConversationHistory {
  newer?: {
    limit: number;
    load(surface: ConversationSurface, anchorId: string, checkpoint: string, signal: AbortSignal):
      Promise<{page: ConversationPage; hasNewer: boolean}>;
  };
  snapshot(
    surface: ConversationSurface,
    anchorId: string | null,
    signal: AbortSignal,
    replyId?: string,
    stageView?: (commit: () => void) => void,
  ): Promise<ConversationSnapshot>;
  page(
    surface: ConversationSurface,
    cursor: string,
    signal: AbortSignal,
  ): Promise<ConversationPage>;
  stream(
    surface: ConversationSurface,
    checkpoint: string,
    options: StreamOptions,
  ): Promise<void>;
  reaction(
    command: ReactionCommand,
    signal: AbortSignal,
  ): Promise<ReactionResult>;
  reactionStatus(
    lookup: ReactionLookup,
    signal: AbortSignal,
  ): Promise<ReactionResult>;
  marker(
    request: ReadMarkerRequest,
    signal: AbortSignal,
  ): Promise<ReadMarkerResponse>;
  markRead(
    command: MarkReadCommand,
    signal: AbortSignal,
  ): Promise<MarkReadResult>;
  markReadStatus(
    lookup: MarkReadLookup,
    signal: AbortSignal,
  ): Promise<MarkReadResult>;
  reply(command: ReplySubmission, signal?: AbortSignal): Promise<ReplyResult>;
  replyStatus(lookup: ReplyLookup, signal?: AbortSignal): Promise<ReplyResult>;
  closeThread(surface: Extract<ConversationSurface, { kind: 'thread' }>): void;
  clear(): void;
}
/** One client owns separate view contexts; callers explicitly adopt checkpoints. */
export function createConversationHttpClient(
  options: Options,
): ConversationHttpClient {
  const fetcher = options.fetchImpl ?? fetch;
  if (!options.csrfToken || !checkpoint(options.accessVersion)) throw error('CONTRACT_INVALID');
  const { scope, url, query: scopeQuery } = scopedRoutes(options);
  const limit = options.limit ?? 30;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 30)
    throw error('CONTRACT_INVALID');
  const contexts = new Map<string, Context>(),
    generations = new Map<string, symbol>(),
    pending = new Map<string, { wire: string; surface: string }>();
  let epoch = 0;
  function close(key: string) {
    const old = contexts.get(key);
    contexts.delete(key);
    generations.delete(key);
    if (old)
      for (const reader of old.readers) void reader.cancel().catch(() => {});
  }
  function clear() {
    epoch++;
    for (const key of contexts.keys()) close(key);
    generations.clear();
    pending.clear();
  }
  const query = (surface: ConversationSurface) => ({
    ...scopeQuery(),
    surface: surface.kind,
    ...(surface.kind === 'thread'
      ? { rootId: surface.rootId, audience: surface.audience }
      : {}),
  });
  async function request(
    path: string,
    method: 'GET' | 'POST',
    signal: AbortSignal | undefined,
    current: () => boolean,
    surface: ConversationSurface,
    body?: string,
    staleCode: HostErrorCode = 'VIEW_CHANGED',
    anchored = false,
  ): Promise<unknown> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (method === 'POST') {
      headers['content-type'] = 'application/json';
      headers['x-timeline-csrf'] = options.csrfToken;
    }
    const response = await fetcher(path, {
      method,
      headers,
      credentials: 'same-origin',
      redirect: 'error',
      signal: signal ?? null,
      ...(body === undefined ? {} : { body }),
    });
    if (signal?.aborted) {
      void response.body?.cancel().catch(() => {});
      throw signal.reason;
    }
    if (!current()) {
      void response.body?.cancel().catch(() => {});
      throw error(staleCode);
    }
    if (!response.ok) {
      if (anchored && response.status === 404) throw new TargetUnavailableError();
      if (current()) {
        if (response.status === 401) clear();
        else if (response.status === 403) revokeSurface(surface);
      }
      throw statusError(response.status);
    }
    const value = await readJson(response);
    if (signal?.aborted) throw signal.reason;
    if (!current()) throw error(staleCode);
    return value;
  }
  function ctx(surface: ConversationSurface): Context {
    const context = contexts.get(surfaceKey(surface));
    if (!context) throw error('VIEW_CHANGED');
    return context;
  }
  function verifyScope(value: { scope: ReadonlyScope }): void {
    if (!sameScope(value.scope, scope)) throw error('CONTRACT_INVALID');
  }
  function current(context: Context): boolean {
    return contexts.get(surfaceKey(context.surface)) === context;
  }
  function revokeSurface(surface: ConversationSurface): void {
    if (surface.kind === 'main') {
      clear();
      return;
    }
    const key = surfaceKey(surface);
    close(key);
    for (const [id, item] of pending)
      if (item.surface === key) pending.delete(id);
  }
  function revoke(context: Context): void {
    revokeSurface(context.surface);
  }
  async function snapshot(
    surface: ConversationSurface,
    anchorId: string | null,
    signal: AbortSignal,
    replyId?: string,
    stageView?: (commit: () => void) => void,
  ) {
    const key = surfaceKey(surface);
    if (anchorId !== null) segment(anchorId);
    if (!generations.has(key) && generations.size >= 500)
      throw error('CONTRACT_INVALID');
    const generation = Symbol(),
      startEpoch = epoch;
    generations.set(key, generation);
    const fresh = () =>
      generation === generations.get(key) && startEpoch === epoch;
    try {
      const value = validateConversationSnapshot(
        await request(
          url('/api/v2/timeline/conversation-snapshot', {
            ...query(surface),
            limit: String(limit),
            ...(anchorId === null ? {} : { anchorId }),
            ...(replyId === undefined ? {} : { replyId }),
          }),
          'GET',
          signal,
          fresh,
          surface,
          undefined,
          'UNAVAILABLE',
          anchorId !== null,
        ),
      );
      if (
        !value.ok ||
        !sameSurface(value.value.surface, surface) ||
        !sameScope(value.value.sync.page.scope, scope)
      ) {
        revokeSurface(surface);
        throw error('CONTRACT_INVALID');
      }
      if (
        surface.kind === 'main' &&
        value.value.sync.page.accessVersion !== options.accessVersion
      ) {
        clear();
        throw error('VIEW_CHANGED');
      }
      if (value.value.anchorId !== anchorId) {
        revokeSurface(surface);
        throw error('CONTRACT_INVALID');
      }
      const existing = contexts.get(key);
      if (
        existing &&
        existing.accessVersion !== value.value.sync.page.accessVersion
      ) {
        revoke(existing);
        throw error('VIEW_CHANGED');
      }
      if (existing) {
        const commit = () => {
          existing.viewId = value.value.sync.page.viewId;
          existing.viewGeneration = Symbol();
          for (const reader of existing.readers) void reader.cancel().catch(() => {});
        };
        if (stageView) stageView(commit);
        else commit();
      } else {
        if (contexts.size >= 500) throw error('CONTRACT_INVALID');
        contexts.set(key, {
          surface: value.value.surface,
          viewId: value.value.sync.page.viewId,
          viewGeneration: Symbol(),
          accessVersion: value.value.sync.page.accessVersion,
          readers: new Set(),
        });
      }
      return value.value;
    } catch (cause) {
      if (
        fresh() &&
        cause instanceof HostError &&
        cause.code === 'CONTRACT_INVALID'
      )
        revokeSurface(surface);
      throw cause;
    } finally {
      if (generations.get(key) === generation) generations.delete(key);
    }
  }

  async function page(
    surface: ConversationSurface,
    cursor: string,
    signal: AbortSignal,
  ) {
    const c = ctx(surface);
    const viewGeneration = c.viewGeneration,
      viewId = c.viewId;
    if (!checkpoint(cursor)) throw error('CONTRACT_INVALID');
    const result = validateConversationPage(
      await request(
        url('/api/v2/timeline/conversation-page', {
          ...query(surface),
          limit: String(limit),
          cursor,
        }),
        'GET',
        signal,
        () => current(c) && c.viewGeneration === viewGeneration,
        c.surface,
        undefined,
        'UNAVAILABLE',
      ),
    );
    if (
      !result.ok ||
      !sameSurface(result.value.surface, surface) ||
      !sameScope(result.value.page.page.scope, scope) ||
      result.value.page.page.viewId !== viewId
    ) {
      revoke(c);
      throw error('CONTRACT_INVALID');
    }
    if (result.value.page.page.accessVersion !== c.accessVersion) {
      revoke(c);
      throw error('VIEW_CHANGED');
    }
    return result.value;
  }
  function bindOperation<
    T extends { scope: ReadonlyScope; surface: ConversationSurface },
  >(value: T): Context {
    verifyScope(value);
    return ctx(value.surface);
  }
  function save(
    kind: string,
    id: string,
    wire: string,
    context: Context,
  ): void {
    const key = kind + ':' + id,
      old = pending.get(key);
    if (
      old !== undefined &&
      (old.wire !== wire || old.surface !== surfaceKey(context.surface))
    )
      throw error('IDEMPOTENCY_CONFLICT');
    if (
      old === undefined &&
      (pending.size >= 500 ||
        [...pending.values()].reduce(
          (n, item) => n + new TextEncoder().encode(item.wire).length,
          0,
        ) +
          new TextEncoder().encode(wire).length >
          8 * 1024 * 1024)
    )
      throw error('CONTRACT_INVALID');
    pending.set(key, { wire, surface: surfaceKey(context.surface) });
  }
  function terminal(kind: string, id: string, status: string) {
    if (status === 'committed' || status === 'rejected' || status === 'expired')
      pending.delete(kind + ':' + id);
  }
  function checkReaction(raw: unknown, command: ReactionLookup, c: Context) {
    const result = validateReactionResult(raw);
    if (!result.ok || result.value.operationId !== command.operationId)
      throw error('CONTRACT_INVALID');
    const v = result.value;
    if (
      v.status === 'committed' &&
      (!sameScope(v.scope, scope) ||
        !sameSurface(v.surface, command.surface) ||
        v.targetId !== command.targetId ||
        v.accessVersion !== c.accessVersion)
    ) {
      revoke(c);
      throw error('VIEW_CHANGED');
    }
    terminal('reaction', command.operationId, v.status);
    return v;
  }
  async function reaction(command: ReactionCommand, signal: AbortSignal) {
    const value = validateReactionCommand(command);
    if (!value.ok) throw error('CONTRACT_INVALID');
    const v = value.value,
      c = bindOperation(v),
      wire = JSON.stringify(v);
    save('reaction', v.operationId, wire, c);
    return checkReaction(
      await request(
        url('/api/v2/timeline/reaction-commands'),
        'POST',
        signal,
        () => current(c),
        c.surface,
        wire,
      ),
      v,
      c,
    );
  }
  async function reactionStatus(lookup: ReactionLookup, signal: AbortSignal) {
    const value = validateReactionLookup(lookup);
    if (!value.ok) throw error('CONTRACT_INVALID');
    const v = value.value,
      c = bindOperation(v);
    return checkReaction(
      await request(
        url('/api/v2/timeline/reaction-operations/' + segment(v.operationId), {
          ...query(v.surface),
          targetId: v.targetId,
        }),
        'GET',
        signal,
        () => current(c),
        c.surface,
      ),
      v,
      c,
    );
  }
  async function marker(input: ReadMarkerRequest, signal: AbortSignal) {
    const parsed = validateReadMarkerRequest(input);
    if (!parsed.ok) throw error('CONTRACT_INVALID');
    const v = parsed.value,
      c = bindOperation(v);
    const result = validateReadMarkerResponse(
      await request(
        url('/api/v2/timeline/read-markers'),
        'POST',
        signal,
        () => current(c),
        c.surface,
        JSON.stringify(v),
      ),
    );
    if (
      !result.ok ||
      !sameScope(result.value.scope, scope) ||
      !sameSurface(result.value.surface, v.surface) ||
      result.value.targetId !== v.targetId ||
      result.value.accessVersion !== c.accessVersion
    ) {
      revoke(c);
      throw error('VIEW_CHANGED');
    }
    return result.value;
  }
  function checkRead(raw: unknown, lookup: MarkReadLookup, c: Context) {
    const result = validateMarkReadResult(raw);
    if (!result.ok || result.value.operationId !== lookup.operationId)
      throw error('CONTRACT_INVALID');
    const v = result.value;
    if (
      v.status === 'committed' &&
      (!sameScope(v.scope, scope) ||
        !sameSurface(v.surface, lookup.surface) ||
        v.accessVersion !== c.accessVersion)
    ) {
      revoke(c);
      throw error('VIEW_CHANGED');
    }
    terminal('read', lookup.operationId, v.status);
    return v;
  }
  async function markRead(command: MarkReadCommand, signal: AbortSignal) {
    const parsed = validateMarkReadCommand(command);
    if (!parsed.ok) throw error('CONTRACT_INVALID');
    const v = parsed.value,
      c = bindOperation(v),
      wire = JSON.stringify(v);
    save('read', v.operationId, wire, c);
    return checkRead(
      await request(
        url('/api/v2/timeline/read-commands'),
        'POST',
        signal,
        () => current(c),
        c.surface,
        wire,
      ),
      v,
      c,
    );
  }
  async function markReadStatus(lookup: MarkReadLookup, signal: AbortSignal) {
    const parsed = validateMarkReadLookup(lookup);
    if (!parsed.ok) throw error('CONTRACT_INVALID');
    const v = parsed.value,
      c = bindOperation(v);
    return checkRead(
      await request(
        url(
          '/api/v2/timeline/read-operations/' + segment(v.operationId),
          query(v.surface),
        ),
        'GET',
        signal,
        () => current(c),
        c.surface,
      ),
      v,
      c,
    );
  }
  function checkReply(raw: unknown, v: ReplyLookup, c: Context) {
    const result = validateReplyResult(raw);
    if (!result.ok || result.value.submissionId !== v.submissionId)
      throw error('CONTRACT_INVALID');
    const r = result.value;
    if (
      r.status.status === 'committed' &&
      (!('scope' in r) ||
        !sameScope(r.scope, scope) ||
        r.rootId !== v.rootId ||
        r.audience !== v.audience ||
        r.accessVersion !== c.accessVersion)
    ) {
      revoke(c);
      throw error('VIEW_CHANGED');
    }
    terminal('reply', v.submissionId, r.status.status);
    return r;
  }
  async function reply(command: ReplySubmission, signal?: AbortSignal) {
    const parsed = validateReplySubmission(command);
    if (!parsed.ok) throw error('CONTRACT_INVALID');
    const v = parsed.value;
    verifyScope(v);
    const c = ctx({ kind: 'thread', rootId: v.rootId, audience: v.audience }),
      wire = JSON.stringify(v);
    save('reply', v.submissionId, wire, c);
    const reservation = checkReply(
      await request(
        url('/api/v2/timeline/reply-reservations'),
        'POST',
        signal,
        () => current(c),
        c.surface,
        wire,
      ),
      v,
      c,
    );
    if (reservation.status.status !== 'pending') return reservation;
    return checkReply(
      await request(
        url('/api/v2/timeline/replies'),
        'POST',
        signal,
        () => current(c),
        c.surface,
        wire,
      ),
      v,
      c,
    );
  }
  async function replyStatus(lookup: ReplyLookup, signal?: AbortSignal) {
    const parsed = validateReplyLookup(lookup);
    if (!parsed.ok) throw error('CONTRACT_INVALID');
    const v = parsed.value;
    verifyScope(v);
    const c = ctx({ kind: 'thread', rootId: v.rootId, audience: v.audience });
    return checkReply(
      await request(
        url('/api/v2/timeline/reply-submissions/' + segment(v.submissionId), {
          tenantId: scope.tenantId,
          subjectType: scope.subject.type,
          subjectId: scope.subject.id,
          rootId: v.rootId,
          audience: v.audience,
        }),
        'GET',
        signal,
        () => current(c),
        c.surface,
      ),
      v,
      c,
    );
  }
  async function stream(
    surface: ConversationSurface,
    lastApplied: string,
    streamOptions: StreamOptions,
  ): Promise<void> {
    const c = ctx(surface);
    const viewGeneration = c.viewGeneration,
      viewId = c.viewId;
    const currentView = () => current(c) && c.viewGeneration === viewGeneration;
    if (!checkpoint(lastApplied) || typeof streamOptions.onFrame !== 'function')
      throw error('CONTRACT_INVALID');
    const response = await fetcher(
      url('/api/v2/timeline/conversation-stream', {
        ...query(surface),
        checkpoint: lastApplied,
      }),
      {
        method: 'GET',
        credentials: 'same-origin',
        redirect: 'error',
        signal: streamOptions.signal,
        headers: { accept: 'text/event-stream' },
      },
    );
    if (streamOptions.signal.aborted) {
      void response.body?.cancel().catch(() => {});
      throw streamOptions.signal.reason;
    }
    if (!currentView()) {
      await response.body?.cancel();
      return;
    }
    if (!response.ok) {
      if (currentView()) {
        if (response.status === 401) clear();
        else if (response.status === 403) revoke(c);
      }
      throw statusError(response.status);
    }
    await consumeFrames(response, lastApplied, streamOptions, {
      scope, viewId, accessVersion: c.accessVersion, readers: c.readers,
      current: currentView, revoke: () => revoke(c), validate: validateConversationFrame,
      accepts: value => sameSurface(value, surface),
    });
  }
  async function newer(surface: ConversationSurface, anchorId: string, token: string, signal: AbortSignal) {
    const c = ctx(surface), generation = c.viewGeneration;
    const raw = await request(url('/api/v2/timeline/conversation-newer', {
      ...query(surface), anchorId, checkpoint: token, limit: String(limit),
    }), 'GET', signal, () => current(c) && c.viewGeneration === generation, c.surface,
    undefined, 'UNAVAILABLE', true);
    if (!raw || typeof raw !== 'object' || Object.keys(raw).length !== 2 ||
        !('hasNewer' in raw) || typeof raw.hasNewer !== 'boolean' || !('page' in raw))
      throw error('CONTRACT_INVALID');
    const parsed = validateConversationPage(raw.page);
    if (!parsed.ok || !sameSurface(parsed.value.surface, surface) ||
        !sameScope(parsed.value.page.page.scope, scope) || parsed.value.page.page.viewId !== c.viewId ||
        parsed.value.page.page.entries.at(-1)?.entry.id !== anchorId)
      throw error('CONTRACT_INVALID');
    if (parsed.value.page.page.accessVersion !== c.accessVersion) {
      revoke(c);
      throw error('VIEW_CHANGED');
    }
    return { page: parsed.value, hasNewer: raw.hasNewer };
  }
  return Object.freeze({
    ...(options.newer && limit >= 2 && options.summary && {
      async getActivitySummary(input: SummaryRequest) {
        if (!sameScope(input.scope, scope)) throw error('CONTRACT_INVALID');
        const surface = { kind: 'main' } as const;
        const context = ctx(surface);
        const raw = await request(url('/api/v2/timeline/summary', {
          ...scopeQuery(), periodHours: String(input.periodHours),
        }), 'GET', input.signal, () => current(context), surface, undefined, 'UNAVAILABLE');
        const summary = readActivitySummary(raw, input, true);
        if (summary.accessVersion !== context.accessVersion) {
          revoke(context);
          throw error('VIEW_CHANGED');
        }
        return summary;
      },
    }),
    ...(options.newer && limit >= 2 && { newer: { limit, load: newer } }),
    snapshot,
    page,
    stream,
    reaction,
    reactionStatus,
    marker,
    markRead,
    markReadStatus,
    reply,
    replyStatus,
    // A normal close preserves pending wire identities across reopen. Only
    // revocation, terminal results and disposal retire pending operations.
    closeThread(surface: Extract<ConversationSurface, { kind: 'thread' }>) {
      close(surfaceKey(surface));
    },
    clear,
  });
}
