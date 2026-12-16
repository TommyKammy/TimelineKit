import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  adminAccess,
  accessFor,
  assertPageValid,
  collectPages,
  createHost,
  databasePath,
  entryBytes,
  makeTempDir,
  openSession,
  pageBytes,
  removeTempDir,
  scopeA,
  scopeB,
  viewerA,
  viewerB,
} from './fixtures/host-test-helpers.js';
import type {
  HostNotification,
  HostSourceEventInput,
  ReferenceTimelineHost,
} from '../examples/host/src/index.js';

let directory: string;
let host: ReferenceTimelineHost;

beforeEach(() => {
  directory = makeTempDir();
  host = createHost({ databasePath: databasePath(directory) });
});

afterEach(() => {
  host.close();
  removeTempDir(directory);
});

function activity(
  index: number,
  options: {
    audience?: 'participants' | 'internal';
    eventType?: string;
    summary?: string;
    text?: string;
    occurredAt?: string;
  } = {},
): HostSourceEventInput {
  return {
    scope: scopeA,
    sourceName: 'host-test',
    sourceEventId: `source_${index}`,
    family: 'activity',
    eventType: options.eventType ?? 'record.created',
    audience: options.audience ?? 'participants',
    actor: { kind: 'system', label: 'System' },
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

function countCursors(path: string): number {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const row = db
      .prepare('SELECT COUNT(*) AS total FROM timeline_cursor')
      .get() as { total: number };
    return Number(row.total);
  } finally {
    db.close();
  }
}

function maxPosition(path: string, scopeKey: string): number {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const row = db
      .prepare('SELECT last_position FROM timeline_scope WHERE scope_key = ?')
      .get(scopeKey) as { last_position: number } | undefined;
    return row === undefined ? 0 : Number(row.last_position);
  } finally {
    db.close();
  }
}

