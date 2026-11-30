/**
 * Trusted integration control server.
 *
 * Loopback-only, separate port, bearer token required. It is deliberately not
 * proxied through the browser origin and is not part of the reference host's
 * HTTP surface. Only test/dev server code talks to it; the browser page never
 * receives the control token.
 *
 * Actions are fault injection, ACL changes, trusted source-event ingestion,
 * redaction, and environment lifecycle. None of them add an unsafe route to the
 * normal host API.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';

// @ts-ignore Allow explicit .ts specifiers for Node type stripping.
import {
  createEnvironmentId,
  createIntegrationEnvironment,
  type IntegrationEnvironment,
} from './env.ts';

const BODY_BYTES_MAX = 32 * 1024;

export type IntegrationControlServer = {
  readonly url: string;
  readonly token: string;
  readonly close: () => Promise<void>;
  readonly environments: Map<string, IntegrationEnvironment>;
};

type ControlOptions = {
  root: string;
  appUrlBase?: string;
  origin?: string;
};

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

function sendError(
  response: ServerResponse,
  status: number,
  code: string,
  message: string,
): void {
  sendJson(response, status, { error: { code, message } });
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > BODY_BYTES_MAX) {
      request.destroy();
      throw new TypeError('request body is too large');
    }
    chunks.push(buffer);
  }
  if (total === 0) {
    return {};
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new TypeError('request body is not JSON');
  }
}

function safeEqual(actual: string, expected: string): boolean {
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

export async function createIntegrationControlServer(
  options: ControlOptions,
): Promise<IntegrationControlServer> {
  const token = randomBytes(32).toString('base64url');
  const environments = new Map<string, IntegrationEnvironment>();
  let counter = 0;

  function authorize(request: IncomingMessage): boolean {
    const header = request.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      return false;
    }
    return safeEqual(header.slice('Bearer '.length), token);
  }

  async function createEnvironment(): Promise<IntegrationEnvironment> {
    counter += 1;
    const id = `${createEnvironmentId()}-${counter}`;
    const environment = await createIntegrationEnvironment({
      id,
      root: options.root,
      ...(options.appUrlBase === undefined
        ? {}
        : { appUrlBase: options.appUrlBase }),
      ...(options.origin === undefined ? {} : { origin: options.origin }),
    });
    environments.set(id, environment);
    return environment;
  }

  async function route(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): Promise<void> {
    if (!authorize(request)) {
      sendError(response, 401, 'ACCESS_DENIED', 'control token required');
      return;
    }
    const method = request.method ?? 'GET';
    const path = url.pathname;

    if (method === 'GET' && path === '/health') {
      sendJson(response, 200, {
        ok: true,
        environments: [...environments.keys()],
      });
      return;
    }

    if (method === 'POST' && path === '/environments') {
      const environment = await createEnvironment();
      sendJson(response, 201, environment.info());
      return;
    }

    if (method === 'GET' && path === '/environments') {
      sendJson(response, 200, {
        environments: [...environments.values()].map((environment) =>
          environment.info(),
        ),
      });
      return;
    }

    const match = /^\/environments\/([^/]+)(?:\/(actions|info))?$/u.exec(path);
    if (match === null) {
      sendError(response, 404, 'CONTRACT_INVALID', 'unknown control route');
      return;
    }
    const environmentId = decodeURIComponent(match[1]!);
    const environment = environments.get(environmentId);
    if (environment === undefined) {
      sendError(response, 404, 'CONTRACT_INVALID', 'unknown environment');
      return;
    }
    const suffix = match[2];

    if (method === 'DELETE' && suffix === undefined) {
      const result = await environment.dispose();
      environments.delete(environmentId);
      sendJson(response, 200, {
        removed: result.removed,
        directoryExists: result.directoryExists,
      });
      return;
    }

    if (method === 'GET' && (suffix === undefined || suffix === 'info')) {
      sendJson(response, 200, environment.info());
      return;
    }

    if (method === 'POST' && suffix === 'actions') {
      const body = await readJsonBody(request);
      const result = await environment.action(body);
      sendJson(response, 200, result);
      return;
    }

    sendError(response, 405, 'CONTRACT_INVALID', 'method not allowed');
  }

  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    void (async () => {
      try {
        await route(request, response, url);
      } catch (error) {
        const message =
          error instanceof TypeError
            ? error.message
            : 'control action failed';
        if (!response.destroyed) {
          sendError(response, 400, 'CONTRACT_INVALID', message);
        }
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new Error('control server did not bind to a TCP port');
  }
  const url = `http://127.0.0.1:${address.port}`;

  let closed = false;
  return {
    url,
    token,
    environments,
    async close(): Promise<void> {
      if (closed) {
        return;
      }
      closed = true;
      // Always close the control listener, even if one environment disposal
      // raced the signal-time file cleanup. A rejected dispose must not leave a
      // listening handle that keeps the process alive.
      await Promise.allSettled(
        [...environments.values()].map((environment) => environment.dispose()),
      );
      environments.clear();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
