/**
 * Independent T3 reference-host verification (separate from the host owner's
 * suites in `test/host-paging.test.ts`, `test/host-submission.test.ts` and
 * `test/host-events.test.ts`).
 *
 * Scope of this file:
 * - differential checks of the public DTOs across the three supported call
 *   paths: the synchronous host API, `session.provider` and the HTTP adapter
 *   through `createHttpTimelineProvider`; every response is checked with the
 *   public `validateTimelinePage` / `validateSubmissionStatus` wire validators
 *   from core, and mutated clone controls prove the validators are not being
 *   used as unknown-key strippers;
 * - authentication / authorization boundaries: cookie-only sessions, exact
 *   `Origin`, CSRF, JSON content type, GET scope, cursor/viewer/filter binding,
 *   tenant isolation, result-viewing separate from posting, and actor spoofing
 *   through payload or headers;
 * - session and grant mutability: mutating the caller's `viewer` / `access`
 *   objects after `createSession`/`updateAccess` must not escalate, and a
 *   previously obtained session object, in-process provider and HTTP provider
 *   must observe the current ACL after `updateAccess`;
 * - idempotency binding to `(tenant, actor, submissionId)`, conflict without
 *   writes, request errors that are not terminal rejections, and recovery of a
 *   committed key after a restart with a smaller plain-text limit;
 * - redaction: every disclosed secret is removed from the projection, old
 *   cursors are invalidated, the internal source dedup row and the committed
 *   submission result are retained, and neither logs nor notifications expose
 *   the removed values.
 *
 * Anchors: design v0.1 sections 7.1-7.5, 8.4-8.6, 12.1, 14.1-14.3; docs/
 * reference-host.md sections 3-8; ADR-04; docs/contracts.md.
 *
 * Constraints honoured here: only this file is added; no implementation code is
 * imported from private helpers; real SQLite files live in a fresh OS temp
 * directory and every removal re-checks the resolved absolute path; the HTTP
 * server always binds port 0; no commit/push.
 */

import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  validateSubmissionStatus,
  validateTimelinePage,
  type Audience,
  type PlainBody,
  type Scope,
  type SubmissionStatus,
  type TimelineFilter,
  type TimelinePage,
} from '../packages/core/src/index.js';
import type {
  CommentingTimelineProvider,
  TimelineProvider,
} from '../packages/core/src/controller/index.js';
import {
  createHttpTimelineProvider,
  createReferenceHostServer,
  createReferenceTimelineHost,
  type HostAccess,
  type HostSession,
  type HostSourceEventInput,
  type HostViewer,
  type ReferenceHostOptions,
  type ReferenceHostServer,
  type ReferenceHostServerOptions,
  type ReferenceTimelineHost,
} from '../examples/host/src/index.js';

// ---------------------------------------------------------------------------
// Fixtures and temp-directory lifecycle
// ---------------------------------------------------------------------------

const TEMP_PREFIX = 'timelinekit-host-independent-';

const scopeA: Scope = {
  tenantId: 'tenant_a',
  subject: { type: 'incident', id: 'INC-IND-1' },
};
const scopeB: Scope = {
  tenantId: 'tenant_a',
  subject: { type: 'purchase', id: 'REQ-IND-2' },
};
const scopeTenantB: Scope = {
  tenantId: 'tenant_b',
  subject: { type: 'incident', id: 'INC-B-1' },
};

const viewerA: HostViewer = {
  tenantId: 'tenant_a',
  viewerKey: 'viewer_independent_a',
  actor: { kind: 'user', id: 'user_independent_a', label: 'Alice Independent' },
};
const viewerB: HostViewer = {
  tenantId: 'tenant_a',
  viewerKey: 'viewer_independent_b',
  actor: { kind: 'user', id: 'user_independent_b', label: 'Bob Independent' },
};
const viewerTenantB: HostViewer = {
  tenantId: 'tenant_b',
  viewerKey: 'viewer_independent_a',
  actor: { kind: 'user', id: 'user_independent_tb', label: 'Tess TenantB' },
};

let directory = '';
let hostCounter = 0;
let primaryHost: ReferenceTimelineHost;
const hosts: ReferenceTimelineHost[] = [];
const servers: ReferenceHostServer[] = [];

function makeTempDir(): string {
  const created = realpathSync(mkdtempSync(join(tmpdir(), TEMP_PREFIX)));
  const root = realpathSync(tmpdir());
  if (!created.startsWith(`${root}${sep}`)) {
    throw new Error('temporary directory escaped the OS temp root');
  }
  return created;
}

function removeTempDir(path: string): void {
  // Verify the resolved absolute path twice: it must be a real directory under
  // the OS temp root and carry this suite's prefix. Never remove a computed
  // path that has not been checked.
  const real = realpathSync(path);
  const root = realpathSync(tmpdir());
  const base = real.slice(real.lastIndexOf(sep) + 1);
  if (!real.startsWith(`${root}${sep}`)) {
    throw new Error('refusing to remove a directory outside the OS temp root');
  }
  if (!base.startsWith(TEMP_PREFIX)) {
    throw new Error('refusing to remove a directory without the test prefix');
  }
  if (!statSync(real).isDirectory()) {
    throw new Error('refusing to remove a non-directory');
  }
  rmSync(real, { recursive: true, force: true });
}

beforeEach(() => {
  directory = makeTempDir();
  hostCounter = 0;
  primaryHost = newHost();
});

afterEach(async () => {
  for (const server of [...servers].reverse()) {
    try {
      await server.close();
    } catch {
      // Cleanup continues for the remaining handles.
    }
  }
  servers.length = 0;
  for (const host of [...hosts].reverse()) {
    try {
      host.close();
    } catch {
      // Closing is idempotent for the reference host.
    }
  }
  hosts.length = 0;
  if (directory !== '') {
    removeTempDir(directory);
    directory = '';
  }
});

function newHost(options: ReferenceHostOptions | Partial<ReferenceHostOptions> = {}): ReferenceTimelineHost {
  hostCounter += 1;
  const host = createReferenceTimelineHost({
    databasePath: join(directory, `timeline-independent-${hostCounter}.db`),
    ...options,
  } as ReferenceHostOptions);
  hosts.push(host);
  return host;
}

async function startServer(
  host: ReferenceTimelineHost,
  options: Omit<ReferenceHostServerOptions, 'host' | 'port'> = {},
): Promise<ReferenceHostServer> {
  const server = await createReferenceHostServer({ host, port: 0, ...options });
  servers.push(server);
  return server;
}

// ---------------------------------------------------------------------------
// Access, session and event helpers (public API only)
// ---------------------------------------------------------------------------

function accessFor(
  subject: { type: string; id: string },
  options: {
    read?: readonly Audience[];
    comment?: readonly Audience[];
    viewResults?: boolean;
  } = {},
): HostAccess {
  return {
    scopes: [
      {
        subject: { type: subject.type, id: subject.id },
        ...(options.read === undefined ? {} : { read: [...options.read] }),
        ...(options.comment === undefined ? {} : { comment: [...options.comment] }),
        viewResults: options.viewResults ?? false,
      },
    ],
  };
}

function adminAccess(subject: { type: string; id: string }): HostAccess {
  return accessFor(subject, {
    read: ['participants', 'internal'],
    comment: ['participants', 'internal'],
    viewResults: true,
  });
}

function openSession(
  host: ReferenceTimelineHost,
  viewer: HostViewer,
  access: HostAccess,
): HostSession {
  return host.createSession({
    viewer: structuredClone(viewer),
    access: structuredClone(access),
  });
}

