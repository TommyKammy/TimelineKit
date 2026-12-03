import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import * as attachmentValidators from '../packages/core/src/v2/attachments/index.js';
import { createServer } from '../examples/host/src/index.js';
import {
  accessFor,
  cookieHeader,
  createHost,
  databasePath,
  makeTempDir,
  openSession,
  removeTempDir,
  scopeA,
  viewerB,
} from './fixtures/host-test-helpers.js';

describe('M8 upload revocation during scan', () => {
  it('rejects a paused scan and refuses the same attachment after access is revoked and restored', async () => {
    const dir = makeTempDir();
    const dbPath = databasePath(dir);
    const blobs = new Map<string, Uint8Array>();
    const storage = {
      acquire(key: string) {
        if (blobs.has(key)) throw Error('duplicate');
        blobs.set(key, new Uint8Array());
        return {
          async writeAndSync(bytes: Uint8Array) {
            if (blobs.has(key)) blobs.set(key, Uint8Array.from(bytes));
          },
          async close() {},
        };
      },
      async read(key: string) {
        const value = blobs.get(key);
        if (!value) throw Error('missing');
        return value;
      },
      async delete(key: string) {
        blobs.delete(key);
      },
    };
    let release!: () => void, started!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const scanning = new Promise<void>((resolve) => {
      started = resolve;
    });
    const host = createHost({
      databasePath: dbPath,
      attachmentStorage: storage,
      attachmentScanner: {
        async scan() {
          started();
          await gate;
          return 'clean';
        },
      },
      attachmentValidators,
    });
    const alice = openSession(host);
    const observer = openSession(host, viewerB);
    const server = await createServer({ host, port: 0 });
    const scopeQuery = 'tenantId=tenant_a&subjectType=incident&subjectId=INC-1';
    const query = scopeQuery + '&audience=participants';
    const headers = {
      cookie: cookieHeader(alice),
      origin: server.url,
      'x-timeline-csrf': alice.csrfToken,
    };
    const file = { name: 'scan.txt', mimeType: 'text/plain', size: 1 };
    try {
      const createdResponse = await fetch(
        `${server.url}/api/v2/timeline/uploads`,
        {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            schemaVersion: 2,
            scope: scopeA,
            audience: 'participants',
            file,
          }),
        },
      );
      expect(createdResponse.status).toBe(200);
      const created = (await createdResponse.json()) as {
        uploadId: string;
        status: string;
      };
      expect(created.status).toBe('awaiting_upload');
      const upload = fetch(
        `${server.url}/api/v2/timeline/uploads/${created.uploadId}?${query}`,
        { method: 'PUT', headers, body: 'x' },
      );
      await scanning;
      host.updateAccess(alice, { scopes: [] });
      const submission = {
        schemaVersion: 2,
        scope: scopeA,
        audience: 'participants',
        submissionId: 'revoked-scan',
        body: { format: 'plain', text: 'hidden pending post' },
        attachments: [{ uploadId: created.uploadId, ...file }],
        mentions: [],
      };
      const send = (route: string) =>
        fetch(`${server.url}/api/v2/timeline/${route}`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(submission),
        });
      expect((await send('attachment-reservations')).status).toBe(403);
      release();
      const uploadResponse = await upload;
      expect(uploadResponse.status).not.toBe(200);
      expect((await send('attachment-comments')).status).toBe(403);
      host.updateAccess(
        alice,
        accessFor(scopeA.subject, {
          read: ['participants'],
          comment: ['participants'],
        }),
      );
      const retried = await send('attachment-reservations');
      expect(retried.status).not.toBe(200);
      const resent = await send('attachment-comments');
      expect(await resent.json()).toMatchObject({ status: { status: 'unknown' } });
      const visible = await fetch(`${server.url}/api/timeline?${scopeQuery}`, {
        headers: { cookie: cookieHeader(observer) },
      });
      expect(visible.status).toBe(200);
      expect(await visible.text()).not.toContain('hidden pending post');
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        expect(
          db
            .prepare('SELECT status FROM timeline_upload WHERE upload_id=?')
            .get(created.uploadId),
        ).toMatchObject({ status: 'rejected' });
        expect(
          db.prepare('SELECT * FROM timeline_attachment_commit').all(),
        ).toEqual([]);
        expect(db.prepare('SELECT * FROM timeline_entry').all()).toEqual([]);
      } finally {
        db.close();
      }
    } finally {
      release();
      await server.close();
      host.close();
      removeTempDir(dir);
    }
  }, 15000);
});
