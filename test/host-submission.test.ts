import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SubmissionStatus } from '@timelinekit/core';

import {
  accessFor,
  adminAccess,
  assertPageValid,
  createHost,
  databasePath,
  makeTempDir,
  openSession,
  removeTempDir,
  scopeA,
  scopeB,
  viewerA,
  viewerB,
} from './fixtures/host-test-helpers.js';
import type {
  HostSession,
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

function submit(
  target: ReferenceTimelineHost,
  session: HostSession,
  text: string,
  options: {
    submissionId?: string;
    audience?: 'participants' | 'internal';
    scope?: typeof scopeA;
  } = {},
): SubmissionStatus {
  return target.submitComment(session, {
    scope: options.scope ?? scopeA,
    submissionId: options.submissionId ?? 'submission_1',
    audience: options.audience ?? 'participants',
    body: { format: 'plain', text },
  });
}

function scopeKey(scope: typeof scopeA): string {
  return `${scope.tenantId}\u001f${scope.subject.type}\u001f${scope.subject.id}`;
}

function dbCounts(path: string): {
  entries: number;
  submissions: number;
  outbox: number;
  position: number;
} {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const entries = db
      .prepare('SELECT COUNT(*) AS total FROM timeline_entry')
      .get() as { total: number };
    const submissions = db
      .prepare('SELECT COUNT(*) AS total FROM timeline_submission')
      .get() as { total: number };
    const outbox = db
      .prepare('SELECT COUNT(*) AS total FROM timeline_outbox')
      .get() as { total: number };
    const position = db
      .prepare('SELECT last_position FROM timeline_scope WHERE scope_key = ?')
      .get(scopeKey(scopeA)) as { last_position: number } | undefined;
    return {
      entries: Number(entries.total),
      submissions: Number(submissions.total),
      outbox: Number(outbox.total),
      position: position === undefined ? 0 : Number(position.last_position),
    };
  } finally {
    db.close();
  }
}

