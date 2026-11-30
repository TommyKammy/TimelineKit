/**
 * Phase 2 regressions from the external review: H3 (abort-race reaction
 * accumulation), H4 (raw invalid UTF-8 request bodies) and H5 (cursor series
 * TTL extension).
 *
 * These tests use the real host/HTTP adapter/provider. H3 uses a deterministic
 * fake fetch/stream so tiny-chunk behaviour and Promise instrumentation do not
 * depend on timing. H4 uses owner-created loopback servers and real SQLite.
 */

import { connect } from 'node:net';
import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import type { Scope } from '@timelinekit/core';

import {
  createHttpTimelineProvider,
  createReferenceHostServer,
  type HostSourceEventInput,
  type HostSession,
  type ReferenceHostServer,
  type ReferenceTimelineHost,
} from '../examples/host/src/index.js';
import {
  adminAccess,
  cookieHeader,
  createHost,
  databasePath,
  makeTempDir,
  openSession,
  removeTempDir,
  scopeA,
  viewerA,
} from './fixtures/host-test-helpers.js';

const encoder = new TextEncoder();
const SUCCESS_BYTES_MAX = 1024 * 1024;
const ERROR_BYTES_MAX = 4 * 1024;
const scopeH3: Scope = Object.freeze({
  tenantId: 'tenant_h3',
  subject: { type: 'incident', id: 'INC-H3' },
});

// ---------------------------------------------------------------------------
// H3: HTTP provider abort/read loop
// ---------------------------------------------------------------------------

type FakeReadResult = {
  done: boolean;
  value?: Uint8Array;
};

type FakeReader = {
  read: () => Promise<FakeReadResult>;
  cancel: (reason?: unknown) => Promise<void>;
  releaseLock: () => void;
};

function fakeResponse(
  reader: FakeReader,
  options: {
    ok?: boolean;
    status?: number;
    headers?: Record<string, string>;
  } = {},
): Response {
  return {
    ok: options.ok ?? true,
    status: options.status ?? 200,
    headers: new Headers(options.headers ?? {}),
    body: { getReader: () => reader },
  } as unknown as Response;
}

function readerFromBytes(bytes: Uint8Array, chunkSize: number): FakeReader {
  let offset = 0;
  return {
    async read(): Promise<FakeReadResult> {
      if (offset >= bytes.byteLength) {
        return { done: true };
      }
      const end = Math.min(offset + chunkSize, bytes.byteLength);
      const value = bytes.slice(offset, end);
      offset = end;
      return { done: false, value };
    },
    async cancel(): Promise<void> {},
    releaseLock(): void {},
  };
}

function pageText(padding = ''): string {
  return JSON.stringify({
    scope: scopeH3,
    viewId: 'view_h3',
    accessVersion: 'av3_h3',
    entries: [],
    nextCursor: null,
    capabilities: { commentAudiences: [], maxCommentBytes: 0 },
    padding,
  });
}

function h3Provider(fetchImpl: typeof fetch): ReturnType<typeof createHttpTimelineProvider> {
  return createHttpTimelineProvider({
    baseUrl: 'http://h3.example',
    sessionToken: 'h3-session',
    csrfToken: 'h3-csrf',
    fetchImpl,
  });
}

function listSignal(): AbortSignal {
  return new AbortController().signal;
}

function installRaceCounter(): {
  calls: () => number;
  restore: () => void;
} {
  const target = Promise as unknown as {
    race: (values: Iterable<unknown>) => Promise<unknown>;
  };
  const original = target.race;
  let calls = 0;
  target.race = (values) => {
    calls += 1;
    // `Promise.race` requires a constructor receiver; keep the native call
    // well-formed so the probe observes the provider rather than failing it.
    return Reflect.apply(original, Promise, [values]) as Promise<unknown>;
  };
  return {
    calls: () => calls,
    restore: () => {
      target.race = original;
    },
  };
}