describe('reference host: SQL authorization and visibility (A01/A02/A07)', () => {
  it('never returns internal rows, actor, time, or placeholders to a participant viewer', () => {
    const participant = openSession(
      host,
      viewerA,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      }),
    );
    host.ingestSourceEvent(
      activity(1, {
        audience: 'participants',
        summary: 'public summary',
        text: 'public body',
      }),
    );
    host.ingestSourceEvent({
      ...activity(2, {
        audience: 'internal',
        eventType: 'internal.note',
        summary: 'SECRET INTERNAL SUMMARY',
        text: 'SECRET INTERNAL BODY',
      }),
      actor: { kind: 'service', label: 'INTERNAL ACTOR' },
    });

    const page = host.listPage(participant, { scope: scopeA, limit: 50 });
    assertPageValid(page, scopeA);
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]?.id).toBeTypeOf('string');
    expect(page.capabilities).toEqual({
      commentAudiences: ['participants'],
      maxCommentBytes: 16 * 1024,
    });
    const serialized = JSON.stringify(page);
    expect(serialized).not.toContain('SECRET INTERNAL');
    expect(serialized).not.toContain('INTERNAL ACTOR');

    // Filtering by the internal event type must not prove the row exists.
    const filtered = host.listPage(participant, {
      scope: scopeA,
      filter: { eventTypes: ['internal.note'] },
      limit: 50,
    });
    expect(filtered.entries).toEqual([]);
    expect(filtered.nextCursor).toBeNull();

    // The internal viewer sees both rows, and the participant row's text.
    const internal = openSession(host, viewerB, adminAccess(scopeA.subject));
    const internalPage = host.listPage(internal, { scope: scopeA, limit: 50 });
    assertPageValid(internalPage, scopeA);
    expect(internalPage.entries).toHaveLength(2);
    expect(JSON.stringify(internalPage)).toContain('SECRET INTERNAL BODY');
  });

  it('applies default-deny for missing ACL rows and foreign tenants', () => {
    const noAccess = openSession(host, viewerA, { scopes: [] });
    expect(() =>
      host.listPage(noAccess, { scope: scopeA, limit: 10 }),
    ).toThrowError(expect.objectContaining({ code: 'ACCESS_DENIED' }));

    const session = openSession(host, viewerA);
    expect(() =>
      host.listPage(session, { scope: scopeB, limit: 10 }),
    ).toThrowError(expect.objectContaining({ code: 'ACCESS_DENIED' }));

    const foreignTenant = {
      tenantId: 'tenant_b',
      subject: { type: 'incident', id: 'INC-1' },
    };
    const foreign = host.createSession({
      viewer: {
        tenantId: 'tenant_b',
        viewerKey: 'viewer_a',
        actor: { kind: 'user', label: 'Foreign' },
      },
      access: accessFor(foreignTenant.subject, { read: ['participants'] }),
    });
    expect(() =>
      host.listPage(foreign, { scope: scopeA, limit: 10 }),
    ).toThrowError(expect.objectContaining({ code: 'ACCESS_DENIED' }));
  });

  it('keeps viewer cursors bound to viewer, scope and filter', () => {
    for (let index = 0; index < 4; index += 1) {
      host.ingestSourceEvent(activity(index));
    }
    const first = openSession(host, viewerA);
    const second = openSession(host, viewerB, adminAccess(scopeA.subject));

    const page = host.listPage(first, { scope: scopeA, limit: 2 });
    expect(page.nextCursor).not.toBeNull();
    const cursor = page.nextCursor!;

    expect(() =>
      host.listPage(second, { scope: scopeA, limit: 2, cursor }),
    ).toThrowError(expect.objectContaining({ code: 'CURSOR_EXPIRED' }));
    expect(() =>
      host.listPage(first, {
        scope: scopeA,
        filter: { eventTypes: ['record.created'] },
        limit: 2,
        cursor,
      }),
    ).toThrowError(expect.objectContaining({ code: 'CURSOR_EXPIRED' }));
    expect(() =>
      host.listPage(first, { scope: scopeB, limit: 2, cursor }),
    ).toThrowError(expect.objectContaining({ code: 'ACCESS_DENIED' }));
  });
});

