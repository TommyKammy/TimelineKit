import { describe, expect, it } from "vitest";
import * as conversationValidators from "../packages/core/src/v2/conversation/index.js";
import * as v2Validators from "../packages/core/src/v2/index.js";
import * as editValidators from "../packages/core/src/v2/edits/index.js";
import { createServer } from "../examples/host/src/index.js";
import {
  accessFor,
  adminAccess,
  cookieHeader,
  createHost,
  databasePath,
  makeTempDir,
  openSession,
  removeTempDir,
  scopeA,
  scopeB,
  viewerB,
} from "./fixtures/host-test-helpers.js";

describe("conversation HTTP isolation", () => {
  it("fences replies, reactions and read receipts across tenant, scope, viewer and audience", async () => {
    const dir = makeTempDir();
    const host = createHost({
      databasePath: databasePath(dir),
      conversationValidators,
      v2Validators,
      editValidators,
    });
    const server = await createServer({ host, port: 0 });
    try {
      const author = openSession(host);
      const otherViewer = openSession(
        host,
        viewerB,
        adminAccess(scopeA.subject),
      );
      const noInternal = openSession(
        host,
        { ...viewerB, viewerKey: "participants-only" },
        accessFor(scopeA.subject, {
          read: ["participants"],
          comment: ["participants"],
        }),
      );
      const sibling = openSession(
        host,
        { ...viewerB, viewerKey: "sibling" },
        adminAccess(scopeB.subject),
      );
      const otherTenant = openSession(
        host,
        { ...viewerB, tenantId: "tenant_b", viewerKey: "tenant-b" },
        adminAccess(scopeA.subject),
      );
      const root = host.submitComment(author, {
        scope: scopeA,
        submissionId: "isolated-root",
        audience: "internal",
        body: { format: "plain", text: "private-root-isolation" },
      });
      if (root.status !== "committed") throw Error("root setup failed");
      const rootId = root.receipt.entryId;
      const surface = {
        kind: "thread" as const,
        rootId,
        audience: "internal" as const,
      };
      const post = async (
        session: typeof author,
        path: string,
        body: unknown,
      ) => {
        const response = await fetch(`${server.url}/api/v2/timeline/${path}`, {
          method: "POST",
          headers: {
            cookie: cookieHeader(session),
            origin: server.url,
            "x-timeline-csrf": session.csrfToken,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        });
        return {
          status: response.status,
          body: (await response.json()) as Record<string, any>,
        };
      };
      const get = async (
        session: typeof author,
        path: string,
        scope: typeof scopeA,
        extra: Record<string, string>,
      ) => {
        const query = new URLSearchParams({
          tenantId: scope.tenantId,
          subjectType: scope.subject.type,
          subjectId: scope.subject.id,
          ...extra,
        });
        const response = await fetch(
          `${server.url}/api/v2/timeline/${path}?${query}`,
          { headers: { cookie: cookieHeader(session), origin: server.url } },
        );
        return {
          status: response.status,
          body: (await response.json()) as Record<string, any>,
        };
      };
      const isolated = (result: {
        status: number;
        body: Record<string, any>;
      }) => {
        if (result.status === 200)
          expect(["unknown", "rejected"]).toContain(
            result.body.status?.status ?? result.body.status,
          );
        else expect([400, 403, 404, 409]).toContain(result.status);
        const wire = JSON.stringify(result.body);
        expect(wire).not.toContain(rootId);
        expect(wire).not.toContain(replyId);
        expect(wire).not.toContain("private-root-isolation");
        expect(wire).not.toContain("private-reply-isolation");
        expect(result.body.receipt).toBeUndefined();
        expect(result.body.aggregate).toBeUndefined();
        expect(result.body.read).toBeUndefined();
      };
      const reply = {
        schemaVersion: 2,
        scope: scopeA,
        rootId,
        audience: "internal",
        submissionId: "isolated-reply",
        body: { format: "plain", text: "private-reply-isolation" },
        attachments: [],
        mentions: [],
      };
      expect(
        (await post(author, "reply-reservations", reply)).body.status.status,
      ).toBe("pending");
      const committedReply = await post(author, "replies", reply);
      expect(committedReply.body.status.status).toBe("committed");
      const replyId = committedReply.body.status.receipt.entryId as string;
      const reaction = {
        schemaVersion: 2,
        scope: scopeA,
        surface,
        operationId: "isolated-reaction",
        targetId: replyId,
        emoji: "👍",
        active: true,
      };
      const committedReaction = await post(
        author,
        "reaction-commands",
        reaction,
      );
      expect(committedReaction.body.status).toBe("committed");
      const marker = await post(author, "read-markers", {
        schemaVersion: 2,
        scope: scopeA,
        surface,
        targetId: replyId,
      });
      expect(marker.status).toBe(200);
      const read = {
        schemaVersion: 2,
        scope: scopeA,
        surface,
        operationId: "isolated-read",
        marker: marker.body.marker,
      };
      const committedRead = await post(author, "read-commands", read);
      expect(committedRead.body.status).toBe("committed");
      const snapshot = host.conversationSnapshot(author, {
        scope: scopeA,
        surface,
        limit: 30,
      });
      const surfaceQuery = { surface: "thread", rootId, audience: "internal" };
      const stream = async (session: typeof author, scope: typeof scopeA) => {
        const query = new URLSearchParams({
          tenantId: scope.tenantId,
          subjectType: scope.subject.type,
          subjectId: scope.subject.id,
          ...surfaceQuery,
          checkpoint: snapshot.sync.checkpoint,
        });
        const controller = new AbortController();
        try {
          const response = await fetch(
            `${server.url}/api/v2/timeline/conversation-stream?${query}`,
            {
              headers: { cookie: cookieHeader(session), origin: server.url },
              signal: controller.signal,
            },
          );
          if (response.status !== 200)
            return { status: response.status, text: await response.text() };
          const reader = response.body!.getReader();
          let timer: ReturnType<typeof setTimeout> | undefined;
          const chunk = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(Error("stream timeout")), 4000);
            }),
          ]).finally(() => {
            if (timer) clearTimeout(timer);
          });
          return {
            status: response.status,
            text: new TextDecoder().decode(chunk.value),
          };
        } finally {
          controller.abort();
        }
      };
      const authorizedSnapshot = await get(
        otherViewer,
        "conversation-snapshot",
        scopeA,
        { ...surfaceQuery, limit: "30" },
      );
      expect(authorizedSnapshot.status).toBe(200);
      expect(JSON.stringify(authorizedSnapshot.body)).toContain(replyId);
      const authorizedMarker = await post(otherViewer, "read-markers", {
        schemaVersion: 2,
        scope: scopeA,
        surface,
        targetId: replyId,
      });
      expect(authorizedMarker.status).toBe(200);
      expect(authorizedMarker.body.marker).toBeTruthy();
      const checks = [
        { session: otherViewer, scope: scopeA },
        { session: noInternal, scope: scopeA },
        { session: sibling, scope: scopeB },
        { session: otherTenant, scope: { ...scopeA, tenantId: "tenant_b" } },
      ];
      for (const { session, scope } of checks) {
        if (session !== otherViewer) {
          isolated(
            await get(session, "conversation-snapshot", scope, {
              ...surfaceQuery,
              limit: "30",
            }),
          );
          isolated(
            await post(session, "read-markers", {
              schemaVersion: 2,
              scope,
              surface,
              targetId: replyId,
            }),
          );
        }
        isolated(
          await get(session, "reply-submissions/isolated-reply", scope, {
            rootId,
            audience: "internal",
          }),
        );
        isolated(
          await get(session, "reaction-operations/isolated-reaction", scope, {
            ...surfaceQuery,
            targetId: replyId,
          }),
        );
        isolated(
          await get(
            session,
            "read-operations/isolated-read",
            scope,
            surfaceQuery,
          ),
        );
        isolated(await post(session, "replies", { ...reply, scope }));
        if (session !== otherViewer)
          isolated(
            await post(session, "reaction-commands", { ...reaction, scope }),
          );
        isolated(await post(session, "read-commands", { ...read, scope }));
      }
      for (const { session, scope } of checks) {
        const result = await stream(session, scope);
        if (result.status === 200) {
          expect(result.text).toContain("event: reset");
          expect(result.text).not.toContain("event: delta");
        } else expect([400, 403, 404, 409]).toContain(result.status);
        expect(result.text).not.toContain(rootId);
        expect(result.text).not.toContain(replyId);
        expect(result.text).not.toContain("private-reply-isolation");
      }
      expect(
        (
          await post(author, "reaction-commands", {
            ...reaction,
            operationId: "after-checkpoint",
            active: false,
          })
        ).body.status,
      ).toBe("committed");
      const originalStream = await stream(author, scopeA);
      expect(originalStream.status).toBe(200);
      expect(originalStream.text).toContain("event: delta");
      expect((await post(author, "replies", reply)).body).toEqual(
        committedReply.body,
      );
      expect((await post(author, "reaction-commands", reaction)).body).toEqual(
        committedReaction.body,
      );
      expect((await post(author, "read-commands", read)).body).toEqual(
        committedRead.body,
      );
    } finally {
      await server.close();
      host.close();
      removeTempDir(dir);
    }
  });
});
