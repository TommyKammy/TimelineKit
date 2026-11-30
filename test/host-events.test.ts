import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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
import type {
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

function sourceEvent(
  sourceEventId: string,
  options: {
    audience?: 'participants' | 'internal';
    summary?: string;
    occurredAt?: string;
    sourceName?: string;
    correlationId?: string;
    content?: HostSourceEventInput['content'];
    eventType?: string;
  } = {},
): HostSourceEventInput {
  return {
    scope: scopeA,
    sourceName: options.sourceName ?? 'trusted-source',
    sourceEventId,
    ...(options.correlationId === undefined
      ? {}
      : { correlationId: options.correlationId }),
    family: 'activity',
    eventType: options.eventType ?? 'record.created',
    audience: options.audience ?? 'participants',
    actor: { kind: 'service', label: 'Trusted service' },
    summary: options.summary ?? 'created',
    ...(options.occurredAt === undefined
      ? {}
      : { occurredAt: options.occurredAt }),
    content: options.content ?? { kind: 'activity' },
  };
}

function dedupCount(path: string): number {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const row = db
      .prepare('SELECT COUNT(*) AS total FROM timeline_source_dedup')
      .get() as { total: number };
    return Number(row.total);
  } finally {
    db.close();
  }
}

function entryCount(path: string): number {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const row = db
      .prepare('SELECT COUNT(*) AS total FROM timeline_entry')
      .get() as { total: number };
    return Number(row.total);
  } finally {
    db.close();
  }
}