describe('reference host: paging and opaque cursors (D01/D04/D05)', () => {
  it('returns an uninterpretable 32-byte server cursor and rotates it', () => {
    for (let index = 0; index < 6; index += 1) {
      host.ingestSourceEvent(activity(index));
    }
    const session = openSession(host, viewerA);
    const page = host.listPage(session, { scope: scopeA, limit: 2 });
    expect(page.nextCursor).not.toBeNull();
    const cursor = page.nextCursor!;
    expect(cursor).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(cursor).not.toContain('tenant_a');
    expect(cursor).not.toContain('INC-1');
    expect(Buffer.from(cursor, 'base64url')).toHaveLength(32);
    expect(() => JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))).toThrow();

    const next = host.listPage(session, {
      scope: scopeA,
      limit: 2,
      cursor,
    });
    expect(next.nextCursor).not.toBeNull();
    expect(next.nextCursor).not.toBe(cursor);

    // The old cursor was consumed. It must not silently restart the series.
    expect(() =>
      host.listPage(session, { scope: scopeA, limit: 2, cursor }),
    ).toThrowError(expect.objectContaining({ code: 'CURSOR_EXPIRED' }));
  });

  it('rejects empty and oversized cursor tokens', () => {
    const session = openSession(host);
    expect(() =>
      host.listPage(session, { scope: scopeA, limit: 1, cursor: '' }),
    ).toThrowError(expect.objectContaining({ code: 'CURSOR_EXPIRED' }));
    expect(() =>
      host.listPage(session, {
        scope: scopeA,
        limit: 1,
        cursor: 'a'.repeat(8193),
      }),
    ).toThrowError(expect.objectContaining({ code: 'CURSOR_EXPIRED' }));
  });

  it('expires after the cursor TTL and never falls back to a full read', () => {
    let clock = Date.UTC(2026, 0, 1, 0, 0, 0);
    const localDirectory = makeTempDir();
    const local = createHost({
      databasePath: databasePath(localDirectory),
      now: () => clock,
      cursorTtlMs: 15 * 60 * 1000,
    });
    try {
      const session = openSession(local);
      for (let index = 0; index < 3; index += 1) {
        local.ingestSourceEvent(activity(index));
      }
      const page = local.listPage(session, { scope: scopeA, limit: 1 });
      const cursor = page.nextCursor!;
      clock += 15 * 60 * 1000 + 1;
      expect(() =>
        local.listPage(session, { scope: scopeA, limit: 1, cursor }),
      ).toThrowError(expect.objectContaining({ code: 'CURSOR_EXPIRED' }));
    } finally {
      local.close();
      removeTempDir(localDirectory);
    }
  });

  it('applies injectable per-viewer and global cursor caps', () => {
    const cappedDirectory = makeTempDir();
    const capped = createHost({
      databasePath: databasePath(cappedDirectory),
      cursorCapPerViewerScope: 2,
      cursorCapGlobal: 3,
    });
    try {
      const first = openSession(capped, viewerA);
      for (let index = 0; index < 6; index += 1) {
        capped.ingestSourceEvent(activity(index));
      }
      for (let index = 0; index < 4; index += 1) {
        capped.listPage(first, { scope: scopeA, limit: 1 });
      }
      expect(countCursors(databasePath(cappedDirectory))).toBeLessThanOrEqual(2);

      const second = openSession(capped, viewerB, adminAccess(scopeA.subject));
      capped.listPage(second, { scope: scopeA, limit: 1 });
      capped.listPage(first, { scope: scopeA, limit: 1 });
      expect(countCursors(databasePath(cappedDirectory))).toBeLessThanOrEqual(3);
    } finally {
      capped.close();
      removeTempDir(cappedDirectory);
    }
  });

  it('walks every row across limit+1 lookahead without gaps or duplicates', async () => {
    for (let index = 0; index < 7; index += 1) {
      host.ingestSourceEvent(activity(index));
    }
    const session = openSession(host, viewerA);
    const pages = await collectPages(host, session, {
      scope: scopeA,
      limit: 3,
    });
    expect(pages.length).toBeGreaterThan(1);
    const ids = pages.flatMap((page) => page.entries.map((entry) => entry.id));
    expect(ids).toHaveLength(7);
    expect(new Set(ids).size).toBe(7);
    for (const page of pages) {
      expect(page.entries.length).toBeLessThanOrEqual(3);
      assertPageValid(page, scopeA);
    }
  });

  it('cuts a page by bytes and leaves every unreturned row for the next page', async () => {
    const tinyDirectory = makeTempDir();
    const tiny = createHost({
      databasePath: databasePath(tinyDirectory),
      pageBytesMax: 4096,
      entryBytesMax: 2048,
      maxPageSize: 10,
    });
    try {
      const text = 'x'.repeat(1100);
      for (let index = 0; index < 9; index += 1) {
        tiny.ingestSourceEvent(activity(index, { text }));
      }
      const session = openSession(tiny);
      const pages = await collectPages(tiny, session, {
        scope: scopeA,
        limit: 10,
      });
      expect(pages[0]?.entries.length).toBeLessThan(10);
      expect(pages[0]?.nextCursor).not.toBeNull();
      for (const page of pages) {
        expect(pageBytes(page)).toBeLessThanOrEqual(4096);
      }
      const ids = pages.flatMap((page) => page.entries.map((entry) => entry.id));
      expect(ids).toHaveLength(9);
      expect(new Set(ids).size).toBe(9);
      // Re-reading the series yields the same confirmed order.
      const again = await collectPages(tiny, session, {
        scope: scopeA,
        limit: 10,
      });
      expect(
        again.flatMap((page) => page.entries.map((entry) => entry.id)),
      ).toEqual([...ids]);
    } finally {
      tiny.close();
      removeTempDir(tinyDirectory);
    }
  });

  it('enforces limit and entry byte limits as contract errors', () => {
    const session = openSession(host);
    expect(() =>
      host.listPage(session, { scope: scopeA, limit: 0 }),
    ).toThrowError(expect.objectContaining({ code: 'CONTRACT_INVALID' }));
    expect(() =>
      host.listPage(session, { scope: scopeA, limit: 101 }),
    ).toThrowError(expect.objectContaining({ code: 'CONTRACT_INVALID' }));

    const before = maxPosition(
      databasePath(directory),
      `${scopeA.tenantId}\u001f${scopeA.subject.type}\u001f${scopeA.subject.id}`,
    );
    expect(() =>
      host.ingestSourceEvent({
        scope: scopeA,
        sourceName: 'host-test',
        sourceEventId: 'oversize',
        family: 'activity',
        eventType: 'record.created',
        audience: 'participants',
        actor: { kind: 'system', label: 'System' },
        summary: 'oversize',
        content: {
          kind: 'activity',
          body: {
            format: 'structured',
            codec: 'test',
            formatVersion: 1,
            plainText: 'small',
            data: { blob: 'y'.repeat(70 * 1024) },
          },
        },
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONTRACT_INVALID' }));
    expect(
      maxPosition(
        databasePath(directory),
        `${scopeA.tenantId}\u001f${scopeA.subject.type}\u001f${scopeA.subject.id}`,
      ),
    ).toBe(before);
  });

  it('keeps total page JSON under the default 1 MiB cap', async () => {
    const text = 'z'.repeat(15_000);
    for (let index = 0; index < 80; index += 1) {
      host.ingestSourceEvent(activity(index, { text }));
    }
    const session = openSession(host);
    const pages = await collectPages(host, session, {
      scope: scopeA,
      limit: 100,
    });
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      expect(pageBytes(page)).toBeLessThanOrEqual(1024 * 1024);
      for (const entry of page.entries) {
        expect(entryBytes(entry)).toBeLessThanOrEqual(64 * 1024);
      }
    }
    const ids = pages.flatMap((page) => page.entries.map((entry) => entry.id));
    expect(ids).toHaveLength(80);
    expect(new Set(ids).size).toBe(80);
  }, 30_000);
});

