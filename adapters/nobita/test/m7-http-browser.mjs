import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import {
  ensureSearchPartitionInTransaction,
  backfillSearchBatchInTransaction,
} from "../../../examples/host/src/search-index.ts";
import { searchIndexTerms } from "../../../packages/core/dist/v2/search/index.js";
import {
  createReferenceTimelineHost,
  createServer,
} from "../../../examples/host/src/index.ts";
const root = resolve(import.meta.dirname, "../../.."),
  nobita = process.env.NOBITA_DIR || resolve(import.meta.dirname, "../../../../Nobita");
const playwright = createRequire(root + "/package.json")("@playwright/test"),
  { build } = createRequire(nobita + "/packages/element/package.json")(
    "esbuild",
  );
const engine = process.env.TIMELINE_BROWSER || "chromium";
if (!["chromium", "firefox", "webkit"].includes(engine))
  throw Error("Invalid browser");
const temp = await mkdtemp(join(tmpdir(), "timeline-m7-http-"));
const blobs = new Map();
const storage = {
  acquire(key) {
    if (blobs.has(key)) throw Error("duplicate");
    blobs.set(key, new Uint8Array());
    return {
      async writeAndSync(bytes) {
        if (!blobs.has(key)) throw Error("unlinked");
        blobs.set(key, Uint8Array.from(bytes));
      },
      async close() {},
    };
  },
  async read(key) {
    const value = blobs.get(key);
    if (!value) throw Error("missing");
    return value;
  },
  async delete(key) {
    blobs.delete(key);
  },
};
const scope = { tenantId: "t", subject: { type: "ticket", id: "1" } };
const host = createReferenceTimelineHost({
  databasePath: join(temp, "host.sqlite"),
  bookmarks: { canChange: () => true },
  attachmentStorage: storage,
  attachmentScanner: {
    async scan() {
      return "clean";
    },
  },
});
const access = {
  scopes: [
    {
      subject: scope.subject,
      read: ["participants"],
      comment: ["participants"],
      viewResults: true,
    },
  ],
};
const make = (viewerKey) =>
  host.createSession({
    viewer: {
      tenantId: "t",
      viewerKey,
      actor: { kind: "user", id: viewerKey, label: viewerKey },
    },
    access,
  });
