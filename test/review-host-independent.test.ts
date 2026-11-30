/**
 * Independent regression tests for the external-review P1 findings H1 and H2.
 *
 * This file is owned by the independent verifier. It deliberately imports only
 * the public reference-host entry point and the public SDK controller; it does
 * not use the host owner's private test helpers, and it never edits or weakens
 * the existing suites.
 *
 * H1: revoking every grant (`scopes: []`) and then re-granting a *reduced*
 * audience must not resurrect the pre-revocation `accessVersion`, must not
 * accept the pre-revocation cursor, and must not leave already-fetched
 * `internal` entries in the Controller's public state when no client request is
 * made during the ACL switch.
 *
 * H2: one unauthenticated, malformed request-target must not terminate the
 * reference HTTP server process. A safe 4xx response, the same live process,
 * and a subsequent normal request are required.
 *
 * Constraints honoured here: only this file is added; real SQLite files and the
 * H2 child fixture live in fresh OS temp directories; every removal re-checks
 * the resolved absolute path; the H2 server always binds port 0 in a child
 * process with a hard timeout and a finalizer so the Vitest worker cannot be
 * taken down by the target process.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import {
  lstatSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { createTimelineController } from '@timelinekit/core/controller';
import type { TimelineController } from '@timelinekit/core/controller';
import type { Audience, Scope } from '../packages/core/src/index.js';
import {
  createReferenceHostServer,
  createReferenceTimelineHost,
} from '../examples/host/src/index.js';
import type {
  HostAccess,
  HostSession,
  HostSourceEventInput,
  HostViewer,
  ReferenceHostServer,
  ReferenceTimelineHost,
} from '../examples/host/src/index.js';

// ---------------------------------------------------------------------------
// Isolated temp-directory and resource lifecycle
// ---------------------------------------------------------------------------

const TEMP_PREFIX = 'timelinekit-review-host-independent-';
const HOST_MODULE_PATH = fileURLToPath(
  new URL('../examples/host/src/index.ts', import.meta.url),
);

const directories: string[] = [];
const hosts: ReferenceTimelineHost[] = [];
const servers: ReferenceHostServer[] = [];
const controllers: TimelineController[] = [];
const childServers: ChildServerHandle[] = [];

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
  // Re-check the resolved absolute path before every removal: the captured
  // canonical path must not have become a symlink, must still resolve to
  // itself, must be a real directory under the OS temp root, and must carry
  // this suite's prefix. Prefix matching alone is not enough: a swapped
  // symlink could otherwise redirect removal to another owned path.
  if (lstatSync(path).isSymbolicLink()) {
    throw new Error('refusing to remove a path that is a symlink');
  }
  const real = realpathSync(path);
  if (real !== path) {
    throw new Error('refusing to remove a path whose realpath changed');
  }
  const root = realpathSync(tmpdir());
  const base = real.slice(real.lastIndexOf(sep) + 1);
  if (!real.startsWith(`${root}${sep}`)) {
    throw new Error('refusing to remove a directory outside the OS temp root');
  }
  if (!base.startsWith(TEMP_PREFIX)) {
    throw new Error('refusing to remove a directory without the suite prefix');
  }
  if (!statSync(real).isDirectory()) {
    throw new Error('refusing to remove a non-directory');
  }
  rmSync(real, { recursive: true, force: true });
}

afterEach(async () => {
  for (const handle of childServers.splice(0).reverse()) {
    await handle.close();
  }
  for (const controller of controllers.splice(0).reverse()) {
    controller.destroy();
  }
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
// H1 fixtures
// ---------------------------------------------------------------------------

const scopeH1: Scope = {
  tenantId: 'tenant_review_h1',
  subject: { type: 'incident', id: 'INC-REVIEW-H1' },
};

const viewerH1: HostViewer = {
  tenantId: scopeH1.tenantId,
  viewerKey: 'viewer_review_h1',
  actor: { kind: 'user', id: 'user_review_h1', label: 'H1 Reviewer' },
};

function accessFor(
  read: readonly Audience[],
  comment: readonly Audience[] = read,
): HostAccess {
  return {
    scopes: [
      {
        subject: scopeH1.subject,
        read: [...read],
        comment: [...comment],
        viewResults: true,
      },
    ],
  };
}

function activity(
  sourceEventId: string,
  audience: Audience,
): HostSourceEventInput {
  return {
    scope: scopeH1,
    sourceName: 'review-host-independent',
    sourceEventId,
    family: 'activity',
    eventType: 'record.created',
    audience,
    actor: { kind: 'service', label: 'Review Service' },
    summary: sourceEventId,
    content: { kind: 'activity' },
  };
}

function openH1Host(): {
  directory: string;
  host: ReferenceTimelineHost;
  session: HostSession;
} {
  const directory = makeTempDir();
  const host = createReferenceTimelineHost({
    databasePath: join(directory, 'timeline.db'),
  });
  hosts.push(host);
  const session = host.createSession({
    viewer: viewerH1,
    access: accessFor(['participants', 'internal']),
  });
  return { directory, host, session };
}

type HostErrorLike = { code?: unknown };

function codeOf(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object') {
    const code = (error as HostErrorLike).code;
    if (typeof code === 'string') {
      return code;
    }
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// H1: host-level ACL reset must not resurrect accessVersion/cursors
// ---------------------------------------------------------------------------

describe('H1 host: revoke-all then reduced re-grant invalidates access context', () => {
  it('changes accessVersion/capabilities and rejects the pre-revocation cursor', () => {
    const { host, session } = openH1Host();

    // Oldest participant entry first, then a newer internal entry, so a
    // limit-1 first page necessarily contains an internal entry and leaves a
    // cursor for the participant entry.
    host.ingestSourceEvent(activity('h1-participant-old', 'participants'));
    host.ingestSourceEvent(activity('h1-internal-secret', 'internal'));

    const before = host.listPage(session, { scope: scopeH1, limit: 1 });
    expect(before.entries).toHaveLength(1);
    expect(before.entries[0]?.audience).toBe('internal');
    expect(before.nextCursor).not.toBeNull();
    expect(before.capabilities.commentAudiences).toEqual([
      'participants',
      'internal',
    ]);
    const beforeCursor = before.nextCursor!;
    const beforeAccessVersion = before.accessVersion;
    const beforeViewId = before.viewId;

    // Remove every grant. The scope now has no ACL row at all.
    host.updateAccess(session, { scopes: [] });
    let revokedError: unknown;
    try {
      host.listPage(session, { scope: scopeH1, limit: 10 });
    } catch (error) {
      revokedError = error;
    }
    expect(codeOf(revokedError)).toBe('ACCESS_DENIED');

    // Re-grant participants only. Disclosure is now strictly narrower than the
    // `before` page, so the disclosure context must be treated as changed.
    host.updateAccess(session, accessFor(['participants']));

    const fresh = host.listPage(session, { scope: scopeH1, limit: 10 });
    expect(fresh.entries.map((entry) => entry.audience)).toEqual([
      'participants',
    ]);
    expect(fresh.capabilities.commentAudiences).toEqual(['participants']);
    expect(fresh.viewId).not.toBe(beforeViewId);

    // This is the P1 root: revision 1 is reused after delete+re-create, and the
    // accessVersion formula does not include the read/comment bits, so a stale
    // version can be byte-identical even though `internal` is no longer
    // readable.
    expect(
      fresh.accessVersion,
      're-grant with reduced read audiences must change accessVersion ' +
        `(before=${beforeAccessVersion}, after=${fresh.accessVersion})`,
    ).not.toBe(beforeAccessVersion);

    // A cursor minted under the old grant must not continue under the new one.
    let oldCursorError: unknown;
    try {
      host.listPage(session, {
        scope: scopeH1,
        limit: 1,
        cursor: beforeCursor,
      });
    } catch (error) {
      oldCursorError = error;
    }
    expect(
      oldCursorError,
      'pre-revocation cursor was accepted after revoke-all + reduced re-grant',
    ).toBeDefined();
    // The current reference-host contract classifies an ACL change as
    // VIEW_CHANGED (see docs/reference-host.md §11.5). The cursor TTL is not
    // being advanced and this request is well inside its 20 s lifetime, so
    // CURSOR_EXPIRED would hide the access-context defect rather than describe
    // it. Require the specific contract code.
    expect(codeOf(oldCursorError)).toBe('VIEW_CHANGED');
  }, 20_000);
});

// ---------------------------------------------------------------------------
// H1: Controller must not keep already-fetched internal entries after a switch
// ---------------------------------------------------------------------------

describe('H1 controller: no request during ACL switch, then loadMore', () => {
  it('drops the old internal entry instead of merging across the access change', async () => {
    const { host, session } = openH1Host();
    host.ingestSourceEvent(activity('h1-controller-participant', 'participants'));
    host.ingestSourceEvent(activity('h1-controller-internal', 'internal'));

    const controller = createTimelineController({
      provider: host.createProvider(session),
      context: { scope: scopeH1, viewerKey: viewerH1.viewerKey },
      createSubmissionId: () => 'review-host-independent-submission',
      pageSize: 1,
    });
    controllers.push(controller);

    await controller.refresh();
    const before = controller.getState();
    expect(before.entries).toHaveLength(1);
    const fetchedInternal = before.entries[0];
    expect(fetchedInternal?.audience).toBe('internal');
    expect(before.nextCursor).not.toBeNull();
    expect(before.capabilities?.commentAudiences).toEqual([
      'participants',
      'internal',
    ]);
    const beforeAccessVersion = before.accessVersion;
    expect(beforeAccessVersion).not.toBeNull();

    // The client makes no request while access is being switched; the ACL
    // transition is only visible to the next request.
    host.updateAccess(session, { scopes: [] });
    host.updateAccess(session, accessFor(['participants']));

    await controller.loadMore();
    const after = controller.getState();

    expect(
      after.entries.map((entry) => entry.id),
      'Controller retained an internal entry fetched before the ACL reduction',
    ).not.toContain(fetchedInternal!.id);
    expect(
      after.entries.some((entry) => entry.audience === 'internal'),
      'Controller public state still exposes an internal entry after the ACL reduction',
    ).toBe(false);
    if (after.entries.length > 0) {
      expect(after.capabilities?.commentAudiences).toEqual(['participants']);
      expect(after.accessVersion).not.toBe(beforeAccessVersion);
    }
  }, 20_000);
});

// ---------------------------------------------------------------------------
// H2 child process: raw TCP server on port 0
// ---------------------------------------------------------------------------

const CHILD_SOURCE = String.raw`
import { pathToFileURL } from 'node:url';

const [, , hostModulePath, databasePath] = process.argv;
if (!hostModulePath || !databasePath) {
  console.error('usage: review-host-child.mjs <host-module> <db-path>');
  process.exit(2);
}

let host = null;
let server = null;
let closing = false;

async function shutdown() {
  if (closing) {
    return;
  }
  closing = true;
  try {
    if (server !== null) {
      await server.close();
    }
  } catch {
    // The OS process exit is the cleanup boundary.
  }
  try {
    if (host !== null) {
      host.close();
    }
  } catch {
    // The OS process exit is the cleanup boundary.
  }
  process.exit(0);
}

process.on('SIGTERM', () => {
  void shutdown();
});
process.on('SIGINT', () => {
  void shutdown();
});

try {
  const module = await import(pathToFileURL(hostModulePath).href);
  host = module.createReferenceTimelineHost({ databasePath });
  server = await module.createServer({ host, port: 0 });
  console.log(
    JSON.stringify({ ready: true, pid: process.pid, port: server.port }),
  );
} catch (error) {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exit(2);
}
`;

type ChildServerHandle = {
  readonly child: ChildProcess;
  readonly port: number;
  readonly pid: number;
  stderr(): string;
  hasExited(): boolean;
  waitForExit(timeoutMs: number): Promise<boolean>;
  close(): Promise<void>;
};

type ExitInfo = { code: number | null; signal: NodeJS.Signals | null };

function delay(timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, timeoutMs);
  });
}

async function startChildServer(directory: string): Promise<ChildServerHandle> {
  const scriptPath = join(directory, 'review-host-child.mjs');
  writeFileSync(scriptPath, CHILD_SOURCE, { encoding: 'utf8', mode: 0o600 });
  const databasePath = join(directory, 'h2.db');
  const child = spawn(
    process.execPath,
    [scriptPath, HOST_MODULE_PATH, databasePath],
    {
      cwd: directory,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on('data', (chunk: string) => {
    stderr += chunk;
  });

  let exitInfo: ExitInfo | null = null;
  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  child.once('exit', (code, signal) => {
    exitInfo = { code, signal };
    resolveExit();
  });

  const ready = new Promise<{ pid: number; port: number }>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(
          new Error(
            `child server did not become ready within 15000ms; stderr=${stderr}`,
          ),
        );
      }
    }, 15_000);
    const onData = (): void => {
      const newline = stdout.indexOf('\n');
      if (newline < 0 || settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(stdout.slice(0, newline)) as {
          ready?: unknown;
          pid?: unknown;
          port?: unknown;
        };
        if (
          parsed.ready !== true ||
          typeof parsed.pid !== 'number' ||
          typeof parsed.port !== 'number'
        ) {
          reject(new Error(`unexpected child ready line: ${stdout}`));
          return;
        }
        resolve({ pid: parsed.pid, port: parsed.port });
      } catch (error) {
        reject(
          new Error(
            `invalid child ready line (${errorMessage(error)}): ${stdout}`,
          ),
        );
      }
    };
    child.stdout?.on('data', onData);
    child.once('exit', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(
          new Error(
            `child server exited before ready (code=${String(exitInfo?.code)}, ` +
              `signal=${String(exitInfo?.signal)}); stderr=${stderr}`,
          ),
        );
      }
    });
    child.once('error', (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });
  });

  let handle: ChildServerHandle;
  try {
    const info = await ready;
    handle = {
      child,
      port: info.port,
      pid: info.pid,
      stderr: () => stderr,
      hasExited: () => exitInfo !== null,
      waitForExit: async (timeoutMs: number) => {
        if (exitInfo !== null) {
          return true;
        }
        return Promise.race([
          exitPromise.then(() => true),
          delay(timeoutMs).then(() => false),
        ]);
      },
      close: async () => {
        if (exitInfo !== null) {
          return;
        }
        child.kill('SIGTERM');
        const graceful = await Promise.race([
          exitPromise.then(() => true),
          delay(3_000).then(() => false),
        ]);
        if (!graceful && exitInfo === null) {
          child.kill('SIGKILL');
          await Promise.race([exitPromise, delay(2_000)]);
        }
      },
    };
  } catch (error) {
    child.kill('SIGKILL');
    await Promise.race([exitPromise, delay(2_000)]);
    throw error;
  }

  childServers.push(handle);
  return handle;
}

type RawResponse = {
  status: number | null;
  body: string;
  error: string | null;
  timedOut: boolean;
};

function rawHttpRequest(
  port: number,
  raw: string,
  timeoutMs = 5_000,
): Promise<RawResponse> {
  return new Promise((resolve) => {
    let body = '';
    let settled = false;
    let timedOut = false;
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.setEncoding('utf8');
    const finish = (error: string | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      const match = /^HTTP\/1\.[01] (\d{3})\b/u.exec(body);
      resolve({
        status: match === null ? null : Number(match[1]),
        body,
        error,
        timedOut,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      finish('timeout');
    }, timeoutMs);
    socket.once('connect', () => {
      socket.write(raw);
    });
    socket.on('data', (chunk: string) => {
      body += chunk;
    });
    socket.once('error', (error: Error) => {
      finish(error.message);
    });
    socket.once('close', () => {
      finish(null);
    });
  });
}

function diagnostics(handle: ChildServerHandle, probe: RawResponse): string {
  return [
    `child pid=${handle.pid} exited=${String(handle.hasExited())}`,
    `probe status=${String(probe.status)} error=${String(probe.error)} timedOut=${String(probe.timedOut)}`,
    `probe body=${JSON.stringify(probe.body.slice(0, 400))}`,
    `child stderr=${JSON.stringify(handle.stderr().slice(-2000))}`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// H2: malformed request-target must be a safe 4xx, not process exit
// ---------------------------------------------------------------------------

describe('H2 http: one unauthenticated malformed target cannot exit the server', () => {
  it('answers 4xx, keeps the same PID alive, and serves the next valid request', async () => {
    const directory = makeTempDir();
    const handle = await startChildServer(directory);
    const initialPid = handle.pid;

    // `http://[` is accepted by the HTTP parser as a request-target but makes
    // the unguarded `new URL(request.url, baseUrl)` throw ERR_INVALID_URL.
    const malformed = await rawHttpRequest(
      handle.port,
      'GET http://[ HTTP/1.1\r\n' +
        'Host: 127.0.0.1\r\n' +
        'Connection: close\r\n' +
        '\r\n',
    );
    // Give a crashing child time to report its real exit status.
    await handle.waitForExit(2_000);
    const detail = diagnostics(handle, malformed);

    expect(
      handle.hasExited(),
      `malformed target terminated the server process\n${detail}`,
    ).toBe(false);
    expect(
      malformed.status,
      `malformed target did not receive a safe 4xx response\n${detail}`,
    ).not.toBeNull();
    expect(malformed.status!, detail).toBeGreaterThanOrEqual(400);
    expect(malformed.status!, detail).toBeLessThan(500);
    expect(handle.pid, detail).toBe(initialPid);
    expect(handle.hasExited(), detail).toBe(false);

    // The same child/server must still accept a normal request. No cookie is
    // supplied, so 401 SESSION_EXPIRED is the expected authentication result.
    const valid = await rawHttpRequest(
      handle.port,
      'GET /api/timeline HTTP/1.1\r\n' +
        'Host: 127.0.0.1\r\n' +
        'Connection: close\r\n' +
        '\r\n',
    );
    const validDetail = diagnostics(handle, valid);
    expect(
      valid.status,
      `valid request after the malformed one was not served\n${validDetail}`,
    ).toBe(401);
    expect(handle.hasExited(), validDetail).toBe(false);
    expect(handle.pid, validDetail).toBe(initialPid);
  }, 30_000);
});

// Keep the imported HTTP factory referenced so this file is explicit about the
// public entry point used by the H2 child; the child itself imports the same
// module through a file URL.
void createReferenceHostServer;