describe('reference host: ordering, watermark and clock reversal (D02/D03)', () => {
  it('orders by confirmed position even when recordedAt moves backwards', () => {
    let clock = Date.UTC(2026, 0, 1, 0, 0, 10);
    const localDirectory = makeTempDir();
    const local = createHost({
      databasePath: databasePath(localDirectory),
      now: () => clock,
    });
    try {
      const session = openSession(local);
      local.ingestSourceEvent(activity(1, { summary: 'first' }));
      clock -= 60_000; // clock goes backwards
      local.ingestSourceEvent(activity(2, { summary: 'second' }));
      const page = local.listPage(session, { scope: scopeA, limit: 10 });
      expect(page.entries.map((entry) => entry.summary)).toEqual([
        'second',
        'first',
      ]);
      expect(
        page.entries[0]!.recordedAt < page.entries[1]!.recordedAt,
      ).toBe(true);
    } finally {
      local.close();
      removeTempDir(localDirectory);
    }
  });

  it('does not inject a late registration into an old series (fixed upper bound)', () => {
    const session = openSession(host, viewerA);
    host.ingestSourceEvent(activity(1, { summary: 'one' }));
    host.ingestSourceEvent(activity(2, { summary: 'two' }));
    host.ingestSourceEvent(activity(3, { summary: 'three' }));

    const first = host.listPage(session, { scope: scopeA, limit: 2 });
    expect(first.entries.map((entry) => entry.summary)).toEqual([
      'three',
      'two',
    ]);
    const cursor = first.nextCursor!;

    // This event has an older occurredAt and is registered after the series
    // started. It must appear only in a new first page.
    host.ingestSourceEvent(
      activity(4, {
        summary: 'late',
        occurredAt: '2020-01-01T00:00:00.000Z',
      }),
    );

    const continuation = host.listPage(session, {
      scope: scopeA,
      cursor,
      limit: 2,
    });
    expect(continuation.entries.map((entry) => entry.summary)).toEqual(['one']);
    expect(continuation.nextCursor).toBeNull();

    const refreshed = host.listPage(session, { scope: scopeA, limit: 4 });
    expect(refreshed.entries.map((entry) => entry.summary)).toEqual([
      'late',
      'three',
      'two',
      'one',
    ]);
  });

  it('changes accessVersion on an authorized projection change but not on a hidden one', () => {
    const participant = openSession(
      host,
      viewerA,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      }),
    );
    const internal = openSession(host, viewerB, adminAccess(scopeA.subject));

    host.ingestSourceEvent(activity(1, { summary: 'public' }));
    host.ingestSourceEvent(
      activity(2, { audience: 'internal', summary: 'secret' }),
    );
    host.ingestSourceEvent(activity(3, { summary: 'third' }));

    const participantPage = host.listPage(participant, {
      scope: scopeA,
      limit: 1,
    });
    const internalPage = host.listPage(internal, { scope: scopeA, limit: 1 });

    const internalEntry = host
      .listPage(internal, { scope: scopeA, limit: 10 })
      .entries.find((entry) => entry.summary === 'secret')!;
    host.redactEntry({
      scope: scopeA,
      entryId: internalEntry.id,
      mode: 'redacted',
    });

    // The hidden internal row did not change the participant's context.
    expect(() =>
      host.listPage(participant, {
        scope: scopeA,
        limit: 1,
        cursor: participantPage.nextCursor!,
      }),
    ).not.toThrow();
    // The internal viewer's context did change.
    expect(() =>
      host.listPage(internal, {
        scope: scopeA,
        limit: 1,
        cursor: internalPage.nextCursor!,
      }),
    ).toThrowError(expect.objectContaining({ code: 'VIEW_CHANGED' }));

    const beforeParticipantRedaction = host.listPage(participant, {
      scope: scopeA,
      limit: 1,
    });
    const participantCursor = beforeParticipantRedaction.nextCursor;
    expect(participantCursor).not.toBeNull();
    host.redactEntry({
      scope: scopeA,
      entryId: beforeParticipantRedaction.entries[0]!.id,
      mode: 'redacted',
    });
    expect(() =>
      host.listPage(participant, {
        scope: scopeA,
        limit: 1,
        cursor: participantCursor!,
      }),
    ).toThrowError(expect.objectContaining({ code: 'VIEW_CHANGED' }));
  });

  it('does not invalidate an existing cursor when grants are reapplied unchanged', () => {
    const access = accessFor(scopeA.subject, {
      read: ['participants'],
      comment: ['participants'],
      viewResults: true,
    });
    const session = openSession(host, viewerA, access);
    host.ingestSourceEvent(activity(1));
    host.ingestSourceEvent(activity(2));
    const page = host.listPage(session, { scope: scopeA, limit: 1 });
    expect(page.nextCursor).not.toBeNull();
    host.updateAccess(session, access);
    const next = host.listPage(session, {
      scope: scopeA,
      limit: 1,
      cursor: page.nextCursor!,
    });
    expect(next.entries).toHaveLength(1);
    expect(next.nextCursor).toBeNull();
  });

  it('changes accessVersion when ACL grants change', () => {
    const session = openSession(
      host,
      viewerA,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      }),
    );
    host.ingestSourceEvent(activity(1));
    host.ingestSourceEvent(activity(2));
    const page = host.listPage(session, { scope: scopeA, limit: 1 });
    expect(page.nextCursor).not.toBeNull();

    host.updateAccess(
      session,
      accessFor(scopeA.subject, {
        read: ['participants', 'internal'],
        comment: ['participants'],
        viewResults: true,
      }),
    );

    expect(() =>
      host.listPage(session, {
        scope: scopeA,
        limit: 1,
        cursor: page.nextCursor!,
      }),
    ).toThrowError(expect.objectContaining({ code: 'VIEW_CHANGED' }));
  });
});