function activityEvent(
  index: number,
  options: {
    audience?: Audience;
    eventType?: string;
    summary?: string;
    text?: string;
    occurredAt?: string;
    sourceName?: string;
    sourceEventId?: string;
  } = {},
): HostSourceEventInput {
  const sourceEventId = options.sourceEventId ?? `independent_source_${index}`;
  return {
    scope: structuredClone(scopeA),
    sourceName: options.sourceName ?? 'independent-source',
    sourceEventId,
    family: 'activity',
    eventType: options.eventType ?? 'record.updated',
    audience: options.audience ?? 'participants',
    actor: { kind: 'service', label: 'Independent Worker' },
    summary: options.summary ?? `activity ${index}`,
    ...(options.occurredAt === undefined
      ? {}
      : { occurredAt: options.occurredAt }),
    content:
      options.text === undefined
        ? { kind: 'activity' }
        : { kind: 'activity', body: { format: 'plain', text: options.text } },
  };
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

function commenting(provider: TimelineProvider): CommentingTimelineProvider {
  if (
    typeof provider.submitComment !== 'function' ||
    typeof provider.getSubmissionStatus !== 'function'
  ) {
    throw new Error('the reference host provider must support commenting');
  }
  return provider as CommentingTimelineProvider;
}

// ---------------------------------------------------------------------------
// Wire validation (public core validators; failures never drop unknown keys)
// ---------------------------------------------------------------------------

function validPage(input: unknown, scope: Scope): TimelinePage {
  const result = validateTimelinePage(input, {
    expectedScope: structuredClone(scope),
  });
  if (!result.ok) {
    throw new Error(`page failed wire validation: ${JSON.stringify(result.issues)}`);
  }
  return result.value;
}

function validStatus(
  input: unknown,
  scope: Scope,
  submissionId?: string,
): SubmissionStatus {
  const result = validateSubmissionStatus(input, {
    expectedScope: structuredClone(scope),
    ...(submissionId === undefined
      ? {}
      : { expectedSubmissionId: submissionId }),
  });
  if (!result.ok) {
    throw new Error(
      `submission status failed wire validation: ${JSON.stringify(result.issues)}`,
    );
  }
  return result.value;
}

async function listVia(
  provider: TimelineProvider,
  scope: Scope,
  limit: number,
  filter: TimelineFilter = {},
): Promise<TimelinePage> {
  return provider.list({
    scope: structuredClone(scope),
    filter: structuredClone(filter),
    limit,
    signal: signal(),
  });
}

// ---------------------------------------------------------------------------
// HTTP helpers (raw fetch: cookies and headers are supplied explicitly)
// ---------------------------------------------------------------------------

type HttpResponse = {
  status: number;
  headers: Headers;
  text: string;
  body: unknown;
};

type HttpRequestOptions = {
  method?: string;
  cookie?: string;
  origin?: string;
  csrf?: string;
  headers?: Record<string, string>;
  body?: unknown;
  contentType?: string;
};

async function httpRequest(
  server: ReferenceHostServer,
  path: string,
  options: HttpRequestOptions = {},
): Promise<HttpResponse> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...(options.headers ?? {}),
  };
  if (options.cookie !== undefined) {
    headers.cookie = options.cookie;
  }
  if (options.origin !== undefined) {
    headers.origin = options.origin;
  }
  if (options.csrf !== undefined) {
    headers['x-timeline-csrf'] = options.csrf;
  }
  let body: string | undefined;
  if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers['content-type'] = options.contentType ?? 'application/json';
  } else if (options.contentType !== undefined) {
    headers['content-type'] = options.contentType;
  }
  const response = await fetch(new URL(path, server.url), {
    method: options.method ?? 'GET',
    headers,
    ...(body === undefined ? {} : { body }),
    redirect: 'manual',
  });
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text.length === 0 ? undefined : (JSON.parse(text) as unknown);
  } catch {
    parsed = undefined;
  }
  return { status: response.status, headers: response.headers, text, body: parsed };
}

