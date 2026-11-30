/**
 * Regressions from the external review: H1 (ACL revocation / accessVersion
 * revival) and H2 (uncaught URL parse failure in the HTTP adapter).
 *
 * These tests use the real SQLite host, the real HTTP adapter and the real SDK
 * Controller. Every server is owned by this file: the HTTP adapter used for H2
 * runs in an owned child process with a timeout so an uncaught parser crash is
 * observed as a child exit instead of killing the Vitest worker.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { createTimelineController } from '@timelinekit/core/controller';

import {
  accessFor,
  adminAccess,
  createHost,
  databasePath,
  makeTempDir,
  openSession,
  removeTempDir,
  scopeA,
  viewerA,
} from './fixtures/host-test-helpers.js';
import type { HostSourceEventInput } from '../examples/host/src/index.js';

type AclRow = {
  scope_key: string;
  read_participants: number;
  read_internal: number;
  comment_participants: number;
  comment_internal: number;
  view_results: number;
  revision: number;
};

function activity(
  index: number,
  audience: 'participants' | 'internal',
  summary: string,
): HostSourceEventInput {
  return {
    scope: scopeA,
    sourceName: 'review-regression',
    sourceEventId: `source_${index}`,
    family: 'activity',
    eventType: 'record.created',
    audience,
    actor: { kind: 'service', label: 'Service' },
    summary,
    content: { kind: 'activity' },
  };
}

function readAclRows(path: string): AclRow[] {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    return db
      .prepare(
        `SELECT scope_key, read_participants, read_internal,
                comment_participants, comment_internal, view_results, revision
           FROM timeline_acl
          WHERE viewer_key = 'viewer_a'`,
      )
      .all() as unknown as AclRow[];
  } finally {
    db.close();
  }
}

const participantAccess = (): ReturnType<typeof accessFor> =>
  accessFor(scopeA.subject, {
    read: ['participants'],
    comment: ['participants'],
    viewResults: true,
  });

describe('reference host: access revocation is monotonic (H1)', () => {
  it('retains a deny tombstone and rejects the pre-revocation cursor after re-grant', () => {
    const directory = makeTempDir();
    const path = databasePath(directory);
    const host = createHost({ databasePath: path });
    try {
      const session = openSession(host, viewerA, adminAccess(scopeA.subject));
      host.ingestSourceEvent(activity(1, 'participants', 'public-1'));
      host.ingestSourceEvent(activity(2, 'internal', 'internal-2'));
      host.ingestSourceEvent(activity(3, 'internal', 'internal-3'));

      const first = host.listPage(session, { scope: scopeA, limit: 2 });
      expect(first.entries.map((entry) => entry.summary)).toEqual([
        'internal-3',
        'internal-2',
      ]);
      expect(first.nextCursor).not.toBeNull();

      // Full revocation followed by a reduced re-grant, with no client request
      // in between. The old host deleted the ACL row here and re-created it at
      // revision 1, which reproduced the same accessVersion and revived the
      // old cursor.
      host.updateAccess(session, { scopes: [] });
      const revoked = readAclRows(path)[0];
      host.updateAccess(session, participantAccess());
      const regranted = readAclRows(path)[0];

      // The pre-revocation cursor must not become valid again. This is the
      // security consequence: accepting it lets the SDK keep already fetched
      // internal entries in its public state after the reduced re-grant.
      expect(() =>
        host.listPage(session, {
          scope: scopeA,
          limit: 2,
          cursor: first.nextCursor!,
        }),
      ).toThrowError(expect.objectContaining({ code: 'VIEW_CHANGED' }));

      // New reads only see the participant row; the internal rows never enter
      // the authorized SQL set.
      const fresh = host.listPage(session, { scope: scopeA, limit: 10 });
      expect(fresh.entries.map((entry) => entry.summary)).toEqual(['public-1']);
      expect(fresh.accessVersion).not.toBe(first.accessVersion);
      expect(fresh.accessVersion).toMatch(/^av3_/u);

      // The revocation is retained as a deny tombstone and the re-grant takes
      // the monotonic UPDATE path instead of returning to revision 1.
      if (revoked === undefined) {
        throw new Error(
          'revocation deleted the ACL row instead of retaining a deny tombstone',
        );
      }
      expect(revoked).toMatchObject({
        read_participants: 0,
        read_internal: 0,
        comment_participants: 0,
        comment_internal: 0,
        view_results: 0,
      });
      expect(revoked.revision).toBeGreaterThanOrEqual(2);
      if (regranted === undefined) {
        throw new Error('re-grant did not create an ACL row');
      }
      expect(regranted.revision).toBeGreaterThan(revoked.revision);

      // Applying the same reduced access again is not a change: revision and
      // cursor identity stay stable for normal operation.
      host.updateAccess(session, participantAccess());
      expect(readAclRows(path)[0]!.revision).toBe(regranted.revision);
      const next = host.listPage(session, {
        scope: scopeA,
        limit: 10,
      });
      expect(next.accessVersion).toBe(fresh.accessVersion);
    } finally {
      host.close();
      removeTempDir(directory);
    }
  });

  it('does not keep previously disclosed internal entries in Controller state', async () => {
    const directory = makeTempDir();
    const path = databasePath(directory);
    const host = createHost({ databasePath: path });
    try {
      const session = openSession(host, viewerA, adminAccess(scopeA.subject));
      host.ingestSourceEvent(activity(1, 'participants', 'public-1'));
      host.ingestSourceEvent(activity(2, 'internal', 'internal-2'));
      host.ingestSourceEvent(activity(3, 'internal', 'internal-3'));

      const controller = createTimelineController({
        provider: session.provider,
        context: { scope: scopeA, viewerKey: viewerA.viewerKey },
        pageSize: 2,
        createSubmissionId: () => 'review-regression-unused',
      });
      try {
        await controller.refresh();
        const before = controller.getState();
        expect(before.entries.map((entry) => entry.summary)).toEqual([
          'internal-3',
          'internal-2',
        ]);
        expect(before.nextCursor).not.toBeNull();
        expect(before.accessVersion).not.toBeNull();

        // No client request between the full revocation and the reduced
        // re-grant. The next loadMore must not be accepted against the old
        // access context.
        host.updateAccess(session, { scopes: [] });
        host.updateAccess(session, participantAccess());

        await controller.loadMore();

        const after = controller.getState();
        expect(after.error).toBeNull();
        expect(after.contractViolation).toBeNull();
        expect(after.entries.map((entry) => entry.summary)).toEqual([
          'public-1',
        ]);
        expect(
          after.entries.every((entry) => entry.audience === 'participants'),
        ).toBe(true);
        expect(after.capabilities?.commentAudiences).toEqual([
          'participants',
        ]);
        expect(after.accessVersion).not.toBe(before.accessVersion);
      } finally {
        controller.destroy();
      }
    } finally {
      host.close();
      removeTempDir(directory);
    }
  }, 20_000);

  it('keeps the revoked revision across a host restart', () => {
    const directory = makeTempDir();
    const path = databasePath(directory);
    let host = createHost({ databasePath: path });
    try {
      const session = openSession(host, viewerA, adminAccess(scopeA.subject));
      host.ingestSourceEvent(activity(1, 'participants', 'public-1'));
      host.ingestSourceEvent(activity(2, 'internal', 'internal-2'));
      host.ingestSourceEvent(activity(3, 'internal', 'internal-3'));
      const first = host.listPage(session, { scope: scopeA, limit: 2 });
      expect(first.nextCursor).not.toBeNull();

      host.updateAccess(session, { scopes: [] });
      const revoked = readAclRows(path)[0];
      if (revoked === undefined) {
        throw new Error(
          'revocation deleted the ACL row instead of retaining a deny tombstone',
        );
      }
      host.close();

      host = createHost({ databasePath: path });
      const restarted = openSession(host, viewerA, participantAccess());
      const regranted = readAclRows(path)[0]!;
      expect(regranted.revision).toBeGreaterThan(revoked.revision);

      expect(() =>
        host.listPage(restarted, {
          scope: scopeA,
          limit: 2,
          cursor: first.nextCursor!,
        }),
      ).toThrowError(expect.objectContaining({ code: 'VIEW_CHANGED' }));

      const fresh = host.listPage(restarted, { scope: scopeA, limit: 10 });
      expect(fresh.entries.map((entry) => entry.summary)).toEqual(['public-1']);
      expect(fresh.accessVersion).not.toBe(first.accessVersion);
    } finally {
      host.close();
      removeTempDir(directory);
    }
  });

  it('rejects an av2 cursor from before this host upgrade', () => {
    const directory = makeTempDir();
    const path = databasePath(directory);
    const host = createHost({ databasePath: path });
    try {
      const session = openSession(host, viewerA, adminAccess(scopeA.subject));
      host.ingestSourceEvent(activity(1, 'participants', 'public-1'));
      host.ingestSourceEvent(activity(2, 'participants', 'public-2'));
      const page = host.listPage(session, { scope: scopeA, limit: 1 });
      expect(page.nextCursor).not.toBeNull();
      expect(page.accessVersion).toMatch(/^av3_/u);

      // Simulate a cursor written by the previous host version, whose ACL row
      // had been re-created at revision 1 after a revoke -> re-grant.
      const db = new DatabaseSync(path);
      try {
        db.exec('PRAGMA busy_timeout = 5000;');
        db.prepare(
          'UPDATE timeline_cursor SET access_version = ? WHERE cursor_id = ?',
        ).run(`av2_${'a'.repeat(40)}`, page.nextCursor!);
      } finally {
        db.close();
      }

      expect(() =>
        host.listPage(session, {
          scope: scopeA,
          limit: 1,
          cursor: page.nextCursor!,
        }),
      ).toThrowError(expect.objectContaining({ code: 'VIEW_CHANGED' }));
    } finally {
      host.close();
      removeTempDir(directory);
    }
  });
});

type ReviewChild = {
  child: ChildProcess;
  port: number;
  token: string;
};

type RawResponse = {
  data: string;
};

function httpStatus(response: RawResponse): number {
  const match = /^HTTP\/1\.[01] (\d{3})/u.exec(response.data);
  if (match === null) {
    throw new Error('response has no HTTP status line');
  }
  return Number(match[1]);
}

function httpBody(response: RawResponse): string {
  const index = response.data.indexOf('\r\n\r\n');
  if (index < 0) {
    throw new Error('response has no header terminator');
  }
  return response.data.slice(index + 4);
}

function rawHttpRequest(port: number, payload: string, timeoutMs = 5000): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port });
    let data = '';
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error === undefined) {
        resolve({ data });
      } else {
        reject(error);
      }
    };
    const timer = setTimeout(() => {
      finish(new Error('raw HTTP request timed out'));
    }, timeoutMs);
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.end(payload);
    });
    socket.on('data', (chunk: string) => {
      data += chunk;
    });
    socket.on('end', () => {
      finish();
    });
    socket.on('error', (error) => {
      finish(error);
    });
    socket.on('close', () => {
      if (data.length > 0) {
        finish();
      } else {
        finish(new Error('socket closed without an HTTP response'));
      }
    });
  });
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return true;
  }
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once('exit', onExit);
  });
}

async function stopReviewChild(child: ChildProcess): Promise<void> {
  // A failed spawn (for example ENOENT) never gets a pid and will never emit
  // 'exit'; waiting on it would stall cleanup for the full timeout.
  if (
    child.pid === undefined &&
    child.exitCode === null &&
    child.signalCode === null
  ) {
    return;
  }
  if (await waitForExit(child, 0)) {
    return;
  }
  child.kill('SIGTERM');
  if (await waitForExit(child, 5000)) {
    return;
  }
  child.kill('SIGKILL');
  await waitForExit(child, 5000);
}

async function startReviewChild(path: string): Promise<ReviewChild> {
  const hostEntry = fileURLToPath(
    new URL('../examples/host/src/index.ts', import.meta.url),
  );
  const scriptPath = join(dirname(path), 'review-h2-server.mjs');
  const config = {
    viewer: viewerA,
    access: adminAccess(scopeA.subject),
  };
  writeFileSync(
    scriptPath,
    `import { createReferenceTimelineHost, createReferenceHostServer } from ${JSON.stringify(hostEntry)};
const config = ${JSON.stringify(config)};
const host = createReferenceTimelineHost({ databasePath: process.argv[2] });
const session = host.createSession({ viewer: config.viewer, access: config.access });
const server = await createReferenceHostServer({ host, port: 0 });
process.stdout.write('READY ' + JSON.stringify({ port: server.port, token: session.token }) + '\\n');
const shutdown = async () => {
  try {
    await server.close();
  } finally {
    host.close();
    process.exit(0);
  }
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
`,
    'utf8',
  );

  const child = spawn(process.execPath, [scriptPath, path], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4000);
  });

  let ready: { port: number; token: string };
  try {
    ready = await new Promise<{ port: number; token: string }>(
      (resolve, reject) => {
        let buffer = '';
        let settled = false;
        const finish = (error?: Error, value?: { port: number; token: string }): void => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          child.stdout?.off('data', onData);
          child.off('exit', onExit);
          child.off('error', onError);
          if (error === undefined && value !== undefined) {
            resolve(value);
          } else {
            reject(error ?? new Error('child server did not report a port'));
          }
        };
        const timer = setTimeout(() => {
          finish(new Error('child server startup timed out'));
        }, 15_000);
        const onData = (chunk: string): void => {
          buffer += chunk;
          const line = buffer
            .split('\n')
            .find((candidate) => candidate.startsWith('READY '));
          if (line === undefined) {
            return;
          }
          try {
            finish(
              undefined,
              JSON.parse(line.slice('READY '.length)) as {
                port: number;
                token: string;
              },
            );
          } catch (error) {
            finish(error instanceof Error ? error : new Error('bad READY line'));
          }
        };
        const onExit = (code: number | null): void => {
          finish(
            new Error(
              `child server exited before READY (code ${String(code)})${
                stderr.length === 0 ? '' : `: ${stderr}`
              }`,
            ),
          );
        };
        const onError = (error: Error): void => {
          finish(error);
        };
        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', onData);
        child.once('exit', onExit);
        child.once('error', onError);
      },
    );
  } catch (error) {
    try {
      await stopReviewChild(child);
    } catch {
      // Best-effort cleanup: the startup error must not be masked.
    }
    throw error;
  }

  return { child, port: ready.port, token: ready.token };
}

describe('reference HTTP adapter: parser-accepted invalid request targets (H2)', () => {
  it('answers a safe 4xx and keeps serving the next normal request', async () => {
    const directory = makeTempDir();
    const path = databasePath(directory);
    let running: ChildProcess | null = null;
    try {
      const child = await startReviewChild(path);
      running = child.child;
      // llhttp accepts this absolute-form request target; `new URL` does not.
      // Before the fix the parse happened outside the request try/catch and
      // the child exited with an uncaught TypeError.
      const invalid = await rawHttpRequest(
        child.port,
        'GET http://[ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
      );
      expect(child.child.exitCode).toBeNull();
      const invalidStatus = httpStatus(invalid);
      expect(invalidStatus).toBeGreaterThanOrEqual(400);
      expect(invalidStatus).toBeLessThan(500);
      expect(invalid.data).not.toContain('http://[');
      expect(invalid.data).not.toContain('TypeError');
      expect(invalid.data).not.toContain('ERR_INVALID_URL');
      expect(invalid.data).not.toContain('at Server');
      expect(invalid.data).toContain('CONTRACT_INVALID');
      expect(JSON.parse(httpBody(invalid))).toMatchObject({
        error: { code: 'CONTRACT_INVALID' },
      });
      expect(child.child.exitCode).toBeNull();

      const normalPayload = [
        'GET /api/timeline?tenantId=tenant_a&subjectType=incident&subjectId=INC-1&limit=10 HTTP/1.1',
        `Host: 127.0.0.1:${child.port}`,
        `Cookie: tk_session=${encodeURIComponent(child.token)}`,
        'Connection: close',
        '',
        '',
      ].join('\r\n');
      const normal = await rawHttpRequest(child.port, normalPayload);
      expect(httpStatus(normal)).toBe(200);
      const page = JSON.parse(httpBody(normal)) as {
        entries: unknown[];
        accessVersion: string;
      };
      expect(page.entries).toEqual([]);
      expect(page.accessVersion).toMatch(/^av3_/u);
      expect(child.child.exitCode).toBeNull();
    } finally {
      try {
        if (running !== null) {
          await stopReviewChild(running);
        }
      } finally {
        removeTempDir(directory);
      }
    }
  }, 30_000);
});