describe('reference host: notification and no-read-side-effects contract', () => {
  it('does not create entries, positions or external actions while reading', () => {
    const session = openSession(host);
    host.ingestSourceEvent(activity(1));
    const scopeKey = `${scopeA.tenantId}\u001f${scopeA.subject.type}\u001f${scopeA.subject.id}`;
    const before = maxPosition(databasePath(directory), scopeKey);
    const entriesBefore = 1;
    for (let index = 0; index < 5; index += 1) {
      host.listPage(session, { scope: scopeA, limit: 10 });
    }
    host.getSubmissionStatus(session, {
      scope: scopeA,
      submissionId: 'never-submitted',
    });
    expect(maxPosition(databasePath(directory), scopeKey)).toBe(before);

    const db = new DatabaseSync(databasePath(directory));
    try {
      const count = db
        .prepare('SELECT COUNT(*) AS total FROM timeline_entry')
        .get() as { total: number };
      expect(Number(count.total)).toBe(entriesBefore);
    } finally {
      db.close();
    }
  });

  it('returns no not_found wire status for an unknown submission', () => {
    const session = openSession(host);
    const status = host.getSubmissionStatus(session, {
      scope: scopeA,
      submissionId: 'unknown_submission',
    });
    expect(status).toEqual({ status: 'unknown' });
  });

  it('lists internal notifications but never their payloads', () => {
    openSession(host);
    host.ingestSourceEvent(activity(1));
    const notifications: readonly HostNotification[] = host.listNotifications(
      { scope: scopeA },
    );
    expect(notifications.some((item) => item.kind === 'entry.created')).toBe(
      true,
    );
    expect(JSON.stringify(notifications)).not.toContain('activity 1');
  });
});

