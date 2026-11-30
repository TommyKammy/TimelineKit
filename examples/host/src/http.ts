/**
 * HTTP adapter for the reference host.
 *
 * Security model:
 * - A session token is carried in an HttpOnly, SameSite=Strict cookie.
 * - Unsafe requests require both an exact `Origin` allow-list match and the
 *   session's CSRF token in `x-timeline-csrf`.
 * - The actor is always derived from the server-side session. Payload `actor`
 *   fields are rejected as unknown properties; an `X-Actor` header is never
 *   consulted. There is no anonymous header authentication.
 * - Request logging contains method, path, status, duration, and error code
 *   only. Bodies, cookies, CSRF tokens, secrets, and stacks are never logged.
 * - The explicit `/demo/session` route is off by default, loopback-only, and
 *   uses fixed configured users. It is a demo login, not production auth.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { HostError, httpStatusFor, messageForCode } from './errors.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import type { DemoLoginUser, ReferenceHostServer, ReferenceHostServerOptions, ReferenceHostServerFaults, } from './types.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { assertJsonValue, invalid, readClosedRecord, prop, readIdentifier, readText, safeEqualString, sha256Text, } from './validation.ts';

const COOKIE_NAME_DEFAULT = 'tk_session';
const REQUEST_BYTES_MAX = 128 * 1024;
const DUMMY_PASSWORD_HASH = sha256Text('reference-host-demo-unused-password');
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

type SessionLike = {
  csrfToken: string;
  token: string;
};

/**
 * A syntactically malformed request (invalid request-target or invalid UTF-8
 * body). These are transport-level 400s and have no handler-side effects; a
 * semantic contract violation keeps its normal CONTRACT_INVALID status.
 */
class MalformedRequestError extends HostError {
  constructor(detail: string) {
    super('CONTRACT_INVALID', detail);
    this.name = 'MalformedRequestError';
  }
}

function isLoopback(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname);
}

function formatHost(hostname: string): string {
  return hostname.includes(':') ? `[${hostname}]` : hostname;
}

function cookieValue(header: string | undefined, name: string): string | null {
  if (typeof header !== 'string') {
    return null;
  }
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) {
      continue;
    }
    if (part.slice(0, index).trim() !== name) {
      continue;
    }
    const raw = part.slice(index + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return null;
    }
  }
  return null;
}

function sendJson(
  response: ServerResponse,
  status: number,
  value: unknown,
): void {
  if (response.destroyed || response.writableEnded) {
    return;
  }
  const body = JSON.stringify(value);
  response.statusCode = status;
  response.setHeader('content-type', 'application/json; charset=utf-8');
  response.setHeader('cache-control', 'no-store');
  response.setHeader('x-content-type-options', 'nosniff');
  response.setHeader('content-length', String(Buffer.byteLength(body, 'utf8')));
  response.end(body);
}

function sendError(response: ServerResponse, error: unknown): number {
  if (error instanceof HostError) {
    const status =
      error instanceof MalformedRequestError ? 400 : httpStatusFor(error.code);
    sendJson(response, status, {
      error: { code: error.code, message: messageForCode(error.code) },
    });
    return status;
  }
  // Unknown failures are normalized without SQL text, stacks, or payloads.
  sendJson(response, 503, {
    error: { code: 'UNAVAILABLE', message: messageForCode('UNAVAILABLE') },
  });
  return 503;
}

async function readJsonBody(
  request: IncomingMessage,
  maxBytes: number,
): Promise<unknown> {
  const declared = request.headers['content-length'];
  if (declared !== undefined) {
    if (typeof declared !== 'string' || !/^\d+$/u.test(declared)) {
      throw new HostError('CONTRACT_INVALID', 'invalid content-length');
    }
    if (Number(declared) > maxBytes) {
      throw new HostError('CONTRACT_INVALID', 'request body is too large');
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) {
      request.destroy();
      throw new HostError('CONTRACT_INVALID', 'request body is too large');
    }
    chunks.push(buffer);
  }
  if (total === 0) {
    throw new HostError('CONTRACT_INVALID', 'request body is required');
  }
  let jsonText: string;
  try {
    // Buffer#toString('utf8') replaces invalid byte sequences with U+FFFD,
    // which lets a malformed body still parse and commit. Decode fatally so an
    // invalid UTF-8 request is rejected before any handler state change.
    // ignoreBOM keeps an existing leading BOM in the text (so JSON.parse still
    // rejects it) instead of silently stripping it.
    jsonText = new TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    }).decode(Buffer.concat(chunks));
  } catch {
    throw new MalformedRequestError('request body is not valid UTF-8');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText) as unknown;
  } catch {
    throw new HostError('CONTRACT_INVALID', 'request body is not JSON');
  }
  // Enforce the JSON depth / element / forbidden-key bounds before any handler
  // traverses the value. This is independent of the SDK validators.
  assertJsonValue(parsed, { depthMax: 16, elementsMax: 10_000 });
  return parsed;
}

