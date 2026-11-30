import { createServer as createNetServer } from 'node:net';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  accessFor,
  adminAccess,
  cookieHeader,
  createHost,
  databasePath,
  makeTempDir,
  openSession,
  removeTempDir,
  scopeA,
  scopeB,
  viewerA,
} from './fixtures/host-test-helpers.js';
import {
  createHttpTimelineProvider,
  createServer,
  type HostSession,
  type ReferenceHostServer,
  type ReferenceTimelineHost,
} from '../examples/host/src/index.js';

type LogRecord = {
  method: string;
  path: string;
  status: number;
  durationMs: number;
  code?: string;
};

let directory: string;
let host: ReferenceTimelineHost;
let server: ReferenceHostServer;
let session: HostSession;
let logs: LogRecord[];

beforeEach(async () => {
  directory = makeTempDir();
  logs = [];
  host = createHost({ databasePath: databasePath(directory) });
  session = openSession(host);
  server = await createServer({
    host,
    port: 0,
    logger: (record) => {
      logs.push(record);
    },
  });
});

afterEach(async () => {
  await server.close();
  host.close();
  removeTempDir(directory);
});

function headers(
  extra: Record<string, string> = {},
  withSession = true,
): Record<string, string> {
  return {
    origin: server.url,
    ...(withSession ? { cookie: cookieHeader(session) } : {}),
    ...extra,
  };
}

async function submitHttp(
  body: unknown,
  options: {
    origin?: string;
    csrf?: string | null;
    cookie?: string;
    contentType?: string;
    extraHeaders?: Record<string, string>;
  } = {},
): Promise<Response> {
  const requestHeaders: Record<string, string> = {
    origin: options.origin ?? server.url,
    'content-type': options.contentType ?? 'application/json',
    cookie: options.cookie ?? cookieHeader(session),
    ...(options.csrf === null
      ? {}
      : { 'x-timeline-csrf': options.csrf ?? session.csrfToken }),
    ...(options.extraHeaders ?? {}),
  };
  return fetch(`${server.url}/api/timeline/comments`, {
    method: 'POST',
    headers: requestHeaders,
    body: JSON.stringify(body),
  });
}

function validBody(overrides: Record<string, unknown> = {}): unknown {
  return {
    scope: scopeA,
    submissionId: 'http-submission-1',
    audience: 'participants',
    body: { format: 'plain', text: 'http body' },
    ...overrides,
  };
}

