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
const temp = await mkdtemp(join(tmpdir(), "timeline-m5-http-"));
const scope = { tenantId: "t", subject: { type: "ticket", id: "1" } };
const host = createReferenceTimelineHost({
  databasePath: join(temp, "host.sqlite"),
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
const session = host.createSession({
  viewer: {
    tenantId: "t",
    viewerKey: "author",
    actor: { kind: "user", id: "author", label: "Author" },
  },
  access,
});
const reader = host.createSession({
  viewer: {
    tenantId: "t",
    viewerKey: "reader",
    actor: { kind: "user", id: "reader", label: "Reader" },
  },
  access,
});
const initial = host.submitComment(session, {
  scope,
  submissionId: "initial",
  audience: "participants",
  body: { format: "plain", text: "original" },
});
if (initial.status !== "committed") throw Error("setup");
const entryId = initial.receipt.entryId;
const server = await createServer({ host, port: 0 });
let browser;
try {
  await writeFile(
    join(temp, "entry.js"),
    `import * as api from ${JSON.stringify(root + "/adapters/nobita/dist/sync.js")};import {createSyncHttpClient} from ${JSON.stringify(root + "/examples/host/src/sync-http-client.ts")};globalThis.api={...api,createSyncHttpClient};`,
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
  for (const token of [session.token, reader.token]) {
    const context = await browser.newContext();
    await context.addCookies([
      {
        name: "tk_session",
        value: token,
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
    await page.evaluate((scope) => {
      const upstream = api.createSyncHttpClient({ scope });
      globalThis.checkpoints = [];
      globalThis.transport = {
        ...upstream,
        stream: (checkpoint, options) => {
          const c = new AbortController();
          const abort = () => c.abort();
          options.signal.addEventListener("abort", abort, { once: true });
          globalThis.forceDrop = () => c.abort();
          checkpoints.push(checkpoint);
          return upstream
            .stream(checkpoint, { ...options, signal: c.signal })
            .finally(() => options.signal.removeEventListener("abort", abort));
        },
      };
      globalThis.view = api.mountSyncView(document.querySelector("#host"), {
        scope,
        transport,
        onAccessLost: () => (globalThis.revoked = true),
      });
      globalThis.destroyed = 0;
      view.registerSensitive({
        destroy() {
          destroyed++;
        },
      });
    }, scope);
    pages.push(page);
  }
  for (const page of pages)
    await page.getByText("original", { exact: true }).waitFor();
  const added = host.submitComment(session, {
    scope,
    submissionId: "added",
    audience: "participants",
    body: { format: "plain", text: "new message" },
  });
  if (added.status !== "committed") throw Error("add setup");
  for (const page of pages)
    await page.getByRole("button", { name: "Show new content (1)" }).waitFor();
  const projection = host.editProjection(session, scope, entryId);
  const edit = {
    schemaVersion: 2,
    scope,
    operationId: "edit",
    targetId: entryId,
    expectedWriteRevision: projection.writeRevision,
    audience: "participants",
    action: "edit",
    body: { format: "plain", text: "edited live" },
    attachments: [],
    mentions: [],
  };
  host.reserveEdit(session, edit);
  if (host.commitEdit(session, edit).status !== "committed")
    throw Error("edit setup");
  for (const page of pages)
    await page.getByText("edited live", { exact: true }).waitFor();
  await pages[0].evaluate(() => forceDrop());
  await pages[0].waitForFunction(
    () =>
      checkpoints.length >= 2 &&
      document.querySelector("[role=status]")?.textContent === "Live",
  );
  const resumed = await pages[0].evaluate(
    () => checkpoints[0] !== checkpoints[1],
  );
  if (!resumed) throw Error("stream did not resume from applied checkpoint");
  const current = host.editProjection(session, scope, entryId);
  const del = {
    schemaVersion: 2,
    scope,
    operationId: "delete",
    targetId: entryId,
    expectedWriteRevision: current.writeRevision,
    audience: "participants",
    action: "delete",
  };
  host.reserveEdit(session, del);
  if (host.commitEdit(session, del).status !== "committed")
    throw Error("delete setup");
  for (const page of pages)
    await page.waitForFunction((id) => {
      const row = document.querySelector(`[data-entry-id="${id}"]`);
      return (
        row?.dataset.contentState === "deleted" &&
        !row.textContent.includes("edited live")
      );
    }, entryId);
  await pages[0].getByRole("button", { name: "Show new content (1)" }).click();
  await pages[0].getByText("new message", { exact: true }).waitFor();
  if (
    (await pages[0]
      .locator(`[data-entry-id="${entryId}"]`)
      .getAttribute("data-content-state")) !== "deleted"
  )
    throw Error("deleted marker lost after latest");
  host.updateAccess(reader, {
    scopes: [
      { subject: scope.subject, read: [], comment: [], viewResults: false },
    ],
  });
  await pages[1].waitForFunction(() => globalThis.revoked === true);
  const purged = await pages[1].evaluate(
    () => document.querySelectorAll("#host li").length === 0 && destroyed === 1,
  );
  if (!purged) throw Error("revocation failed");
  console.log(
    JSON.stringify(
      {
        engine,
        browser: browser.version(),
        twoViewers: true,
        newBuffered: true,
        editDelta: true,
        actualReconnectFromApplied: resumed,
        deleteDelta: true,
        latestActionPreservedMarker: true,
        accessRevoked: purged,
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