function singleParam(
  parameters: URLSearchParams,
  name: string,
): string | undefined {
  const values = parameters.getAll(name);
  if (values.length === 0) {
    return undefined;
  }
  if (values.length > 1) {
    invalid(`query parameter ${name} is repeated`);
  }
  return values[0];
}

function readQueryIdentifier(
  parameters: URLSearchParams,
  name: string,
  required: boolean,
): string | undefined {
  const value = singleParam(parameters, name);
  if (value === undefined) {
    if (required) {
      invalid(`query parameter ${name} is required`);
    }
    return undefined;
  }
  return readIdentifier(value, name);
}

function assertAllowedQuery(
  parameters: URLSearchParams,
  allowed: ReadonlySet<string>,
): void {
  for (const key of parameters.keys()) {
    if (!allowed.has(key)) {
      invalid('query parameter is not allowed');
    }
  }
}

function queryScope(parameters: URLSearchParams): {
  tenantId: string;
  subject: { type: string; id: string };
} {
  const tenantId = readQueryIdentifier(parameters, 'tenantId', true)!;
  const type = readQueryIdentifier(parameters, 'subjectType', true)!;
  const id = readQueryIdentifier(parameters, 'subjectId', true)!;
  return { tenantId, subject: { type, id } };
}

/**
 * Start the HTTP adapter. Tests always pass `port: 0` and close the returned
 * server; no other process (including the DSH GUI on 56022) is touched.
 */