function fetchReturningJson(body: unknown, counter: { calls: number }): typeof fetch {
  return (async () => {
    counter.calls += 1;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

function httpErrorCode(response: HttpResponse): string {
  const body = response.body as
    | { error?: { code?: unknown; message?: unknown } }
    | undefined;
  return typeof body?.error?.code === 'string' ? body.error.code : 'MISSING';
}

function cookieHeader(session: HostSession, cookieName = 'tk_session'): string {
  return `${cookieName}=${encodeURIComponent(session.token)}`;
}

function timelineQuery(
  scope: Scope,
  options: {
    limit?: number;
    cursor?: string;
    eventTypes?: readonly string[];
    duplicateTenantId?: boolean;
    unknownParameter?: string;
  } = {},
): string {
  const params = new URLSearchParams();
  params.set('tenantId', scope.tenantId);
  params.set('subjectType', scope.subject.type);
  params.set('subjectId', scope.subject.id);
  if (options.limit !== undefined) {
    params.set('limit', String(options.limit));
  }
  if (options.cursor !== undefined) {
    params.set('cursor', options.cursor);
  }
  for (const eventType of options.eventTypes ?? []) {
    params.append('eventType', eventType);
  }
  if (options.duplicateTenantId === true) {
    params.append('tenantId', scope.tenantId);
  }
  if (options.unknownParameter !== undefined) {
    params.set(options.unknownParameter, '1');
  }
  return `/api/timeline?${params.toString()}`;
}

function submissionPath(scope: Scope, submissionId: string): string {
  const params = new URLSearchParams();
  params.set('tenantId', scope.tenantId);
  params.set('subjectType', scope.subject.type);
  params.set('subjectId', scope.subject.id);
  return `/api/timeline/submissions/${encodeURIComponent(
    submissionId,
  )}?${params.toString()}`;
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function hostErrorCode(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : 'MISSING_CODE';
  }
  throw new Error('expected the host to throw');
}

function rawRows(
  databasePath: string,
  sql: string,
  parameters: ReadonlyArray<string | number | null>,
): Array<Record<string, unknown>> {
  const db = new DatabaseSync(databasePath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    return db.prepare(sql).all(...parameters) as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// 1. Differential wire contract
// ---------------------------------------------------------------------------

describe('independent: wire contract differential', () => {
  it('serves the same validated page and receipt on direct, in-process and HTTP paths', async () => {
    const host = primaryHost;
    const session = openSession(host, viewerA, adminAccess(scopeA.subject));
    host.ingestSourceEvent(activityEvent(1, { text: 'participant body one' }));
    host.ingestSourceEvent(
      activityEvent(2, {
        audience: 'internal',
        summary: 'internal summary two',
        text: 'internal body two',
      }),
    );
    host.ingestSourceEvent(activityEvent(3, { text: 'participant body three' }));

    const direct = validPage(
      host.listPage(session, { scope: structuredClone(scopeA), limit: 10 }),
      scopeA,
    );
    const providerPage = validPage(await listVia(session.provider, scopeA, 10), scopeA);
    const server = await startServer(host);
    const http = createHttpTimelineProvider({
      baseUrl: server.url,
      sessionToken: session.token,
      csrfToken: session.csrfToken,
    });
    const httpPage = validPage(await listVia(http, scopeA, 10), scopeA);

    const projected = (page: TimelinePage): unknown => ({
      scope: page.scope,
      accessVersion: page.accessVersion,
      capabilities: page.capabilities,
      nextCursor: page.nextCursor,
      entries: page.entries,
    });
    expect(projected(providerPage)).toEqual(projected(direct));
    expect(projected(httpPage)).toEqual(projected(direct));

    expect(direct.entries).toHaveLength(3);
    expect(direct.nextCursor).toBeNull();
    for (const page of [direct, providerPage, httpPage]) {
      expect(Object.keys(page).sort()).toEqual([
        'accessVersion',
        'capabilities',
        'entries',
        'nextCursor',
        'scope',
        'viewId',
      ]);
    }
    // Each initial read is a fresh opaque series; viewId is not shared across
    // independent first-page requests.
    expect(new Set([direct.viewId, providerPage.viewId, httpPage.viewId]).size).toBe(3);

    const submissionId = 'differential_comment_01';
    const body: PlainBody = { format: 'plain', text: 'differential plain body' };
    const input = () => ({
      scope: structuredClone(scopeA),
      submissionId,
      audience: 'participants' as const,
      body: structuredClone(body),
    });
    const directStatus = validStatus(
      host.submitComment(session, input()),
      scopeA,
      submissionId,
    );
    const providerStatus = validStatus(
      await commenting(session.provider).submitComment({ ...input(), signal: signal() }),
      scopeA,
      submissionId,
    );
    const httpStatus = validStatus(
      await http.submitComment({ ...input(), signal: signal() }),
      scopeA,
      submissionId,
    );
    expect(directStatus.status).toBe('committed');
    // Same authenticated key and payload: all three transports return the one
    // stored terminal receipt instead of creating another row.
    expect(providerStatus).toEqual(directStatus);
    expect(httpStatus).toEqual(directStatus);
  });

  it('validates the exact wire shape without stripping unknown keys or IDs', () => {
    const host = primaryHost;
    const session = openSession(host, viewerA, adminAccess(scopeA.subject));
    host.ingestSourceEvent(activityEvent(10, { text: 'strict shape body' }));

    const page = host.listPage(session, {
      scope: structuredClone(scopeA),
      limit: 10,
    });
    validPage(page, scopeA);

    const topMutation = {
      ...(structuredClone(page) as Record<string, unknown>),
      unexpected: true,
    };
    const topResult = validateTimelinePage(topMutation, {
      expectedScope: structuredClone(scopeA),
    });
    expect(topResult.ok).toBe(false);
    if (!topResult.ok) {
      expect(topResult.issues).toContainEqual({
        path: '/unexpected',
        code: 'UNKNOWN_PROPERTY',
      });
    }

    const entryMutation = structuredClone(page) as unknown as {
      entries: Array<Record<string, unknown>>;
    };
    entryMutation.entries[0]!.unexpected = 'x';
    const entryResult = validateTimelinePage(entryMutation, {
      expectedScope: structuredClone(scopeA),
    });
    expect(entryResult.ok).toBe(false);
    if (!entryResult.ok) {
      expect(
        entryResult.issues.some(
          (issue) =>
            issue.code === 'UNKNOWN_PROPERTY' &&
            issue.path.startsWith('/entries/0'),
        ),
      ).toBe(true);
    }

    const scopeMismatch = validateTimelinePage(structuredClone(page), {
      expectedScope: structuredClone(scopeB),
    });
    expect(scopeMismatch.ok).toBe(false);
    if (!scopeMismatch.ok) {
      expect(scopeMismatch.issues.some((issue) => issue.code === 'SCOPE_MISMATCH')).toBe(
        true,
      );
    }

    const submissionId = 'strict_status_01';
    const status = host.submitComment(session, {
      scope: structuredClone(scopeA),
      submissionId,
      audience: 'participants',
      body: { format: 'plain', text: 'strict status body' },
    });
    validStatus(status, scopeA, submissionId);

    expect(
      validateSubmissionStatus(
        { ...(structuredClone(status) as Record<string, unknown>), unexpected: true },
        {
          expectedScope: structuredClone(scopeA),
          expectedSubmissionId: submissionId,
        },
      ).ok,
    ).toBe(false);
    expect(
      validateSubmissionStatus(structuredClone(status), {
        expectedSubmissionId: 'wrong_submission_id',
      }).ok,
    ).toBe(false);
    expect(
      validateSubmissionStatus(structuredClone(status), {
        expectedScope: structuredClone(scopeB),
      }).ok,
    ).toBe(false);
  });

  // The HTTP provider must not launder a closed-contract violation through its
  // own decoder. Either it rejects with CONTRACT_INVALID, or the value it
  // returns must fail the public core validator; silently normalizing the
  // forged DTO into a valid one is not acceptable.
  const forgedSubmissionId = 'forged_status_01';
  const forgedStatusResponses: ReadonlyArray<readonly [string, unknown]> = [
    ['unknown with unknown property', { status: 'unknown', unexpected: true }],
    [
      'committed receipt with unknown property',
      {
        status: 'committed',
        receipt: {
          submissionId: forgedSubmissionId,
          scope: structuredClone(scopeA),
          entryId: 'evt_forged_status',
          committedAt: '2026-11-30T00:00:00.000Z',
          projection: 'ready',
          unexpected: true,
        },
      },
    ],
    ['pending with invalid retryAfterMs', { status: 'pending', retryAfterMs: 'bad' }],
  ];

  it.each(forgedStatusResponses)(
    'does not hide a closed-status violation: %s',
    async (_label, forged) => {
      const calls = { calls: 0 };
      const provider = createHttpTimelineProvider({
        baseUrl: 'http://127.0.0.1:9',
        sessionToken: 'forged-session-token',
        csrfToken: 'forged-csrf-token',
        fetchImpl: fetchReturningJson(forged, calls),
      });
      let returned: SubmissionStatus | undefined;
      let rejected: unknown;
      let didReject = false;
      try {
        returned = await provider.getSubmissionStatus({
          scope: structuredClone(scopeA),
          submissionId: forgedSubmissionId,
          signal: signal(),
        });
      } catch (error) {
        didReject = true;
        rejected = error;
      }
      expect(calls.calls).toBe(1);
      if (didReject) {
        expect(rejected).toMatchObject({
          name: 'TimelineProviderError',
          code: 'CONTRACT_INVALID',
        });
        return;
      }
      const validation = validateSubmissionStatus(returned, {
        expectedScope: structuredClone(scopeA),
        expectedSubmissionId: forgedSubmissionId,
      });
      expect(
        validation.ok,
        'the HTTP provider silently normalized a closed-contract violation',
      ).toBe(false);
    },
  );

  it('counts identifiers in Unicode code points and timestamps in 4-digit years', () => {
    const host = primaryHost;
    const emoji = '😀'.repeat(200);
    const boundaryAccess = accessFor(scopeA.subject, {
      read: ['participants'],
      comment: ['participants'],
      viewResults: true,
    });
    const session = host.createSession({
      viewer: {
        tenantId: scopeA.tenantId,
        viewerKey: emoji,
        actor: { kind: 'user', label: 'Emoji Viewer' },
      },
      access: structuredClone(boundaryAccess),
    });
    host.ingestSourceEvent(activityEvent(20, { text: 'emoji boundary body' }));
    const page = validPage(
      host.listPage(session, { scope: structuredClone(scopeA), limit: 10 }),
      scopeA,
    );
    expect(page.entries).toHaveLength(1);
    const submitted = validStatus(
      host.submitComment(session, {
        scope: structuredClone(scopeA),
        submissionId: emoji,
        audience: 'participants',
        body: { format: 'plain', text: 'emoji id body' },
      }),
      scopeA,
      emoji,
    );
    expect(submitted.status).toBe('committed');

    expect(
      hostErrorCode(() =>
        host.createSession({
          viewer: {
            tenantId: scopeA.tenantId,
            viewerKey: '😀'.repeat(257),
            actor: { kind: 'user', label: 'Too Long' },
          },
          access: structuredClone(boundaryAccess),
        }),
      ),
    ).toBe('CONTRACT_INVALID');
    expect(
      hostErrorCode(() =>
        host.submitComment(session, {
          scope: structuredClone(scopeA),
          submissionId: '😀'.repeat(257),
          audience: 'participants',
          body: { format: 'plain', text: 'too long id body' },
        }),
      ),
    ).toBe('CONTRACT_INVALID');

    // Proleptic Gregorian 4-digit years: 0099 and 0000 are valid wire values;
    // 0100-02-29 and 2026-02-29 are not leap days.
    const year99 = host.ingestSourceEvent(
      activityEvent(21, {
        occurredAt: '0099-12-31T23:59:59Z',
        summary: 'year 99',
      }),
    );
    const yearZero = host.ingestSourceEvent(
      activityEvent(22, {
        occurredAt: '0000-02-29T00:00:00Z',
        summary: 'year zero leap day',
      }),
    );
    const listed = validPage(
      host.listPage(session, { scope: structuredClone(scopeA), limit: 10 }),
      scopeA,
    );
    const byId = new Map(listed.entries.map((entry) => [entry.id, entry]));
    expect(byId.get(year99.entryId)?.occurredAt).toBe('0099-12-31T23:59:59Z');
    expect(byId.get(yearZero.entryId)?.occurredAt).toBe('0000-02-29T00:00:00Z');
    expect(
      hostErrorCode(() =>
        host.ingestSourceEvent(
          activityEvent(23, { occurredAt: '0100-02-29T00:00:00Z' }),
        ),
      ),
    ).toBe('CONTRACT_INVALID');
    expect(
      hostErrorCode(() =>
        host.ingestSourceEvent(
          activityEvent(24, { occurredAt: '2026-02-29T00:00:00Z' }),
        ),
      ),
    ).toBe('CONTRACT_INVALID');
  });

  it('recovers an existing key before applying a stricter plain-text limit after restart', () => {
    const databasePath = join(directory, 'restart-limit.db');
    const first = newHost({ databasePath });
    const access = accessFor(scopeA.subject, {
      read: ['participants'],
      comment: ['participants'],
      viewResults: true,
    });
    const firstSession = openSession(first, viewerA, access);
    const body: PlainBody = { format: 'plain', text: 'a'.repeat(8 * 1024) };
    const submissionId = 'restart_limit_01';
    const committed = validStatus(
      first.submitComment(firstSession, {
        scope: structuredClone(scopeA),
        submissionId,
        audience: 'participants',
        body: structuredClone(body),
      }),
      scopeA,
      submissionId,
    );
    expect(committed.status).toBe('committed');
    const firstReceipt = committed.status === 'committed' ? committed.receipt : undefined;
    expect(firstReceipt).toBeDefined();
    first.close();

    // Reopen the same file with a much smaller current acceptance limit.
    const second = newHost({ databasePath, plainTextBytesMax: 1024 });
    const secondSession = openSession(second, viewerA, access);
    const recovered = validStatus(
      second.submitComment(secondSession, {
        scope: structuredClone(scopeA),
        submissionId,
        audience: 'participants',
        body: structuredClone(body),
      }),
      scopeA,
      submissionId,
    );
    expect(recovered.status).toBe('committed');
    if (recovered.status === 'committed' && firstReceipt !== undefined) {
      expect(recovered.receipt.entryId).toBe(firstReceipt.entryId);
      expect(recovered.receipt.committedAt).toBe(firstReceipt.committedAt);
    }
    // The lookup path also recovers the saved terminal result.
    expect(
      validStatus(
        second.getSubmissionStatus(secondSession, {
          scope: structuredClone(scopeA),
          submissionId,
        }),
        scopeA,
        submissionId,
      ).status,
    ).toBe('committed');
    // A genuinely new key must obey the current limit.
    expect(
      hostErrorCode(() =>
        second.submitComment(secondSession, {
          scope: structuredClone(scopeA),
          submissionId: 'restart_limit_new',
          audience: 'participants',
          body: structuredClone(body),
        }),
      ),
    ).toBe('CONTRACT_INVALID');
  });
});

// ---------------------------------------------------------------------------
// 2. HTTP authentication and request boundaries
// ---------------------------------------------------------------------------

describe('independent: HTTP authentication boundary', () => {
  it('requires the cookie and exact Origin/CSRF/JSON on unsafe requests', async () => {
    const host = primaryHost;
    const logs: Array<Record<string, unknown>> = [];
    const session = openSession(
      host,
      viewerA,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      }),
    );
    const server = await startServer(host, {
      logger: (record) => {
        logs.push({ ...record });
      },
    });
    const cookie = cookieHeader(session);
    const listPath = timelineQuery(scopeA, { limit: 50 });

    const anonymous = await httpRequest(server, listPath);
    expect(anonymous.status).toBe(401);
    expect(httpErrorCode(anonymous)).toBe('SESSION_EXPIRED');

    const unknownCookie = await httpRequest(server, listPath, {
      cookie: 'tk_session=not-a-real-session-token',
    });
    expect(unknownCookie.status).toBe(401);
    expect(httpErrorCode(unknownCookie)).toBe('SESSION_EXPIRED');

    const authorized = await httpRequest(server, listPath, { cookie });
    expect(authorized.status).toBe(200);
    validPage(authorized.body, scopeA);

    const secretText = 'ORIGIN-TEST-BODY-SECRET';
    const submissionId = 'http_boundary_01';
    const payload = {
      scope: structuredClone(scopeA),
      submissionId,
      audience: 'participants',
      body: { format: 'plain', text: secretText },
    };
    const postPath = '/api/timeline/comments';
    const base = {
      method: 'POST',
      cookie,
      body: structuredClone(payload),
    };

    const noOrigin = await httpRequest(server, postPath, {
      ...base,
      csrf: session.csrfToken,
    });
    expect(noOrigin.status).toBe(403);
    expect(httpErrorCode(noOrigin)).toBe('ACCESS_DENIED');

    const wrongOrigin = await httpRequest(server, postPath, {
      ...base,
      origin: 'http://evil.example',
      csrf: session.csrfToken,
    });
    expect(wrongOrigin.status).toBe(403);
    expect(httpErrorCode(wrongOrigin)).toBe('ACCESS_DENIED');

    const noCsrf = await httpRequest(server, postPath, {
      ...base,
      origin: server.url,
    });
    expect(noCsrf.status).toBe(403);
    expect(httpErrorCode(noCsrf)).toBe('ACCESS_DENIED');

    const wrongCsrf = await httpRequest(server, postPath, {
      ...base,
      origin: server.url,
      csrf: 'x'.repeat(43),
    });
    expect(wrongCsrf.status).toBe(403);
    expect(httpErrorCode(wrongCsrf)).toBe('ACCESS_DENIED');

    const wrongContentType = await httpRequest(server, postPath, {
      ...base,
      origin: server.url,
      csrf: session.csrfToken,
      contentType: 'text/plain',
    });
    expect(wrongContentType.status).toBe(422);
    expect(httpErrorCode(wrongContentType)).toBe('CONTRACT_INVALID');

    const accepted = await httpRequest(server, postPath, {
      ...base,
      origin: server.url,
      csrf: session.csrfToken,
    });
    expect(accepted.status).toBe(200);
    expect(validStatus(accepted.body, scopeA, submissionId).status).toBe('committed');

    for (const response of [
      anonymous,
      unknownCookie,
      noOrigin,
      wrongOrigin,
      noCsrf,
      wrongCsrf,
      wrongContentType,
      accepted,
    ]) {
      expect(response.text).not.toContain(secretText);
      expect(response.text).not.toContain(session.token);
      expect(response.text).not.toContain(session.csrfToken);
      expect(response.text).not.toContain(viewerA.viewerKey);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    }

    // Sanitized request logging: method, path, status, duration, optional code.
    expect(logs.length).toBeGreaterThanOrEqual(8);
    const logText = JSON.stringify(logs);
    expect(logText).not.toContain(secretText);
    expect(logText).not.toContain(session.token);
    expect(logText).not.toContain(session.csrfToken);
    for (const record of logs) {
      for (const key of Object.keys(record)) {
        expect(['method', 'path', 'status', 'durationMs', 'code']).toContain(key);
      }
      expect(record.method).toBeTypeOf('string');
      expect(record.path).toBeTypeOf('string');
      expect(record.status).toBeTypeOf('number');
      expect(record.durationMs).toBeTypeOf('number');
    }
  });

  it('derives actor and viewer from the session, not from payload or headers', async () => {
    const host = primaryHost;
    const session = openSession(
      host,
      viewerA,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      }),
    );
    const server = await startServer(host);
    const cookie = cookieHeader(session);
    const origin = server.url;
    const csrf = session.csrfToken;
    const submissionId = 'actor_spoof_01';
    const payload = {
      scope: structuredClone(scopeA),
      submissionId,
      audience: 'participants',
      body: { format: 'plain', text: 'actor spoof body' },
    };

    const payloadActor = await httpRequest(server, '/api/timeline/comments', {
      method: 'POST',
      cookie,
      origin,
      csrf,
      body: {
        ...structuredClone(payload),
        actor: { kind: 'user', id: 'user_forged', label: 'FORGED PAYLOAD ACTOR' },
      },
    });
    expect(payloadActor.status).toBe(422);
    expect(httpErrorCode(payloadActor)).toBe('CONTRACT_INVALID');
    expect(payloadActor.text).not.toContain('FORGED PAYLOAD ACTOR');

    const forgedHeaders = await httpRequest(server, '/api/timeline/comments', {
      method: 'POST',
      cookie,
      origin,
      csrf,
      body: structuredClone(payload),
      headers: {
        'x-actor': JSON.stringify(viewerB.actor),
        'x-viewer-key': viewerB.viewerKey,
        'x-tenant-id': scopeTenantB.tenantId,
        'x-actor-id': viewerB.actor.id ?? '',
      },
    });
    expect(forgedHeaders.status).toBe(200);
    expect(validStatus(forgedHeaders.body, scopeA, submissionId).status).toBe('committed');

    const page = validPage(
      host.listPage(session, { scope: structuredClone(scopeA), limit: 10 }),
      scopeA,
    );
    const commentEntry = page.entries.find(
      (entry) => entry.family === 'comment' && entry.contentState === 'visible',
    );
    expect(commentEntry).toBeDefined();
    expect(commentEntry?.actor).toEqual(viewerA.actor);
    expect(JSON.stringify(page)).not.toContain('FORGED');
    expect(JSON.stringify(page)).not.toContain(viewerB.viewerKey);

    // A payload scope outside the session tenant is a request error and writes
    // nothing.
    const foreignScope = await httpRequest(server, '/api/timeline/comments', {
      method: 'POST',
      cookie,
      origin,
      csrf,
      body: {
        ...structuredClone(payload),
        submissionId: 'actor_spoof_02',
        scope: structuredClone(scopeTenantB),
      },
    });
    expect(foreignScope.status).toBe(403);
    expect(httpErrorCode(foreignScope)).toBe('ACCESS_DENIED');
    const afterForeign = validPage(
      host.listPage(session, { scope: structuredClone(scopeA), limit: 10 }),
      scopeA,
    );
    expect(afterForeign.entries).toHaveLength(1);
  });

  it('binds GET and cursor reads to the session tenant, viewer and filter', async () => {
    const host = primaryHost;
    const sessionA = openSession(
      host,
      viewerA,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      }),
    );
    const sessionB = openSession(
      host,
      viewerB,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: [],
        viewResults: true,
      }),
    );
    const sessionTenantB = openSession(
      host,
      viewerTenantB,
      accessFor(scopeTenantB.subject, {
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      }),
    );
    host.ingestSourceEvent(activityEvent(30, { text: 'cursor row one' }));
    host.ingestSourceEvent(activityEvent(31, { text: 'cursor row two' }));
    host.ingestSourceEvent(activityEvent(32, { text: 'cursor row three' }));

    const first = host.listPage(sessionA, {
      scope: structuredClone(scopeA),
      limit: 1,
    });
    expect(first.nextCursor).not.toBeNull();
    const cursor = first.nextCursor!;

    const server = await startServer(host);
    const otherViewer = await httpRequest(server, timelineQuery(scopeA, { limit: 1, cursor }), {
      cookie: cookieHeader(sessionB),
    });
    expect(otherViewer.status).toBe(410);
    expect(httpErrorCode(otherViewer)).toBe('CURSOR_EXPIRED');

    const otherFilter = await httpRequest(
      server,
      timelineQuery(scopeA, {
        limit: 1,
        cursor,
        eventTypes: ['record.updated'],
      }),
      { cookie: cookieHeader(sessionA) },
    );
    expect(otherFilter.status).toBe(410);
    expect(httpErrorCode(otherFilter)).toBe('CURSOR_EXPIRED');

    const ownNext = await httpRequest(server, timelineQuery(scopeA, { limit: 1, cursor }), {
      cookie: cookieHeader(sessionA),
    });
    expect(ownNext.status).toBe(200);
    const nextPage = validPage(ownNext.body, scopeA);
    expect(nextPage.entries).toHaveLength(1);

    const foreignTenant = await httpRequest(
      server,
      timelineQuery(scopeA, { limit: 50 }),
      { cookie: cookieHeader(sessionTenantB) },
    );
    expect(foreignTenant.status).toBe(403);
    expect(httpErrorCode(foreignTenant)).toBe('ACCESS_DENIED');

    const tenantBMismatch = await httpRequest(
      server,
      timelineQuery(scopeTenantB, { limit: 50 }),
      { cookie: cookieHeader(sessionA) },
    );
    expect(tenantBMismatch.status).toBe(403);

    const duplicateTenant = await httpRequest(
      server,
      timelineQuery(scopeA, { limit: 1, duplicateTenantId: true }),
      { cookie: cookieHeader(sessionA) },
    );
    expect(duplicateTenant.status).toBe(422);
    expect(httpErrorCode(duplicateTenant)).toBe('CONTRACT_INVALID');

    const unknownParameter = await httpRequest(
      server,
      timelineQuery(scopeA, { limit: 1, unknownParameter: 'actor' }),
      { cookie: cookieHeader(sessionA) },
    );
    expect(unknownParameter.status).toBe(422);
    expect(httpErrorCode(unknownParameter)).toBe('CONTRACT_INVALID');

    const submissionId = 'get_binding_01';
    const committed = host.submitComment(sessionA, {
      scope: structuredClone(scopeA),
      submissionId,
      audience: 'participants',
      body: { format: 'plain', text: 'status binding body' },
    });
    expect(committed.status).toBe('committed');
    const statusA = await httpRequest(server, submissionPath(scopeA, submissionId), {
      cookie: cookieHeader(sessionA),
    });
    expect(statusA.status).toBe(200);
    const ownStatus = validStatus(statusA.body, scopeA, submissionId);
    expect(ownStatus.status).toBe('committed');
    const statusB = await httpRequest(server, submissionPath(scopeA, submissionId), {
      cookie: cookieHeader(sessionB),
    });
    expect(statusB.status).toBe(200);
    expect(validStatus(statusB.body, scopeA).status).toBe('unknown');
  });
});

