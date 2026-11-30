/**
 * Independent phase-3 review tests for H3, H4 and H5.
 *
 * Owned by the independent verifier. This file does not import the owner's
 * `test/host-review-secondary.test.ts`, validator internals, or private host
 * helpers. The fixtures are deliberately different from the owner's:
 *
 * H3: pre-aborted fetch, a duck reader that aborts synchronously inside
 *     read() with never-settling read/cancel, and a native ReadableStream with
 *     a pending read and never-settling native cancel. The point is the single
 *     pending-read slot ordering; the Promise.race call count is not treated
 *     as proof of a permanent heap leak or OOM fix.
 * H4: raw TCP writes split inside an invalid byte and inside a valid multibyte
 *     sequence. Invalid UTF-8 must be 400 with zero DB mutation; valid U+FFFD
 *     and a split emoji must commit the exact text.
 * H5: a custom 1 s cursor TTL is inherited by continuations, a fresh first
 *     page starts a new series, and a legacy already-extended expiry is
 *     inherited because the original first-fetch deadline cannot be recovered.
 */

import { connect } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import {
  lstatSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  createHttpTimelineProvider,
  createReferenceHostServer,
  createReferenceTimelineHost,
  type HostAccess,
  type HostSession,
  type HostSourceEventInput,
  type HostViewer,
  type ReferenceHostServer,
  type ReferenceTimelineHost,
} from '../examples/host/src/index.js';
import type { Scope, TimelinePage } from '../packages/core/src/index.js';
import { validateTimelinePage } from '../packages/core/src/index.js';

const TEMP_PREFIX = 'timelinekit-review-secondary-independent-';
const encoder = new TextEncoder();

const scope: Scope = {
  tenantId: 'tenant_review_secondary',
  subject: { type: 'incident', id: 'INC-REVIEW-SECONDARY' },
};
const viewer: HostViewer = {
  tenantId: scope.tenantId,
  viewerKey: 'viewer_review_secondary',
  actor: { kind: 'user', label: 'Independent Secondary Reviewer' },
};
const access: HostAccess = {
  scopes: [
    {
      subject: scope.subject,
      read: ['participants', 'internal'],
      comment: ['participants', 'internal'],
      viewResults: true,
    },
  ],
};

const directories: string[] = [];
const hosts: ReferenceTimelineHost[] = [];
const servers: ReferenceHostServer[] = [];

function makeTempDir(): string {
  const created = realpathSync(mkdtempSync(join(tmpdir(), TEMP_PREFIX)));
  const root = realpathSync(tmpdir());
  if (!created.startsWith(`${root}${sep}`)) {
    throw new Error('temporary directory escaped the OS temp root');
  }
  directories.push(created);
  return created;
}

function removeTempDir(path: string): void {
  if (lstatSync(path).isSymbolicLink()) {
    throw new Error('refusing to remove a symlink');
  }
  const real = realpathSync(path);
  if (real !== path) {
    throw new Error('refusing to remove a path whose realpath changed');
  }
  const root = realpathSync(tmpdir());
  const base = real.slice(real.lastIndexOf(sep) + 1);
  if (!real.startsWith(`${root}${sep}`) || !base.startsWith(TEMP_PREFIX)) {
    throw new Error('refusing to remove a directory outside this suite');
  }
  if (!statSync(real).isDirectory()) {
    throw new Error('refusing to remove a non-directory');
  }
  rmSync(real, { recursive: true, force: true });
}

afterEach(async () => {
  for (const server of servers.splice(0).reverse()) {
    await server.close();
  }
  for (const host of hosts.splice(0).reverse()) {
    host.close();
  }
  for (const directory of directories.splice(0).reverse()) {
    removeTempDir(directory);
  }
});

// ---------------------------------------------------------------------------
// H3 helpers
// ---------------------------------------------------------------------------

type FakeReadResult = { done: boolean; value?: Uint8Array };
type FakeReader = {
  read: () => Promise<FakeReadResult>;
  cancel: (reason?: unknown) => Promise<void>;
  releaseLock: () => void;
};

