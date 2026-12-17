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
import { HostError, TargetUnavailableError, httpStatusFor, messageForCode } from './errors.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import type { DemoLoginUser, ReferenceHostServer, ReferenceHostServerOptions, ReferenceHostServerFaults, } from './types.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { assertJsonValue, invalid, readClosedRecord, prop, readIdentifier, readText, safeEqualString, sha256Text, } from './validation.ts';

const COOKIE_NAME_DEFAULT = 'tk_session';
const REQUEST_BYTES_MAX = 128 * 1024;
let activeUploadBodies = 0;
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

async function readUploadBody(request: IncomingMessage): Promise<Uint8Array> {
  const maxBytes=10*1024*1024;
  const declared=request.headers['content-length'];
  if (declared !== undefined && (typeof declared !== 'string' || !/^\d+$/u.test(declared) || Number(declared)>maxBytes)) throw new HostError('CONTRACT_INVALID');
  const chunks:Buffer[]=[];
  let total=0;
  for await (const chunk of request) {
    const bytes=Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total+=bytes.length;
    if (total>maxBytes) { request.destroy(); throw new HostError('CONTRACT_INVALID'); }
    chunks.push(bytes);
  }
  return new Uint8Array(Buffer.concat(chunks,total));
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
  let streamCount=0;
  const streamsByViewer=new Map<string,number>();
  const conversationStreamsByViewer=new Map<string,number>();
  const conversationStreamsBySession=new Map<string,number>();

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

  function requireSameOriginRead(request: IncomingMessage): void {
    const origin=request.headers.origin;
    if (origin !== undefined && (typeof origin !== 'string' || !allowedOrigins.has(origin))) throw new HostError('ACCESS_DENIED');
    const site=request.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin') throw new HostError('ACCESS_DENIED');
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
        'entryId',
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
    const entryId = singleParam(url.searchParams, 'entryId');
    const input = {
      ...(entryId === undefined ? {} : { entryId }),
      scope,
      ...(eventTypes.length === 0 ? {} : { filter: { eventTypes } }),
      ...(cursor === undefined ? {} : { cursor }),
      limit,
    };
    if (url.pathname.endsWith('/newer')) {
      if (!entryId || cursor !== undefined) invalid('invalid newer boundary');
      sendJson(response, 200, host.listNewer(session.token, { ...input, entryId }));
    } else sendJson(response, 200, host.listPage(session.token, input));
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

    if (path === '/api/timeline/bookmark' || path === '/api/v2/timeline/bookmark') {
      const session = authenticate(request);
      const conversation = path.startsWith('/api/v2/');
      if (method === 'GET') {
        requireSameOriginRead(request);
        assertAllowedQuery(url.searchParams, new Set(['tenantId', 'subjectType', 'subjectId']));
        sendJson(response, 200, host.getBookmark(session.token, queryScope(url.searchParams), conversation));
        return;
      }
      if (method === 'POST') {
        requireOrigin(request);
        requireCsrf(request, session);
        assertAllowedQuery(url.searchParams, new Set());
        if (request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json')
          invalid('expected JSON');
        const change = await readJsonBody(request, 16384);
        sendJson(response, 200, host.updateBookmark(session.token,
          change as Parameters<typeof host.updateBookmark>[1], conversation));
        return;
      }
    }
    if ((path === '/api/timeline/summary' || path === '/api/v2/timeline/summary') && method === 'GET') {
      const session = authenticate(request);
      requireSameOriginRead(request);
      assertAllowedQuery(url.searchParams, new Set(['tenantId', 'subjectType', 'subjectId', 'periodHours']));
      const scope = queryScope(url.searchParams);
      const hours = singleParam(url.searchParams, 'periodHours');
      if (hours !== '24' && hours !== '168') invalid('invalid history period');
      const summarize = path.startsWith('/api/v2/') ? host.conversationSummary : host.getActivitySummary;
      sendJson(response, 200, summarize(session.token, { scope, periodHours: hours === '24' ? 24 : 168 }));
      return;
    }
    if (path === '/api/v2/timeline/search' && method === 'POST') {
      const session=authenticate(request); requireOrigin(request); requireCsrf(request,session);
      const contentType=request.headers['content-type'];
      if (typeof contentType !== 'string' || contentType.split(';',1)[0]?.trim().toLowerCase() !== 'application/json') throw new HostError('CONTRACT_INVALID');
      const input=await readJsonBody(request,REQUEST_BYTES_MAX);
      const controller=new AbortController();
      const disconnected=()=>{if (!response.writableEnded) controller.abort();};
      request.once('aborted',disconnected);
      response.once('close',disconnected);
      if (request.aborted || response.destroyed) controller.abort();
      try {
        await host.search(session.token,input,controller.signal,result=>{
          if (controller.signal.aborted || response.destroyed) return;
          if (result.status === 'timeout') sendJson(response,504,{schemaVersion:2,code:'UNAVAILABLE'});
          else sendJson(response,200,result);
        });
      } finally {request.removeListener('aborted',disconnected); response.removeListener('close',disconnected);}
      return;
    }

    if ((path === '/api/v2/timeline/conversation-newer' || path === '/api/v2/timeline/conversation-snapshot' || path === '/api/v2/timeline/conversation-page') && method === 'GET') {
      const session=authenticate(request);requireSameOriginRead(request);
      const newer=path.endsWith('conversation-newer');
      assertAllowedQuery(url.searchParams,new Set(['tenantId','subjectType','subjectId','limit','surface','rootId','audience','anchorId',...(newer ? ['checkpoint'] : ['cursor','replyId'])]));
      const rawLimit=singleParam(url.searchParams,'limit');
      if(rawLimit!==undefined && !/^\d+$/u.test(rawLimit)) invalid('invalid limit');
      const kind=singleParam(url.searchParams,'surface');
      const surface=kind==='main' ? {kind:'main' as const} : {kind:'thread' as const,rootId:singleParam(url.searchParams,'rootId') ?? '',audience:singleParam(url.searchParams,'audience') as 'participants'|'internal'};
      if((kind!=='main' && kind!=='thread') || (kind==='main' && (url.searchParams.has('rootId') || url.searchParams.has('audience')))) invalid('invalid surface');
      const limit=rawLimit===undefined ? 30 : Number(rawLimit),scope=queryScope(url.searchParams),cursor=singleParam(url.searchParams,'cursor'),anchorId=singleParam(url.searchParams,'anchorId'),replyId=singleParam(url.searchParams,'replyId');
      if (newer) {
        const checkpoint=singleParam(url.searchParams,'checkpoint');
        if (!checkpoint || !anchorId) invalid('invalid newer request');
        sendJson(response,200,host.conversationNewer(session.token,{scope,surface,limit,anchorId,checkpoint}));
      } else if(path.endsWith('conversation-snapshot')) {
        if(cursor!==undefined) invalid('invalid cursor');
        sendJson(response,200,host.conversationSnapshot(session.token,{scope,surface,limit,...(anchorId===undefined ? {} : {anchorId}),...(replyId===undefined ? {} : {replyId})}));
      } else {
        if(!cursor || anchorId!==undefined || replyId!==undefined) throw new HostError('CURSOR_EXPIRED');
        sendJson(response,200,host.conversationPage(session.token,{scope,surface,limit,cursor}));
      }
      return;
    }
    if ((path === '/api/v2/timeline/sync-snapshot' || path === '/api/v2/timeline/sync-page') && method === 'GET') {
      const session=authenticate(request);
      requireSameOriginRead(request);
      assertAllowedQuery(url.searchParams,new Set(['tenantId','subjectType','subjectId','limit','cursor']));
      const rawLimit=singleParam(url.searchParams,'limit');
      if (rawLimit !== undefined && !/^\d+$/u.test(rawLimit)) invalid('invalid limit');
      const cursor=singleParam(url.searchParams,'cursor');
      const input={scope:queryScope(url.searchParams),limit:rawLimit === undefined ? 50 : Number(rawLimit),...(cursor === undefined ? {} : {cursor})};
      sendJson(response,200,path.endsWith('sync-snapshot') ? host.syncSnapshot(session.token,input) : host.syncPage(session.token,input));
      return;
    }
    if ((path === '/api/v2/timeline/sync-stream' || path === '/api/v2/timeline/conversation-stream') && method === 'GET') {
      const session=authenticate(request);
      requireSameOriginRead(request);
      const isConversation=path.endsWith('conversation-stream');
      assertAllowedQuery(url.searchParams,new Set(isConversation ? ['tenantId','subjectType','subjectId','checkpoint','surface','rootId','audience'] : ['tenantId','subjectType','subjectId','checkpoint']));
      const scope=queryScope(url.searchParams);
      const kind=isConversation ? singleParam(url.searchParams,'surface') : undefined;
      if(isConversation && kind!=='main' && kind!=='thread') invalid('invalid surface');
      if(kind==='main' && (url.searchParams.has('rootId') || url.searchParams.has('audience'))) invalid('invalid surface');
      const surface=kind==='thread' ? {kind:'thread' as const,rootId:singleParam(url.searchParams,'rootId') ?? '',audience:singleParam(url.searchParams,'audience') as 'participants'|'internal'} : {kind:'main' as const};
      let checkpoint=singleParam(url.searchParams,'checkpoint');
      if (!checkpoint || Buffer.byteLength(checkpoint,'utf8')>8192) invalid('invalid checkpoint');
      const principal=host.getSession(session.token);
      if (!principal) throw new HostError('SESSION_EXPIRED');
      const viewerKey=`${principal.tenantId}\u001f${principal.viewerKey}`;
      if (streamCount>=100 || (isConversation ? (conversationStreamsByViewer.get(viewerKey) ?? 0)>=8 || (conversationStreamsBySession.get(session.token) ?? 0)>=4 : (streamsByViewer.get(viewerKey) ?? 0)>=2)) throw new HostError('RATE_LIMITED');
      streamCount+=1;
      const ownerStreams=isConversation ? conversationStreamsByViewer : streamsByViewer;
      ownerStreams.set(viewerKey,(ownerStreams.get(viewerKey) ?? 0)+1);
      if(isConversation) conversationStreamsBySession.set(session.token,(conversationStreamsBySession.get(session.token) ?? 0)+1);
      let done=false;
      let pollTimer:ReturnType<typeof setInterval>|undefined;
      let heartbeatTimer:ReturnType<typeof setInterval>|undefined;
      let drainTimer:ReturnType<typeof setTimeout>|undefined;
      let waitingDrain=false;
      const cleanup=()=>{
        if (done) return;
        done=true;
        if (pollTimer) clearInterval(pollTimer);
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (drainTimer) clearTimeout(drainTimer);
        streamCount-=1;
        const remaining=(ownerStreams.get(viewerKey) ?? 1)-1;
        if (remaining>0) ownerStreams.set(viewerKey,remaining); else ownerStreams.delete(viewerKey);
        if(isConversation) {
          const sessionRemaining=(conversationStreamsBySession.get(session.token) ?? 1)-1;
          if(sessionRemaining>0) conversationStreamsBySession.set(session.token,sessionRemaining); else conversationStreamsBySession.delete(session.token);
        }
      };
      response.once('close',cleanup);
      response.statusCode=200;
      response.setHeader('content-type','text/event-stream; charset=utf-8');
      response.setHeader('cache-control','no-store, no-transform');
      response.setHeader('x-accel-buffering','no');
      response.setHeader('x-content-type-options','nosniff');
      const pump=()=>{
        if (done || response.destroyed) { cleanup(); return; }
        if (waitingDrain) return;
        let closeAfter=false;
        let backpressured=false;
        try {
          const emit=(frame: import('../../../packages/core/src/v2/sync/index.js').SyncFrame | import('../../../packages/core/src/v2/conversation/index.js').ConversationFrame)=>{
            const data=JSON.stringify(frame);
            const isDelta=frame.kind === 'delta' || frame.kind === 'conversation_delta';
            const prefix=isDelta ? `event: delta\nid: ${frame.next}\n` : 'event: reset\n';
            if (response.writableLength>1024*1024) { closeAfter=true; return; }
            if (!response.write(`${prefix}data: ${data}\n\n`)) backpressured=true;
            if (isDelta) checkpoint=frame.next; else closeAfter=true;
          };
          if(isConversation) host.publishConversation(session.token,scope,surface,checkpoint!,emit);
          else host.publishSync(session.token,scope,checkpoint!,emit);
        } catch (error) {
          if (!response.headersSent) { cleanup(); throw error; }
          const reason=error instanceof HostError && (error.code === 'ACCESS_DENIED' || error.code === 'SESSION_EXPIRED') ? 'access_changed' : 'gap';
          response.write(`event: reset\ndata: ${JSON.stringify({schemaVersion:2,kind:isConversation ? 'conversation_reset' : 'reset',reason})}\n\n`);
          closeAfter=true;
        }
        if (backpressured && !closeAfter) {
          waitingDrain=true;
          response.once('drain',()=>{ waitingDrain=false; if (drainTimer) clearTimeout(drainTimer); drainTimer=undefined; });
          drainTimer=setTimeout(()=>{ cleanup(); response.destroy(); },10_000);
          drainTimer.unref();
        }
        if (closeAfter) { cleanup(); response.end(); }
      };
      pump();
      if (!done) {
        response.flushHeaders();
        pollTimer=setInterval(()=>{ try { pump(); } catch { cleanup(); response.destroy(); } },250);
        heartbeatTimer=setInterval(()=>{ if (!done && !waitingDrain && !response.write(': heartbeat\n\n')) { waitingDrain=true; response.once('drain',()=>{ waitingDrain=false; if (drainTimer) clearTimeout(drainTimer); drainTimer=undefined; }); drainTimer=setTimeout(()=>{ cleanup(); response.destroy(); },10_000); drainTimer.unref(); } },15_000);
        pollTimer.unref(); heartbeatTimer.unref();
      }
      return;
    }

    const editProjection=/^\/api\/v2\/timeline\/edit-projections\/([^/]+)$/u.exec(path);
    if (editProjection && method === 'GET') {
      const session=authenticate(request);
      assertAllowedQuery(url.searchParams,new Set(['tenantId','subjectType','subjectId']));
      let entryId:string;
      try { entryId=decodeURIComponent(editProjection[1]!); } catch { invalid('invalid entry id'); }
      sendJson(response,200,host.editProjection(session.token,queryScope(url.searchParams),entryId));
      return;
    }
    if ((path === '/api/v2/timeline/edit-reservations' || path === '/api/v2/timeline/edit-commands') && method === 'POST') {
      const session=authenticate(request); requireOrigin(request); requireCsrf(request,session);
      const contentType=request.headers['content-type'];
      if (typeof contentType !== 'string' || contentType.split(';',1)[0]?.trim().toLowerCase() !== 'application/json') throw new HostError('CONTRACT_INVALID');
      const input=await readJsonBody(request,REQUEST_BYTES_MAX);
      const result=path.endsWith('edit-reservations') ? host.reserveEdit(session.token,input) : host.commitEdit(session.token,input);
      if (dropPending && result.status === 'committed' && !response.destroyed) { dropPending=false; response.statusCode=499; response.destroy(); return; }
      sendJson(response,200,result);
      return;
    }

    if (path === '/api/v2/timeline/attachment-capabilities' && method === 'GET') {
      const session=authenticate(request);
      assertAllowedQuery(url.searchParams,new Set(['tenantId','subjectType','subjectId']));
      sendJson(response,200,host.attachmentCapabilities(session.token,queryScope(url.searchParams)));
      return;
    }
    if (path === '/api/v2/timeline/mention-candidates' && method === 'GET') {
      const session=authenticate(request);
      assertAllowedQuery(url.searchParams,new Set(['tenantId','subjectType','subjectId','audience','query']));
      sendJson(response,200,host.mentionCandidates(session.token,{schemaVersion:2,scope:queryScope(url.searchParams),audience:singleParam(url.searchParams,'audience'),query:singleParam(url.searchParams,'query')}));
      return;
    }
    if ((path === '/api/v2/timeline/read-markers' || path === '/api/v2/timeline/read-commands') && method === 'POST') {
      const session=authenticate(request); requireOrigin(request); requireCsrf(request,session);
      const contentType=request.headers['content-type'];
      if (typeof contentType !== 'string' || contentType.split(';',1)[0]?.trim().toLowerCase() !== 'application/json') throw new HostError('CONTRACT_INVALID');
      const input=await readJsonBody(request,REQUEST_BYTES_MAX);
      const result=path.endsWith('read-markers') ? host.issueReadMarker(session.token,input) : host.markRead(session.token,input);
      if ('status' in result && dropPending && result.status==='committed' && !response.destroyed) {dropPending=false;response.statusCode=499;response.destroy();return;}
      sendJson(response,200,result); return;
    }
    const readStatus=/^\/api\/v2\/timeline\/read-operations\/([^/]+)$/u.exec(path);
    if (readStatus && method === 'GET') {
      requireSameOriginRead(request);
      const session=authenticate(request);
      assertAllowedQuery(url.searchParams,new Set(['tenantId','subjectType','subjectId','surface','rootId','audience']));
      let operationId:string;
      try {operationId=decodeURIComponent(readStatus[1]!);} catch {invalid('invalid operation id');}
      const kind=singleParam(url.searchParams,'surface');
      const surface=kind==='main' ? {kind:'main'} : {kind,rootId:singleParam(url.searchParams,'rootId'),audience:singleParam(url.searchParams,'audience')};
      if (kind==='main' && (url.searchParams.has('rootId') || url.searchParams.has('audience'))) invalid('invalid surface');
      sendJson(response,200,host.lookupRead(session.token,{schemaVersion:2,scope:queryScope(url.searchParams),surface,operationId})); return;
    }
    if (path === '/api/v2/timeline/reaction-commands' && method === 'POST') {
      const session=authenticate(request); requireOrigin(request); requireCsrf(request,session);
      const contentType=request.headers['content-type'];
      if (typeof contentType !== 'string' || contentType.split(';',1)[0]?.trim().toLowerCase() !== 'application/json') throw new HostError('CONTRACT_INVALID');
      const result=host.setReaction(session.token,await readJsonBody(request,REQUEST_BYTES_MAX));
      if (dropPending && result.status === 'committed' && !response.destroyed) {dropPending=false;response.statusCode=499;response.destroy();return;}
      sendJson(response,200,result); return;
    }
    const reactionStatus=/^\/api\/v2\/timeline\/reaction-operations\/([^/]+)$/u.exec(path);
    if (reactionStatus && method === 'GET') {
      requireSameOriginRead(request);
      const session=authenticate(request);
      assertAllowedQuery(url.searchParams,new Set(['tenantId','subjectType','subjectId','surface','rootId','audience','targetId']));
      let operationId:string;
      try {operationId=decodeURIComponent(reactionStatus[1]!);} catch {invalid('invalid operation id');}
      const kind=singleParam(url.searchParams,'surface');
      const surface=kind==='main' ? {kind:'main'} : {kind,rootId:singleParam(url.searchParams,'rootId'),audience:singleParam(url.searchParams,'audience')};
      if (kind==='main' && (url.searchParams.has('rootId') || url.searchParams.has('audience'))) invalid('invalid surface');
      sendJson(response,200,host.lookupReaction(session.token,{schemaVersion:2,scope:queryScope(url.searchParams),surface,operationId,targetId:singleParam(url.searchParams,'targetId')})); return;
    }
    if ((path === '/api/v2/timeline/reply-reservations' || path === '/api/v2/timeline/replies') && method === 'POST') {
      const session=authenticate(request); requireOrigin(request); requireCsrf(request,session);
      const contentType=request.headers['content-type'];
      if (typeof contentType !== 'string' || contentType.split(';',1)[0]?.trim().toLowerCase() !== 'application/json') throw new HostError('CONTRACT_INVALID');
      const input=await readJsonBody(request,REQUEST_BYTES_MAX);
      const result=path.endsWith('reply-reservations') ? host.reserveReply(session.token,input) : host.commitReply(session.token,input);
      if (dropPending && result.status.status === 'committed' && !response.destroyed) { dropPending=false; response.statusCode=499; response.destroy(); return; }
      sendJson(response,200,result);
      return;
    }
    const replyStatus=/^\/api\/v2\/timeline\/reply-submissions\/([^/]+)$/u.exec(path);
    if (replyStatus && method === 'GET') {
      requireSameOriginRead(request);
      const session=authenticate(request);
      assertAllowedQuery(url.searchParams,new Set(['tenantId','subjectType','subjectId','rootId','audience']));
      let submissionId:string;
      try {submissionId=decodeURIComponent(replyStatus[1]!);} catch {invalid('invalid submission id');}
      sendJson(response,200,host.lookupReply(session.token,{schemaVersion:2,scope:queryScope(url.searchParams),rootId:singleParam(url.searchParams,'rootId'),audience:singleParam(url.searchParams,'audience'),submissionId}));
      return;
    }
    if ((path === '/api/v2/timeline/attachment-reservations' || path === '/api/v2/timeline/attachment-comments') && method === 'POST') {
      const session=authenticate(request); requireOrigin(request); requireCsrf(request,session);
      const contentType=request.headers['content-type'];
      if (typeof contentType !== 'string' || contentType.split(';',1)[0]?.trim().toLowerCase() !== 'application/json') throw new HostError('CONTRACT_INVALID');
      const input=await readJsonBody(request,REQUEST_BYTES_MAX);
      const result=path.endsWith('attachment-reservations') ? host.reserveAttachments(session.token,input) : host.commitAttachments(session.token,input);
      if (dropPending && result.status.status === 'committed' && !response.destroyed) { dropPending=false; response.statusCode=499; response.destroy(); return; }
      sendJson(response,200,result);
      return;
    }
    const attachmentStatus=/^\/api\/v2\/timeline\/attachment-submissions\/([^/]+)$/u.exec(path);
    if (attachmentStatus && method === 'GET') {
      const session=authenticate(request);
      assertAllowedQuery(url.searchParams,new Set(['tenantId','subjectType','subjectId']));
      let submissionId:string;
      try { submissionId=decodeURIComponent(attachmentStatus[1]!); } catch { invalid('invalid submission id'); }
      sendJson(response,200,host.richSubmissionStatus(session.token,{scope:queryScope(url.searchParams),submissionId}));
      return;
    }
    const projection=/^\/api\/v2\/timeline\/attachment-projections\/([^/]+)$/u.exec(path);
    if (projection && method === 'GET') {
      const session=authenticate(request);
      assertAllowedQuery(url.searchParams,new Set(['tenantId','subjectType','subjectId']));
      let entryId:string;
      try { entryId=decodeURIComponent(projection[1]!); } catch { invalid('invalid entry id'); }
      sendJson(response,200,host.attachmentProjection(session.token,queryScope(url.searchParams),entryId));
      return;
    }

    const downloadMatch=/^\/api\/v2\/timeline\/attachments\/([^/]+)$/u.exec(path);
    if (downloadMatch && method === 'GET') {
      const session=authenticate(request);
      assertAllowedQuery(url.searchParams,new Set(['tenantId','subjectType','subjectId','entryId']));
      let attachmentId:string;
      try { attachmentId=decodeURIComponent(downloadMatch[1]!); } catch { invalid('invalid attachment id'); }
      const bytes=await host.downloadAttachment(session.token,{schemaVersion:2,scope:queryScope(url.searchParams),entryId:singleParam(url.searchParams,'entryId'),attachmentId});
      response.statusCode=200;
      response.setHeader('content-type','application/octet-stream');
      response.setHeader('content-disposition','attachment');
      response.setHeader('x-content-type-options','nosniff');
      response.setHeader('cache-control','no-store');
      response.setHeader('content-length',String(bytes.byteLength));
      response.end(bytes);
      return;
    }

    if (path === '/api/v2/timeline/uploads' && method === 'POST') {
      const session=authenticate(request); requireOrigin(request); requireCsrf(request,session);
      const contentType=request.headers['content-type'];
      if (typeof contentType !== 'string' || contentType.split(';',1)[0]?.trim().toLowerCase() !== 'application/json') throw new HostError('CONTRACT_INVALID');
      sendJson(response,200,host.createUpload(session.token,await readJsonBody(request,REQUEST_BYTES_MAX)));
      return;
    }
    const uploadMatch=/^\/api\/v2\/timeline\/uploads\/([^/]+)$/u.exec(path);
    if (uploadMatch && ['GET','PUT','DELETE'].includes(method)) {
      const session=authenticate(request);
      assertAllowedQuery(url.searchParams,new Set(['tenantId','subjectType','subjectId','audience']));
      let uploadId:string;
      try { uploadId=decodeURIComponent(uploadMatch[1]!); } catch { invalid('invalid upload id'); }
      const audience=singleParam(url.searchParams,'audience');
      const input={schemaVersion:2,scope:queryScope(url.searchParams),audience,uploadId};
      if (method === 'GET') sendJson(response,200,host.uploadState(session.token,input));
      else {
        requireOrigin(request); requireCsrf(request,session);
        if (method === 'DELETE') sendJson(response,200,host.cancelUpload(session.token,input));
        else {
          if (host.uploadState(session.token,input).status !== 'awaiting_upload') throw new HostError('CONTRACT_INVALID');
          if (activeUploadBodies >= 8) throw new HostError('RATE_LIMITED');
          activeUploadBodies += 1;
          try { sendJson(response,200,await host.uploadBytes(session.token,input,await readUploadBody(request))); }
          finally { activeUploadBodies -= 1; }
        }
      }
      return;
    }

    if (path === '/api/v2/timeline/rich-capabilities' && method === 'GET') {
      const session = authenticate(request);
      assertAllowedQuery(url.searchParams, new Set(['tenantId','subjectType','subjectId']));
      sendJson(response, 200, host.richCapabilities(session.token, queryScope(url.searchParams)));
      return;
    }
    if (path === '/api/v2/timeline/rich-comments' && method === 'POST') {
      const session = authenticate(request);
      requireOrigin(request);
      requireCsrf(request, session);
      const contentType = request.headers['content-type'];
      if (typeof contentType !== 'string' || contentType.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') throw new HostError('CONTRACT_INVALID');
      const result = host.submitRich(session.token, await readJsonBody(request, REQUEST_BYTES_MAX));
      if (dropPending && result.status.status === 'committed' && !response.destroyed) {
        dropPending = false;
        response.statusCode = 499;
        response.destroy();
        return;
      }
      sendJson(response, 200, result);
      return;
    }
    const richStatus = /^\/api\/v2\/timeline\/rich-submissions\/([^/]+)$/u.exec(path);
    if (richStatus && method === 'GET') {
      const session = authenticate(request);
      assertAllowedQuery(url.searchParams, new Set(['tenantId','subjectType','subjectId']));
      let submissionId: string;
      try { submissionId = decodeURIComponent(richStatus[1]!); } catch { invalid('invalid submission id'); }
      sendJson(response, 200, host.richSubmissionStatus(session.token, {scope:queryScope(url.searchParams), submissionId}));
      return;
    }

    if (path === '/api/v2/timeline' && method === 'GET') {
      const session = authenticate(request);
      assertAllowedQuery(url.searchParams, new Set(['tenantId','subjectType','subjectId','limit','cursor']));
      const rawLimit = singleParam(url.searchParams, 'limit');
      if (rawLimit !== undefined && !/^\d+$/u.test(rawLimit)) invalid('limit must be an integer');
      const cursor = singleParam(url.searchParams, 'cursor');
      sendJson(response, 200, host.listV2(session.token, {scope:queryScope(url.searchParams), limit:rawLimit === undefined ? 50 : Number(rawLimit), ...(cursor === undefined ? {} : {cursor})}));
      return;
    }
    if (path === '/api/v2/timeline/operations' && method === 'POST') {
      const session = authenticate(request); requireOrigin(request); requireCsrf(request, session);
      const contentType = request.headers['content-type'];
      if (typeof contentType !== 'string' || contentType.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') throw new HostError('CONTRACT_INVALID');
      const result = host.commandV2(session.token, await readJsonBody(request, REQUEST_BYTES_MAX));
      if (dropPending && result.status === 'committed' && !response.destroyed) {
        dropPending = false;
        response.statusCode = 499;
        response.destroy();
        return;
      }
      sendJson(response, 200, result);
      return;
    }
    const v2Status = /^\/api\/v2\/timeline\/operations\/([^/]+)$/u.exec(path);
    if (v2Status && method === 'GET') {
      const session = authenticate(request);
      assertAllowedQuery(url.searchParams, new Set(['tenantId','subjectType','subjectId']));
      let operationId: string;
      try { operationId = decodeURIComponent(v2Status[1]!); } catch { invalid('invalid operation id'); }
      sendJson(response, 200, host.lookupV2(session.token, {schemaVersion:2, scope:queryScope(url.searchParams), operationId}));
      return;
    }

    if (path === '/demo/session' && method === 'POST') {
      await handleDemoLogin(request, response);
      return;
    }
    if ((path === '/api/timeline' || path === '/api/timeline/newer') && method === 'GET') {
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
          if (pathname.startsWith('/api/v2/')) {
            const hostCode = error instanceof HostError ? error.code : 'UNAVAILABLE';
            const mapped = hostCode === 'SESSION_EXPIRED' ? 'UNAUTHENTICATED'
              : hostCode === 'ACCESS_DENIED' ? 'FORBIDDEN'
              : hostCode === 'CURSOR_EXPIRED' || hostCode === 'VIEW_CHANGED' ? 'CURSOR_EXPIRED'
              : hostCode === 'IDEMPOTENCY_CONFLICT' ? 'IDEMPOTENCY_CONFLICT'
              : hostCode === 'CONTRACT_INVALID' ? 'INVALID_REQUEST' : 'UNAVAILABLE';
            status = error instanceof TargetUnavailableError ? 404 :
              error instanceof HostError ? httpStatusFor(hostCode) : 503;
            sendJson(response, status, {schemaVersion:2, code:mapped});
          } else {
            status = sendError(response, error);
          }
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