describe('reference host: idempotent comment submission (C02/C03)', () => {
  it('converges on one result for the same payload and normalizes LF', () => {
    const session = openSession(host);
    const first = submit(host, session, 'hello\r\nworld\rline');
    expect(first.status).toBe('committed');
    if (first.status !== 'committed') {
      throw new Error('expected committed');
    }
    expect(first.receipt.entryId).toBeTypeOf('string');

    const second = submit(host, session, 'hello\nworld\nline');
    expect(second).toEqual(first);

    const page = host.listPage(session, { scope: scopeA, limit: 10 });
    expect(page.entries).toHaveLength(1);
    const entry = page.entries[0]!;
    expect(entry.contentState).toBe('visible');
    if (entry.contentState !== 'visible' || entry.content.kind !== 'comment') {
      throw new Error('expected a visible comment');
    }
    expect(entry.content.body).toEqual({
      format: 'plain',
      text: 'hello\nworld\nline',
    });
    expect(dbCounts(databasePath(directory)).entries).toBe(1);
  });

  it('rejects a changed body, audience or scope with IDEMPOTENCY_CONFLICT and does not write', () => {
    const access = {
      scopes: [
        {
          subject: scopeA.subject,
          read: ['participants', 'internal'] as const,
          comment: ['participants', 'internal'] as const,
          viewResults: true,
        },
        {
          subject: scopeB.subject,
          read: ['participants'] as const,
          comment: ['participants'] as const,
          viewResults: true,
        },
      ],
    };
    const session = openSession(host, viewerA, access);
    const first = submit(host, session, 'original');
    expect(first.status).toBe('committed');
    const before = dbCounts(databasePath(directory));

    expect(() =>
      submit(host, session, 'changed'),
    ).toThrowError(expect.objectContaining({ code: 'IDEMPOTENCY_CONFLICT' }));
    expect(() =>
      submit(host, session, 'original', { audience: 'internal' }),
    ).toThrowError(expect.objectContaining({ code: 'IDEMPOTENCY_CONFLICT' }));
    expect(() =>
      submit(host, session, 'original', { scope: scopeB }),
    ).toThrowError(expect.objectContaining({ code: 'IDEMPOTENCY_CONFLICT' }));

    expect(dbCounts(databasePath(directory))).toEqual(before);
    expect(host.getSubmissionStatus(session, {
      scope: scopeA,
      submissionId: 'submission_1',
    })).toEqual(first);
    expect(
      host.listPage(session, { scope: scopeA, limit: 10 }).entries,
    ).toHaveLength(1);
  });

  it('binds the actor to the server session and isolates returned session objects', () => {
    const viewer = {
      tenantId: 'tenant_a',
      viewerKey: 'viewer_immutable',
      actor: { kind: 'user' as const, id: 'user_immutable', label: 'Original' },
    };
    const session = host.createSession({
      viewer,
      access: adminAccess(scopeA.subject),
    });
    viewer.actor.label = 'Mutated input';
    expect(() => {
      (session.actor as { label: string }).label = 'Mutated output';
    }).toThrow(TypeError);
    expect(() => {
      (session as { token: string }).token = 'replaced';
    }).toThrow(TypeError);

    expect(submit(host, session, 'actor bound').status).toBe('committed');
    const page = host.listPage(session, { scope: scopeA, limit: 10 });
    expect(page.entries[0]?.actor).toEqual({
      kind: 'user',
      id: 'user_immutable',
      label: 'Original',
    });
  });

  it('does not trim, case-fold, or Unicode-normalize the body', () => {
    const session = openSession(host);
    const first = submit(host, session, ' a ');
    expect(first.status).toBe('committed');
    expect(() =>
      submit(host, session, 'a'),
    ).toThrowError(expect.objectContaining({ code: 'IDEMPOTENCY_CONFLICT' }));
    const decomposed = 'e\u0301';
    const composed = '\u00e9';
    const second = submit(host, session, decomposed, {
      submissionId: 'submission_2',
    });
    expect(second.status).toBe('committed');
    expect(() =>
      submit(host, session, composed, { submissionId: 'submission_2' }),
    ).toThrowError(expect.objectContaining({ code: 'IDEMPOTENCY_CONFLICT' }));

    const page = host.listPage(session, { scope: scopeA, limit: 10 });
    const texts = page.entries.map((entry) =>
      entry.contentState === 'visible' &&
      entry.content.kind === 'comment' &&
      entry.content.body.format === 'plain'
        ? entry.content.body.text
        : null,
    );
    expect(texts).toContain(' a ');
    expect(texts).toContain(decomposed);
  });

  it('scopes the idempotency key by tenant and actor', () => {
    const first = openSession(host, viewerA);
    const second = openSession(host, viewerB, adminAccess(scopeA.subject));
    const a = submit(host, first, 'from alice', {
      submissionId: 'submission_alice',
    });
    const b = submit(host, second, 'from bob', {
      submissionId: 'submission_bob',
    });
    expect(a.status).toBe('committed');
    expect(b.status).toBe('committed');
    if (a.status !== 'committed' || b.status !== 'committed') {
      throw new Error('expected committed');
    }
    expect(a.receipt.entryId).not.toBe(b.receipt.entryId);
    expect(dbCounts(databasePath(directory)).entries).toBe(2);

    // Another viewer cannot inspect Alice's submission state.
    expect(
      host.getSubmissionStatus(second, {
        scope: scopeA,
        submissionId: 'submission_alice',
      }),
    ).toEqual({ status: 'unknown' });
  });
});