it('seeks visible newer rows before limiting and builds an independent older cursor', () => {
  const reader = openSession(host, viewerA, accessFor(scopeA.subject, {read: ['participants']}));
  const ids = Array.from({length: 10}, (_, i) => host.ingestSourceEvent(activity(i, {
    occurredAt: '2026-01-01T00:00:00.000Z',
    ...(i === 3 && {audience: 'internal'}),
    ...(i === 5 && {eventType: 'ignored'}),
  })).entryId);
  host.redactEntry({scope: scopeA, entryId: ids[4]!, mode: 'redacted'});
  const filter = { eventTypes: ['record.created'] };
  const query = {scope: scopeA, entryId: ids[2]!, filter, limit: 3};
  const first = host.listNewer(reader, query);
  expect(first.page.entries.map(row => row.id)).toEqual([ids[7], ids[6], ids[2]]);
  expect(first.hasNewer).toBe(true);
  const older = host.listPage(reader, {scope: scopeA, cursor: first.page.nextCursor!, filter, limit: 3});
  expect(older.entries.map(row => row.id)).toEqual([ids[1], ids[0]]);
  expect(older.viewId).toBe(first.page.viewId);
  const next = host.listNewer(reader, {...query, entryId: ids[7]!});
  expect(next.page.entries.map(row => row.id)).toEqual([ids[9], ids[8], ids[7]]);
  expect(next.page.viewId).not.toBe(older.viewId);
  expect(next.hasNewer).toBe(false);
  for (const entryId of [ids[3]!, ids[4]!, ids[5]!, 'missing']) {
    const result = host.listNewer(reader, {...query, entryId});
    expect(result.page.entries).toEqual([]);
    expect(result.page.nextCursor).toBeNull();
    expect(result.hasNewer).toBe(false);
  }
  expect(() => host.listNewer(reader, {...query, limit: 1})).toThrow();
  expect(() => host.listNewer(reader, {...query, cursor: 'old'})).toThrow();
  host.redactEntry({scope: scopeA, entryId: ids[7]!, mode: 'redacted'});
  expect(host.listNewer(reader, {...query, entryId: ids[7]!}).page.entries).toEqual([]);
});