function fakeResponse(reader: FakeReader): Response {
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    body: { getReader: () => reader },
  } as unknown as Response;
}

function h3Provider(fetchImpl: typeof fetch): ReturnType<typeof createHttpTimelineProvider> {
  return createHttpTimelineProvider({
    baseUrl: 'http://review-secondary.example',
    sessionToken: 'secondary-session',
    csrfToken: 'secondary-csrf',
    fetchImpl,
  });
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

/** Local instrumentation; this observes the provider, not a heap measurement. */
function installRaceCounter(): { calls: () => number; restore: () => void } {
  const target = Promise as unknown as {
    race: (values: Iterable<unknown>) => Promise<unknown>;
  };
  const original = target.race;
  let calls = 0;
  target.race = (values) => {
    calls += 1;
    return Reflect.apply(original, Promise, [values]) as Promise<unknown>;
  };
  return {
    calls: () => calls,
    restore: () => {
      target.race = original;
    },
  };
}

function listRequest(signal: AbortSignal) {
  return { scope, filter: {}, limit: 1, signal };
}

async function rejectionWithin(
  promise: Promise<unknown>,
  timeoutMs: number,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('operation did not reject in time')), timeoutMs);
  });
  try {
    return await Promise.race([
      promise.then(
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

// ---------------------------------------------------------------------------
// H3 independent abort fixtures
// ---------------------------------------------------------------------------

describe('H3 independent abort paths', () => {
  it('does not fetch when the signal is already aborted', async () => {
    let fetchCalls = 0;
    const provider = h3Provider(async () => {
      fetchCalls += 1;
      throw new Error('fetch must not be called for an early abort');
    });
    const controller = new AbortController();
    controller.abort();

    const error = await rejectionWithin(
      provider.list(listRequest(controller.signal)),
      2000,
    );
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(fetchCalls).toBe(0);
  }, 10_000);

  it('parses a legal closed page over one-byte chunks with zero Promise.race calls', async () => {
    const page = {
      scope,
      viewId: 'view_secondary_legal',
      accessVersion: 'av3_secondary_legal',
      entries: [],
      nextCursor: null,
      capabilities: { commentAudiences: [], maxCommentBytes: 0 },
    };
    // Trailing whitespace is valid JSON and lets the raw response span many
    // one-byte chunks without adding unknown DTO keys.
    const bytes = encoder.encode(`${JSON.stringify(page)}${' '.repeat(4096)}`);
    const provider = h3Provider(async () => fakeResponse(readerFromBytes(bytes, 1)));

    const counter = installRaceCounter();
    let result: TimelinePage;
    try {
      result = await provider.list(listRequest(new AbortController().signal));
    } finally {
      counter.restore();
    }

    // This is evidence about the removed per-chunk race mechanism and the
    // completed provider path, not a heap measurement or OOM proof.
    expect(counter.calls()).toBe(0);
    expect(validateTimelinePage(result).ok).toBe(true);
    expect(result.entries).toEqual([]);
    expect(result.capabilities).toEqual({
      commentAudiences: [],
      maxCommentBytes: 0,
    });
  }, 20_000);

  it('keeps the slot installed before a duck read aborts synchronously', async () => {
    const controller = new AbortController();
    let cancelled = false;
    let released = false;
    const reader: FakeReader = {
      read() {
        // Abort before the read promise is returned; the read then never
        // settles and cancellation never settles either.
        controller.abort();
        return new Promise<FakeReadResult>(() => {});
      },
      cancel() {
        cancelled = true;
        return new Promise<void>(() => {});
      },
      releaseLock() {
        released = true;
      },
    };
    const provider = h3Provider(async () => fakeResponse(reader));

    const error = await rejectionWithin(
      provider.list(listRequest(controller.signal)),
      2000,
    );
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(cancelled).toBe(true);
    expect(released).toBe(true);
  }, 10_000);

  it('aborts a native pending read whose native cancel never settles', async () => {
    let readStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      readStarted = resolve;
    });
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        readStarted?.();
        // Keep the native read pending.
        return new Promise<void>(() => {});
      },
      cancel() {
        cancelled = true;
        // A never-settling native cancellation must not be awaited.
        return new Promise<void>(() => {});
      },
    });
    const provider = h3Provider(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: stream,
    }) as unknown as Response);
    const controller = new AbortController();
    const pending = provider.list(listRequest(controller.signal));
    await started;
    controller.abort();

    const error = await rejectionWithin(pending, 2000);
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(cancelled).toBe(true);
  }, 10_000);
});