describe('reference host: source event dedup (D06)', () => {
  it('registers one entry per source key and returns the same ID on redelivery', () => {
    const first = host.ingestSourceEvent(sourceEvent('source-1'));
    expect(first.deduped).toBe(false);
    expect(first.projectionVersion).toBe(1);
    const second = host.ingestSourceEvent(sourceEvent('source-1'));
    expect(second).toEqual({ ...first, deduped: true });
    expect(entryCount(databasePath(directory))).toBe(1);
    expect(dedupCount(databasePath(directory))).toBe(1);
  });

  it('distinguishes legitimate events that share a correlation ID', () => {
    const approval = host.ingestSourceEvent(
      sourceEvent('source-approval', {
        correlationId: 'process-1',
        summary: 'approval',
      }),
    );
    const committed = host.ingestSourceEvent(
      sourceEvent('source-commit', {
        correlationId: 'process-1',
        summary: 'commit',
      }),
    );
    const external = host.ingestSourceEvent(
      sourceEvent('source-external', {
        correlationId: 'process-1',
        summary: 'external',
      }),
    );
    expect(new Set([
      approval.entryId,
      committed.entryId,
      external.entryId,
    ]).size).toBe(3);
    expect(entryCount(databasePath(directory))).toBe(3);

    // Re-delivery of any one event does not collapse the others.
    expect(host.ingestSourceEvent(
      sourceEvent('source-commit', {
        correlationId: 'process-1',
        summary: 'commit',
      }),
    ).deduped).toBe(true);
    expect(entryCount(databasePath(directory))).toBe(3);
  });

  it('keeps different source names apart for the same source event ID', () => {
    const a = host.ingestSourceEvent(
      sourceEvent('same-id', { sourceName: 'source-a' }),
    );
    const b = host.ingestSourceEvent(
      sourceEvent('same-id', { sourceName: 'source-b' }),
    );
    expect(a.entryId).not.toBe(b.entryId);
    expect(entryCount(databasePath(directory))).toBe(2);
  });

  it('does not expose the internal dedup key in the disclosed projection', () => {
    const session = openSession(host, viewerA, adminAccess(scopeA.subject));
    host.ingestSourceEvent(
      sourceEvent('INTERNAL-SOURCE-EVENT-ID', {
        summary: 'visible summary',
      }),
    );
    const page = host.listPage(session, { scope: scopeA, limit: 10 });
    const serialized = JSON.stringify(page);
    expect(serialized).not.toContain('INTERNAL-SOURCE-EVENT-ID');
    expect(serialized).not.toContain('sourceEventId');
    expect(serialized).toContain('visible summary');
  });

  it('rejects family/content mismatches, invalid timestamps and too many changes', () => {
    expect(() =>
      host.ingestSourceEvent({
        ...sourceEvent('mismatch'),
        family: 'change',
        content: { kind: 'activity' },
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONTRACT_INVALID' }));
    expect(() =>
      host.ingestSourceEvent(
        sourceEvent('bad-time', {
          occurredAt: '2026-02-31T00:00:00.000Z',
        }),
      ),
    ).toThrowError(expect.objectContaining({ code: 'CONTRACT_INVALID' }));
    expect(() =>
      host.ingestSourceEvent({
        ...sourceEvent('too-many-changes'),
        family: 'change',
        content: {
          kind: 'change',
          changes: Array.from({ length: 51 }, (_, index) => ({
            fieldId: `field_${index}`,
            label: 'Field',
            before: { state: 'value' as const, value: 'a' },
            after: { state: 'value' as const, value: 'b' },
          })),
        },
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONTRACT_INVALID' }));
  });
});

describe('reference host: redaction / soft delete (D09/A03)', () => {
  it('clears every disclosure field, bumps the version, and preserves dedup', () => {
    const session = openSession(host, viewerA, adminAccess(scopeA.subject));
    const ingested = host.ingestSourceEvent(
      sourceEvent('redact-source-1', {
        audience: 'internal',
        summary: 'SECRET SUMMARY',
        occurredAt: '2026-11-01T01:02:03.000Z',
        content: {
          kind: 'activity',
          body: { format: 'plain', text: 'SECRET BODY' },
        },
      }),
    );
    const before = host.listPage(session, { scope: scopeA, limit: 10 });
    expect(JSON.stringify(before)).toContain('SECRET SUMMARY');
    expect(JSON.stringify(before)).toContain('SECRET BODY');

    const redacted = host.redactEntry({
      scope: scopeA,
      entryId: ingested.entryId,
      mode: 'redacted',
    });
    expect(redacted).toEqual({
      updated: true,
      entryId: ingested.entryId,
      mode: 'redacted',
      projectionVersion: 2,
    });

    const page = host.listPage(session, { scope: scopeA, limit: 10 });
    const entry = page.entries[0]!;
    expect(entry.contentState).toBe('redacted');
    expect(entry.projectionVersion).toBe(2);
    expect(entry.actor).toEqual({ kind: 'system', label: '非公開' });
    expect(entry.summary).toBe('この活動は表示できません。');
    expect(entry.source).toEqual({ name: 'redacted' });
    expect(entry.occurredAt).toBeUndefined();
    expect(entry.initiatedBy).toBeUndefined();
    expect(JSON.stringify(page)).not.toContain('SECRET');
    expect(entry.recordedAt).toMatch(/Z$/u);

    // Internal dedup survives redaction; redelivery cannot create a new row.
    expect(dedupCount(databasePath(directory))).toBe(1);
    const redelivered = host.ingestSourceEvent(
      sourceEvent('redact-source-1', {
        audience: 'internal',
        summary: 'SECRET SUMMARY',
        occurredAt: '2026-11-01T01:02:03.000Z',
        content: {
          kind: 'activity',
          body: { format: 'plain', text: 'SECRET BODY' },
        },
      }),
    );
    expect(redelivered).toEqual({
      entryId: ingested.entryId,
      deduped: true,
      projectionVersion: 2,
    });
    expect(entryCount(databasePath(directory))).toBe(1);
    expect(dedupCount(databasePath(directory))).toBe(1);
  });

  it('is idempotent for the same redaction mode and reports an unknown entry', () => {
    const ingested = host.ingestSourceEvent(sourceEvent('redact-twice'));
    const first = host.redactEntry({
      scope: scopeA,
      entryId: ingested.entryId,
      mode: 'redacted',
    });
    expect(first.projectionVersion).toBe(2);
    const second = host.redactEntry({
      scope: scopeA,
      entryId: ingested.entryId,
      mode: 'redacted',
    });
    expect(second).toEqual({
      updated: false,
      entryId: ingested.entryId,
      mode: 'redacted',
      projectionVersion: 2,
    });
    expect(
      host.redactEntry({
        scope: scopeA,
        entryId: 'does-not-exist',
        mode: 'deleted',
      }),
    ).toEqual({
      updated: false,
      entryId: 'does-not-exist',
      mode: 'deleted',
      projectionVersion: null,
    });
    // Changing the restricted state (redacted -> deleted) is a new projection.
    expect(
      host.redactEntry({
        scope: scopeA,
        entryId: ingested.entryId,
        mode: 'deleted',
      }).projectionVersion,
    ).toBe(3);
  });

  it('supports soft delete and keeps the same disclosure version discipline', () => {
    const session = openSession(host, viewerA, adminAccess(scopeA.subject));
    const ingested = host.ingestSourceEvent(
      sourceEvent('delete-source-1', { summary: 'to delete' }),
    );
    const result = host.redactEntry({
      scope: scopeA,
      entryId: ingested.entryId,
      mode: 'deleted',
    });
    expect(result.projectionVersion).toBe(2);
    const page = host.listPage(session, { scope: scopeA, limit: 10 });
    expect(page.entries[0]?.contentState).toBe('deleted');
    expect(page.entries[0]?.summary).toBe('この活動は削除されました。');
    expect(JSON.stringify(page)).not.toContain('to delete');
    // No physical delete: source dedup still blocks a re-delivery.
    expect(dedupCount(databasePath(directory))).toBe(1);
  });

  it('removes secret change labels and before/after values', () => {
    const session = openSession(host, viewerA, adminAccess(scopeA.subject));
    const ingested = host.ingestSourceEvent({
      ...sourceEvent('change-source-1'),
      family: 'change',
      eventType: 'record.fieldsChanged',
      content: {
        kind: 'change',
        changes: [
          {
            fieldId: 'secret_field',
            label: 'SECRET FIELD LABEL',
            before: { state: 'value', value: 'SECRET BEFORE' },
            after: { state: 'value', value: 'SECRET AFTER' },
          },
        ],
      },
    });
    expect(JSON.stringify(host.listPage(session, { scope: scopeA, limit: 10 })))
      .toContain('SECRET BEFORE');
    host.redactEntry({
      scope: scopeA,
      entryId: ingested.entryId,
      mode: 'redacted',
    });
    const page = host.listPage(session, { scope: scopeA, limit: 10 });
    const serialized = JSON.stringify(page);
    expect(serialized).not.toContain('SECRET');
    expect(page.entries[0]?.contentState).toBe('redacted');
    expect(page.entries[0]?.family).toBe('change');
    expect(page.entries[0]?.eventType).toBe('record.fieldsChanged');
  });

  it('notifies in the same transaction and changes accessVersion for affected viewers', () => {
    const participant = openSession(
      host,
      viewerA,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      }),
    );
    host.ingestSourceEvent(sourceEvent('notify-1'));
    host.ingestSourceEvent(sourceEvent('notify-2'));
    const first = host.listPage(participant, { scope: scopeA, limit: 1 });
    expect(first.nextCursor).not.toBeNull();

    host.redactEntry({
      scope: scopeA,
      entryId: first.entries[0]!.id,
      mode: 'redacted',
    });

    const notifications = host.listNotifications({ scope: scopeA });
    const redactionNotification = notifications.find(
      (item) => item.kind === 'entry.redacted',
    );
    expect(redactionNotification).toBeDefined();
    expect(JSON.stringify(redactionNotification)).not.toContain('notify');

    expect(() =>
      host.listPage(participant, {
        scope: scopeA,
        limit: 1,
        cursor: first.nextCursor!,
      }),
    ).toThrowError(expect.objectContaining({ code: 'VIEW_CHANGED' }));

    const refreshed = host.listPage(participant, { scope: scopeA, limit: 10 });
    expect(
      refreshed.entries.find((entry) => entry.id === first.entries[0]!.id)
        ?.projectionVersion,
    ).toBe(2);
  });
});