// ---------------------------------------------------------------------------
// 3. Session and grant mutability
// ---------------------------------------------------------------------------

describe('independent: session and access mutability', () => {
  it('cannot escalate through access or viewer objects after createSession/updateAccess', () => {
    const host = primaryHost;
    host.ingestSourceEvent(
      activityEvent(40, {
        audience: 'internal',
        summary: 'MUTATION-SECRET-SUMMARY',
        text: 'MUTATION-SECRET-BODY',
      }),
    );
    host.ingestSourceEvent(activityEvent(41, { text: 'visible participant row' }));

    const grant = {
      subject: structuredClone(scopeA.subject),
      read: ['participants'] as Audience[],
      comment: ['participants'] as Audience[],
      viewResults: true,
    };
    const access = { scopes: [grant] };
    const viewer = structuredClone(viewerA);
    const session = host.createSession({ viewer, access });

    // Mutate every caller-owned piece of the trusted login input afterwards.
    grant.read.push('internal');
    grant.comment.push('internal');
    grant.subject.id = 'INC-MUTATED';
    access.scopes.push({
      subject: structuredClone(scopeB.subject),
      read: ['participants', 'internal'],
      comment: ['participants'],
      viewResults: true,
    } as (typeof access.scopes)[number]);
    viewer.viewerKey = 'viewer_mutated';
    viewer.actor.label = 'MUTATED ACTOR';

    const page = validPage(
      host.listPage(session, { scope: structuredClone(scopeA), limit: 10 }),
      scopeA,
    );
    expect(page.entries).toHaveLength(1);
    expect(JSON.stringify(page)).not.toContain('MUTATION-SECRET');
    expect(
      hostErrorCode(() =>
        host.listPage(session, { scope: structuredClone(scopeB), limit: 10 }),
      ),
    ).toBe('ACCESS_DENIED');

    // updateAccess must also normalize at call time rather than retain the
    // caller's arrays.
    const replacement = {
      scopes: [
        {
          subject: structuredClone(scopeA.subject),
          read: ['participants'] as Audience[],
          comment: ['participants'] as Audience[],
          viewResults: true,
        },
      ],
    };
    const updated = host.updateAccess(session, replacement);
    replacement.scopes[0]!.read.push('internal');
    replacement.scopes.push({
      subject: structuredClone(scopeB.subject),
      read: ['participants', 'internal'],
      comment: ['participants'],
      viewResults: true,
    });
    const afterUpdate = validPage(
      host.listPage(updated, { scope: structuredClone(scopeA), limit: 10 }),
      scopeA,
    );
    expect(JSON.stringify(afterUpdate)).not.toContain('MUTATION-SECRET');
    expect(
      hostErrorCode(() =>
        host.listPage(updated, { scope: structuredClone(scopeB), limit: 10 }),
      ),
    ).toBe('ACCESS_DENIED');

    // The session's authenticated identity is still the original viewer.
    expect(session.viewerKey).toBe(viewerA.viewerKey);
    expect(session.actor).toEqual(viewerA.actor);
    expect(updated.token).toBe(session.token);
  });

  it('re-reads current ACLs for old session objects, providers and HTTP providers after updateAccess', async () => {
    const host = primaryHost;
    const session = openSession(host, viewerA, adminAccess(scopeA.subject));
    host.ingestSourceEvent(activityEvent(50, { text: 'public row' }));
    host.ingestSourceEvent(
      activityEvent(51, {
        audience: 'internal',
        summary: 'LIVE-ACL-INTERNAL',
        text: 'LIVE-ACL-BODY',
      }),
    );
    const server = await startServer(host);
    const http = createHttpTimelineProvider({
      baseUrl: server.url,
      sessionToken: session.token,
      csrfToken: session.csrfToken,
    });
    const provider = commenting(session.provider);

    const directBefore = validPage(
      host.listPage(session, { scope: structuredClone(scopeA), limit: 10 }),
      scopeA,
    );
    const providerBefore = validPage(await listVia(provider, scopeA, 10), scopeA);
    const httpBefore = validPage(await listVia(http, scopeA, 10), scopeA);
    for (const page of [directBefore, providerBefore, httpBefore]) {
      expect(page.entries).toHaveLength(2);
      expect(JSON.stringify(page)).toContain('LIVE-ACL-INTERNAL');
    }

    const revoked = host.updateAccess(
      session,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      }),
    );
    expect(revoked.token).toBe(session.token);

    // The old HostSession object, the provider obtained from it before the
    // change, and the HTTP provider all re-check the current ACL.
    const directAfter = validPage(
      host.listPage(session, { scope: structuredClone(scopeA), limit: 10 }),
      scopeA,
    );
    const providerAfter = validPage(await listVia(provider, scopeA, 10), scopeA);
    const httpAfter = validPage(await listVia(http, scopeA, 10), scopeA);
    for (const page of [directAfter, providerAfter, httpAfter]) {
      expect(page.entries).toHaveLength(1);
      expect(JSON.stringify(page)).not.toContain('LIVE-ACL-INTERNAL');
      expect(page.capabilities.commentAudiences).toEqual(['participants']);
    }

    // Re-granting is also observed without building a new session.
    host.updateAccess(revoked, adminAccess(scopeA.subject));
    const providerRegranted = validPage(await listVia(provider, scopeA, 10), scopeA);
    const httpRegranted = validPage(await listVia(http, scopeA, 10), scopeA);
    expect(providerRegranted.entries).toHaveLength(2);
    expect(httpRegranted.entries).toHaveLength(2);
    const providerJson = JSON.stringify(providerRegranted);
    expect(providerJson).toContain('LIVE-ACL-INTERNAL');

    // A session token is still bound to its own tenant.
    expect(
      hostErrorCode(() =>
        host.listPage(session, { scope: structuredClone(scopeTenantB), limit: 10 }),
      ),
    ).toBe('ACCESS_DENIED');
  });
});