// ---------------------------------------------------------------------------
// H4 helpers: raw TCP HTTP with split body writes
// ---------------------------------------------------------------------------

async function startServerWithHost(): Promise<{
  directory: string;
  databasePath: string;
  host: ReferenceTimelineHost;
  server: ReferenceHostServer;
  session: HostSession;
}> {
  const directory = makeTempDir();
  const databasePath = join(directory, 'secondary.db');
  const host = createReferenceTimelineHost({ databasePath });
  hosts.push(host);
  const session = host.createSession({ viewer, access });
  const server = await createReferenceHostServer({ host, port: 0 });
  servers.push(server);
  return { directory, databasePath, host, server, session };
}

function submitJsonBytes(textBytes: Uint8Array, submissionId: string): Uint8Array {
  const prefix = encoder.encode(
    `{"scope":{"tenantId":"${scope.tenantId}","subject":{"type":"${scope.subject.type}","id":"${scope.subject.id}"}},"submissionId":"${submissionId}","audience":"participants","body":{"format":"plain","text":"`,
  );
  const suffix = encoder.encode('"}}');
  const body = new Uint8Array(prefix.byteLength + textBytes.byteLength + suffix.byteLength);
  body.set(prefix, 0);
  body.set(textBytes, prefix.byteLength);
  body.set(suffix, prefix.byteLength + textBytes.byteLength);
  return body;
}

type RawResponse = { status: number; text: string };