describe('reference host: submission input boundary (C07)', () => {
  it('rejects blank, oversized, non-plain and closed-DTO inputs without a terminal result', () => {
    const session = openSession(host);
    const invalidCases: Array<() => unknown> = [
      () => submit(host, session, '   \n\t '),
      () => submit(host, session, 'a'.repeat(16 * 1024 + 1)),
      () =>
        host.submitComment(session, {
          scope: scopeA,
          submissionId: 'bad_format',
          audience: 'participants',
          body: { format: 'structured' } as never,
        }),
      () =>
        host.submitComment(session, {
          scope: scopeA,
          submissionId: 'bad_actor',
          audience: 'participants',
          body: { format: 'plain', text: 'x' },
          actor: { kind: 'user', label: 'forged' },
        } as never),
      () =>
        host.submitComment(session, {
          scope: scopeA,
          submissionId: 'bad_audience',
          audience: 'everyone' as never,
          body: { format: 'plain', text: 'x' },
        }),
      () =>
        host.submitComment(session, {
          scope: scopeA,
          submissionId: 'bad\u0000id',
          audience: 'participants',
          body: { format: 'plain', text: 'x' },
        }),
    ];
    for (const call of invalidCases) {
      expect(call).toThrowError(expect.objectContaining({ code: 'CONTRACT_INVALID' }));
    }
    expect(dbCounts(databasePath(directory))).toEqual({
      entries: 0,
      submissions: 0,
      outbox: 1,
      position: 0,
    });
    expect(
      host.getSubmissionStatus(session, {
        scope: scopeA,
        submissionId: 'bad_format',
      }),
    ).toEqual({ status: 'unknown' });
  });

  it('accepts exactly 16 KiB after LF normalization and rejects one byte more', () => {
    const session = openSession(host);
    const text = 'x'.repeat(16 * 1024);
    const committed = submit(host, session, text);
    expect(committed.status).toBe('committed');
    expect(() =>
      submit(host, session, 'x'.repeat(16 * 1024 + 1), {
        submissionId: 'too_large',
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONTRACT_INVALID' }));

    // CRLF expands the raw bytes; the limit applies to the normalized body.
    const crlf = 'y\r\n'.repeat(4000); // 6,000 normalized bytes
    expect(
      submit(host, session, crlf, { submissionId: 'crlf' }).status,
    ).toBe('committed');
    const page = host.listPage(session, { scope: scopeA, limit: 10 });
    const crlfEntry = page.entries.find(
      (entry) =>
        entry.contentState === 'visible' &&
        entry.content.kind === 'comment' &&
        entry.content.body.format === 'plain' &&
        entry.content.body.text.startsWith('y'),
    );
    expect(crlfEntry).toBeDefined();
  });


  it('counts identifiers by Unicode code point, matching the wire contract', () => {
    const session = openSession(host);
    const emoji = '\u{1F600}';
    const maxId = emoji.repeat(256);
    expect(
      submit(host, session, 'emoji id', { submissionId: maxId }).status,
    ).toBe('committed');
    expect(() =>
      submit(host, session, 'emoji id', {
        submissionId: emoji.repeat(257),
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONTRACT_INVALID' }));

    const eventType = '\u{1F4CC}'.repeat(256);
    const entry = host.ingestSourceEvent({
      scope: scopeA,
      sourceName: 'trusted-source',
      sourceEventId: 'emoji-event-type',
      family: 'activity',
      eventType,
      audience: 'participants',
      actor: { kind: 'system', label: 'System' },
      summary: 'emoji event type',
      content: { kind: 'activity' },
    });
    expect(entry.entryId).toBeTypeOf('string');
    expect(() =>
      host.ingestSourceEvent({
        scope: scopeA,
        sourceName: 'trusted-source',
        sourceEventId: 'emoji-event-type-too-long',
        family: 'activity',
        eventType: '\u{1F4CC}'.repeat(257),
        audience: 'participants',
        actor: { kind: 'system', label: 'System' },
        summary: 'too long',
        content: { kind: 'activity' },
      }),
    ).toThrowError(expect.objectContaining({ code: 'CONTRACT_INVALID' }));
    const page = host.listPage(session, { scope: scopeA, limit: 10 });
    assertPageValid(page, scopeA);
    expect(page.entries.some((item) => item.eventType === eventType)).toBe(true);
  });

  it('accepts strictly valid years 0000..0099 and rejects invalid calendar days', () => {
    const session = openSession(host);
    const add = (sourceEventId: string, occurredAt: string) =>
      host.ingestSourceEvent({
        scope: scopeA,
        sourceName: 'trusted-source',
        sourceEventId,
        family: 'activity',
        eventType: 'record.created',
        audience: 'participants',
        actor: { kind: 'system', label: 'System' },
        summary: 'dated',
        occurredAt,
        content: { kind: 'activity' },
      });
    add('year-0000', '0000-02-29T00:00:00.000Z');
    add('year-0099', '0099-12-31T23:59:59.999Z');
    expect(() =>
      add('year-0100', '0100-02-29T00:00:00.000Z'),
    ).toThrowError(expect.objectContaining({ code: 'CONTRACT_INVALID' }));
    expect(() =>
      add('feb-31', '2026-02-31T00:00:00.000Z'),
    ).toThrowError(expect.objectContaining({ code: 'CONTRACT_INVALID' }));
    const page = host.listPage(session, { scope: scopeA, limit: 10 });
    assertPageValid(page, scopeA);
    expect(
      page.entries.map((entry) => entry.occurredAt).filter(Boolean),
    ).toEqual([
      '0099-12-31T23:59:59.999Z',
      '0000-02-29T00:00:00.000Z',
    ]);
  });

  it('rejects prototype-polluting JSON without invoking setters', () => {
    const session = openSession(host);
    const payload = JSON.parse(
      '{"scope":{"tenantId":"tenant_a","subject":{"type":"incident","id":"INC-1"}},"submissionId":"pollute","audience":"participants","body":{"format":"plain","text":"x"},"__proto__":{"polluted":true}}',
    ) as unknown;
    expect(() =>
      host.submitComment(session, payload as never),
    ).toThrowError(expect.objectContaining({ code: 'CONTRACT_INVALID' }));
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it('does not convert an access request error into a logical rejection', () => {
    const readOnly = openSession(
      host,
      viewerA,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: [],
        viewResults: true,
      }),
    );
    expect(() => submit(host, readOnly, 'hello')).toThrowError(
      expect.objectContaining({ code: 'ACCESS_DENIED' }),
    );
    expect(dbCounts(databasePath(directory)).submissions).toBe(0);
    expect(
      host.getSubmissionStatus(readOnly, {
        scope: scopeA,
        submissionId: 'submission_1',
      }),
    ).toEqual({ status: 'unknown' });

    host.updateAccess(
      readOnly,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      }),
    );
    const committed = submit(host, readOnly, 'hello');
    expect(committed.status).toBe('committed');
    expect(dbCounts(databasePath(directory)).entries).toBe(1);
  });
});

  it('rejects an internal-audience post without that capability (A07)', () => {
    const participant = openSession(
      host,
      viewerA,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      }),
    );
    expect(() =>
      submit(host, participant, 'internal attempt', { audience: 'internal' }),
    ).toThrowError(expect.objectContaining({ code: 'ACCESS_DENIED' }));
    expect(dbCounts(databasePath(directory)).entries).toBe(0);
    expect(dbCounts(databasePath(directory)).submissions).toBe(0);
  });

describe('reference host: terminal results and permission separation (C06/C08)', () => {
  it('returns the saved terminal result after posting permission is lost', () => {
    const session = openSession(host);
    const committed = submit(host, session, 'kept');
    expect(committed.status).toBe('committed');

    host.updateAccess(
      session,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: [],
        viewResults: true,
      }),
    );
    expect(submit(host, session, 'kept')).toEqual(committed);
    expect(
      host.getSubmissionStatus(session, {
        scope: scopeA,
        submissionId: 'submission_1',
      }),
    ).toEqual(committed);
    expect(dbCounts(databasePath(directory)).entries).toBe(1);

    host.updateAccess(
      session,
      accessFor(scopeA.subject, {
        read: ['participants'],
        comment: [],
        viewResults: false,
      }),
    );
    expect(() => submit(host, session, 'kept')).toThrowError(
      expect.objectContaining({ code: 'ACCESS_DENIED' }),
    );
    expect(() =>
      host.getSubmissionStatus(session, {
        scope: scopeA,
        submissionId: 'submission_1',
      }),
    ).toThrowError(expect.objectContaining({ code: 'ACCESS_DENIED' }));
  });

  it('treats result viewing as independent from read and posting grants', () => {
    const resultOnly = openSession(
      host,
      viewerA,
      accessFor(scopeA.subject, {
        read: [],
        comment: ['participants'],
        viewResults: true,
      }),
    );
    const committed = submit(host, resultOnly, 'result only');
    expect(committed.status).toBe('committed');
    expect(() =>
      host.listPage(resultOnly, { scope: scopeA, limit: 10 }),
    ).toThrowError(expect.objectContaining({ code: 'ACCESS_DENIED' }));
    expect(
      host.getSubmissionStatus(resultOnly, {
        scope: scopeA,
        submissionId: 'submission_1',
      }),
    ).toEqual(committed);
  });

  it('keeps a committed key forever and never silently re-executes it', () => {
    const session = openSession(host);
    const committed = submit(host, session, 'forever');
    expect(committed.status).toBe('committed');
    const row = (() => {
      const db = new DatabaseSync(databasePath(directory));
      try {
        return db
          .prepare(
            'SELECT status, payload_fingerprint FROM timeline_submission',
          )
          .get() as { status: string; payload_fingerprint: string };
      } finally {
        db.close();
      }
    })();
    expect(row.status).toBe('committed');
    expect(row.payload_fingerprint).toHaveLength(64);
    expect(submit(host, session, 'forever')).toEqual(committed);
    expect(() =>
      submit(host, session, 'different'),
    ).toThrowError(expect.objectContaining({ code: 'IDEMPOTENCY_CONFLICT' }));
  });

  it('recovers a result saved under a larger old body limit after a stricter restart', () => {
    const session = openSession(host);
    const text = 'z'.repeat(10 * 1024);
    const committed = submit(host, session, text);
    expect(committed.status).toBe('committed');
    host.close();

    host = createHost({
      databasePath: databasePath(directory),
      plainTextBytesMax: 1024,
    });
    const restarted = openSession(host);
    // Existing key: compare the saved fingerprint first, then re-check result
    // viewing. The new, stricter acceptance limit applies only to new keys.
    expect(submit(host, restarted, text)).toEqual(committed);
    expect(
      host.getSubmissionStatus(restarted, {
        scope: scopeA,
        submissionId: 'submission_1',
      }),
    ).toEqual(committed);
    expect(dbCounts(databasePath(directory)).entries).toBe(1);

    expect(() =>
      submit(host, restarted, text, { submissionId: 'new-under-limit' }),
    ).toThrowError(expect.objectContaining({ code: 'CONTRACT_INVALID' }));
  }, 20_000);

  it('persists a logical policy rejection as a terminal result without an entry', () => {
    const localDirectory = makeTempDir();
    const local = createHost({
      databasePath: databasePath(localDirectory),
      evaluateSubmission: ({ body }) =>
        body.text === 'blocked'
          ? { code: 'POLICY', message: 'The host policy rejected this note.' }
          : null,
    });
    try {
      const session = openSession(local);
      const first = submit(local, session, 'blocked');
      expect(first).toEqual({
        status: 'rejected',
        code: 'POLICY',
        message: 'The host policy rejected this note.',
      });
      expect(dbCounts(databasePath(localDirectory))).toEqual({
        entries: 0,
        submissions: 1,
        outbox: 1,
        position: 0,
      });
      expect(submit(local, session, 'blocked')).toEqual(first);
      expect(() =>
        submit(local, session, 'not blocked'),
      ).toThrowError(expect.objectContaining({ code: 'IDEMPOTENCY_CONFLICT' }));
      expect(
        local.getSubmissionStatus(session, {
          scope: scopeA,
          submissionId: 'submission_1',
        }),
      ).toEqual(first);
    } finally {
      local.close();
      removeTempDir(localDirectory);
    }
  });

  it('does not echo the body through a policy rejection message', () => {
    const localDirectory = makeTempDir();
    const local = createHost({
      databasePath: databasePath(localDirectory),
      evaluateSubmission: ({ body }) => ({
        code: 'POLICY',
        message: `rejected: ${body.text}`,
      }),
    });
    try {
      const session = openSession(local);
      const secret = 'super-secret-body-text';
      const result = submit(local, session, secret);
      expect(result.status).toBe('rejected');
      if (result.status !== 'rejected') {
        throw new Error('expected rejected');
      }
      expect(result.message).not.toContain(secret);
      expect(result.message.length).toBeGreaterThan(0);
    } finally {
      local.close();
      removeTempDir(localDirectory);
    }
  });

  it('persists a committed result across restart for lost-response recovery (C04)', () => {
    const first = openSession(host);
    const committed = submit(host, first, 'persisted');
    expect(committed.status).toBe('committed');
    host.close();

    host = createHost({ databasePath: databasePath(directory) });
    const second = openSession(host);
    expect(
      host.getSubmissionStatus(second, {
        scope: scopeA,
        submissionId: 'submission_1',
      }),
    ).toEqual(committed);
    expect(submit(host, second, 'persisted')).toEqual(committed);
    const page = host.listPage(second, { scope: scopeA, limit: 10 });
    expect(page.entries).toHaveLength(1);
  }, 20_000);

  it('returns unknown for another scope and access-denied for another tenant', () => {
    const access = {
      scopes: [
        {
          subject: scopeA.subject,
          read: ['participants'] as const,
          comment: ['participants'] as const,
          viewResults: true,
        },
        {
          subject: scopeB.subject,
          read: ['participants'] as const,
          comment: ['participants'] as const,
          viewResults: true,
        },
      ],
    };
    const session = openSession(host, viewerA, access);
    expect(submit(host, session, 'x').status).toBe('committed');
    expect(
      host.getSubmissionStatus(session, {
        scope: scopeB,
        submissionId: 'submission_1',
      }),
    ).toEqual({ status: 'unknown' });

    const foreign = host.createSession({
      viewer: {
        tenantId: 'tenant_b',
        viewerKey: viewerA.viewerKey,
        actor: { kind: 'user', label: 'Foreign' },
      },
      access: accessFor(scopeA.subject, {
        read: ['participants'],
        viewResults: true,
      }),
    });
    expect(() =>
      host.getSubmissionStatus(foreign, {
        scope: scopeA,
        submissionId: 'submission_1',
      }),
    ).toThrowError(expect.objectContaining({ code: 'ACCESS_DENIED' }));
  });
});

