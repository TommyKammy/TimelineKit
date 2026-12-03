import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import {
  createReferenceTimelineHost,
  createServer,
} from "../../../examples/host/src/index.ts";
const root = resolve(import.meta.dirname, "../../.."),
  nobita = process.env.NOBITA_DIR || resolve(import.meta.dirname, "../../../../Nobita"),
  playwright = createRequire(root + "/package.json")("@playwright/test");
const engine = process.env.TIMELINE_BROWSER ?? "chromium";
if (!["chromium", "firefox", "webkit"].includes(engine))
  throw Error("Invalid browser");
const { build } = createRequire(nobita + "/packages/element/package.json")(
  "esbuild",
);
const temp = await mkdtemp(join(tmpdir(), "timeline-m4-http-")),
  blobs = new Map();
const storage = {
  acquire(key) {
    if (blobs.has(key)) throw Error("exists");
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
const viewer = {
  tenantId: "t",
  viewerKey: "author",
  actor: { kind: "user", id: "author", label: "Author" },
};
const session = host.createSession({ viewer, access }),
  peer = host.createSession({ viewer, access });
const created = host.submitComment(session, {
  scope,
  submissionId: "initial",
  audience: "participants",
  body: { format: "plain", text: "original" },
});
if (created.status !== "committed") throw Error("setup");
const entryId = created.receipt.entryId;
const server = await createServer({ host, port: 0 });
let browser;
try {
  await writeFile(
    join(temp, "entry.js"),
    `import * as api from ${JSON.stringify(root + "/adapters/nobita/dist/edits.js")};import {createEditHttpClient} from ${JSON.stringify(root + "/examples/host/src/edits-http-client.ts")};import {createAttachmentHttpClient} from ${JSON.stringify(root + "/examples/host/src/attachments-http-client.ts")};globalThis.api={...api,createEditHttpClient,createAttachmentHttpClient};`,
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
  await page.setContent("<div id=host></div>");
  await page.addScriptTag({
    type: "module",
    content: bundle.outputFiles[0].text,
  });
  await page.waitForFunction(() => globalThis.api);
  const version = host.editProjection(session, scope, entryId).accessVersion;
  await page.evaluate(
    async ({ scope, version, csrf, entryId }) => {
      globalThis.editClient = api.createEditHttpClient({
        scope,
        accessVersion: version,
        csrfToken: csrf,
      });
      globalThis.attachClient = api.createAttachmentHttpClient({
        scope,
        accessVersion: version,
        csrfToken: csrf,
      });
      const projection = await editClient.projection(entryId);
      let id = 0;
      globalThis.view = api.mountEditView(document.querySelector("#host"), {
        scope,
        accessVersion: version,
        projection,
        transport: editClient,
        attachments: attachClient,
        newOperationId: () => `browser-op-${++id}`,
      });
    },
    { scope, version, csrf: session.csrfToken, entryId },
  );
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.keyboard.insertText("draft ");
  const current = host.editProjection(peer, scope, entryId);
  const peerCommand = {
    schemaVersion: 2,
    scope,
    operationId: "peer-op",
    targetId: entryId,
    expectedWriteRevision: current.writeRevision,
    audience: "participants",
    action: "edit",
    body: { format: "plain", text: "peer update" },
    attachments: [],
    mentions: [],
  };
  host.reserveEdit(peer, peerCommand);
  const peerResult = host.commitEdit(peer, peerCommand);
  if (peerResult.status !== "committed") throw Error("peer setup failed");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("button", { name: "Re-edit", exact: true }).waitFor();
  const compare = await page.locator("#host").textContent();
  if (!compare.includes("peer update") || !compare.includes("draft original"))
    throw Error("missing conflict comparison");
  await page.getByRole("button", { name: "Re-edit", exact: true }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.waitForFunction(
    () =>
      document.querySelector("#host").textContent.includes("draft original") &&
      document.querySelector("#host time"),
  );
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  const dialog = page.locator("dialog");
  if (
    !(await dialog.evaluate((e) => e.open)) ||
    !(await page.evaluate(
      () => document.activeElement?.textContent === "Cancel",
    ))
  )
    throw Error("unsafe dialog focus");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page
    .locator("dialog")
    .getByRole("button", { name: "Delete", exact: true })
    .click();
  await page.waitForFunction(() =>
    document.querySelector("#host").textContent.includes("deleted"),
  );
  if ((await page.locator("#host").textContent()).includes("draft original"))
    throw Error("deleted body retained");
  const focusedTombstone = await page.evaluate(
    () =>
      document.activeElement ===
      document.querySelector("#host").firstElementChild,
  );
  if (!focusedTombstone) throw Error("focus lost after deletion");
  console.log(
    JSON.stringify(
      {
        engine,
        browser: browser.version(),
        realConflict: true,
        reeditSaved: true,
        deleteConfirmation: true,
        deletedContentCleared: true,
        focusedTombstone,
      },
      null,
      2,
    ),
  );
} finally {
  await browser?.close();
  await server.close();
  host.close();
  await rm(temp, { recursive: true, force: true });
}
