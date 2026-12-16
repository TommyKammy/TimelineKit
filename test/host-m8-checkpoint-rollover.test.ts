import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import * as conversation from '../packages/core/src/v2/conversation/index.js';
import * as v2 from '../packages/core/src/v2/index.js';
import { createServer } from '../examples/host/src/index.js';
import {
  cookieHeader,
  createHost,
  databasePath,
  makeTempDir,
  openSession,
  removeTempDir,
  scopeA,
  viewerB,
} from './fixtures/host-test-helpers.js';

async function nextFrame(response: Response) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let data = '';
  try {
    for (;;) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(Error('stream timeout')), 4000);
        }),
      ]).finally(() => {
        if (timeout) clearTimeout(timeout);
      });
      if (result.done) throw Error('stream ended');
      data += decoder.decode(result.value, { stream: true });
      const end = data.indexOf('\n\n');
      if (end >= 0) {
        const record = data.slice(0, end);
        const line = record
          .split('\n')
          .find((item) => item.startsWith('data: '));
        if (line)
          return JSON.parse(line.slice(6)) as conversation.ConversationFrame;
        data = data.slice(end + 2);
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

describe('M8 conversation checkpoint rollover', () => {
  it('prunes 24-hour history, resumes a recent applied token, and resnapshots an expired token', async () => {
    const dir = makeTempDir(),
      path = databasePath(dir),
      day = 24 * 60 * 60 * 1000;
    let now = Date.now();
    let host = createHost({
      databasePath: path,
      now: () => now,
      sessionTtlMs: 3 * day,
      conversationValidators: conversation,
      v2Validators: v2,
    });
    let server = await createServer({ host, port: 0 });
    let alice = openSession(host),
      bob = openSession(host, viewerB);
    const query = new URLSearchParams({
      tenantId: scopeA.tenantId,
      subjectType: scopeA.subject.type,
      subjectId: scopeA.subject.id,
      surface: 'main',
    });
    const snapshot = async (session: typeof alice) => {
      const response = await fetch(
        `${server.url}/api/v2/timeline/conversation-snapshot?${query}`,
        { headers: { cookie: cookieHeader(session) } },
      );
      expect(response.status).toBe(200);
      const parsed = conversation.initializeConversation(
        await response.json(),
        1,
      );
      if (!parsed.ok) throw Error('invalid snapshot');
      return parsed.value;
    };
    const open = async (session: typeof alice, checkpoint: string) => {
      const params = new URLSearchParams(query);
      params.set('checkpoint', checkpoint);
      const response = await fetch(
        `${server.url}/api/v2/timeline/conversation-stream?${params}`,
        {
          headers: { cookie: cookieHeader(session) },
          signal: AbortSignal.timeout(5000),
        },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toMatch(
        /^text\/event-stream/,
      );
      return response;
    };
    const write = (id: string, text: string) =>
      host.submitComment(alice, {
        scope: scopeA,
        submissionId: id,
        audience: 'participants',
        body: { format: 'plain', text },
      });
    try {
      const initial = await snapshot(alice);
      if (initial.phase !== 'live') throw Error('invalid initial');
      const old = initial.sync.checkpoint;
      write('rollover-first', 'first message');
      const first = await nextFrame(await open(alice, old));
      expect(first.kind).toBe('conversation_delta');
      const firstState = conversation.applyConversationFrame(initial, first, 1);
      if (firstState.phase !== 'live') throw Error('first delta not applied');
      now += 23 * 60 * 60 * 1000;
      write('rollover-second', 'second message');
      const next = await nextFrame(
        await open(alice, firstState.sync.checkpoint),
      );
      const recent = conversation.applyConversationFrame(firstState, next, 1);
      if (recent.phase !== 'live') throw Error('recent delta not applied');
      const bobSnapshot = await snapshot(bob);
      if (bobSnapshot.phase !== 'live') throw Error('invalid Bob snapshot');
      now += 60 * 60 * 1000 + 60_000;
      await server.close();
      host.close();
      host = createHost({
        databasePath: path,
        now: () => now,
        sessionTtlMs: 3 * day,
        conversationValidators: conversation,
        v2Validators: v2,
      });
      server = await createServer({ host, port: 0 });
      alice = openSession(host);
      bob = openSession(host, viewerB);
      await new Promise<void>((resolve) => queueMicrotask(resolve));
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        expect(
          db
            .prepare(
              'SELECT COUNT(*) AS count FROM timeline_conversation_journal',
            )
            .get(),
        ).toMatchObject({ count: 0 });
        expect(
          db
            .prepare(
              'SELECT token FROM timeline_conversation_checkpoint WHERE token=?',
            )
            .get(old),
        ).toBeUndefined();
        expect(
          db
            .prepare(
              'SELECT token FROM timeline_conversation_checkpoint WHERE token=?',
            )
            .get(recent.sync.checkpoint),
        ).toBeDefined();
      } finally {
        db.close();
      }
      const expired = await nextFrame(await open(alice, old));
      expect(expired).toEqual({
        schemaVersion: 2,
        kind: 'conversation_reset',
        reason: 'expired',
      });
      const crossViewer = await nextFrame(
        await open(bob, recent.sync.checkpoint),
      );
      expect(crossViewer).toEqual({
        schemaVersion: 2,
        kind: 'conversation_reset',
        reason: 'expired',
      });
      const refreshed = await snapshot(alice);
      expect(refreshed.phase).toBe('live');
      expect(
        JSON.stringify(conversation.visibleConversation(refreshed)),
      ).toContain('second message');
      const bobLive = await open(bob, bobSnapshot.sync.checkpoint);
      write('rollover-third', 'third message');
      const [bobFrame, aliceFrame] = await Promise.all([
        nextFrame(bobLive),
        nextFrame(await open(alice, recent.sync.checkpoint)),
      ]);
      expect(bobFrame.kind).toBe('conversation_delta');
      expect(aliceFrame.kind).toBe('conversation_delta');
      const resumed = conversation.applyConversationFrame(
        recent,
        aliceFrame,
        1,
      );
      expect(resumed.phase).toBe('live');
      expect(
        JSON.stringify(conversation.visibleConversation(resumed)),
      ).toContain('third message');
      expect(
        conversation.applyConversationFrame(bobSnapshot, bobFrame, 1).phase,
      ).toBe('live');
    } finally {
      await server.close();
      host.close();
      removeTempDir(dir);
    }
  }, 15000);
});

it('rolls over 1,000 independent conversation views without evicting another viewer or the active page', () => {
  const dir = makeTempDir(), path = databasePath(dir);
  const now = Date.now();
  const host = createHost({ databasePath: path, now: () => now, conversationValidators: conversation, v2Validators: v2 });
  const db = new DatabaseSync(path);
  try {
    const alice = openSession(host), bob = openSession(host, viewerB);
    const input = { scope: scopeA, surface: { kind: 'main' as const }, limit: 1 };
    for (const id of ['one', 'two', 'three']) {
      expect(host.submitComment(alice, {
        scope: scopeA, submissionId: id, audience: 'participants', body: { format: 'plain', text: id },
      }).status).toBe('committed');
    }
    const snapshot = (user: typeof alice) => host.conversationSnapshot(user, input).sync.page.nextCursor!;
    const other = snapshot(bob), first = snapshot(alice);
    // Populate abandoned views with exactly the same expiry as the active one.
    db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<999)
      INSERT INTO timeline_conversation_cursor
      SELECT 'token-'||i,tenant_id,viewer_key,scope_key,surface_kind,root_id,audience,
        access_version,'view-'||i,upper_position,before_position,expires_at_ms
      FROM timeline_conversation_cursor CROSS JOIN seq WHERE token=?`).run(first);
    const newest = snapshot(alice);
    const page = (cursor: string) => host.conversationPage(alice, { ...input, cursor });
    expect(() => page(first)).toThrow(expect.objectContaining({ code: 'CURSOR_EXPIRED' }));
    const result = page(newest);
    expect(result.page.page.nextCursor).toBeTruthy();
    expect(page(newest)).toEqual(result);
    expect(host.conversationPage(bob, { ...input, cursor: other }).page.page.entries).toHaveLength(1);
    expect(db.prepare('SELECT max(n) AS n FROM (SELECT COUNT(*) n FROM timeline_conversation_cursor GROUP BY viewer_key)').get())
      .toMatchObject({ n: 1000 });
  } finally {
    db.close();
    host.close();
    removeTempDir(dir);
  }
});