describe('reference host HTTP: session, cookie and CSRF', () => {
  it('binds to an ephemeral port, closes surely, and allows rebinding', async () => {
    expect(server.port).not.toBe(0);
    expect(server.port).not.toBe(56022);
    expect(server.url).toContain(String(server.port));
    await server.close();
    const port = server.port;
    const rebound = createNetServer();
    await new Promise<void>((resolve, reject) => {
      rebound.once('error', reject);
      rebound.listen(port, '127.0.0.1', () => resolve());
    });
    await new Promise<void>((resolve) => rebound.close(() => resolve()));
  });

  it('requires the session cookie and never treats an actor header as authentication', async () => {
    const anonymous = await fetch(
      `${server.url}/api/timeline?tenantId=tenant_a&subjectType=incident&subjectId=INC-1&limit=10`,
      { headers: { 'x-actor': 'mallory', origin: server.url } },
    );
    expect(anonymous.status).toBe(401);
    const body = (await anonymous.json()) as { error: { code: string } };
    expect(body.error.code).toBe('SESSION_EXPIRED');

    const invalid = await fetch(
      `${server.url}/api/timeline?tenantId=tenant_a&subjectType=incident&subjectId=INC-1&limit=10`,
      { headers: { cookie: 'tk_session=not-a-token', origin: server.url } },
    );
    expect(invalid.status).toBe(401);
  });

  it('requires both the CSRF token and an allowed Origin for unsafe requests', async () => {
    expect((await submitHttp(validBody(), { csrf: null })).status).toBe(403);
    expect((await submitHttp(validBody(), { csrf: 'wrong' })).status).toBe(403);
    expect(
      (await submitHttp(validBody(), {
        origin: 'http://evil.example',
      })).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${server.url}/api/timeline/comments`, {
          method: 'POST',
          headers: {
            cookie: cookieHeader(session),
            'x-timeline-csrf': session.csrfToken,
            'content-type': 'application/json',
          },
          body: JSON.stringify(validBody()),
        })
      ).status,
    ).toBe(403);
    expect((await submitHttp(validBody())).status).toBe(200);
  });

  it('rejects payload actor and extra properties while ignoring actor headers', async () => {
    const before = host.listPage(session, { scope: scopeA, limit: 10 });
    const spoofed = await submitHttp(
      validBody({
        actor: { kind: 'user', label: 'forged' },
      }),
    );
    expect(spoofed.status).toBe(422);
    const after = host.listPage(session, { scope: scopeA, limit: 10 });
    expect(after.entries).toHaveLength(before.entries.length);

    const accepted = await submitHttp(validBody(), {
      extraHeaders: { 'x-actor': 'mallory' },
    });
    expect(accepted.status).toBe(200);
    const page = host.listPage(session, { scope: scopeA, limit: 10 });
    expect(page.entries[0]?.actor).toEqual(session.actor);
  });

  it('separates tenant and scope at the HTTP boundary', async () => {
    const tenantMismatch = await fetch(
      `${server.url}/api/timeline?tenantId=tenant_b&subjectType=incident&subjectId=INC-1&limit=10`,
      { headers: headers() },
    );
    expect(tenantMismatch.status).toBe(403);

    const scopeMismatch = await fetch(
      `${server.url}/api/timeline?tenantId=tenant_a&subjectType=purchase&subjectId=REQ-2&limit=10`,
      { headers: headers() },
    );
    expect(scopeMismatch.status).toBe(403);
    void scopeB;
  });

  it('hides internal notes from a participant HTTP reader', async () => {
    const participant = openSession(
      host,
      viewerA,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      }),
    );
    host.ingestSourceEvent({
      scope: scopeA,
      sourceName: 'http-test',
      sourceEventId: 'internal-http',
      family: 'activity',
      eventType: 'internal.note',
      audience: 'internal',
      actor: { kind: 'user', label: 'INTERNAL ACTOR' },
      summary: 'INTERNAL SUMMARY',
      content: { kind: 'activity' },
    });
    const response = await fetch(
      `${server.url}/api/timeline?tenantId=tenant_a&subjectType=incident&subjectId=INC-1&limit=10`,
      {
        headers: {
          origin: server.url,
          cookie: cookieHeader(participant),
        },
      },
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain('INTERNAL SUMMARY');
    expect(text).not.toContain('INTERNAL ACTOR');
  });

  it('uses an opt-in loopback demo login and sets an HttpOnly SameSite cookie', async () => {
    const localDirectory = makeTempDir();
    const localHost = createHost({ databasePath: databasePath(localDirectory) });
    const localServer = await createServer({
      host: localHost,
      port: 0,
      demoLogin: {
        users: [
          {
            user: 'demo',
            password: 'demo-password',
            viewer: {
              tenantId: 'tenant_a',
              viewerKey: 'demo_viewer',
              actor: { kind: 'user', label: 'Demo' },
            },
            access: accessFor(scopeA.subject, {
              read: ['participants'],
              comment: ['participants'],
              viewResults: true,
            }),
          },
        ],
      },
    });
    try {
      const disabled = await fetch(`${localServer.url}/api/timeline`, {
        headers: { origin: localServer.url },
      });
      expect(disabled.status).toBe(401);

      const wrong = await fetch(`${localServer.url}/demo/session`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: localServer.url,
        },
        body: JSON.stringify({ user: 'demo', password: 'wrong' }),
      });
      expect(wrong.status).toBe(401);

      const login = await fetch(`${localServer.url}/demo/session`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: localServer.url,
        },
        body: JSON.stringify({ user: 'demo', password: 'demo-password' }),
      });
      expect(login.status).toBe(200);
      const setCookie = login.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('SameSite=Strict');
      expect(setCookie).toContain('Path=/');
      const loginBody = (await login.json()) as {
        csrfToken: string;
        viewer: { viewerKey: string };
      };
      expect(loginBody.viewer.viewerKey).toBe('demo_viewer');
      const cookie = setCookie.split(';')[0]!;
      const token = decodeURIComponent(cookie.split('=')[1] ?? '');
      expect(JSON.stringify(loginBody)).not.toContain(token);

      const submit = await fetch(`${localServer.url}/api/timeline/comments`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: localServer.url,
          cookie,
          'x-timeline-csrf': loginBody.csrfToken,
        },
        body: JSON.stringify(validBody({ submissionId: 'demo-submission' })),
      });
      expect(submit.status).toBe(200);
    } finally {
      await localServer.close();
      localHost.close();
      removeTempDir(localDirectory);
    }
  });

  it('rejects demo login on a non-loopback bind before listening', async () => {
    await expect(
      createServer({
        host,
        hostname: '0.0.0.0',
        demoLogin: {
          users: [
            {
              user: 'demo',
              password: 'x',
              viewer: viewerA,
              access: accessFor(scopeA.subject, { read: ['participants'] }),
            },
          ],
        },
      }),
    ).rejects.toThrow(TypeError);
  });
});

describe('reference host HTTP: input boundary and provider adapter', () => {
  it('rejects unknown query parameters, invalid limits, content types and cursors', async () => {
    const unknown = await fetch(
      `${server.url}/api/timeline?tenantId=tenant_a&subjectType=incident&subjectId=INC-1&limit=10&bogus=1`,
      { headers: headers() },
    );
    expect(unknown.status).toBe(422);

    const limitZero = await fetch(
      `${server.url}/api/timeline?tenantId=tenant_a&subjectType=incident&subjectId=INC-1&limit=0`,
      { headers: headers() },
    );
    expect(limitZero.status).toBe(422);

    const cursor = await fetch(
      `${server.url}/api/timeline?tenantId=tenant_a&subjectType=incident&subjectId=INC-1&limit=10&cursor=forged`,
      { headers: headers() },
    );
    expect(cursor.status).toBe(410);

    const plainText = await submitHttp(validBody(), {
      contentType: 'text/plain',
    });
    expect(plainText.status).toBe(422);
  });

  it('rejects an oversized request body and a deeply nested JSON body', async () => {
    const huge = await submitHttp(validBody({ body: { format: 'plain', text: 'x'.repeat(200 * 1024) } }));
    expect([413, 422]).toContain(huge.status);

    let deep: unknown = { value: 'x' };
    for (let index = 0; index < 30; index += 1) {
      deep = { nested: deep };
    }
    const nested = await submitHttp(validBody({ extra: deep }));
    expect(nested.status).toBe(422);
  });

  it('round-trips list, submit and status through the HTTP provider adapter', async () => {
    const provider = createHttpTimelineProvider({
      baseUrl: server.url,
      sessionToken: session.token,
      csrfToken: session.csrfToken,
    });
    const signal = new AbortController().signal;
    const committed = await provider.submitComment({
      scope: scopeA,
      submissionId: 'provider-submission',
      audience: 'participants',
      body: { format: 'plain', text: 'via provider' },
      signal,
    });
    expect(committed.status).toBe('committed');

    const page = await provider.list({
      scope: scopeA,
      filter: {},
      limit: 10,
      signal,
    });
    expect(page.entries).toHaveLength(1);
    expect(JSON.stringify(page)).toContain('via provider');

    const status = await provider.getSubmissionStatus({
      scope: scopeA,
      submissionId: 'provider-submission',
      signal,
    });
    expect(status).toEqual(committed);

    const unknown = await provider.getSubmissionStatus({
      scope: scopeA,
      submissionId: 'missing',
      signal,
    });
    expect(unknown).toEqual({ status: 'unknown' });

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      provider.list({
        scope: scopeA,
        filter: {},
        limit: 10,
        signal: aborted.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('maps a bad CSRF token to ACCESS_DENIED without leaking a body', async () => {
    const provider = createHttpTimelineProvider({
      baseUrl: server.url,
      sessionToken: session.token,
      csrfToken: 'wrong-token',
    });
    await expect(
      provider.submitComment({
        scope: scopeA,
        submissionId: 'bad-csrf',
        audience: 'participants',
        body: { format: 'plain', text: 'secret body' },
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({
      name: 'TimelineProviderError',
      code: 'ACCESS_DENIED',
      message: 'Access is denied for this request.',
    });
  });

  it('recovers a committed result after the HTTP response is lost', async () => {
    const localServer = await createServer({
      host,
      port: 0,
      faults: { dropResponseAfterCommitOnce: true },
    });
    try {
      const request = fetch(`${localServer.url}/api/timeline/comments`, {
        method: 'POST',
        headers: {
          origin: localServer.url,
          cookie: cookieHeader(session),
          'x-timeline-csrf': session.csrfToken,
          'content-type': 'application/json',
        },
        body: JSON.stringify(
          validBody({
            submissionId: 'lost-response',
            body: { format: 'plain', text: 'committed before drop' },
          }),
        ),
      });
      await expect(request).rejects.toBeTruthy();

      const status = await fetch(
        `${localServer.url}/api/timeline/submissions/lost-response?tenantId=tenant_a&subjectType=incident&subjectId=INC-1`,
        { headers: { cookie: cookieHeader(session), origin: localServer.url } },
      );
      expect(status.status).toBe(200);
      const body = (await status.json()) as {
        status: string;
        receipt: { entryId: string };
      };
      expect(body.status).toBe('committed');
      expect(body.receipt.entryId).toBeTypeOf('string');

      const page = host.listPage(session, { scope: scopeA, limit: 10 });
      expect(JSON.stringify(page)).toContain('committed before drop');
      expect(
        page.entries.filter((entry) =>
          JSON.stringify(entry).includes('committed before drop'),
        ),
      ).toHaveLength(1);
    } finally {
      await localServer.close();
    }
  });

  it('recovers after a lost HTTP response and a host restart', async () => {
    const localDirectory = makeTempDir();
    let localHost = createHost({
      databasePath: databasePath(localDirectory),
    });
    const localSession = openSession(localHost, viewerA, adminAccess(scopeA.subject));
    let localServer = await createServer({
      host: localHost,
      port: 0,
      faults: { dropResponseAfterCommitOnce: true },
    });
    try {
      const request = fetch(`${localServer.url}/api/timeline/comments`, {
        method: 'POST',
        headers: {
          origin: localServer.url,
          cookie: cookieHeader(localSession),
          'x-timeline-csrf': localSession.csrfToken,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          scope: scopeA,
          submissionId: 'lost-then-restart',
          audience: 'participants',
          body: { format: 'plain', text: 'survives restart' },
        }),
      });
      await expect(request).rejects.toBeTruthy();
      await localServer.close();
      localHost.close();

      localHost = createHost({ databasePath: databasePath(localDirectory) });
      const restarted = openSession(localHost, viewerA, adminAccess(scopeA.subject));
      const status = localHost.getSubmissionStatus(restarted, {
        scope: scopeA,
        submissionId: 'lost-then-restart',
      });
      expect(status.status).toBe('committed');
      const page = localHost.listPage(restarted, { scope: scopeA, limit: 10 });
      expect(JSON.stringify(page)).toContain('survives restart');
      expect(page.entries).toHaveLength(1);
      localServer = await createServer({ host: localHost, port: 0 });
    } finally {
      await localServer.close();
      localHost.close();
      removeTempDir(localDirectory);
    }
  }, 30_000);

  it('logs only sanitized request facts, never bodies, cookies or stacks', async () => {
    const secret = 'LOG-SECRET-CONTENT';
    const response = await submitHttp(
      validBody({
        submissionId: 'logging',
        body: { format: 'plain', text: secret },
      }),
    );
    expect(response.status).toBe(200);
    await fetch(
      `${server.url}/api/timeline?tenantId=tenant_a&subjectType=incident&subjectId=INC-1&limit=10`,
      { headers: { cookie: 'tk_session=invalid-secret-cookie' } },
    );
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(session.token);
    expect(serialized).not.toContain(session.csrfToken);
    expect(serialized).not.toContain('invalid-secret-cookie');
    expect(serialized).not.toMatch(/\bat .*:\d+:\d+/u);
    expect(logs.length).toBeGreaterThan(0);
    for (const record of logs) {
      expect(Object.keys(record).sort()).toEqual([
        ...(record.code === undefined ? [] : ['code']),
        'durationMs',
        'method',
        'path',
        'status',
      ].sort());
    }
  });

  it('gets the status of an unknown submission as 200 unknown, never 404', async () => {
    const response = await fetch(
      `${server.url}/api/timeline/submissions/none?tenantId=tenant_a&subjectType=incident&subjectId=INC-1`,
      { headers: headers() },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'unknown' });
  });
});