describe('registration summaries (COUNT-01 / ACCESS-01)', () => {
  it('uses UTC elapsed hours across DST, registration order, visible rows and one count per ID', async () => {
    const until = Date.parse('2026-03-09T06:00:00.000Z');
    const day = 86400000;
    let now = until - 7 * day - 1;
    const local = createHost({ databasePath: databasePath(directory, 'summary.db'), now: () => now });
    try {
      const add = (i: number) => local.ingestSourceEvent(activity(i, { occurredAt: '2020-01-01T00:00:00.000Z' }));
      add(1);
      now++;
      const week = add(2);
      now = until - day - 1;
      add(3);
      now++;
      const secret = local.ingestSourceEvent(activity(4, { audience: 'internal', summary: 'SECRET' }));
      const first = add(5);
      expect(add(5).deduped).toBe(true);
      add(6);
      const change = local.ingestSourceEvent({
        ...activity(7), family: 'change', content: { kind: 'change', changes: ['name', 'status'].map(fieldId => ({
          fieldId, label: 'SECRET', before: { state: 'absent' }, after: { state: 'value', value: 'SECRET' },
        })) },
      });
      now = until;
      add(8);
      const viewer = openSession(local, viewerA, accessFor(scopeA.subject, { read: ['participants'] }));
      const admin = openSession(local, viewerB);
      const input = { scope: scopeA, periodHours: 24 } as const;
      const result = local.getActivitySummary(viewer, input);
      expect(result).toEqual({
        scope: scopeA, accessVersion: local.listPage(viewer, { scope: scopeA, limit: 1 }).accessVersion,
        from: '2026-03-08T06:00:00.000Z', until: '2026-03-09T06:00:00.000Z',
        buckets: [
          { family: 'comment', count: 0, first: null },
          { family: 'change', count: 1, first: { entryId: change.entryId } },
          { family: 'activity', count: 2, first: { entryId: first.entryId } },
        ],
      });
      expect(await viewer.provider.getActivitySummary!({ ...input, signal: new AbortController().signal })).toEqual(result);
      expect(local.getActivitySummary(admin, input).buckets[2]).toMatchObject({ count: 3, first: { entryId: secret.entryId } });
      expect(local.getActivitySummary(viewer, { ...input, periodHours: 168 }).buckets[2])
        .toMatchObject({ count: 4, first: { entryId: week.entryId } });
      local.redactEntry({ scope: scopeA, entryId: secret.entryId, mode: 'redacted' });
      expect(local.getActivitySummary(viewer, input)).toEqual(result);
      local.redactEntry({ scope: scopeA, entryId: change.entryId, mode: 'deleted' });
      expect(local.getActivitySummary(viewer, input).buckets[1]).toEqual({ family: 'change', count: 0, first: null });
      expect(() => local.getActivitySummary(viewer, { ...input, scope: { ...scopeA, tenantId: 'other' } })).toThrow();
      expect(() => local.getActivitySummary(viewer, { ...input, scope: scopeB })).toThrow();
      expect(() => local.getActivitySummary(viewer, { ...input, periodHours: 25 as 24 })).toThrow();
      openSession(local, viewerA, { scopes: [] });
      expect(() => local.getActivitySummary(viewer, input)).toThrow();
    } finally {
      local.close();
    }
  });
});
