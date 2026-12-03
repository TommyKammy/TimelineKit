import { describe, expect, it } from 'vitest';
import * as conversationValidators from '../packages/core/src/v2/conversation/index.js';
import * as v2Validators from '../packages/core/src/v2/index.js';
import * as editValidators from '../packages/core/src/v2/edits/index.js';
import { createServer } from '../examples/host/src/index.js';
import { createConversationHttpClient } from '../examples/host/src/conversation-http-client.js';
import {
  cookieHeader,
  createHost,
  databasePath,
  makeTempDir,
  openSession,
  removeTempDir,
  scopeA,
} from './fixtures/host-test-helpers.js';

describe('M7 conversation browser client against the reference HTTP host', () => {
  it('streams committed changes and performs scoped reaction, marker and read operations', async () => {
    const dir = makeTempDir();
    const host = createHost({
      databasePath: databasePath(dir),
      conversationValidators,
      v2Validators,
      editValidators,
    });
    const server = await createServer({ host, port: 0 });
    const controller = new AbortController();
    try {
      const session = openSession(host);
      const seed = host.submitComment(session, {
        scope: scopeA,
        submissionId: 'client-seed',
        audience: 'participants',
        body: { format: 'plain', text: 'seed' },
      });
      if (seed.status !== 'committed') throw Error('seed failed');
      const surface = { kind: 'main' as const };
      const direct = host.conversationSnapshot(session, {
        scope: scopeA,
        surface,
        limit: 30,
      });
      let loseReplyResponse = false;
      const fetchImpl: typeof fetch = async (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set('cookie', cookieHeader(session));
        headers.set('origin', server.url);
        const response = await fetch(input, { ...init, headers });
        if (
          loseReplyResponse &&
          new URL(String(input)).pathname.endsWith('/replies')
        ) {
          loseReplyResponse = false;
          await response.body?.cancel();
          throw Error('response lost');
        }
        return response;
      };
      const client = createConversationHttpClient({
        scope: scopeA,
        accessVersion: direct.sync.page.accessVersion,
        csrfToken: session.csrfToken,
        baseUrl: server.url,
        fetchImpl,
      });
      const snapshot = await client.snapshot(surface, null, controller.signal);
      expect(snapshot.sync.page.entries).toHaveLength(1);
      let opened!: () => void;
      const ready = new Promise<void>((resolve) => {
        opened = resolve;
      });
      let seen = '';
      const streaming = client.stream(surface, snapshot.sync.checkpoint, {
        signal: controller.signal,
        onOpen: opened,
        onFrame: (frame) => {
          seen = JSON.stringify(frame);
          return { status: 'stop' };
        },
      });
      await ready;
      host.submitComment(session, {
        scope: scopeA,
        submissionId: 'client-change',
        audience: 'participants',
        body: { format: 'plain', text: 'live message' },
      });
      await streaming;
      expect(seen).toContain('live message');
      await client.snapshot(surface, null, controller.signal);
      const reaction = {
        schemaVersion: 2 as const,
        scope: scopeA,
        surface,
        operationId: 'client-reaction',
        targetId: seed.receipt.entryId,
        emoji: '👍' as const,
        active: true,
      };
      expect((await client.reaction(reaction, controller.signal)).status).toBe(
        'committed',
      );
      expect(
        (
          await client.reactionStatus(
            {
              schemaVersion: 2,
              scope: scopeA,
              surface,
              operationId: reaction.operationId,
              targetId: reaction.targetId,
            },
            controller.signal,
          )
        ).status,
      ).toBe('committed');
      const marker = await client.marker(
        {
          schemaVersion: 2,
          scope: scopeA,
          surface,
          targetId: seed.receipt.entryId,
        },
        controller.signal,
      );
      expect(
        (
          await client.markRead(
            {
              schemaVersion: 2,
              scope: scopeA,
              surface,
              operationId: 'client-read',
              marker: marker.marker,
            },
            controller.signal,
          )
        ).status,
      ).toBe('committed');
      expect(
        (
          await client.markReadStatus(
            {
              schemaVersion: 2,
              scope: scopeA,
              surface,
              operationId: 'client-read',
            },
            controller.signal,
          )
        ).status,
      ).toBe('committed');
      const thread = {
        kind: 'thread' as const,
        rootId: seed.receipt.entryId,
        audience: 'participants' as const,
      };
      await client.snapshot(thread, null, controller.signal);
      const command = {
        schemaVersion: 2 as const,
        scope: scopeA,
        rootId: thread.rootId,
        audience: thread.audience,
        submissionId: 'client-reply',
        body: { format: 'plain' as const, text: 'thread reply' },
        attachments: [],
        mentions: [],
      };
      loseReplyResponse = true;
      await expect(client.reply(command, controller.signal)).rejects.toThrow(
        'response lost',
      );
      const replyResult = await client.replyStatus(
        {
          schemaVersion: 2,
          scope: scopeA,
          rootId: thread.rootId,
          audience: thread.audience,
          submissionId: command.submissionId,
        },
        controller.signal,
      );
      expect(replyResult.status.status).toBe('committed');
      if (replyResult.status.status !== 'committed')
        throw Error('reply failed');
      const anchored = await client.snapshot(
        thread,
        replyResult.status.receipt.entryId,
        controller.signal,
      );
      expect(anchored.anchorId).toBe(replyResult.status.receipt.entryId);
      expect(
        (
          await client.replyStatus(
            {
              schemaVersion: 2,
              scope: scopeA,
              rootId: thread.rootId,
              audience: thread.audience,
              submissionId: command.submissionId,
            },
            controller.signal,
          )
        ).status.status,
      ).toBe('committed');
      client.clear();
    } finally {
      controller.abort();
      await server.close();
      host.close();
      removeTempDir(dir);
    }
  }, 15000);
});