async function rejectionWithin(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('operation did not reject in time'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      Promise.resolve(promise).then(
        () => {
          throw new Error('operation resolved instead of rejecting');
        },
        (error: unknown) => error,
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe('HTTP provider: abort/read-loop reactions (H3)', () => {
  it('does not accumulate reactions on a shared pending abort promise for tiny chunks', async () => {
    const padding = 'x'.repeat(4096);
    const bytes = encoder.encode(pageText(padding));
    const provider = h3Provider(async () => fakeResponse(readerFromBytes(bytes, 1)));

    const counter = installRaceCounter();
    let page: unknown;
    try {
      page = await provider.list({
        scope: scopeH3,
        filter: {},
        limit: 1,
        signal: listSignal(),
      });
    } finally {
      counter.restore();
    }

    expect((page as { padding: string }).padding).toBe(padding);
    // The previous loop raced every one-byte chunk against the same pending
    // abort promise (one retained reaction per chunk). Nothing here needs a
    // Promise.race at all, and the count must not scale with the body size.
    expect(counter.calls()).toBe(0);
  }, 20_000);

  it('aborts a pending read without waiting for a never-settling cancel', async () => {
    let readStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      readStarted = resolve;
    });
    let cancelled = false;
    const reader: FakeReader = {
      read(): Promise<FakeReadResult> {
        readStarted?.();
        return new Promise<FakeReadResult>(() => {});
      },
      cancel(): Promise<void> {
        cancelled = true;
        // A never-settling cancellation must not be awaited.
        return new Promise<void>(() => {});
      },
      releaseLock(): void {},
    };
    const provider = h3Provider(async () => fakeResponse(reader));
    const controller = new AbortController();
    const pending = provider.list({
      scope: scopeH3,
      filter: {},
      limit: 1,
      signal: controller.signal,
    });
    await started;
    controller.abort();
    const error = await rejectionWithin(pending, 2000);
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(cancelled).toBe(true);
  }, 20_000);

  it('keeps a pending read abortable when a duck reader aborts synchronously inside read()', async () => {
    const controller = new AbortController();
    let cancelled = false;
    let released = false;
    const reader: FakeReader = {
      read(): Promise<FakeReadResult> {
        // Abort synchronously before returning a read promise that will never
        // settle. The pending-read slot must already be installed.
        controller.abort();
        return new Promise<FakeReadResult>(() => {});
      },
      cancel(): Promise<void> {
        cancelled = true;
        // Defensive duck stream: cancellation never settles either.
        return new Promise<void>(() => {});
      },
      releaseLock(): void {
        released = true;
      },
    };
    const provider = h3Provider(async () => fakeResponse(reader));
    const error = await rejectionWithin(
      provider.list({
        scope: scopeH3,
        filter: {},
        limit: 1,
        signal: controller.signal,
      }),
      2000,
    );
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(cancelled).toBe(true);
    expect(released).toBe(true);
  }, 10_000);

  it('releases the abort listener and reader lock when a duck read throws synchronously', async () => {
    const controller = new AbortController();
    let cancelled = false;
    let released = false;
    const reader: FakeReader = {
      read(): Promise<FakeReadResult> {
        throw new Error('synchronous read failure');
      },
      cancel(): Promise<void> {
        cancelled = true;
        return Promise.resolve();
      },
      releaseLock(): void {
        released = true;
      },
    };
    const provider = h3Provider(async () => fakeResponse(reader));
    await expect(
      provider.list({
        scope: scopeH3,
        filter: {},
        limit: 1,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(released).toBe(true);
    // The abort listener must be gone after the failure; a later abort must
    // not attempt a second cancel.
    controller.abort();
    await Promise.resolve();
    expect(cancelled).toBe(false);
  }, 10_000);

  it('rejects a duck reader whose read() returns null instead of hanging', async () => {
    let cancelled = false;
    let released = false;
    const reader = {
      read(): unknown {
        return null;
      },
      cancel(): Promise<void> {
        cancelled = true;
        return Promise.resolve();
      },
      releaseLock(): void {
        released = true;
      },
    } as unknown as FakeReader;
    const provider = h3Provider(async () => fakeResponse(reader));
    const error = await rejectionWithin(
      provider.list({
        scope: scopeH3,
        filter: {},
        limit: 1,
        signal: listSignal(),
      }),
      2000,
    );
    expect(error).toMatchObject({ code: 'UNAVAILABLE' });
    expect(released).toBe(true);
    expect(cancelled).toBe(false);
  }, 10_000);

  it('keeps the 1 MiB success and 4 KiB error caps without trusting Content-Length', async () => {
    const oversizedSuccess = new Uint8Array(SUCCESS_BYTES_MAX + 1).fill(0x78);
    const successProvider = h3Provider(async () =>
      fakeResponse(readerFromBytes(oversizedSuccess, 64 * 1024), {
        headers: { 'content-length': '1' },
      }),
    );
    await expect(
      successProvider.list({
        scope: scopeH3,
        filter: {},
        limit: 1,
        signal: listSignal(),
      }),
    ).rejects.toMatchObject({ code: 'CONTRACT_INVALID' });

    const oversizedError = new Uint8Array(ERROR_BYTES_MAX + 1).fill(0x78);
    const errorProvider = h3Provider(async () =>
      fakeResponse(readerFromBytes(oversizedError, 1), {
        ok: false,
        status: 403,
        headers: { 'content-length': '1' },
      }),
    );
    await expect(
      errorProvider.list({
        scope: scopeH3,
        filter: {},
        limit: 1,
        signal: listSignal(),
      }),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  }, 30_000);

  it('accepts split multibyte UTF-8 and valid U+FFFD in tiny chunks but rejects invalid bytes', async () => {
    const padding = 'あ😀\uFFFD日本語';
    const bytes = encoder.encode(pageText(padding));
    const provider = h3Provider(async () => fakeResponse(readerFromBytes(bytes, 1)));
    const page = (await provider.list({
      scope: scopeH3,
      filter: {},
      limit: 1,
      signal: listSignal(),
    })) as unknown as { padding: string };
    expect(page.padding).toBe(padding);

    const invalid = encoder.encode(pageText('AAA'));
    const index = invalid.lastIndexOf(0x41);
    if (index < 0) {
      throw new Error('test fixture lost its padding marker');
    }
    invalid[index] = 0xff;
    const invalidProvider = h3Provider(async () =>
      fakeResponse(readerFromBytes(invalid, 1)),
    );
    await expect(
      invalidProvider.list({
        scope: scopeH3,
        filter: {},
        limit: 1,
        signal: listSignal(),
      }),
    ).rejects.toMatchObject({ code: 'CONTRACT_INVALID' });
  }, 20_000);
});

// ---------------------------------------------------------------------------
// H4: raw invalid UTF-8 request bodies
// ---------------------------------------------------------------------------

type ReviewServer = {
  host: ReferenceTimelineHost;
  session: HostSession;
  server: ReferenceHostServer;
  path: string;
};

async function withReviewServer(
  run: (context: ReviewServer) => Promise<void>,
): Promise<void> {
  const directory = makeTempDir();
  const path = databasePath(directory);
  const host = createHost({ databasePath: path });
  let server: ReferenceHostServer | undefined;
  try {
    const session = openSession(host, viewerA, adminAccess(scopeA.subject));
    server = await createReferenceHostServer({ host, port: 0 });
    await run({ host, session, server, path });
  } finally {
    try {
      if (server !== undefined) {
        await server.close();
      }
    } finally {
      host.close();
      removeTempDir(directory);
    }
  }
}

function submitJsonBytes(textBytes: Uint8Array, submissionId: string): Uint8Array {
  const prefix = encoder.encode(
    `{"scope":{"tenantId":"tenant_a","subject":{"type":"incident","id":"INC-1"}},"submissionId":"${submissionId}","audience":"participants","body":{"format":"plain","text":"`,
  );
  const suffix = encoder.encode('"}}');
  const body = new Uint8Array(prefix.byteLength + textBytes.byteLength + suffix.byteLength);
  body.set(prefix, 0);
  body.set(textBytes, prefix.byteLength);
  body.set(suffix, prefix.byteLength + textBytes.byteLength);
  return body;
}

function postBytes(
  baseUrl: string,
  session: HostSession,
  body: Uint8Array,
): Promise<Response> {
  // Copy into an explicitly ArrayBuffer-backed view: DOM BodyInit rejects the
  // generic Uint8Array<ArrayBufferLike> type. The copy preserves the raw bytes
  // used by the positive and negative UTF-8 cases.
  const bytes = new Uint8Array(body.byteLength);
  bytes.set(body);
  return fetch(`${baseUrl}/api/timeline/comments`, {
    method: 'POST',
    headers: {
      origin: baseUrl,
      cookie: cookieHeader(session),
      'content-type': 'application/json',
      'x-timeline-csrf': session.csrfToken,
    },
    body: bytes,
  });
}

function databaseCounts(path: string): {
  entries: number;
  submissions: number;
  outbox: number;
} {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const read = (sql: string): number => {
      const row = db.prepare(sql).get() as { total: number };
      return Number(row.total);
    };
    return {
      entries: read('SELECT COUNT(*) AS total FROM timeline_entry'),
      submissions: read('SELECT COUNT(*) AS total FROM timeline_submission'),
      outbox: read('SELECT COUNT(*) AS total FROM timeline_outbox'),
    };
  } finally {
    db.close();
  }
}

type RawHttpResponse = {
  status: number;
  text: string;
};

function rawHttpRequest(
  port: number,
  head: string,
  body: Uint8Array,
  splitAt: number,
): Promise<RawHttpResponse> {
  return new Promise<RawHttpResponse>((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port });
    const chunks: Buffer[] = [];
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error !== undefined) {
        reject(error);
        return;
      }
      const text = Buffer.concat(chunks).toString('utf8');
      const match = /^HTTP\/1\.[01] (\d{3})/u.exec(text);
      if (match === null) {
        reject(new Error('raw response has no status line'));
        return;
      }
      resolve({ status: Number(match[1]), text });
    };
    const timer = setTimeout(() => {
      finish(new Error('raw HTTP request timed out'));
    }, 5000);
    socket.on('connect', () => {
      socket.write(head);
      socket.write(body.subarray(0, splitAt));
      setTimeout(() => {
        socket.end(body.subarray(splitAt));
      }, 10);
    });
    socket.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.on('end', () => {
      finish();
    });
    socket.on('error', (error) => {
      finish(error);
    });
    socket.on('close', () => {
      finish();
    });
  });
}