function rawPost(
  server: ReferenceHostServer,
  session: HostSession,
  body: Uint8Array,
  splitAt: number,
): Promise<RawResponse> {
  const head = [
    'POST /api/timeline/comments HTTP/1.1',
    `Host: 127.0.0.1:${server.port}`,
    `Origin: ${server.url}`,
    `Cookie: tk_session=${encodeURIComponent(session.token)}`,
    `x-timeline-csrf: ${session.csrfToken}`,
    'content-type: application/json',
    `content-length: ${body.byteLength}`,
    'Connection: close',
    '',
    '',
  ].join('\r\n');

  return new Promise<RawResponse>((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port: server.port });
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
    const timer = setTimeout(() => finish(new Error('raw HTTP timed out')), 5000);
    socket.on('connect', () => {
      socket.write(head);
      socket.write(body.subarray(0, splitAt));
      setTimeout(() => {
        socket.end(body.subarray(splitAt));
      }, 5);
    });
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('end', () => finish());
    socket.on('error', (error: Error) => finish(error));
    socket.on('close', () => finish());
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

// ---------------------------------------------------------------------------
// H4 independent raw TCP UTF-8 fixtures
// ---------------------------------------------------------------------------

describe('H4 independent raw split UTF-8', () => {
  it('rejects invalid UTF-8 split across writes with zero DB mutation', async () => {
    const context = await startServerWithHost();
    const before = databaseCounts(context.databasePath);
    const textBytes = encoder.encode('abc');
    textBytes[1] = 0xff;
    const body = submitJsonBytes(textBytes, 'secondary-invalid-utf8');
    // Split exactly after the invalid byte so the decoder sees a partial
    // invalid sequence across two TCP writes.
    const invalidIndex = body.indexOf(0xff);
    expect(invalidIndex).toBeGreaterThanOrEqual(0);

    const response = await rawPost(
      context.server,
      context.session,
      body,
      invalidIndex + 1,
    );
    expect(response.status).toBe(400);
    expect(response.text).toContain('CONTRACT_INVALID');
    expect(databaseCounts(context.databasePath)).toEqual(before);
    expect(
      context.host.listPage(context.session, { scope, limit: 10 }).entries,
    ).toEqual([]);
  }, 20_000);

  it('accepts valid U+FFFD and an emoji split across writes', async () => {
    const context = await startServerWithHost();
    const text = '有効 \uFFFD 😀 日本語';
    const textBytes = encoder.encode(text);
    const body = submitJsonBytes(textBytes, 'secondary-valid-utf8');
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
    expect(splitAt).toBeGreaterThan(0);

    const response = await rawPost(context.server, context.session, body, splitAt);
    expect(response.status).toBe(200);
    expect(response.text).toContain('"status":"committed"');
    const page = context.host.listPage(context.session, { scope, limit: 10 });
    expect(page.entries).toHaveLength(1);
    expect(JSON.stringify(page.entries[0])).toContain(text);
  }, 20_000);
});

// ---------------------------------------------------------------------------
// H5 independent custom-TTL fixture
// ---------------------------------------------------------------------------

function activity(index: number): HostSourceEventInput {
  return {
    scope,
    sourceName: 'secondary-independent',
    sourceEventId: `secondary_${index}`,
    family: 'activity',
    eventType: 'record.created',
    audience: 'participants',
    actor: { kind: 'service', label: 'Service' },
    summary: `secondary ${index}`,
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

describe('H5 independent custom cursor TTL', () => {
  it('inherits one deadline while a legacy extended deadline stays unrecoverable', () => {
    const directory = makeTempDir();
    const databasePath = join(directory, 'cursor-ttl.db');
    const t0 = Date.parse('2026-02-01T00:00:00.000Z');
    let nowMs = t0;
    const host = createReferenceTimelineHost({
      databasePath,
      cursorTtlMs: 1000,
      now: () => nowMs,
    });
    hosts.push(host);
    const session = host.createSession({ viewer, access });
    for (let index = 1; index <= 4; index += 1) {
      host.ingestSourceEvent(activity(index));
    }

    const firstDeadline = new Date(t0 + 1000).toISOString();
    const first = host.listPage(session, { scope, limit: 1 });
    const cursor1 = first.nextCursor!;
    expect(first.nextCursor).not.toBeNull();
    expect(cursorExpiry(databasePath, cursor1)).toBe(firstDeadline);

    nowMs = t0 + 600;
    const second = host.listPage(session, { scope, limit: 1, cursor: cursor1 });
    const cursor2 = second.nextCursor!;
    expect(second.nextCursor).not.toBeNull();
    expect(cursorExpiry(databasePath, cursor2)).toBe(firstDeadline);

    nowMs = t0 + 1001;
    expect(() =>
      host.listPage(session, { scope, limit: 1, cursor: cursor2 }),
    ).toThrowError(expect.objectContaining({ code: 'CURSOR_EXPIRED' }));

    // A fresh first page starts a new independent series.
    nowMs = t0 + 1200;
    const fresh = host.listPage(session, { scope, limit: 1 });
    const cursor3 = fresh.nextCursor!;
    expect(fresh.nextCursor).not.toBeNull();
    expect(cursorExpiry(databasePath, cursor3)).toBe(
      new Date(t0 + 2200).toISOString(),
    );

    // Simulate a cursor already extended by the legacy implementation. The
    // new code can only inherit the stored deadline; the original
    // first-fetch deadline is not recoverable from the row.
    const db = new DatabaseSync(databasePath);
    try {
      db.exec('PRAGMA busy_timeout = 5000;');
      db.prepare('UPDATE timeline_cursor SET expires_at = ? WHERE cursor_id = ?').run(
        new Date(t0 + 9000).toISOString(),
        cursor3,
      );
    } finally {
      db.close();
    }
    nowMs = t0 + 1800;
    const legacyContinuation = host.listPage(session, {
      scope,
      limit: 1,
      cursor: cursor3,
    });
    const cursor4 = legacyContinuation.nextCursor!;
    expect(legacyContinuation.nextCursor).not.toBeNull();
    expect(cursorExpiry(databasePath, cursor4)).toBe(
      new Date(t0 + 9000).toISOString(),
    );
    expect(cursorExpiry(databasePath, cursor4)).not.toBe(
      new Date(t0 + 2200).toISOString(),
    );
  }, 20_000);
});