// ---------------------------------------------------------------------------
// 4. Submission identity, terminal results and result viewing
// ---------------------------------------------------------------------------

describe('independent: submission identity', () => {
  it('binds idempotency to tenant, actor and submission ID and never overwrites on conflict', async () => {
    const host = primaryHost;
    const sessionA = openSession(host, viewerA, adminAccess(scopeA.subject));
    const sessionB = openSession(host, viewerB, adminAccess(scopeA.subject));
    const sessionTenantB = openSession(
      host,
      viewerTenantB,
      adminAccess(scopeTenantB.subject),
    );
    const server = await startServer(host);
    const http = createHttpTimelineProvider({
      baseUrl: server.url,
      sessionToken: sessionA.token,
      csrfToken: sessionA.csrfToken,
    });
    const submissionId = 'idem_shared_01';
    const body = (text: string): PlainBody => ({ format: 'plain', text });
    const input = (text: string) => ({
      scope: structuredClone(scopeA),
      submissionId,
      audience: 'participants' as const,
      body: body(text),
    });

    const first = validStatus(
      host.submitComment(sessionA, input('same body')),
      scopeA,
      submissionId,
    );
    expect(first.status).toBe('committed');
    const firstReceipt = first.status === 'committed' ? first.receipt : undefined;
    expect(firstReceipt).toBeDefined();

    const repeated = validStatus(
      host.submitComment(sessionA, input('same body')),
      scopeA,
      submissionId,
    );
    expect(repeated).toEqual(first);

    expect(
      hostErrorCode(() => host.submitComment(sessionA, input('different body'))),
    ).toBe('IDEMPOTENCY_CONFLICT');
    await expect(
      http.submitComment({ ...input('different body'), signal: signal() }),
    ).rejects.toMatchObject({
      name: 'TimelineProviderError',
      code: 'IDEMPOTENCY_CONFLICT',
    });
    const rawConflict = await httpRequest(server, '/api/timeline/comments', {
      method: 'POST',
      cookie: cookieHeader(sessionA),
      origin: server.url,
      csrf: sessionA.csrfToken,
      body: input('different body'),
    });
    expect(rawConflict.status).toBe(409);
    expect(httpErrorCode(rawConflict)).toBe('IDEMPOTENCY_CONFLICT');
    expect(
      validStatus(
        host.getSubmissionStatus(sessionA, {
          scope: structuredClone(scopeA),
          submissionId,
        }),
        scopeA,
        submissionId,
      ),
    ).toEqual(first);
    const afterConflicts = validPage(
      host.listPage(sessionA, { scope: structuredClone(scopeA), limit: 10 }),
      scopeA,
    );
    expect(afterConflicts.entries).toHaveLength(1);

    // Another actor in the same tenant has its own key, and cannot read A's
    // result before committing its own.
    expect(
      validStatus(
        host.getSubmissionStatus(sessionB, {
          scope: structuredClone(scopeA),
          submissionId,
        }),
        scopeA,
      ).status,
    ).toBe('unknown');
    const second = validStatus(host.submitComment(sessionB, input('same body')), scopeA, submissionId);
    expect(second.status).toBe('committed');
    const secondReceipt = second.status === 'committed' ? second.receipt : undefined;
    expect(secondReceipt?.entryId).not.toBe(firstReceipt?.entryId);
    expect(
      validStatus(
        host.getSubmissionStatus(sessionA, {
          scope: structuredClone(scopeA),
          submissionId,
        }),
        scopeA,
        submissionId,
      ),
    ).toEqual(first);
    expect(
      validStatus(
        host.getSubmissionStatus(sessionB, {
          scope: structuredClone(scopeA),
          submissionId,
        }),
        scopeA,
        submissionId,
      ),
    ).toEqual(second);
    const both = validPage(
      host.listPage(sessionA, { scope: structuredClone(scopeA), limit: 10 }),
      scopeA,
    );
    expect(both.entries).toHaveLength(2);

    // The tenant is part of the key even with the same viewerKey, subject type
    // and submission ID.
    const tenantB = validStatus(
      host.submitComment(sessionTenantB, {
        scope: structuredClone(scopeTenantB),
        submissionId,
        audience: 'participants',
        body: body('same body'),
      }),
      scopeTenantB,
      submissionId,
    );
    expect(tenantB.status).toBe('committed');
    const tenantBReceipt = tenantB.status === 'committed' ? tenantB.receipt : undefined;
    expect(tenantBReceipt?.entryId).not.toBe(firstReceipt?.entryId);
    expect(
      validPage(
        host.listPage(sessionA, { scope: structuredClone(scopeA), limit: 10 }),
        scopeA,
      ).entries,
    ).toHaveLength(2);
    expect(
      validPage(
        host.listPage(sessionTenantB, { scope: structuredClone(scopeTenantB), limit: 10 }),
        scopeTenantB,
      ).entries,
    ).toHaveLength(1);
  });

  it('keeps request errors non-terminal and separates result viewing from posting', async () => {
    const host = primaryHost;
    const viewerC: HostViewer = {
      tenantId: 'tenant_a',
      viewerKey: 'viewer_independent_c',
      actor: { kind: 'user', id: 'user_independent_c', label: 'Carol Independent' },
    };
    const submissionId = 'result_view_01';
    const body: PlainBody = { format: 'plain', text: 'result view body' };
    const request = () => ({
      scope: structuredClone(scopeA),
      submissionId,
      audience: 'participants' as const,
      body: structuredClone(body),
    });

    const session = openSession(
      host,
      viewerC,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: [],
        viewResults: true,
      }),
    );
    expect(hostErrorCode(() => host.submitComment(session, request()))).toBe(
      'ACCESS_DENIED',
    );
    // A denied request is not a logical rejection: the key is still unknown and
    // can be used after permission is granted.
    expect(
      validStatus(
        host.getSubmissionStatus(session, {
          scope: structuredClone(scopeA),
          submissionId,
        }),
        scopeA,
        submissionId,
      ).status,
    ).toBe('unknown');

    host.updateAccess(
      session,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      }),
    );
    const committed = validStatus(
      host.submitComment(session, request()),
      scopeA,
      submissionId,
    );
    expect(committed.status).toBe('committed');
    const receipt = committed.status === 'committed' ? committed.receipt : undefined;
    const server = await startServer(host);
    const http = createHttpTimelineProvider({
      baseUrl: server.url,
      sessionToken: session.token,
      csrfToken: session.csrfToken,
    });

    // Posting revoked but result viewing retained: the saved terminal result is
    // recoverable through both the resend and the explicit lookup.
    host.updateAccess(
      session,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: [],
        viewResults: true,
      }),
    );
    expect(
      validStatus(host.submitComment(session, request()), scopeA, submissionId),
    ).toEqual(committed);
    expect(
      validStatus(
        host.getSubmissionStatus(session, {
          scope: structuredClone(scopeA),
          submissionId,
        }),
        scopeA,
        submissionId,
      ),
    ).toEqual(committed);
    expect(
      validStatus(
        await http.getSubmissionStatus({
          scope: structuredClone(scopeA),
          submissionId,
          signal: signal(),
        }),
        scopeA,
        submissionId,
      ),
    ).toEqual(committed);

    // Result viewing revoked: lookup and resend are request errors (not a new
    // terminal state).
    host.updateAccess(
      session,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: [],
        viewResults: false,
      }),
    );
    expect(
      hostErrorCode(() =>
        host.getSubmissionStatus(session, {
          scope: structuredClone(scopeA),
          submissionId,
        }),
      ),
    ).toBe('ACCESS_DENIED');
    expect(hostErrorCode(() => host.submitComment(session, request()))).toBe(
      'ACCESS_DENIED',
    );
    const httpDenied = await httpRequest(
      server,
      submissionPath(scopeA, submissionId),
      { cookie: cookieHeader(session) },
    );
    expect(httpDenied.status).toBe(403);
    expect(httpErrorCode(httpDenied)).toBe('ACCESS_DENIED');
    await expect(
      http.getSubmissionStatus({
        scope: structuredClone(scopeA),
        submissionId,
        signal: signal(),
      }),
    ).rejects.toMatchObject({
      name: 'TimelineProviderError',
      code: 'ACCESS_DENIED',
    });
    expect(
      validPage(
        host.listPage(session, { scope: structuredClone(scopeA), limit: 10 }),
        scopeA,
      ).entries,
    ).toHaveLength(1);

    // Restoring result viewing reveals the same receipt, not a new one.
    host.updateAccess(
      session,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      }),
    );
    const restored = validStatus(
      host.getSubmissionStatus(session, {
        scope: structuredClone(scopeA),
        submissionId,
      }),
      scopeA,
      submissionId,
    );
    expect(restored).toEqual(committed);
    expect(
      validStatus(
        await http.getSubmissionStatus({
          scope: structuredClone(scopeA),
          submissionId,
          signal: signal(),
        }),
        scopeA,
        submissionId,
      ),
    ).toEqual(committed);
    if (restored.status === 'committed' && receipt !== undefined) {
      expect(restored.receipt.entryId).toBe(receipt.entryId);
    }
  });

  it('expires sessions for host, provider and HTTP reads without deleting data', async () => {
    let clock = Date.UTC(2026, 10, 30, 6, 0, 0);
    const expiring = newHost({
      now: () => clock,
      sessionTtlMs: 1000,
    });
    const session = openSession(
      expiring,
      viewerA,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      }),
    );
    const server = await startServer(expiring);
    expect(
      validPage(
        expiring.listPage(session, { scope: structuredClone(scopeA), limit: 10 }),
        scopeA,
      ).entries,
    ).toHaveLength(0);
    expect(expiring.getSession(session.token)).not.toBeNull();

    clock += 1001;
    expect(expiring.getSession(session.token)).toBeNull();
    await expect(
      commenting(session.provider).list({
        scope: structuredClone(scopeA),
        filter: {},
        limit: 10,
        signal: signal(),
      }),
    ).rejects.toMatchObject({
      name: 'TimelineProviderError',
      code: 'SESSION_EXPIRED',
    });
    const expiredHttp = await httpRequest(
      server,
      timelineQuery(scopeA, { limit: 10 }),
      { cookie: cookieHeader(session) },
    );
    expect(expiredHttp.status).toBe(401);
    expect(httpErrorCode(expiredHttp)).toBe('SESSION_EXPIRED');
    expect(
      hostErrorCode(() => expiring.updateAccess(session, adminAccess(scopeA.subject))),
    ).toBe('SESSION_EXPIRED');

    // A fresh trusted login still opens the same persisted database.
    const fresh = openSession(
      expiring,
      viewerA,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      }),
    );
    expect(fresh.token).not.toBe(session.token);
    expect(
      validPage(
        expiring.listPage(fresh, { scope: structuredClone(scopeA), limit: 10 }),
        scopeA,
      ).entries,
    ).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 5. Redaction: disclosure removal, cursor invalidation, dedup and result
