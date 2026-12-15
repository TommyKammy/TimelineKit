import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
const root = resolve(import.meta.dirname, "../../..");
const nobita = process.env.NOBITA_DIR || resolve(import.meta.dirname, "../../../../Nobita");
const { build } = createRequire(nobita + "/packages/element/package.json")(
  "esbuild",
);
const browsers = createRequire(root + "/package.json")("@playwright/test");
const engine = process.env.TIMELINE_BROWSER || "chromium";
if (!["chromium", "firefox", "webkit"].includes(engine))
  throw Error("Invalid TIMELINE_BROWSER");
const fixture = JSON.parse(
  await readFile(
    root + "/packages/core/fixtures/conversation/main.json",
    "utf8",
  ),
);
const thread = JSON.parse(
  await readFile(
    root + "/packages/core/fixtures/conversation/thread.json",
    "utf8",
  ),
);
const temp = await mkdtemp(join(tmpdir(), "timeline-conversation-"));
let browser;
try {
  await writeFile(
    join(temp, "entry.js"),
    `import * as api from ${JSON.stringify(process.env.TIMELINE_M7_ENTRY || root + "/adapters/nobita/dist/conversation.js")};globalThis.api=api;`,
  );
  const bundle = await build({
    entryPoints: [join(temp, "entry.js")],
    bundle: true,
    format: "esm",
    platform: "browser",
    write: false,
    logLevel: "silent",
  });
  browser = await browsers[engine].launch({ headless: true });
  const page = await browser.newPage();
  await page.setContent("<div id=app></div>");
  await page.addScriptTag({
    type: "module",
    content: bundle.outputFiles[0].text,
  });
  await page.waitForFunction(() => globalThis.api);
  await page.evaluate(
    ({ snapshot, thread }) => {
      const rootId = snapshot.sync.page.entries[0].entry.id;
      thread.surface.rootId = rootId;
      thread.sync.page.accessVersion = "thread-access";
      thread.parents[0].parentId = rootId;
      thread.parents[0].entryId = "reply1";
      thread.sync.page.entries[0].entry.id = "reply1";
      thread.reactions[0].targetId = "reply1";
      thread.summaries[0].rootId = rootId;
      thread.anchorId = null;
      thread.threadCapability.reply = true;
      globalThis.original = snapshot;
      const scope = snapshot.sync.page.scope,
        surface = snapshot.surface,
        id = snapshot.sync.page.entries[0].entry.id;
      globalThis.calls = [];
      const transport = {
        snapshot: async (surface) =>
          surface.kind === "main" ? snapshot : thread,
        page: async () => {},
        stream: (_s, _c, { signal, onOpen, onFrame }) => {
          if (_s.kind === "main") globalThis.frame = onFrame;
          onOpen?.();
          return new Promise((resolve) =>
            signal.addEventListener("abort", resolve, { once: true }),
          );
        },
        reaction: async (command) => {
          calls.push(command);
          if (!globalThis.failedOnce) {
            globalThis.failedOnce = true;
            throw Error("lost response");
          }
          return {
            schemaVersion: 2,
            operationId: command.operationId,
            status: "committed",
            scope,
            surface,
            accessVersion: "access1",
            targetId: id,
            aggregate: {
              targetId: id,
              revision: 2,
              values: snapshot.reactions[0].values.map((x) =>
                x.emoji === command.emoji ? { ...x, count: 1, self: true } : x,
              ),
            },
          };
        },
        reactionStatus: async (lookup) => {
          calls.push(lookup);
          return {
            schemaVersion: 2,
            operationId: lookup.operationId,
            status: "pending",
          };
        },
        reply: async (command) => {
          globalThis.replySent = command;
          return {
            schemaVersion: 2,
            submissionId: command.submissionId,
            status: { status: "pending" },
          };
        },
        marker: async (request) => {
          calls.push(request);
          return { ...request, accessVersion: "access1", marker: "marker1" };
        },
        markRead: async (command) => {
          calls.push(command);
          return {
            schemaVersion: 2,
            operationId: command.operationId,
            status: "committed",
            scope,
            surface,
            accessVersion: "access1",
            read: {
              revision: 2,
              marker: "marker1",
              unread: 0,
              firstUnreadEntryId: null,
            },
          };
        },
        clear() {},
      };
      let n = 0;
      globalThis.view = api.mountConversationView(
        document.querySelector("#app"),
        {
          scope,
          accessVersion: "access1",
          transport,
          attachments: () => ({}),
          newOperationId: () => `op${++n}`,
        },
      );
    },
    { snapshot: fixture, thread },
  );
  const reaction = page.getByRole("button", { name: "Thumbs up 0" });
  await reaction.waitFor();
  if ((await page.evaluate(() => calls.length)) !== 0)
    throw Error("automatic mutation");
  await reaction.click();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page
    .getByRole("button", { name: "Thumbs up 1", pressed: true })
    .waitFor();
  await page.getByRole("button", { name: "Mark through here" }).click();
  await page.waitForFunction(() => calls.length === 5);
  if (
    (await page.evaluate(() =>
      calls
        .map((x) => x.operationId)
        .filter(Boolean)
        .join(","),
    )) !== "op1,op1,op1,op2"
  )
    throw Error("unstable operation identity");
  await page.locator("summary").click();
  await page.waitForFunction(
    () => document.querySelectorAll("[data-entry-id]").length === 2,
  );
  await page.getByRole("button", { name: "Reply", exact: true }).waitFor();
  const editor = page.locator("[contenteditable=true]").last();
  await editor.click();
  await page.keyboard.insertText("reply text");
  await page.getByRole("button", { name: "Reply", exact: true }).click();
  await page.waitForFunction(
    () => globalThis.replySent?.body?.plainText === "reply text",
  );
  if (
    (await page.evaluate(() => replySent.rootId)) !==
    fixture.sync.page.entries[0].entry.id
  )
    throw Error("wrong reply parent");
  if ((await page.evaluate(() => view.budget.usage().entries)) !== 2)
    throw Error("thread lease not shared");
  await page.evaluate(() => {
    globalThis.entryPurged = false;
    view.registerSensitive(
      {
        destroy() {
          entryPurged = true;
        },
      },
      original.sync.page.entries[0].entry.id,
    );
    const originalRow = original.sync.page.entries[0];
    const { content, ...entry } = originalRow.entry;
    const deleted = {
      ...originalRow,
      writeRevision: null,
      capabilities: { edit: false, delete: false },
      entry: { ...entry, projectionVersion: 2, contentState: "deleted" },
    };
    frame({
      schemaVersion: 2,
      kind: "conversation_delta",
      surface: original.surface,
      scope: original.sync.page.scope,
      viewId: "view",
      accessVersion: "access1",
      base: "c0",
      next: "c1",
      changes: [
        {
          type: "upsert",
          placement: "existing",
          entry: deleted,
          parentId: null,
        },
      ],
      summaries: [],
      reactions: [],
      read: null,
      threadCapability: null,
    });
  });
  await page.waitForFunction(() =>
    document.querySelector('[data-content-state="deleted"]'),
  );
  if (await page.getByRole("button", { name: "Reply", exact: true }).count())
    throw Error("deleted root retained composer");
  if ((await page.evaluate(() => view.budget.usage().entries)) !== 2)
    throw Error("deleted root discarded authorized history");
  await page.locator("summary").first().click();
  await page.waitForFunction(() => view.budget.usage().entries === 1);
  await page.locator("summary").first().click();
  await page.waitForFunction(() => view.budget.usage().entries === 2);
  if (await page.getByRole("button", { name: "Reply", exact: true }).count())
    throw Error("stale snapshot revived deleted reply");
  await page.evaluate(() => {
    const row = original.sync.page.entries[0];
    const { content, ...entry } = row.entry;
    frame({
      schemaVersion: 2,
      kind: "conversation_delta",
      surface: original.surface,
      scope: original.sync.page.scope,
      viewId: "view",
      accessVersion: "access1",
      base: "c1",
      next: "c2",
      changes: [
        {
          type: "upsert",
          placement: "existing",
          entry: {
            ...row,
            writeRevision: null,
            capabilities: { edit: false, delete: false },
            entry: { ...entry, projectionVersion: 3, contentState: "redacted" },
          },
          parentId: null,
        },
      ],
      summaries: [],
      reactions: [],
      read: null,
      threadCapability: null,
    });
  });
  await page.waitForFunction(
    () =>
      document.querySelector('[data-content-state="redacted"]') &&
      view.budget.usage().entries === 1,
  );
  if (await page.locator("summary").count())
    throw Error("hidden root retained thread");
  await page.evaluate(() => {
    globalThis.purged = 0;
    view.registerSensitive({
      destroy() {
        purged++;
      },
    });
    frame({ schemaVersion: 2, kind: "conversation_reset", reason: "gap" });
  });
  await page.waitForFunction(
    () => purged === 1 && !document.querySelector("[data-entry-id]"),
  );
  await page.evaluate(() => view.destroy());
  if (await page.locator("#app").innerText())
    throw Error("destroy retained content");
  // An expired receipt cannot be retried. Only a fresh authorized snapshot
  // can unlock the next explicit command, and it must not replay the old one.
  await page.evaluate((snapshot) => {
    let n = 0, loads = 0;
    globalThis.expiredCalls = [];
    const expire = async ({ operationId }) => {
      expiredCalls.push(operationId);
      return { schemaVersion: 2, status: "expired", operationId };
    };
    globalThis.expiryView = api.mountConversationView(document.querySelector("#app"), {
      scope: snapshot.sync.page.scope,
      accessVersion: "access1",
      attachments: () => ({}),
      newOperationId: () => "exp" + ++n,
      transport: {
        snapshot: async () => {
          if (++loads === 2) await new Promise(resolve => { globalThis.releaseSnapshot = resolve; });
          if (loads === 3) throw Error("offline");
          return snapshot;
        },
        stream: async (_, __, { onOpen, signal }) => {
          onOpen();
          await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        },
        marker: async request => ({ ...request, accessVersion: "access1", marker: "marker1" }),
        markRead: expire,
        reaction: expire,
      },
    });
  }, fixture);
  const expiryMark = page.getByRole("button", { name: "Mark through here" });
  const refreshMain = page.getByRole("button", { name: "Refresh", exact: true });
  const expired = page.getByText("Result expired. Refresh to check the current state.", { exact: true });
  await refreshMain.click();
  await reaction.click();
  await expiryMark.click();
  await expired.nth(1).waitFor();
  await page.evaluate(() => releaseSnapshot());
  await page.getByText("Live", { exact: true }).waitFor();
  if (await reaction.isEnabled() || await expiryMark.isEnabled()) throw Error("stale refresh unlocked retry");
  await refreshMain.click();
  await page.getByText("Live", { exact: true }).waitFor();
  if (await reaction.isEnabled() || await expiryMark.isEnabled()) throw Error("failed refresh unlocked retry");
  await refreshMain.click();
  await page.getByText("Live", { exact: true }).waitFor();
  if (await reaction.isDisabled() || await expiryMark.isDisabled() || await expired.count())
    throw Error("expired operations survived reconciliation");
  if (await page.evaluate(() => expiredCalls.length !== 2)) throw Error("automatic retry");
  await reaction.click();
  await expiryMark.click();
  if (await page.evaluate(() => expiredCalls.join() !== "exp1,exp2,exp3,exp4"))
    throw Error("new operations reused expired ids");
  await page.evaluate(() => expiryView.destroy());
  await page.evaluate((snapshot) => {
    let latest = structuredClone(snapshot);
    globalThis.identityThreadStarts = 0;
    const transport = {
      snapshot: async (surface) => {
        if (surface.kind === "thread") identityThreadStarts++;
        return latest;
      },
      page: async () => {},
      stream: (_surface, _checkpoint, { signal, onOpen }) => {
        onOpen?.();
        return new Promise((resolve) =>
          signal.addEventListener("abort", resolve, { once: true }),
        );
      },
    };
    globalThis.identityView = api.mountConversationView(
      document.querySelector("#app"),
      {
        scope: snapshot.sync.page.scope,
        accessVersion: snapshot.sync.page.accessVersion,
        transport,
        attachments: () => ({}),
        newOperationId: () => "identity-op",
      },
    );
    globalThis.changeIdentity = () => {
      const old = document.querySelector("details");
      globalThis.oldIdentityDetails = old;
      latest = structuredClone(latest);
      latest.sync.page.entries[0].entry.audience = "internal";
      old.open = true;
      document.querySelector("#app button").click();
    };
  }, fixture);
  await page.locator("#app details").waitFor();
  await page.evaluate(() => changeIdentity());
  await page.waitForFunction(
    () => document.querySelector("#app details") !== oldIdentityDetails,
  );
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  if (
    await page.evaluate(
      () =>
        identityThreadStarts !== 0 ||
        document.querySelector("#app details")?.open,
    )
  )
    throw Error("detached disclosure toggle opened a new thread");
  await page.evaluate(() => identityView.destroy());
  await page.evaluate((snapshot) => {
    const { scope, accessVersion } = snapshot.sync.page;
    const comment = snapshot.sync.page.entries[0].entry;
    snapshot.sync.page.entries.push({
      entry: {
        ...comment,
        id: "activity",
        family: "activity",
        eventType: "approval.decided",
        content: { kind: "activity" },
      },
      writeRevision: null,
      capabilities: { edit: false, delete: false },
    });
    snapshot.parents.push({ entryId: "activity", parentId: null });
    globalThis.markerCalls = 0;
    globalThis.readCalls = 0;
    globalThis.readReviewView = api.mountConversationView(document.querySelector("#app"), {
      scope,
      accessVersion,
      newOperationId: () => "read-after-reset",
      attachments: () => ({}),
      transport: {
        snapshot: async () => snapshot,
        stream: (_surface, _checkpoint, { signal, onOpen, onFrame }) => {
          globalThis.resetReadView = () => onFrame({
            schemaVersion: 2, kind: "conversation_reset", reason: "gap",
          });
          onOpen?.();
          return new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
        },
        marker: (request, signal) => {
          const response = { ...request, accessVersion, marker: "read-marker" };
          if (++markerCalls > 1) return Promise.resolve(response);
          globalThis.abortedReadMarker = signal;
          return new Promise(resolve => { globalThis.finishReadMarker = () => resolve(response); });
        },
        markRead: async (command) => {
          readCalls++;
          return { schemaVersion: 2, status: "committed", scope, accessVersion,
            surface: snapshot.surface, operationId: command.operationId,
            read: { revision: 2, marker: "read-marker", unread: 0, firstUnreadEntryId: null } };
        },
      },
    });
  }, fixture);
  const mark = page.getByRole("button", { name: "Mark through here" });
  const activity = page.locator('[data-entry-id="activity"]');
  await activity.waitFor();
  if (await activity.getByRole("button", { name: "Mark through here" }).count())
    throw Error("activity exposed a read marker control");
  await activity.locator("button").evaluateAll(buttons => buttons.forEach(button => button.click()));
  if (await page.evaluate(() => markerCalls !== 0)) throw Error("activity issued a read marker");
  await mark.click();
  await page.waitForFunction(() => markerCalls === 1);
  await page.evaluate(() => resetReadView());
  await page.waitForFunction(() => abortedReadMarker.aborted && !document.querySelector("[data-entry-id]"));
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await mark.click({ timeout: 4000 });
  await page.waitForFunction(() => readCalls === 1);
  await page.evaluate(() => finishReadMarker());
  await mark.waitFor();
  if (await page.evaluate(() => readCalls !== 1)) throw Error("aborted marker committed");
  await page.evaluate(() => readReviewView.destroy());
  // Main marks only the first unread entry: its read positions differ per audience.
  // A thread has one position, so its unread rows run from that entry onward.
  const unreadRows = (read, jumpRead, threadRead) =>
    page.evaluate(
      async ({ fixture, thread, read, jumpRead, threadRead }) => {
        const make = (ids, read, anchorId, source = fixture) => {
          const snapshot = structuredClone(source);
          const base = snapshot.sync.page.entries[0];
          snapshot.sync.page.entries = ids.map((id) => ({
            ...base,
            entry: { ...base.entry, id },
          }));
          const parentId = source === thread ? "c3" : null;
          snapshot.parents = ids.map((entryId) => ({ entryId, parentId }));
          snapshot.summaries = parentId
            ? [{ ...snapshot.summaries[0], rootId: "c3", replyCount: 3 }]
            : ids.map((rootId) => ({ ...snapshot.summaries[0], rootId }));
          snapshot.reactions = ids.map((targetId) => ({
            ...snapshot.reactions[0],
            targetId,
          }));
          snapshot.read = { revision: 1, marker: null, ...read };
          snapshot.anchorId = anchorId;
          return snapshot;
        };
        const host = document.createElement("div");
        document.body.append(host);
        const view = api.mountConversationView(host, {
          scope: fixture.sync.page.scope,
          accessVersion: fixture.sync.page.accessVersion,
          newOperationId: () => "unused",
          attachments: () => ({}),
          transport: {
            snapshot: async (surface, anchor) => {
              if (surface.kind === "thread") {
                const value = make(["r1", "r2", "r3", "r4"], threadRead, null, thread);
                value.surface.rootId = "c3";
                // A deleted reply is never unread, even inside the unread range.
                const rows = value.sync.page.entries;
                const { content, ...entry } = rows[2].entry;
                rows[2] = {
                  ...rows[2],
                  writeRevision: null,
                  capabilities: { edit: false, delete: false },
                  entry: { ...entry, projectionVersion: 2, contentState: "deleted" },
                };
                value.reactions = value.reactions.filter((x) => x.targetId !== "r3");
                return value;
              }
              return anchor
                ? make([anchor, "c0"], jumpRead, anchor)
                : make(["c3", "c2", "c1"], read, null);
            },
            stream: (_s, _c, { signal, onOpen }) => {
              onOpen?.();
              return new Promise((resolve) =>
                signal.addEventListener("abort", resolve, { once: true }),
              );
            },
          },
        });
        const settle = async (n, inner = "") => {
          for (let i = 0; host.querySelectorAll(inner + "[data-entry-id]").length !== n; i++) {
            if (i > 300) throw Error("rows did not render: " + host.textContent);
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
        };
        await settle(3);
        if (jumpRead) {
          [...host.querySelectorAll("button")]
            .find((x) => x.textContent === "Jump to unread")
            .click();
          await settle(2);
        }
        let inner = "";
        if (threadRead) {
          inner = "details ";
          view.openThread("c3", "participants");
          await settle(4, inner);
        }
        const marked = [...host.querySelectorAll(inner + "[data-unread]")]
          .map((x) => x.dataset.entryId)
          .join(",");
        view.destroy();
        host.remove();
        return marked;
      },
      { fixture, thread, read, jumpRead, threadRead },
    );
  const sameTime = await unreadRows({ unread: 2, firstUnreadEntryId: "c2" });
  if (sameTime !== "c2")
    throw Error("main marked rows beyond the first unread entry: " + sameTime);
  const offPage = await unreadRows({ unread: 9, firstUnreadEntryId: "off" });
  if (offPage !== "")
    throw Error("main guessed rows for an off-page boundary: " + offPage);
  const none = { unread: 0, firstUnreadEntryId: null };
  const threadRange = await unreadRows(none, null, { unread: 2, firstUnreadEntryId: "r2" });
  if (threadRange !== "r2,r4")
    throw Error("thread unread range is wrong: " + threadRange);
  const threadOff = await unreadRows(none, null, { unread: 9, firstUnreadEntryId: "off" });
  if (threadOff !== "r1,r2,r4")
    throw Error("off-page thread boundary dropped loaded unread rows: " + threadOff);
  // After a jump the boundary moved past the anchored window; its side is unknown.
  const anchored = await unreadRows(
    { unread: 9, firstUnreadEntryId: "off" },
    { unread: 1, firstUnreadEntryId: "newer" },
  );
  if (anchored !== "")
    throw Error("anchored window guessed an off-page unread side: " + anchored);
  console.log(
    JSON.stringify({
      explicitRead: true,
      activityHasNoReadMarker: true,
      readAvailableAfterReset: true,
      unreadFollowsSurfaceOrder: true,
      reactionRecoverySameId: true,
      reactionDesiredState: true,
      distinctOperationIds: true,
      replyComposerBridge: true,
      deletedRootRetainsHistory: true,
      hiddenRootPurgesHistory: true,
      threadLeaseReleased: true,
      gapPurgesSensitive: true,
      destroyClears: true,
      detachedToggleIgnored: true,
    }),
  );
} finally {
  await browser?.close();
  await rm(temp, { recursive: true, force: true });
}