const sessions = [make("author"), make("author"), make("reader")];
host.provisionMentionUser({
  tenantId: "t",
  viewerKey: "reader",
  label: "Reader",
  active: true,
});
const rootResult = host.submitComment(sessions[0], {
  scope,
  submissionId: "root",
  audience: "participants",
  body: { format: "plain", text: "root body" },
});
if (rootResult.status !== "committed") throw Error("root setup failed");
const entryId = rootResult.receipt.entryId;
let anchorId;
for (let i = 0; i < 32; i++) {
  const request = {
    schemaVersion: 2,
    scope,
    rootId: entryId,
    submissionId: `seed-${i}`,
    audience: "participants",
    body: {
      format: "plain",
      text: i === 0 ? "rareanchorword" : `older reply ${i}`,
    },
    attachments: [],
    mentions: [],
  };
  const reservation = host.reserveReply(sessions[0], request);
  if (reservation.status.status !== "pending") throw Error("seed reserve");
  const committed = host.commitReply(sessions[0], request);
  if (committed.status.status !== "committed") throw Error("seed commit");
  if (i === 0) anchorId = committed.status.receipt.entryId;
}
const db = new DatabaseSync(join(temp, "host.sqlite"));
try {
  const key = "t\x1fticket\x1f1";
  db.exec("BEGIN IMMEDIATE");
  ensureSearchPartitionInTransaction(db, key, "participants");
  while (
    !backfillSearchBatchInTransaction(
      db,
      key,
      "participants",
      searchIndexTerms,
      128,
    ).ready
  ) {}
  db.exec("COMMIT");
} finally {
  db.close();
}
const server = await createServer({ host, port: 0 });
let browser;
try {
  await writeFile(
    join(temp, "entry.js"),
    `import * as api from ${JSON.stringify(root + "/adapters/nobita/dist/conversation.js")};import * as search from ${JSON.stringify(root + "/adapters/nobita/dist/search.js")};import {createConversationHttpClient} from ${JSON.stringify(root + "/examples/host/src/conversation-http-client.ts")};import {createAttachmentHttpClient} from ${JSON.stringify(root + "/examples/host/src/attachments-http-client.ts")};import {createBookmarkHttpStore} from ${JSON.stringify(root + "/examples/host/src/bookmark-http-client.ts")};
    import {mountBookmarkControls} from ${JSON.stringify(root + "/packages/element/dist/bookmark.js")};
    globalThis.api={...api,...search,createConversationHttpClient,createAttachmentHttpClient,createBookmarkHttpStore,mountBookmarkControls};`,
  );
  const bundle = await build({
    entryPoints: [join(temp, "entry.js")],
    bundle: true,
    format: "esm",
    platform: "browser",
    write: false,
    logLevel: "silent",
  });
  browser = await playwright[engine].launch({ headless: true });
  const pages = [];
  for (const session of sessions) {
    const context = await browser.newContext();
    await context.addCookies([
      {
        name: "tk_session",
        value: session.token,
        url: server.url,
        httpOnly: true,
        sameSite: "Strict",
      },
    ]);
    const page = await context.newPage();
    await page.goto(server.url);
    await page.setContent("<div id=host></div><div id=search></div>");
    await page.addScriptTag({
      type: "module",
      content: bundle.outputFiles[0].text,
    });
    await page.waitForFunction(() => globalThis.api);
    const cap = host.attachmentCapabilities(session, scope);
    await page.evaluate(
      ({ scope, version, csrf }) => {
        const upstream = api.createConversationHttpClient({
          scope,
          accessVersion: version,
          csrfToken: csrf,
        });
        globalThis.visibilityTrace = {
          starts: [],
          aborts: [],
          applied: [],
          adopted: {},
        };
        const transport = {
          ...upstream,
          stream(surface, checkpoint, options) {
            const key = surface.kind;
            visibilityTrace.starts.push({ key, checkpoint });
            const aborted = () => visibilityTrace.aborts.push(key);
            options.signal.addEventListener("abort", aborted, { once: true });
            return upstream
              .stream(surface, checkpoint, {
                ...options,
                onFrame: async (frame) => {
                  const result = await options.onFrame(frame);
                  if (result.status === "applied") {
                    visibilityTrace.adopted[key] = result.checkpoint;
                    visibilityTrace.applied.push({ key, frame });
                  }
                  return result;
                },
              })
              .finally(() =>
                options.signal.removeEventListener("abort", aborted),
              );
          },
        };
        const attachments = () =>
          api.createAttachmentHttpClient({
            scope,
            accessVersion: version,
            csrfToken: csrf,
          });
        let n = 0;
        globalThis.view = api.mountConversationView(
          document.querySelector("#host"),
          {
            scope,
            accessVersion: version,
            transport,
            attachments,
            newOperationId: () => crypto.randomUUID() + String(++n),
            onAccessLost: () => (globalThis.revoked = true),
            onContentChange: (change) => globalThis.search?.invalidate(change),
          },
        );
        globalThis.enableBookmarks = () => {
          const controls = api.mountBookmarkControls(document.body.appendChild(document.createElement("nav")), {
            scope, accessVersion: version, conversation: true, allowChanges: true,
            signal: new AbortController().signal, navigation: view, onAccessLost: view.revokeAccess,
            store: api.createBookmarkHttpStore({ scope, conversation: true, csrfToken: csrf }),
          });
          view.registerSensitive(controls);
          return controls;
        };
        globalThis.mountSearch = () => {
          const searchTransport = api.createSearchHttpTransport({
            scope,
            accessVersion: version,
            csrfToken: csrf,
          });
          globalThis.search = api.mountSearchView(
            document.querySelector("#search"),
            {
              scope,
              accessVersion: version,
              transport: searchTransport,
              budget: view.budget,
              onNavigate: (target) =>
                view.openThread(
                  target.parentEntryId,
                  "participants",
                  target.entryId,
                ),
            },
          );
          view.registerSensitive(search);
        };
        mountSearch();
        globalThis.lifecycle = {
          active: 0,
          starts: 0,
          aborts: 0,
          urls: new Set(),
          created: 0,
          revoked: 0,
        };
        const createURL = URL.createObjectURL.bind(URL),
          revokeURL = URL.revokeObjectURL.bind(URL);
        URL.createObjectURL = (blob) => {
          const url = createURL(blob);
          lifecycle.urls.add(url);
          lifecycle.created++;
          return url;
        };
        URL.revokeObjectURL = (url) => {
          if (lifecycle.urls.delete(url)) lifecycle.revoked++;
          revokeURL(url);
        };
        globalThis.mountCycle = () => {
          const upstream = api.createConversationHttpClient({
            scope,
            accessVersion: version,
            csrfToken: csrf,
          });
          const cycleTransport = {
            ...upstream,
            stream(surface, checkpoint, opts) {
              lifecycle.active++;
              lifecycle.starts++;
              const abort = () => lifecycle.aborts++;
              opts.signal.addEventListener("abort", abort, { once: true });
              return upstream.stream(surface, checkpoint, opts).finally(() => {
                opts.signal.removeEventListener("abort", abort);
                lifecycle.active--;
              });
            },
          };
          globalThis.cycleView = api.mountConversationView(
            document.querySelector("#host"),
            {
              scope,
              accessVersion: version,
              transport: cycleTransport,
              attachments,
              newOperationId: () => crypto.randomUUID(),
            },
          );
        };
      },
      { scope, version: cap.accessVersion, csrf: session.csrfToken },
    );
    pages.push(page);
  }
  for (const page of pages)
    await page.getByText("root body", { exact: true }).waitFor();
  await pages[0].getByRole("button", { name: "Thumbs up 0" }).click();
  await pages[0]
    .getByRole("button", { name: "Thumbs up 1", pressed: true })
    .waitFor();
  await pages[1]
    .getByRole("button", { name: "Thumbs up 1", pressed: true })
    .waitFor();
  await pages[2]
    .getByRole("button", { name: "Thumbs up 1", pressed: false })
    .waitFor();
  for (const page of pages) await page.locator("summary").first().click();
  const readerThread = pages[2].locator(`[data-entry-id="${entryId}"]`);
  const oldestReply = readerThread.locator(`[data-entry-id="${anchorId}"]`);
  await readerThread.getByText("older reply 31", { exact: true }).waitFor();
  if (await oldestReply.count()) throw Error("unread target was already loaded");
  await readerThread.getByRole("button", { name: "Jump to unread" }).click();
  await pages[2].waitForFunction((id) => document.activeElement?.dataset.entryId === id, anchorId);
  // A personal position does not require comment-write permission.
  const reader = pages[2];
  const writes = [];
  reader.on("request", req => { if (req.method() === "POST") writes.push(new URL(req.url()).pathname); });
  await reader.evaluate(async target => {
    const marks = enableBookmarks();
    await marks.save(target);
  }, { parentEntryId: entryId, entryId: anchorId, projectionVersion: 1 });
  await reader.getByText("Saved", { exact: true }).waitFor({ timeout: 5000 });
  await readerThread.getByRole("button", { name: "Show new content", exact: true }).click();
  await readerThread.getByText("older reply 31", { exact: true }).waitFor();
  await reader.getByRole("button", { name: "Resume bookmark" }).click();
  await reader.getByText("Resumed", { exact: true }).waitFor({ timeout: 5000 });
  if (!await oldestReply.evaluate(row => row === document.activeElement)) throw Error("bookmark focus");
  if (writes.join() !== "/api/v2/timeline/bookmark") throw Error("unexpected writes " + writes);
  await reader.getByRole("button", { name: "Remove bookmark" }).click();
  await reader.getByText("Removed", { exact: true }).waitFor({ timeout: 5000 });
  await readerThread.getByRole("button", { name: "Show new content", exact: true }).click();
  await readerThread.getByText("older reply 31", { exact: true }).waitFor();
  await pages[0]
    .getByRole("button", { name: "Reply", exact: true })
    .waitFor({ timeout: 5000 })
    .catch(async (e) => {
      console.error("thread UI:", await pages[0].locator("#host").innerText());
      throw e;
    });
  await pages[0].locator("[contenteditable=true]").last().click();
  await pages[0].keyboard.insertText("browser ");
  if (engine === "webkit") await pages[0].keyboard.insertText("@");
  else await pages[0].keyboard.type("@");
  await pages[0].waitForFunction(
    () =>
      Array.from(
        document.querySelectorAll("*"),
        (el) => el.shadowRoot?.textContent ?? "",
      ).some((text) => text.includes("Reader")) ||
      document.querySelector("[role=listbox]")?.textContent.includes("Reader"),
  );
  await pages[0].keyboard.press("Enter");
  await pages[0].keyboard.insertText(" reply");
  const probeInline = async (stage) => {
    await pages[0].getByRole("searchbox").focus();
    await pages[0].locator("[contenteditable=true]").last().click();
    await pages[0].keyboard.press("End");
    await pages[0].keyboard.insertText(" ");
    if (engine === "webkit") await pages[0].keyboard.insertText("@");
    else await pages[0].keyboard.type("@");
    try {
      await pages[0].waitForFunction(
        () =>
          Array.from(
            document.querySelectorAll("*"),
            (el) => el.shadowRoot?.textContent ?? "",
          ).some((text) => text.includes("Reader")) ||
          document
            .querySelector("[role=listbox]")
            ?.textContent.includes("Reader"),
        undefined,
        { timeout: 3000 },
      );
    } catch {
      throw Error(`inline mention unavailable after ${stage}`);
    }
    await pages[0].keyboard.press("Escape");
    await pages[0].keyboard.press("Backspace");
    await pages[0].keyboard.press("Backspace");
  };
  if (engine !== "webkit") await probeInline("ordinary blur and refocus");
  await pages[0].waitForFunction(
    () =>
      visibilityTrace.starts.some((x) => x.key === "main") &&
      visibilityTrace.starts.some((x) => x.key === "thread"),
  );
  const beforeHidden = await pages[0].evaluate(() => {
    const deepActive = () => {
      let active = document.activeElement;
      while (active?.shadowRoot?.activeElement)
        active = active.shadowRoot.activeElement;
      return active;
    };
    globalThis.visibilityFocused = deepActive();
    const root = visibilityFocused?.getRootNode();
    const selection =
      root && typeof root.getSelection === "function"
        ? root.getSelection()
        : document.getSelection();
    globalThis.visibilitySelection = selection?.rangeCount
      ? { node: selection.anchorNode, offset: selection.anchorOffset }
      : null;
    const expected = {};
    for (const key of ["main", "thread"])
      expected[key] =
        visibilityTrace.adopted[key] ??
        visibilityTrace.starts.filter((x) => x.key === key).at(-1).checkpoint;
    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
    return expected;
  });
  await pages[0].waitForFunction(
    () =>
      visibilityTrace.aborts.includes("main") &&
      visibilityTrace.aborts.includes("thread"),
  );
  const hiddenReply = {
    schemaVersion: 2,
    scope,
    rootId: entryId,
    submissionId: "visibility-reply",
    audience: "participants",
    body: { format: "plain", text: "event while hidden" },
    attachments: [],
    mentions: [],
  };
  if (host.reserveReply(sessions[0], hiddenReply).status.status !== "pending")
    throw Error("visibility reserve");
  const hiddenCommit = host.commitReply(sessions[0], hiddenReply);
  if (hiddenCommit.status.status !== "committed")
    throw Error("visibility commit");
  const hiddenReplyId = hiddenCommit.status.receipt.entryId;
  await pages[0].evaluate(() => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await pages[0].waitForFunction(
    (id) =>
      visibilityTrace.starts.filter((x) => x.key === "main").length === 2 &&
      visibilityTrace.starts.filter((x) => x.key === "thread").length === 2 &&
      visibilityTrace.applied.some(
        (x) =>
          x.key === "thread" &&
          x.frame.changes.some(
            (c) => c.type === "upsert" && c.entry.entry.id === id,
          ),
      ),
    hiddenReplyId,
  );
  const visibilityEvidence = await pages[0].evaluate(
    ({ expected, id }) => {
      const deepActive = () => {
        let active = document.activeElement;
        while (active?.shadowRoot?.activeElement)
          active = active.shadowRoot.activeElement;
        return active;
      };
      const resumed = ["main", "thread"].every(
        (key) =>
          visibilityTrace.starts.filter((x) => x.key === key).at(-1)
            .checkpoint === expected[key],
      );
      const deliveries = visibilityTrace.applied
        .filter((x) => x.key === "thread")
        .flatMap((x) => x.frame.changes)
        .filter((c) => c.type === "upsert" && c.entry.entry.id === id).length;
      const root = visibilityFocused?.getRootNode();
      const selection =
        root && typeof root.getSelection === "function"
          ? root.getSelection()
          : document.getSelection();
      const caret =
        visibilitySelection === null ||
        (selection?.anchorNode === visibilitySelection.node &&
          selection?.anchorOffset === visibilitySelection.offset);
      return {
        resumed,
        deliveries,
        caret,
        focus:
          deepActive() === visibilityFocused && visibilityFocused?.isConnected,
      };
    },
    { expected: beforeHidden, id: hiddenReplyId },
  );
  if (
    !visibilityEvidence.resumed ||
    visibilityEvidence.deliveries !== 1 ||
    !visibilityEvidence.focus ||
    !visibilityEvidence.caret
  )
    throw Error(
      `visibility resume failed ${JSON.stringify(visibilityEvidence)}`,
    );
  const additionalRoot = host.submitComment(sessions[0], {
    scope,
    submissionId: "refresh-other-root",
    audience: "participants",
    body: { format: "plain", text: "unrelated root" },
  });
  if (additionalRoot.status !== "committed") throw Error("refresh setup");
  await pages[0].waitForFunction(
    (id) =>
      visibilityTrace.applied.some(
        (x) =>
          x.key === "main" &&
          x.frame.changes.some(
            (c) => c.type === "upsert" && c.entry.entry.id === id,
          ),
      ),
    additionalRoot.receipt.entryId,
  );
  await pages[0]
    .getByRole("button", { name: /Show new content/ })
    .first()
    .waitFor();
  await pages[0]
    .getByRole("button", { name: /Show new content/ })
    .first()
    .click();
  await pages[0].getByText("unrelated root", { exact: true }).waitFor();
  if (!(await pages[0].evaluate(() => visibilityFocused?.isConnected)))
    throw Error("main latest destroyed open thread draft");
  if (engine !== "webkit") await probeInline("main latest");
  const originalRow = pages[0].locator(`[data-entry-id="${entryId}"]`);
  await originalRow.getByRole("button", { name: /Show new content/ }).click();
  await originalRow.getByText("event while hidden", { exact: true }).waitFor();
  if (!(await pages[0].evaluate(() => visibilityFocused?.isConnected)))
    throw Error("thread latest destroyed editor draft");
  if (engine !== "webkit") await probeInline("thread latest");
  const beforeOlder = await pages[0].locator("[contenteditable=true]").last().textContent();
  const olderButton = originalRow.getByRole("button", { name: "Load older" });
  await pages[0].route("**/api/v2/timeline/conversation-page?*", async (route) => {
    const response = await route.fetch();
    if (!response.ok()) throw Error(`page status ${response.status()}`);
    await route.abort("failed");
  }, { times: 1 });
  await olderButton.click();
  await originalRow.getByText("Unable to load older items", { exact: true }).waitFor();
  await olderButton.click();
  await originalRow.getByText("older reply 2", { exact: true }).waitFor();
  if (
    !(await pages[0].evaluate(() => visibilityFocused?.isConnected)) ||
    (await pages[0].locator("[contenteditable=true]").last().textContent()) !== beforeOlder
  ) throw Error("page retry destroyed the reply draft");
  await pages[0].locator("[contenteditable=true]").last().click();
  await pages[0].keyboard.press("End");
  if (engine === "webkit") {
    await pages[0].keyboard.insertText(" ");
    await pages[0]
      .getByRole("button", { name: "Mention", exact: true })
      .click();
    await pages[0].getByRole("combobox").fill("Reader");
    await pages[0].getByRole("option", { name: /Reader/ }).waitFor();
    await pages[0].keyboard.press("ArrowDown");
    await pages[0].keyboard.press("Enter");
  }
  await pages[0].keyboard.insertText("!");
  await pages[0].locator("input[type=file]").setInputFiles({
    name: "note.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("reply attachment"),
  });
  await pages[0].getByText("ready", { exact: true }).waitFor();
  const reservations = [];
  pages[0].on("request", (request) => {
    if (
      new URL(request.url()).pathname === "/api/v2/timeline/reply-reservations"
    )
      reservations.push(request.postData());
  });
  await pages[0].route(
    "**/api/v2/timeline/reply-reservations",
    async (route) => {
      await route.fetch();
      await route.abort("failed");
    },
    { times: 1 },
  );
  await pages[0].getByRole("button", { name: "Reply", exact: true }).click();
  await pages[0].getByRole("button", { name: "Retry", exact: true }).click();
  const commit = pages[0].waitForResponse(
    response => new URL(response.url()).pathname === "/api/v2/timeline/replies" &&
      response.request().method() === "POST",
  );
  await pages[0]
    .getByRole("button", { name: "Continue submission", exact: true })
    .click();
  // Other roots and a previous reply already have unread buffered changes.
  // Wait for this exact committed reply to be applied by the receiving tab.
  const replyId = (await (await commit).json()).status.receipt.entryId;
  await pages[1].waitForFunction(
    id => visibilityTrace.applied.some(({ key, frame }) =>
      key === "thread" && frame.changes.some(
        c => c.type === "upsert" && c.entry.entry.id === id,
      )),
    replyId,
  );
  await pages[1].locator(`[data-entry-id="${entryId}"] details`)
    .getByRole("button", { name: /Show new content/ })
    .click();
  const replyText =
    engine === "webkit"
      ? "browser @Reader reply @Reader!"
      : "browser @Reader reply!";
  const replyRow = pages[1].locator(`[data-entry-id="${replyId}"]`);
  await replyRow.getByText(replyText, { exact: true }).waitFor();
  await replyRow.getByText("note.txt", { exact: true }).waitFor();
  if (reservations.length !== 2 || reservations[0] !== reservations[1])
    throw Error("reply retry changed frozen request");
  const mentions = await replyRow.locator(".timeline-mention").allTextContents();
  if (mentions.length !== (engine === "webkit" ? 2 : 1) || mentions.some(text => text !== "@Reader"))
    throw Error("reply lost a mention");
  await replyRow.getByRole("button", { name: "Heart 0" }).click();
  await replyRow
    .getByRole("button", { name: "Heart 1", pressed: true })
    .waitFor();
  const readResponse = pages[1].waitForResponse(
    (response) =>
      response.url().includes("/api/v2/timeline/read-commands") &&
      response.request().method() === "POST",
  );
  await replyRow.getByRole("button", { name: "Mark through here" }).click();
  if ((await (await readResponse).json()).status !== "committed")
    throw Error("read not committed");
  const editor = pages[1].locator("[contenteditable=true]").last();
  await editor.click();
  await pages[1].keyboard.insertText("draft across search");
  const originalEditor = await editor.elementHandle();
  await pages[1].getByRole("searchbox").fill("rareanchorword");
  await pages[1].getByRole("button", { name: "Search", exact: true }).click();
  await pages[1].getByRole("button", { name: /rareanchorword/ }).click();
  await pages[1].locator(`[data-entry-id="${anchorId}"]`).waitFor();
  if (!(await originalEditor.evaluate(el => el.isConnected)) ||
      !(await editor.textContent()).includes("draft across search"))
    throw Error("anchored search replaced the reply draft");
  const starts = await pages[1].evaluate(() => visibilityTrace.starts.length);
  await pages[1].getByRole("button", { name: /rareanchorword/ }).click();
  if (!(await pages[1].evaluate(({ id, starts }) =>
    document.activeElement?.dataset.entryId === id && visibilityTrace.starts.length === starts,
    { id: anchorId, starts })))
    throw Error("loaded search target should focus without restarting the thread");
  if (
    !(
      await pages[1].locator(`[data-entry-id="${anchorId}"]`).innerText()
    ).includes("rareanchorword")
  )
    throw Error("anchor missing");
  host.updateAccess(sessions[2], { scopes: [] });
  await pages[2].waitForFunction(() => globalThis.revoked === true);
  if (await pages[2].getByRole("searchbox").count())
    throw Error("revocation retained search");
  if (await pages[2].getByText("root body", { exact: true }).count())
    throw Error("revocation retained root");
  await pages[1].evaluate(() => view.destroy());
  for (let cycle = 0; cycle < 4; cycle++) {
    await pages[1].evaluate(() => mountCycle());
    await pages[1].getByText("root body", { exact: true }).waitFor();
    await pages[1].waitForFunction(() => lifecycle.active === 1);
    await pages[1]
      .locator(`[data-entry-id="${entryId}"] summary`)
      .first()
      .click();
    await pages[1]
      .getByRole("button", { name: "Reply", exact: true })
      .waitFor();
    await pages[1].waitForFunction(() => lifecycle.active === 2);
    await pages[1].locator("[contenteditable=true]").last().click();
    await pages[1].keyboard.insertText(`private draft ${cycle}`);
    await pages[1].getByText("note.txt", { exact: true }).waitFor();
    await pages[1]
      .getByRole("button", { name: "Download", exact: true })
      .click();
    await pages[1].waitForFunction(
      () =>
        lifecycle.created > 0 &&
        lifecycle.urls.size === 0 &&
        lifecycle.created === lifecycle.revoked,
    );
    await pages[1]
      .locator(`[data-entry-id="${entryId}"] summary`)
      .first()
      .click();
    await pages[1].waitForFunction(
      () =>
        lifecycle.active === 1 &&
        !document.querySelector("[contenteditable=true]"),
    );
    if (
      (await pages[1].locator("#host").innerText()).includes(
        `private draft ${cycle}`,
      )
    )
      throw Error("closed thread retained draft");
    await pages[1].evaluate(() => cycleView.destroy());
    await pages[1].waitForFunction(
      () =>
        lifecycle.active === 0 &&
        cycleView.budget.usage().entries === 0 &&
        cycleView.budget.usage().bytes === 0 &&
        lifecycle.urls.size === 0 &&
        !document.querySelector("#host").textContent,
    );
  }
  const lifecycleResult = await pages[1].evaluate(() => ({
    starts: lifecycle.starts,
    aborts: lifecycle.aborts,
    created: lifecycle.created,
    revoked: lifecycle.revoked,
  }));
  if (
    lifecycleResult.starts !== 8 ||
    lifecycleResult.aborts !== 8 ||
    lifecycleResult.created !== 4 ||
    lifecycleResult.revoked !== 4
  )
    throw Error(`lifecycle imbalance ${JSON.stringify(lifecycleResult)}`);
  console.log(
    JSON.stringify({
      engine,
      twoDevices: true,
      otherViewer: true,
      reaction: true,
      reply: true,
      mentionAndAttachment: true,
      replyReactionAndRead: true,
      lostReserveRecoveredSameSnapshot: true,
      olderSearchAnchor: true,
      unloadedUnreadJump: true,
      personalReplyBookmark: true,
      lostPagePreservedDraft: true,
      revoked: true,
      repeatedLifecycle: lifecycleResult,
      syntheticVisibility: visibilityEvidence,
      refreshDraftAndMentionPreserved: true,
      entryId,
    }),
  );
} finally {
  await browser?.close();
  await server.close();
  host.close();
  await rm(temp, { recursive: true, force: true });
}
