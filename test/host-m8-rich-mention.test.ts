import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import * as conversationValidators from '../packages/core/src/v2/conversation/index.js';
import * as v2Validators from '../packages/core/src/v2/index.js';
import {
  listEligibleMentionNotifications,
  markMentionHandedOff,
} from '../examples/host/src/mention-directory.js';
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

describe('M8 rich reply and mention flow', () => {
  it('finds an authorized rich reply, advances only explicit thread read, and hands off one mention intent', async () => {
    const dir = makeTempDir(),
      dbPath = databasePath(dir);
    const host = createHost({
      databasePath: dbPath,
      conversationValidators,
      v2Validators,
    });
    const server = await createServer({ host, port: 0 });
    try {
      const alice = openSession(host),
        bob = openSession(host, viewerB);
      host.provisionMentionUser({
        tenantId: scopeA.tenantId,
        viewerKey: viewerB.viewerKey,
        label: 'Bob',
        active: true,
      });
      const root = host.submitComment(alice, {
        scope: scopeA,
        submissionId: 'm8-rich-root',
        audience: 'participants',
        body: { format: 'plain', text: 'root' },
      });
      if (root.status !== 'committed') throw Error('root failed');
      const surface = {
        kind: 'thread' as const,
        rootId: root.receipt.entryId,
        audience: 'participants' as const,
      };
      const post = (viewer: typeof alice, route: string, payload: unknown) =>
        fetch(`${server.url}/api/v2/timeline/${route}`, {
          method: 'POST',
          headers: {
            cookie: cookieHeader(viewer),
            origin: server.url,
            'x-timeline-csrf': viewer.csrfToken,
            'content-type': 'application/json',
          },
          body: JSON.stringify(payload),
        });
      const ok = async (response: Promise<Response>) => {
        const result = await response;
        expect(result.status).toBe(200);
        return (await result.json()) as any;
      };
      const text = 'uniquecoral @Bob';
      const body = {
        format: 'structured',
        codec: 'timelinekit.richtext',
        formatVersion: 1,
        data: {
          blocks: [
            {
              type: 'paragraph',
              children: [{ type: 'text', text, marks: [{ type: 'bold' }] }],
            },
          ],
        },
        plainText: text,
      };
      const submission = {
        schemaVersion: 2,
        scope: scopeA,
        rootId: surface.rootId,
        audience: surface.audience,
        submissionId: 'm8-rich-reply',
        body,
        attachments: [],
        mentions: [
          { userId: viewerB.viewerKey, label: 'Bob', start: 12, end: 16 },
        ],
      };
      expect(
        (await ok(post(alice, 'reply-reservations', submission))).status.status,
      ).toBe('pending');
      const result = await ok(post(alice, 'replies', submission));
      expect(result.status.status).toBe('committed');
      const entryId = result.status.receipt.entryId as string;
      const query = new URLSearchParams({
        tenantId: scopeA.tenantId,
        subjectType: scopeA.subject.type,
        subjectId: scopeA.subject.id,
        surface: 'thread',
        rootId: surface.rootId,
        audience: surface.audience,
        limit: '30',
      });
      const snapshot = async () =>
        ok(
          fetch(
            `${server.url}/api/v2/timeline/conversation-snapshot?${query}`,
            { headers: { cookie: cookieHeader(bob) } },
          ),
        );
      const before = await snapshot();
      expect(before.read.unread).toBe(1);
      expect(before.read.firstUnreadEntryId).toBe(entryId);
      let found: any;
      for (let n = 0; n < 40; n++) {
        found = await ok(
          post(bob, 'search', {
            schemaVersion: 2,
            scope: scopeA,
            query: 'uniquecoral',
            cursor: null,
          }),
        );
        if (found.status === 'ok') break;
        await delay(50);
      }
      expect(found.status).toBe('ok');
      expect(found.results).toContainEqual(
        expect.objectContaining({ entryId, parentEntryId: surface.rootId }),
      );
      expect((await snapshot()).read.unread).toBe(1);
      const marker = await ok(
        post(bob, 'read-markers', {
          schemaVersion: 2,
          scope: scopeA,
          surface,
          targetId: entryId,
        }),
      );
      const marked = await ok(
        post(bob, 'read-commands', {
          schemaVersion: 2,
          scope: scopeA,
          surface,
          operationId: 'm8-read',
          marker: marker.marker,
        }),
      );
      expect(marked.read.unread).toBe(0);
      expect((await snapshot()).read.unread).toBe(0);
      const db = new DatabaseSync(dbPath);
      try {
        const eligible = listEligibleMentionNotifications(db, { limit: 10 });
        expect(eligible).toHaveLength(1);
        expect(eligible[0]).toMatchObject({
          entryId,
          targetViewerKey: viewerB.viewerKey,
        });
        db.exec('BEGIN IMMEDIATE');
        try {
          expect(
            markMentionHandedOff(db, {
              ...eligible[0]!,
              at: new Date().toISOString(),
            }),
          ).toBe(true);
          expect(
            markMentionHandedOff(db, {
              ...eligible[0]!,
              at: new Date().toISOString(),
            }),
          ).toBe(false);
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
        expect(listEligibleMentionNotifications(db, { limit: 10 })).toEqual([]);
      } finally {
        db.close();
      }
    } finally {
      await server.close();
      host.close();
      removeTempDir(dir);
    }
  }, 15000);
});
