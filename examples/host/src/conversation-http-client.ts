/** Same-origin negotiated conversation transport. Browser bundlers resolve core .js imports to TypeScript. */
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
import { HostError, type HostErrorCode } from './errors.ts';
import type { SyncFrameDecision } from './sync-http-client.js';
import { consumeSse } from './sse-parser.js';

type Options = {
  scope: ReadonlyScope;
  accessVersion: string;
  csrfToken: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  limit?: number;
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
const MAX_BYTES = 1024 * 1024;
const error = (code: HostErrorCode) => new HostError(code);
const sameScope = (a: ReadonlyScope, b: ReadonlyScope) =>
  a.tenantId === b.tenantId &&
  a.subject.type === b.subject.type &&
  a.subject.id === b.subject.id;
const surfaceKey = (s: ConversationSurface) =>
  s.kind === 'main' ? 'main' : JSON.stringify(['thread', s.rootId, s.audience]);
const sameSurface = (a: ConversationSurface, b: ConversationSurface) =>
  surfaceKey(a) === surfaceKey(b);
function segment(v: string): string {
  if (!checkpoint(v) || v === '.' || v === '..' || [...v].length > 256)
    throw error('CONTRACT_INVALID');
  try {
    return encodeURIComponent(v);
  } catch {
    throw error('CONTRACT_INVALID');
  }
}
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

export interface ConversationHttpClient {
  snapshot(
    surface: ConversationSurface,
    anchorId: string | null,
    signal: AbortSignal,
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
  clear(): void;
}
/** One client owns separate view contexts; callers explicitly adopt checkpoints. */
export function createConversationHttpClient(
  options: Options,
): ConversationHttpClient {
  const fetcher = options.fetchImpl ?? fetch;
  const origin =
    typeof location === 'undefined' ? options.baseUrl : location.origin;
  if (!origin || !options.csrfToken || !checkpoint(options.accessVersion))
    throw error('CONTRACT_INVALID');
  const base = new URL(options.baseUrl ?? origin, origin),
    trusted = new URL(origin);
  if (
    base.origin === 'null' ||
    trusted.origin === 'null' ||
    base.origin !== trusted.origin ||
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
    ...{
      tenantId: scope.tenantId,
      subjectType: scope.subject.type,
      subjectId: scope.subject.id,
    },
    surface: surface.kind,
    ...(surface.kind === 'thread'
      ? { rootId: surface.rootId, audience: surface.audience }
      : {}),
  });
  function url(path: string, params: Record<string, string> = {}): string {
    const u = new URL(path, base);
    if (u.origin !== base.origin) throw error('CONTRACT_INVALID');
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return u.href;
  }
  async function request(
    path: string,
    method: 'GET' | 'POST',
    signal: AbortSignal | undefined,
    current: () => boolean,
    surface: ConversationSurface,
    body?: string,
    staleCode: HostErrorCode = 'VIEW_CHANGED',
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
      void response.body?.cancel();
      throw signal.reason;
    }
    if (!current()) {
      void response.body?.cancel();
      throw error(staleCode);
    }
    if (!response.ok) {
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
          }),
          'GET',
          signal,
          fresh,
          surface,
          undefined,
          'UNAVAILABLE',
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
        existing.viewId = value.value.sync.page.viewId;
        existing.viewGeneration = Symbol();
        for (const reader of existing.readers)
          void reader.cancel().catch(() => {});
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
      void response.body?.cancel();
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
    if (
      !/^text\/event-stream(?:\s*;|\s*$)/i.test(
        response.headers.get('content-type') ?? '',
      ) ||
      !response.body
    )
      throw error('CONTRACT_INVALID');
    if (!currentView()) {
      await response.body.cancel();
      return;
    }
    let applied = lastApplied;
    try {
      await consumeSse(response.body, {
        signal: streamOptions.signal,
        current: currentView,
        onOpen: streamOptions.onOpen,
        onReader: (reader, add) => {
          if (add) c.readers.add(reader);
          else c.readers.delete(reader);
        },
        onEvent: async (event) => {
          let raw: unknown;
          try {
            raw = JSON.parse(event.data);
          } catch {
            throw error('CONTRACT_INVALID');
          }
          const parsed = validateConversationFrame(raw);
          if (!parsed.ok) throw error('CONTRACT_INVALID');
          const frame = parsed.value;
          if (frame.kind === 'conversation_delta') {
            if (
              event.name !== 'delta' ||
              event.id !== frame.next ||
              !sameScope(frame.scope, scope) ||
              !sameSurface(frame.surface, surface) ||
              frame.viewId !== viewId
            )
              throw error('CONTRACT_INVALID');
            if (frame.accessVersion !== c.accessVersion) {
              revoke(c);
              throw error('VIEW_CHANGED');
            }
            const decision = await streamOptions.onFrame(frame);
            if (!currentView()) return false;
            if (decision.status === 'stop') {
              revoke(c);
              return false;
            }
            if (
              decision.status === 'applied' &&
              decision.checkpoint === frame.next
            )
              applied = decision.checkpoint;
            else if (
              decision.status !== 'duplicate' ||
              decision.checkpoint !== applied
            )
              throw error('CONTRACT_INVALID');
            return true;
          }
          if (event.name !== 'reset' || event.id !== null)
            throw error('CONTRACT_INVALID');
          if (frame.reason === 'access_changed') revoke(c);
          else revoke(c);
          await streamOptions.onFrame(frame);
          return false;
        },
      });
    } catch (cause) {
      if (
        currentView() &&
        cause instanceof HostError &&
        (cause.code === 'CONTRACT_INVALID' || cause.code === 'VIEW_CHANGED')
      )
        revoke(c);
      throw cause;
    }
  }
  return Object.freeze({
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
    clear,
  });
}
