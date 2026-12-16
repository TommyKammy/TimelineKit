/** Bounded UTF-8 SSE framing shared by the reference browser transports. */
// @ts-ignore Node type stripping requires an explicit .ts path.
import { HostError } from './errors.ts';
const MAX_BYTES = 1024 * 1024;
const MAX_SSE_OVERHEAD = 65536;
const invalid = () => new HostError('CONTRACT_INVALID');
// @ts-ignore Node type stripping requires an explicit .ts path.
import { checkpoint as token, error, sameScope } from './browser-http.ts';
import type { ReadonlyScope, ValidationResult } from '@timelinekit/core';
import type { SyncFrame } from '../../../packages/core/src/v2/sync/index.js';
import type { ConversationFrame, ConversationSurface } from '../../../packages/core/src/v2/conversation/index.js';
import type { SyncFrameDecision } from './sync-http-client.js';

export async function consumeSse(
  body: ReadableStream<Uint8Array>,
  options: {
    signal?: AbortSignal | undefined;
    current: () => boolean;
    onOpen?: (() => void) | undefined;
    onReader: (
      reader: ReadableStreamDefaultReader<Uint8Array>,
      add: boolean,
    ) => void;
    onEvent: (event: {
      name: string | null;
      id: string | null;
      data: string;
    }) => boolean | Promise<boolean>;
  },
): Promise<void> {
  const reader = body.getReader();
  options.onReader(reader, true);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let line = '',
    lineBytes = 0,
    eventBytes = 0,
    dataBytes = 0,
    skipLF = false,
    eventName: string | null = null,
    eventId: string | null = null;
  let data: string[] = [];
  async function dispatch(): Promise<boolean> {
    if (!options.current()) return false;
    if (data.length === 0) {
      if (eventName !== null || eventId !== null) throw invalid();
      eventBytes = 0;
      return true;
    }
    const proceed = await options.onEvent({
      name: eventName,
      id: eventId,
      data: data.join('\n'),
    });
    data = [];
    eventName = null;
    eventId = null;
    eventBytes = 0;
    dataBytes = 0;
    return proceed;
  }
  async function lineDone(): Promise<boolean> {
    if (line === '') {
      lineBytes = 0;
      return dispatch();
    }
    if (line.startsWith(':')) {
      line = '';
      lineBytes = 0;
      return true;
    }
    eventBytes += lineBytes + 1;
    if (eventBytes > MAX_BYTES + MAX_SSE_OVERHEAD) throw invalid();
    const colon = line.indexOf(':'),
      name = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (name === 'data') {
      dataBytes +=
        new TextEncoder().encode(value).length + (data.length ? 1 : 0);
      if (dataBytes > MAX_BYTES) throw invalid();
      data.push(value);
    } else if (name === 'event') {
      if (eventName !== null) throw invalid();
      eventName = value;
    } else if (name === 'id') {
      if (eventId !== null || !token(value)) throw invalid();
      eventId = value;
    } else throw invalid();
    line = '';
    lineBytes = 0;
    return true;
  }
  async function consume(text: string): Promise<boolean> {
    for (const character of text) {
      if (skipLF) {
        skipLF = false;
        if (character === '\n') continue;
      }
      if (character === '\r' || character === '\n') {
        if (character === '\r') skipLF = true;
        if (!(await lineDone())) return false;
        continue;
      }
      const cp = character.codePointAt(0)!;
      lineBytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
      if (lineBytes > MAX_BYTES + MAX_SSE_OVERHEAD) throw invalid();
      line += character;
    }
    return true;
  }
  let completed = false;
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  options.signal?.addEventListener('abort', abort, { once: true });
  if (options.signal?.aborted) abort();
  try {
    if (options.signal?.aborted) throw options.signal.reason;
    if (!options.current()) return;
    options.onOpen?.();
    for (;;) {
      const item = await reader.read();
      if (options.signal?.aborted) throw options.signal.reason;
      if (item.done) {
        let tail: string;
        try {
          tail = decoder.decode();
        } catch {
          throw invalid();
        }
        if (!(await consume(tail))) return;
        completed = true;
        break;
      }
      if (item.value.byteLength > MAX_BYTES + MAX_SSE_OVERHEAD) throw invalid();
      let text: string;
      try {
        text = decoder.decode(item.value, { stream: true });
      } catch {
        throw invalid();
      }
      if (!(await consume(text))) return;
    }
  } finally {
    options.signal?.removeEventListener('abort', abort);
    options.onReader(reader, false);
    if (!completed) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Advance only after the mounted reducer accepts the exact checkpoint. */
export async function consumeFrames<T extends SyncFrame | ConversationFrame>(
  response: Response,
  applied: string,
  options: {
    signal?: AbortSignal;
    onOpen?: () => void;
    onFrame: (frame: T) => SyncFrameDecision | Promise<SyncFrameDecision>;
  },
  view: {
    scope: ReadonlyScope;
    viewId: string;
    accessVersion: string;
    readers: Set<ReadableStreamDefaultReader<Uint8Array>>;
    current(): boolean;
    revoke(): void;
    validate(input: unknown): ValidationResult<T>;
    accepts?(surface: ConversationSurface): boolean;
  },
) {
  if (!/^text\/event-stream(?:\s*;|\s*$)/i.test(response.headers.get('content-type') ?? '') || !response.body)
    throw invalid();
  if (!view.current()) {
    await response.body.cancel();
    return;
  }
  try {
    await consumeSse(response.body, {
      signal: options.signal,
      current: view.current,
      onOpen: options.onOpen,
      onReader(reader, add) {
        if (add) view.readers.add(reader);
        else view.readers.delete(reader);
      },
      async onEvent(event) {
        let payload: unknown;
        try {
          payload = JSON.parse(event.data);
        } catch {
          throw invalid();
        }
        const parsed = view.validate(payload);
        if (!parsed.ok) throw invalid();
        const frame = parsed.value;
        if (frame.kind === 'reset' || frame.kind === 'conversation_reset') {
          if (event.name !== 'reset' || event.id !== null) throw invalid();
          view.revoke();
          await options.onFrame(frame);
          return false;
        }
        if (event.name !== 'delta' || event.id !== frame.next ||
            !sameScope(frame.scope, view.scope) || frame.viewId !== view.viewId ||
            (frame.kind === 'conversation_delta' && !view.accepts?.(frame.surface))) throw invalid();
        if (frame.accessVersion !== view.accessVersion) throw error('VIEW_CHANGED');
        const decision = await options.onFrame(frame);
        if (!view.current()) return false;
        if (decision.status === 'stop') {
          view.revoke();
          return false;
        }
        if (decision.status === 'applied' && decision.checkpoint === frame.next)
          applied = decision.checkpoint;
        else if (decision.status !== 'duplicate' || decision.checkpoint !== applied) throw invalid();
        return true;
      },
    });
  } catch (cause) {
    if (view.current() && cause instanceof HostError &&
        (cause.code === 'CONTRACT_INVALID' || cause.code === 'VIEW_CHANGED')) view.revoke();
    throw cause;
  }
}