export async function createReferenceHostServer(
  options: ReferenceHostServerOptions,
): Promise<ReferenceHostServer> {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('options must be an object');
  }
  const host = options.host;
  if (
    host === null ||
    typeof host !== 'object' ||
    typeof host.getSession !== 'function'
  ) {
    throw new TypeError('host must be a ReferenceTimelineHost');
  }
  const hostname = options.hostname ?? '127.0.0.1';
  if (typeof hostname !== 'string' || hostname.length === 0) {
    throw new TypeError('hostname must be a non-empty string');
  }
  const port = options.port ?? 0;
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw new TypeError('port must be 0..65535');
  }
  const cookieName = options.cookieName ?? COOKIE_NAME_DEFAULT;
  if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u.test(cookieName)) {
    throw new TypeError('cookieName is invalid');
  }
  const cookieSecure = options.cookieSecure === true;
  const demoLogin = options.demoLogin;
  if (demoLogin !== undefined) {
    if (!isLoopback(hostname)) {
      throw new TypeError('demoLogin is loopback-only');
    }
    if (!Array.isArray(demoLogin.users)) {
      throw new TypeError('demoLogin.users must be an array');
    }
  }
  const logger = options.logger;
  if (logger !== undefined && typeof logger !== 'function') {
    throw new TypeError('logger must be a function');
  }
  const faults: ReferenceHostServerFaults = options.faults ?? {};
  let dropPending = faults.dropResponseAfterCommitOnce === true;

  const configuredOrigins = new Set<string>(
    (options.allowedOrigins ?? []).map((origin) => String(origin)),
  );

  let allowedOrigins = configuredOrigins;
  let baseUrl = '';

  function sessionFor(token: string): SessionLike | null {
    // Do not cache sessions here: host.getSession re-checks expiry and also
    // avoids retaining CSRF tokens past their lifetime.
    return host.getSession(token);
  }

  function authenticate(request: IncomingMessage): SessionLike {
    const token = cookieValue(request.headers.cookie, cookieName);
    if (token === null || token.length === 0) {
      throw new HostError('SESSION_EXPIRED', 'missing session cookie');
    }
    const session = sessionFor(token);
    if (session === null) {
      throw new HostError('SESSION_EXPIRED', 'invalid session cookie');
    }
    return session;
  }

  function requireOrigin(request: IncomingMessage): void {
    const header = request.headers.origin;
    if (typeof header !== 'string' || !allowedOrigins.has(header)) {
      throw new HostError('ACCESS_DENIED', 'origin not allowed');
    }
  }

  function requireCsrf(
    request: IncomingMessage,
    session: SessionLike,
  ): void {
    const header = request.headers['x-timeline-csrf'];
    if (typeof header !== 'string' || !safeEqualString(header, session.csrfToken)) {
      throw new HostError('ACCESS_DENIED', 'csrf token mismatch');
    }
  }

  function sessionCookie(session: SessionLike): string {
    // The cookie value is the opaque token; it is never placed in a response
    // body or log. SameSite=Strict plus the Origin/CSRF check are both applied.
    return `${cookieName}=${encodeURIComponent(session.token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800${
      cookieSecure ? '; Secure' : ''
    }`;
  }

  function findDemoUser(user: string): DemoLoginUser | undefined {
    return demoLogin?.users.find((candidate) => candidate.user === user);
  }

  async function handleDemoLogin(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (demoLogin === undefined) {
      throw new HostError('CONTRACT_INVALID', 'demo login disabled');
    }
    requireOrigin(request);
    const body = readClosedRecord(
      await readJsonBody(request, 8 * 1024),
      'demoLogin',
      ['user', 'password'],
    );
    const user = readText(prop(body, 'user'), 'user', 256);
    const password = readText(prop(body, 'password'), 'password', 1024);
    const candidate = findDemoUser(user);
    const passwordHash = sha256Text(password);
    const expected =
      candidate === undefined
        ? DUMMY_PASSWORD_HASH
        : sha256Text(candidate.password);
    const ok = safeEqualString(passwordHash, expected) && candidate !== undefined;
    if (!ok || candidate === undefined) {
      throw new HostError('SESSION_EXPIRED', 'demo login failed');
    }
    const session = host.createSession({
      viewer: candidate.viewer,
      access: candidate.access,
    });
    response.setHeader('set-cookie', sessionCookie(session));
    sendJson(response, 200, {
      viewer: {
        tenantId: session.tenantId,
        viewerKey: session.viewerKey,
        actor: session.actor,
      },
      csrfToken: session.csrfToken,
    });
  }

  async function handleList(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): Promise<void> {
    const session = authenticate(request);
    assertAllowedQuery(
      url.searchParams,
      new Set([
        'tenantId',
        'subjectType',
        'subjectId',
        'limit',
        'cursor',
        'eventType',
      ]),
    );
    const scope = queryScope(url.searchParams);
    const limitValue = singleParam(url.searchParams, 'limit');
    let limit = 50;
    if (limitValue !== undefined) {
      if (!/^\d+$/u.test(limitValue)) {
        invalid('limit must be an integer');
      }
      limit = Number(limitValue);
    }
    const cursor = singleParam(url.searchParams, 'cursor');
    if (cursor !== undefined && cursor.length === 0) {
      invalid('cursor must not be empty');
    }
    const eventTypes = url.searchParams
      .getAll('eventType')
      .map((value) => readIdentifier(value, 'eventType'));
    const page = host.listPage(session.token, {
      scope,
      ...(eventTypes.length === 0 ? {} : { filter: { eventTypes } }),
      ...(cursor === undefined ? {} : { cursor }),
      limit,
    });
    sendJson(response, 200, page);
  }

  async function handleSubmit(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const session = authenticate(request);
    requireOrigin(request);
    requireCsrf(request, session);
    const contentType = request.headers['content-type'];
    if (
      typeof contentType !== 'string' ||
      !contentType.toLowerCase().startsWith('application/json')
    ) {
      throw new HostError('CONTRACT_INVALID', 'content type must be JSON');
    }
    const body = await readJsonBody(request, REQUEST_BYTES_MAX);
    const record = readClosedRecord(body, 'submitRequest', [
      'scope',
      'submissionId',
      'audience',
      'body',
    ]);
    const result = host.submitComment(session.token, {
      scope: prop(record, 'scope') as never,
      submissionId: prop(record, 'submissionId') as never,
      audience: prop(record, 'audience') as never,
      body: prop(record, 'body') as never,
    });
    if (
      dropPending &&
      result.status === 'committed' &&
      response.destroyed === false
    ) {
      // Simulate a lost response after the DB commit. No second submit and no
      // new submission ID happen here; the client must look up the same ID.
      dropPending = false;
      response.statusCode = 499;
      response.destroy();
      return;
    }
    sendJson(response, 200, result);
  }

  async function handleStatus(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    submissionId: string,
  ): Promise<void> {
    const session = authenticate(request);
    assertAllowedQuery(
      url.searchParams,
      new Set(['tenantId', 'subjectType', 'subjectId']),
    );
    const scope = queryScope(url.searchParams);
    let decoded: string;
    try {
      decoded = decodeURIComponent(submissionId);
    } catch {
      throw new HostError('CONTRACT_INVALID', 'submission id is not valid');
    }
    const identifier = readIdentifier(decoded, 'submissionId');
    const result = host.getSubmissionStatus(session.token, {
      scope,
      submissionId: identifier,
    });
    sendJson(response, 200, result);
  }

  async function route(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): Promise<void> {
    const method = request.method ?? 'GET';
    const path = url.pathname;

    if (path === '/demo/session' && method === 'POST') {
      await handleDemoLogin(request, response);
      return;
    }
    if (path === '/api/timeline' && method === 'GET') {
      await handleList(request, response, url);
      return;
    }
    if (path === '/api/timeline/comments' && method === 'POST') {
      await handleSubmit(request, response);
      return;
    }
    const statusMatch = /^\/api\/timeline\/submissions\/([^/]+)$/u.exec(path);
    if (statusMatch !== null && method === 'GET') {
      await handleStatus(request, response, url, statusMatch[1]!);
      return;
    }
    throw new HostError('CONTRACT_INVALID', 'unknown route');
  }

  const server: Server = createServer((request, response) => {
    const started = Date.now();
    const method = request.method ?? 'GET';
    // The HTTP parser accepts request-targets that WHATWG URL cannot parse
    // (for example an absolute-form with an unterminated IPv6 host). Parsing
    // outside the request try/catch used to throw an uncaught TypeError from
    // the 'request' listener and terminate the host process before any
    // authentication decision. Parse once here, contain the failure, and let
    // the normal error path answer with a fixed 4xx instead.
    let url: URL | null = null;
    let pathname = '<invalid-target>';
    try {
      url = new URL(request.url ?? '/', baseUrl);
      pathname = url.pathname;
    } catch {
      url = null;
    }
    let status = 500;
    let code: string | undefined;
    void (async () => {
      try {
        if (url === null) {
          throw new MalformedRequestError('request target is invalid');
        }
        await route(request, response, url);
        status = response.statusCode;
      } catch (error) {
        if (response.destroyed) {
          status = 499;
          code = error instanceof HostError ? error.code : 'UNAVAILABLE';
        } else {
          status = sendError(response, error);
          code = error instanceof HostError ? error.code : 'UNAVAILABLE';
        }
      } finally {
        try {
          logger?.({
            method,
            path: pathname,
            status,
            durationMs: Date.now() - started,
            ...(code === undefined ? {} : { code }),
          });
        } catch {
          // A logger failure must not affect the request.
        }
      }
    })();
  });

  server.on('clientError', (_error, socket) => {
    if (socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    } else {
      socket.destroy();
    }
  });

  let actualPort = -1;
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('server did not bind to a TCP port'));
        return;
      }
      actualPort = address.port;
      // Publish the origin before resolving so an immediately arriving
      // request can be validated against the final port.
      baseUrl = `http://${formatHost(hostname)}:${actualPort}`;
      const defaults = new Set([
        baseUrl,
        `http://localhost:${actualPort}`,
        `http://127.0.0.1:${actualPort}`,
        `http://[::1]:${actualPort}`,
      ]);
      allowedOrigins = new Set([...defaults, ...configuredOrigins]);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, hostname);
  });

  if (actualPort <= 0) {
    server.close();
    throw new Error('server did not bind to a TCP port');
  }

  let closed = false;

  return {
    url: baseUrl,
    hostname,
    port: actualPort,
    server,
    async close(): Promise<void> {
      if (closed) {
        return;
      }
      closed = true;
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