describe('reference host: transaction atomicity and failure injection', () => {
  it('rolls back position, entry, submission and outbox on an injected failure', () => {
    const failingDirectory = makeTempDir();
    const failing = createHost({
      databasePath: databasePath(failingDirectory),
      faults: { throwAfterEntryInsert: true },
    });
    try {
      const session = openSession(failing);
      expect(() => submit(failing, session, 'will fail')).toThrowError(
        expect.objectContaining({ code: 'UNAVAILABLE' }),
      );
      expect(dbCounts(databasePath(failingDirectory))).toEqual({
        entries: 0,
        submissions: 0,
        outbox: 1, // the session's access.changed notification only
        position: 0,
      });
    } finally {
      failing.close();
    }

    // The same key can be used cleanly by a new process after the rollback.
    const retry = createHost({ databasePath: databasePath(failingDirectory) });
    try {
      const session = openSession(retry);
      expect(submit(retry, session, 'will fail').status).toBe('committed');
    } finally {
      retry.close();
      removeTempDir(failingDirectory);
    }
  });

  it('rolls back a source entry and dedup key after a dedup failure', () => {
    const failingDirectory = makeTempDir();
    const failing = createHost({
      databasePath: databasePath(failingDirectory),
      faults: { throwAfterDedupInsert: true },
    });
    try {
      expect(() =>
        failing.ingestSourceEvent({
          scope: scopeA,
          sourceName: 'trusted',
          sourceEventId: 'evt-1',
          family: 'activity',
          eventType: 'record.created',
          audience: 'participants',
          actor: { kind: 'system', label: 'System' },
          summary: 'created',
          content: { kind: 'activity' },
        }),
      ).toThrowError(expect.objectContaining({ code: 'UNAVAILABLE' }));
      expect(dbCounts(databasePath(failingDirectory))).toEqual({
        entries: 0,
        submissions: 0,
        outbox: 0,
        position: 0,
      });
    } finally {
      failing.close();
    }
    const retry = createHost({ databasePath: databasePath(failingDirectory) });
    try {
      const first = retry.ingestSourceEvent({
        scope: scopeA,
        sourceName: 'trusted',
        sourceEventId: 'evt-1',
        family: 'activity',
        eventType: 'record.created',
        audience: 'participants',
        actor: { kind: 'system', label: 'System' },
        summary: 'created',
        content: { kind: 'activity' },
      });
      expect(first.deduped).toBe(false);
    } finally {
      retry.close();
      removeTempDir(failingDirectory);
    }
  });

  it('rolls back a redaction and its notification together', () => {
    const failingDirectory = makeTempDir();
    const failing = createHost({
      databasePath: databasePath(failingDirectory),
      faults: { throwAfterRedaction: true },
    });
    try {
      const session = openSession(failing);
      const entry = failing.ingestSourceEvent({
        scope: scopeA,
        sourceName: 'trusted',
        sourceEventId: 'redact-me',
        family: 'activity',
        eventType: 'record.created',
        audience: 'participants',
        actor: { kind: 'system', label: 'System' },
        summary: 'created',
        content: { kind: 'activity' },
      });
      expect(() =>
        failing.redactEntry({
          scope: scopeA,
          entryId: entry.entryId,
          mode: 'redacted',
        }),
      ).toThrowError(expect.objectContaining({ code: 'UNAVAILABLE' }));
      const page = failing.listPage(session, { scope: scopeA, limit: 10 });
      expect(page.entries[0]?.contentState).toBe('visible');
      expect(page.entries[0]?.projectionVersion).toBe(1);
    } finally {
      failing.close();
      removeTempDir(failingDirectory);
    }
  });
});
