/**
 * Same-origin bridge between the Vite page (127.0.0.1:4183) and the per-env
 * reference host servers (127.0.0.1, ephemeral ports).
 *
 * Browser requests go to `/env/<id>/...`; the bridge strips the prefix and
 * forwards the request without rewriting Cookie, Origin, or CSRF headers. This
 * keeps the integration example on one origin, exactly like a host embedding
 * the component, while each test owns an isolated database.
 *
 * Test-only fault routing:
 * - an armed submission goes to the reference host's drop-response server;
 * - an armed list response is buffered and delivered late.
 * Both are local choices made here, never routes on the normal host API.
 */

import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';

// @ts-ignore Allow explicit .ts specifiers for Node type stripping.
import type { IntegrationEnvironment } from './env.ts';

const UPSTREAM_BYTES_MAX = 2 * 1024 * 1024;

type Next = (error?: unknown) => void;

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
  response.setHeader('content-length', String(Buffer.byteLength(body, 'utf8')));
  response.end(body);
}

function forwardedHeaders(
  request: IncomingMessage,
  upstreamHost: string,
): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) {
      continue;
    }
    if (
      key === 'connection' ||
      key === 'proxy-connection' ||
      key === 'keep-alive' ||
      key === 'transfer-encoding' ||
      key === 'upgrade'
    ) {
      continue;
    }
    headers[key] = value;
  }
  headers.host = upstreamHost;
  return headers;
}

function proxyRequest(
  environment: IntegrationEnvironment,
  request: IncomingMessage,
  response: ServerResponse,
  upstreamPath: string,
  matchPath: string,
): void {
  const method = request.method ?? 'GET';
  const kind = environment.targetFor(method, matchPath);
  const delayMs = environment.takeResponseDelay(method, matchPath);
  environment.noteRequest(method, matchPath);

  // The reference host commits the submission, then this bridge truncates the
  // response body after the status line to model a lost HTTP response. A raw
  // pre-header socket reset is retried by Chromium's network stack for a
  // replayable POST, which would produce a second request and a false success.
  const truncateResponse = kind === 'drop';
  const target = new URL(environment.serverUrl());
  const upstream = httpRequest(
    {
      hostname: target.hostname,
      port: target.port,
      method,
      path: upstreamPath,
      headers: forwardedHeaders(request, target.host),
    },
    (upstreamResponse) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let overLimit = false;

      upstreamResponse.on('data', (chunk: Buffer) => {
        if (overLimit) {
          return;
        }
        total += chunk.length;
        if (total > UPSTREAM_BYTES_MAX) {
          overLimit = true;
          upstreamResponse.destroy();
          sendJson(response, 502, {
            error: {
              code: 'UNAVAILABLE',
              message: 'upstream response is too large',
            },
          });
          return;
        }
        chunks.push(chunk);
      });

      upstreamResponse.on('end', () => {
        if (overLimit || response.destroyed || response.writableEnded) {
          return;
        }
        const headers: Record<string, string | string[]> = {};
        for (const [key, value] of Object.entries(upstreamResponse.headers)) {
          if (value === undefined) {
            continue;
          }
          if (
            key === 'connection' ||
            key === 'keep-alive' ||
            key === 'transfer-encoding'
          ) {
            continue;
          }
          headers[key] = value;
        }
        const body = Buffer.concat(chunks);
        headers['content-length'] = String(body.length);
        const status = upstreamResponse.statusCode ?? 502;
        if (truncateResponse) {
          response.writeHead(status, headers);
          const partial = Math.max(1, Math.min(16, body.length - 1));
          response.write(body.subarray(0, partial));
          const timer = setTimeout(() => {
            if (!response.destroyed) {
              response.destroy();
            }
          }, 30);
          environment.trackTimer(timer);
          return;
        }
        const deliver = (): void => {
          if (response.destroyed || response.writableEnded) {
            return;
          }
          response.writeHead(status, headers);
          response.end(body);
        };
        if (delayMs > 0) {
          const timer = setTimeout(deliver, delayMs);
          environment.trackTimer(timer);
        } else {
          deliver();
        }
      });

      upstreamResponse.on('error', () => {
        if (!response.destroyed) {
          response.destroy();
        }
      });
    },
  );

  upstream.on('error', (error: NodeJS.ErrnoException) => {
    if (response.destroyed || response.writableEnded) {
      return;
    }
    if (kind === 'drop' || error.code === 'ECONNRESET') {
      // Simulate a lost response at the client socket. No status line, no body.
      response.destroy();
      return;
    }
    sendJson(response, 502, {
      error: { code: 'UNAVAILABLE', message: 'upstream unavailable' },
    });
  });

  response.on('close', () => {
    if (!response.writableEnded) {
      upstream.destroy();
    }
  });
  request.on('error', () => {
    upstream.destroy();
  });
  request.pipe(upstream);
}

export function createBridgeMiddleware(
  lookup: (environmentId: string) => IntegrationEnvironment | undefined,
): (request: IncomingMessage, response: ServerResponse, next: Next) => void {
  return (request, response, next) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const match = /^\/env\/([^/]+)(\/.*)?$/u.exec(url.pathname);
    if (match === null) {
      next();
      return;
    }
    let environmentId: string;
    try {
      environmentId = decodeURIComponent(match[1]!);
    } catch {
      sendJson(response, 400, {
        error: { code: 'CONTRACT_INVALID', message: 'invalid environment id' },
      });
      return;
    }
    const environment = lookup(environmentId);
    if (environment === undefined) {
      sendJson(response, 404, {
        error: {
          code: 'CONTRACT_INVALID',
          message: 'unknown integration environment',
        },
      });
      return;
    }
    const suffix = match[2] ?? '/';

    if (suffix === '/events' && (request.method ?? 'GET') === 'GET') {
      environment.handleSse(request, response);
      return;
    }

    if (suffix === '/' || suffix === '') {
      sendJson(response, 404, {
        error: { code: 'CONTRACT_INVALID', message: 'unknown environment route' },
      });
      return;
    }

    const upstreamPath = `${suffix}${url.search}`;
    try {
      proxyRequest(environment, request, response, upstreamPath, suffix);
    } catch {
      sendJson(response, 502, {
        error: { code: 'UNAVAILABLE', message: 'upstream unavailable' },
      });
    }
  };
}
