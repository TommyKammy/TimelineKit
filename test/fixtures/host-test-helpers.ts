/**
 * Shared helpers for the T3 reference-host tests.
 *
 * Every database lives in a freshly created OS temp directory. Cleanup checks
 * the resolved absolute path is under the OS temp root and carries this
 * suite's prefix before removing anything.
 */

import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

import {
  validateTimelinePage,
  type Audience,
  type Scope,
  type TimelineEntry,
  type TimelinePage,
} from '@timelinekit/core';

import {
  createReferenceTimelineHost,
  type HostAccess,
  type HostScopeAccess,
  type HostSession,
  type HostViewer,
  type ReferenceHostOptions,
  type ReferenceTimelineHost,
} from '../../examples/host/src/index.js';

const TEMP_PREFIX = 'timelinekit-host-test-';

export const scopeA: Scope = Object.freeze({
  tenantId: 'tenant_a',
  subject: { type: 'incident', id: 'INC-1' },
});

export const scopeB: Scope = Object.freeze({
  tenantId: 'tenant_a',
  subject: { type: 'purchase', id: 'REQ-2' },
});

export const viewerA: HostViewer = Object.freeze({
  tenantId: 'tenant_a',
  viewerKey: 'viewer_a',
  actor: { kind: 'user' as const, id: 'user_a', label: 'Alice' },
});

export const viewerB: HostViewer = Object.freeze({
  tenantId: 'tenant_a',
  viewerKey: 'viewer_b',
  actor: { kind: 'user' as const, id: 'user_b', label: 'Bob' },
});

export function makeTempDir(): string {
  const created = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
  const real = realpathSync(created);
  const root = realpathSync(tmpdir());
  if (!real.startsWith(`${root}${sep}`)) {
    throw new Error('temporary directory escaped the OS temp root');
  }
  return real;
}

export function removeTempDir(directory: string): void {
  const real = realpathSync(directory);
  const root = realpathSync(tmpdir());
  if (
    !real.startsWith(`${root}${sep}`) ||
    !real.slice(real.lastIndexOf(sep) + 1).startsWith(TEMP_PREFIX)
  ) {
    throw new Error('refusing to remove a non-test directory');
  }
  if (!statSync(real).isDirectory()) {
    throw new Error('refusing to remove a non-directory');
  }
  rmSync(real, { recursive: true, force: true });
}

export function databasePath(directory: string, name = 'timeline.db'): string {
  return join(directory, name);
}

export function createHost(
  options: ReferenceHostOptions,
): ReferenceTimelineHost {
  return createReferenceTimelineHost(options);
}

export function accessFor(
  subject: { type: string; id: string },
  options: {
    read?: readonly Audience[];
    comment?: readonly Audience[];
    viewResults?: boolean;
  } = {},
): HostAccess {
  const grant: HostScopeAccess = {
    subject,
    ...(options.read === undefined ? {} : { read: options.read }),
    ...(options.comment === undefined ? {} : { comment: options.comment }),
    viewResults: options.viewResults ?? true,
  };
  return { scopes: [grant] };
}

export function adminAccess(
  subject: { type: string; id: string },
): HostAccess {
  return accessFor(subject, {
    read: ['participants', 'internal'],
    comment: ['participants', 'internal'],
    viewResults: true,
  });
}

export function openSession(
  host: ReferenceTimelineHost,
  viewer: HostViewer = viewerA,
  access: HostAccess = adminAccess(scopeA.subject),
): HostSession {
  return host.createSession({ viewer, access });
}

export function cookieHeader(
  session: HostSession,
  cookieName = 'tk_session',
): string {
  return `${cookieName}=${encodeURIComponent(session.token)}`;
}

export function pageBytes(page: TimelinePage): number {
  return Buffer.byteLength(JSON.stringify(page), 'utf8');
}

export function assertPageValid(page: TimelinePage, scope: Scope): void {
  const result = validateTimelinePage(page, { expectedScope: scope });
  if (!result.ok) {
    throw new Error(`invalid page: ${JSON.stringify(result.issues)}`);
  }
}

export function entryBytes(entry: TimelineEntry): number {
  return Buffer.byteLength(JSON.stringify(entry), 'utf8');
}

export async function collectPages(
  host: ReferenceTimelineHost,
  session: HostSession,
  input: {
    scope: Scope;
    limit: number;
    filter?: { eventTypes?: readonly string[] };
    maxPages?: number;
  },
): Promise<TimelinePage[]> {
  const pages: TimelinePage[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  const maxPages = input.maxPages ?? 100;
  for (let index = 0; index < maxPages; index += 1) {
    const page = host.listPage(session, {
      scope: input.scope,
      ...(input.filter === undefined ? {} : { filter: input.filter }),
      ...(cursor === undefined ? {} : { cursor }),
      limit: input.limit,
    });
    assertPageValid(page, input.scope);
    pages.push(page);
    if (page.nextCursor === null) {
      return pages;
    }
    if (seen.has(page.nextCursor)) {
      throw new Error('cursor repeated');
    }
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  throw new Error('page collection did not terminate');
}

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 10_000,
  label = 'condition',
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export function resolvedDatabasePath(path: string): string {
  return resolve(path);
}


export const hostModulePath = fileURLToPath(
  new URL('../../examples/host/src/index.ts', import.meta.url),
);

const workerModulePath = fileURLToPath(
  new URL('./host-worker.mjs', import.meta.url),
);

export type WorkerResult =
  | { ok: true; result: unknown }
  | { ok: false; code: string; name: string };

export function runWorker(
  data: Record<string, unknown>,
): Promise<WorkerResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerModulePath, {
      workerData: { hostModule: hostModulePath, ...data },
    });
    let settled = false;
    worker.once('message', (message: WorkerResult) => {
      settled = true;
      resolve(message);
    });
    worker.once('error', (error) => {
      if (!settled) {
        reject(error);
      }
    });
    worker.once('exit', (code) => {
      if (!settled && code !== 0) {
        reject(new Error(`worker exited with code ${code}`));
      }
    });
  });
}