async function splitMultibytePost(
  context: ReviewServer,
  text: string,
  submissionId: string,
): Promise<RawHttpResponse> {
  const body = submitJsonBytes(encoder.encode(text), submissionId);
  const emoji = encoder.encode('😀');
  let splitAt = -1;
  for (let index = 0; index <= body.byteLength - emoji.byteLength; index += 1) {
    let matched = true;
    for (let offset = 0; offset < emoji.byteLength; offset += 1) {
      if (body[index + offset] !== emoji[offset]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      splitAt = index + 2;
      break;
    }
  }
  if (splitAt < 0) {
    throw new Error('test fixture lost its emoji bytes');
  }
  const head = [
    'POST /api/timeline/comments HTTP/1.1',
    `Host: 127.0.0.1:${context.server.port}`,
    `Origin: ${context.server.url}`,
    `Cookie: ${cookieHeader(context.session)}`,
    `x-timeline-csrf: ${context.session.csrfToken}`,
    'content-type: application/json',
    `content-length: ${body.byteLength}`,
    'Connection: close',
    '',
    '',
  ].join('\r\n');
  return rawHttpRequest(context.server.port, head, body, splitAt);
}

describe('reference HTTP adapter: inbound raw UTF-8 (H4)', () => {
  it('rejects invalid UTF-8 with 400 CONTRACT_INVALID and no database change', async () => {
    await withReviewServer(async (context) => {
      const before = databaseCounts(context.path);
      const response = await postBytes(
        context.server.url,
        context.session,
        submitJsonBytes(Uint8Array.from([0x61, 0xff, 0x62]), 'h4-invalid-utf8'),
      );
      expect(response.status).toBe(400);
      const payload = (await response.json()) as { error?: { code?: string } };
      expect(payload.error?.code).toBe('CONTRACT_INVALID');
      expect(databaseCounts(context.path)).toEqual(before);
      const page = context.host.listPage(context.session, {
        scope: scopeA,
        limit: 10,
      });
      expect(page.entries).toEqual([]);
    });
  }, 20_000);

  it('accepts valid U+FFFD, Japanese and emoji text', async () => {
    await withReviewServer(async (context) => {
      const text = '有効 \uFFFD 😀 日本語';
      const response = await postBytes(
        context.server.url,
        context.session,
        submitJsonBytes(encoder.encode(text), 'h4-valid-utf8'),
      );
      expect(response.status).toBe(200);
      const status = (await response.json()) as {
        status: string;
        receipt?: { entryId?: string };
      };
      expect(status.status).toBe('committed');
      expect(status.receipt?.entryId).toMatch(/^evt_/u);
      const page = context.host.listPage(context.session, {
        scope: scopeA,
        limit: 10,
      });
      expect(page.entries).toHaveLength(1);
      expect(JSON.stringify(page.entries[0])).toContain(text);
    });
  }, 20_000);

  it('accepts a multibyte character split across TCP writes', async () => {
    await withReviewServer(async (context) => {
      const text = '分割😀テスト';
      const raw = await splitMultibytePost(context, text, 'h4-split-utf8');
      expect(raw.status).toBe(200);
      expect(raw.text).toContain('"status":"committed"');
      const page = context.host.listPage(context.session, {
        scope: scopeA,
        limit: 10,
      });
      expect(JSON.stringify(page.entries[0])).toContain(text);
    });
  }, 20_000);

  it('keeps rejecting a leading BOM as malformed JSON (422)', async () => {
    await withReviewServer(async (context) => {
      const before = databaseCounts(context.path);
      const json = JSON.stringify({
        scope: scopeA,
        submissionId: 'h4-bom',
        audience: 'participants',
        body: { format: 'plain', text: 'bom body' },
      });
      const body = Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(json, 'utf8'),
      ]);
      const response = await postBytes(
        context.server.url,
        context.session,
        body,
      );
      expect(response.status).toBe(422);
      const payload = (await response.json()) as { error?: { code?: string } };
      expect(payload.error?.code).toBe('CONTRACT_INVALID');
      expect(databaseCounts(context.path)).toEqual(before);
    });
  }, 20_000);
});