// ---------------------------------------------------------------------------

describe('independent: redaction', () => {
  it('removes disclosed secrets, invalidates cursors, and retains dedup and the result', async () => {
    const host = primaryHost;
    const session = openSession(host, viewerA, adminAccess(scopeA.subject));
    const secrets = [
      'INTERNAL-SUMMARY-SECRET',
      'ACTOR-LABEL-SECRET',
      'ACTOR-ID-SECRET',
      'INITIATOR-LABEL-SECRET',
      'SOURCE-NAME-SECRET',
      'CHANGE-LABEL-SECRET',
      'BEFORE-VALUE-SECRET',
      'AFTER-VALUE-SECRET',
      'COMMENT-BODY-SECRET',
    ];

    const changeSource: HostSourceEventInput = {
      scope: structuredClone(scopeA),
      sourceName: 'SOURCE-NAME-SECRET',
      sourceEventId: 'source-event-secret-1',
      family: 'change',
      eventType: 'record.updated',
      audience: 'internal',
      actor: {
        kind: 'user',
        id: 'ACTOR-ID-SECRET',
        label: 'ACTOR-LABEL-SECRET',
      },
      initiatedBy: {
        kind: 'service',
        id: 'initiator-id-secret',
        label: 'INITIATOR-LABEL-SECRET',
      },
      summary: 'INTERNAL-SUMMARY-SECRET',
      occurredAt: '2026-01-02T03:04:05.000Z',
      content: {
        kind: 'change',
        changes: [
          {
            fieldId: 'field-1',
            label: 'CHANGE-LABEL-SECRET',
            before: { state: 'value', value: 'BEFORE-VALUE-SECRET' },
            after: { state: 'value', value: 'AFTER-VALUE-SECRET' },
          },
        ],
      },
    };
    const ingested = host.ingestSourceEvent(changeSource);
    const secondInternal = host.ingestSourceEvent(
      activityEvent(60, {
        audience: 'internal',
        summary: 'neutral internal second row',
      }),
    );
    expect(secondInternal.deduped).toBe(false);

    const commentSubmissionId = 'redaction_comment_01';
    const comment = validStatus(
      host.submitComment(session, {
        scope: structuredClone(scopeA),
        submissionId: commentSubmissionId,
        audience: 'participants',
        body: { format: 'plain', text: 'COMMENT-BODY-SECRET' },
      }),
      scopeA,
      commentSubmissionId,
    );
    expect(comment.status).toBe('committed');
    const commentReceipt = comment.status === 'committed' ? comment.receipt : undefined;
    expect(commentReceipt).toBeDefined();

    const before = validPage(
      host.listPage(session, { scope: structuredClone(scopeA), limit: 10 }),
      scopeA,
    );
    const beforeJson = JSON.stringify(before);
    for (const secret of secrets) {
      expect(beforeJson).toContain(secret);
    }

    const firstPage = host.listPage(session, {
      scope: structuredClone(scopeA),
      limit: 1,
    });
    expect(firstPage.nextCursor).not.toBeNull();
    const oldCursor = firstPage.nextCursor!;

    const redacted = host.redactEntry({
      scope: structuredClone(scopeA),
      entryId: ingested.entryId,
      mode: 'redacted',
    });
    expect(redacted).toMatchObject({
      updated: true,
      entryId: ingested.entryId,
      mode: 'redacted',
      projectionVersion: 2,
    });
    const deleted = host.redactEntry({
      scope: structuredClone(scopeA),
      entryId: commentReceipt!.entryId,
      mode: 'deleted',
    });
    expect(deleted).toMatchObject({
      updated: true,
      entryId: commentReceipt!.entryId,
      mode: 'deleted',
      projectionVersion: 2,
    });

    const after = validPage(
      host.listPage(session, { scope: structuredClone(scopeA), limit: 10 }),
      scopeA,
    );
    const afterJson = JSON.stringify(after);
    for (const secret of secrets) {
      expect(afterJson).not.toContain(secret);
    }
    const redactedEntry = after.entries.find((entry) => entry.id === ingested.entryId);
    expect(redactedEntry).toBeDefined();
    expect(redactedEntry?.contentState).toBe('redacted');
    expect(redactedEntry !== undefined && 'content' in redactedEntry).toBe(false);
    expect(redactedEntry?.actor.kind).toBe('system');
    expect(redactedEntry?.occurredAt).toBeUndefined();
    expect(redactedEntry?.initiatedBy).toBeUndefined();
    expect(redactedEntry?.source.name).not.toBe('SOURCE-NAME-SECRET');
    const deletedEntry = after.entries.find(
      (entry) => entry.id === commentReceipt!.entryId,
    );
    expect(deletedEntry?.contentState).toBe('deleted');
    expect(deletedEntry !== undefined && 'content' in deletedEntry).toBe(false);

    // A cursor issued under the old disclosure context must not continue.
    expect(
      hostErrorCode(() =>
        host.listPage(session, {
          scope: structuredClone(scopeA),
          limit: 1,
          cursor: oldCursor,
        }),
      ),
    ).toBe('VIEW_CHANGED');

    // The committed submission result is not redacted away.
    const statusAfter = validStatus(
      host.getSubmissionStatus(session, {
        scope: structuredClone(scopeA),
        submissionId: commentSubmissionId,
      }),
      scopeA,
      commentSubmissionId,
    );
    expect(statusAfter).toEqual(comment);

    // The HTTP path serializes the same redacted projection and the same saved
    // result a client would receive.
    const server = await startServer(host);
    const http = createHttpTimelineProvider({
      baseUrl: server.url,
      sessionToken: session.token,
      csrfToken: session.csrfToken,
    });
    const httpAfter = validPage(await listVia(http, scopeA, 10), scopeA);
    const httpAfterJson = JSON.stringify(httpAfter);
    for (const secret of secrets) {
      expect(httpAfterJson).not.toContain(secret);
    }
    expect(
      validStatus(
        await http.getSubmissionStatus({
          scope: structuredClone(scopeA),
          submissionId: commentSubmissionId,
          signal: signal(),
        }),
        scopeA,
        commentSubmissionId,
      ),
    ).toEqual(comment);

    // Redelivery stays deduplicated and does not create a second activity.
    const redelivered = host.ingestSourceEvent(changeSource);
    expect(redelivered).toEqual({
      entryId: ingested.entryId,
      deduped: true,
      projectionVersion: 2,
    });
    const finalPage = validPage(
      host.listPage(session, { scope: structuredClone(scopeA), limit: 10 }),
      scopeA,
    );
    expect(finalPage.entries).toHaveLength(after.entries.length);

    // Redaction itself is idempotent.
    const again = host.redactEntry({
      scope: structuredClone(scopeA),
      entryId: ingested.entryId,
      mode: 'redacted',
    });
    expect(again).toMatchObject({ updated: false, projectionVersion: 2 });

    // Persistent records with no public management API (internal dedup) may be
    // checked directly. The disclosure projection must not retain any secret.
    const entryRows = rawRows(
      host.databasePath,
      `SELECT e.content_state, e.content_json, e.summary, e.actor_json,
              e.source_json, e.occurred_at
         FROM timeline_entry e
         JOIN timeline_scope s ON s.scope_key = e.scope_key
        WHERE s.tenant_id = ? AND s.subject_type = ? AND s.subject_id = ?
          AND e.entry_id = ?`,
      [scopeA.tenantId, scopeA.subject.type, scopeA.subject.id, ingested.entryId],
    );
    expect(entryRows).toHaveLength(1);
    const entryRow = entryRows[0]!;
    expect(entryRow.content_state).toBe('redacted');
    expect(entryRow.content_json).toBeNull();
    expect(entryRow.occurred_at).toBeNull();
    for (const secret of secrets) {
      expect(JSON.stringify(entryRow)).not.toContain(secret);
    }

    const dedupRows = rawRows(
      host.databasePath,
      `SELECT d.source_name, d.source_event_id, d.entry_id
         FROM timeline_source_dedup d
         JOIN timeline_scope s ON s.scope_key = d.scope_key
        WHERE s.tenant_id = ? AND s.subject_type = ? AND s.subject_id = ?
          AND d.entry_id = ?`,
      [scopeA.tenantId, scopeA.subject.type, scopeA.subject.id, ingested.entryId],
    );
    expect(dedupRows).toEqual([
      {
        source_name: 'SOURCE-NAME-SECRET',
        source_event_id: 'source-event-secret-1',
        entry_id: ingested.entryId,
      },
    ]);

    const submissionRows = rawRows(
      host.databasePath,
      `SELECT status, entry_id
         FROM timeline_submission
        WHERE tenant_id = ? AND actor_key = ? AND submission_id = ?`,
      [scopeA.tenantId, viewerA.viewerKey, commentSubmissionId],
    );
    expect(submissionRows).toEqual([
      { status: 'committed', entry_id: commentReceipt!.entryId },
    ]);

    const notifications = JSON.stringify(
      host.listNotifications({ scope: structuredClone(scopeA), limit: 500 }),
    );
    for (const secret of secrets) {
      expect(notifications).not.toContain(secret);
    }
  });
});