// ---------------------------------------------------------------------------
// H5: cursor series TTL
// ---------------------------------------------------------------------------

function activity(index: number, summary: string): HostSourceEventInput {
  return {
    scope: scopeA,
    sourceName: 'secondary-review',
    sourceEventId: `source_${index}`,
    family: 'activity',
    eventType: 'record.created',
    audience: 'participants',
    actor: { kind: 'service', label: 'Service' },
    summary,
    content: { kind: 'activity' },
  };
}

function cursorExpiry(path: string, cursorId: string): string | undefined {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const row = db
      .prepare('SELECT expires_at FROM timeline_cursor WHERE cursor_id = ?')
      .get(cursorId) as { expires_at: string } | undefined;
    return row?.expires_at;
  } finally {
    db.close();
  }
}

describe('reference host: cursor series TTL (H5)', () => {
  it('inherits the first fetch deadline and cannot be extended by continuation', () => {
    const directory = makeTempDir();
    const path = databasePath(directory);
    const t0 = Date.parse('2026-01-01T00:00:00.000Z');
    let nowMs = t0;
    const host: ReferenceTimelineHost = createHost({
      databasePath: path,
      now: () => nowMs,
    });
    try {
      const session = openSession(host, viewerA, adminAccess(scopeA.subject));
      host.ingestSourceEvent(activity(1, 'oldest'));
      host.ingestSourceEvent(activity(2, 'middle'));
      host.ingestSourceEvent(activity(3, 'newest'));

      const firstDeadline = new Date(t0 + 15 * 60 * 1000).toISOString();
      const first = host.listPage(session, { scope: scopeA, limit: 1 });
      expect(first.nextCursor).not.toBeNull();
      const cursor1 = first.nextCursor!;
      expect(cursorExpiry(path, cursor1)).toBe(firstDeadline);

      // 14 minutes after the first fetch: continuation is allowed, but the new
      // cursor inherits the original 15 minute deadline.
      nowMs = t0 + 14 * 60 * 1000;
      const second = host.listPage(session, {
        scope: scopeA,
        limit: 1,
        cursor: cursor1,
      });
      expect(second.nextCursor).not.toBeNull();
      const cursor2 = second.nextCursor!;
      expect(cursorExpiry(path, cursor2)).toBe(firstDeadline);

      // The received cursor was consumed, as before.
      expect(() =>
        host.listPage(session, { scope: scopeA, limit: 1, cursor: cursor1 }),
      ).toThrowError(expect.objectContaining({ code: 'CURSOR_EXPIRED' }));

      // 16 minutes after the first fetch: the continuation cannot extend the
      // series past its initial deadline.
      nowMs = t0 + 16 * 60 * 1000;
      expect(() =>
        host.listPage(session, { scope: scopeA, limit: 1, cursor: cursor2 }),
      ).toThrowError(expect.objectContaining({ code: 'CURSOR_EXPIRED' }));

      // A fresh first page starts an independent series with a new 15 minute
      // deadline, counted from that fetch.
      const freshDeadline = new Date(t0 + 31 * 60 * 1000).toISOString();
      const fresh = host.listPage(session, { scope: scopeA, limit: 1 });
      expect(fresh.nextCursor).not.toBeNull();
      const cursor3 = fresh.nextCursor!;
      expect(cursorExpiry(path, cursor3)).toBe(freshDeadline);

      nowMs = t0 + 30 * 60 * 1000;
      const continued = host.listPage(session, {
        scope: scopeA,
        limit: 1,
        cursor: cursor3,
      });
      expect(continued.nextCursor).not.toBeNull();
      const cursor4 = continued.nextCursor!;
      expect(cursorExpiry(path, cursor4)).toBe(freshDeadline);

      nowMs = t0 + 32 * 60 * 1000;
      expect(() =>
        host.listPage(session, { scope: scopeA, limit: 1, cursor: cursor4 }),
      ).toThrowError(expect.objectContaining({ code: 'CURSOR_EXPIRED' }));
    } finally {
      host.close();
      removeTempDir(directory);
    }
  }, 20_000);
});
