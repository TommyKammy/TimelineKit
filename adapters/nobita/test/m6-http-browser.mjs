import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import {
  createReferenceTimelineHost,
  createServer,
} from "../../../examples/host/src/index.ts";
import {
  ensureSearchPartitionInTransaction,
  backfillSearchBatchInTransaction,
} from "../../../examples/host/src/search-index.ts";
import { searchIndexTerms } from "../../../packages/core/dist/v2/search/index.js";
const root = resolve(import.meta.dirname, "../../.."),
  nobita = process.env.NOBITA_DIR || resolve(import.meta.dirname, "../../../../Nobita"),
  playwright = createRequire(root + "/package.json")("@playwright/test");
const engine = process.env.TIMELINE_BROWSER ?? "chromium";
if (!["chromium", "firefox", "webkit"].includes(engine))
  throw Error("Invalid browser");
const { build } = createRequire(nobita + "/packages/element/package.json")(
  "esbuild",
);
const temp = await mkdtemp(join(tmpdir(), "timeline-m6-http-")),
  dbPath = join(temp, "host.sqlite"),
  scope = { tenantId: "t", subject: { type: "ticket", id: "1" } };
const host = createReferenceTimelineHost({ databasePath: dbPath });
const subject = scope.subject;
const author = host.createSession({
  viewer: {
    tenantId: "t",
    viewerKey: "author",
    actor: { kind: "user", id: "author", label: "Author" },
  },
  access: {
    scopes: [
      {
        subject,
        read: ["participants", "internal"],
        comment: ["participants", "internal"],
        viewResults: true,
      },
    ],
  },
});
const reader = host.createSession({
  viewer: {
    tenantId: "t",
    viewerKey: "reader",
    actor: { kind: "user", id: "reader", label: "Reader" },
  },
  access: {
    scopes: [
      {
        subject,
        read: ["participants"],
        comment: ["participants"],
        viewResults: true,
      },
    ],
  },
});
let target;
for (let i = 0; i < 35; i++) {
  const result = host.submitComment(author, {
    scope,
    submissionId: `s${i}`,
    audience: "participants",
    body: { format: "plain", text: `承認 item ${i}` },
  });
  if (result.status !== "committed") throw Error("setup");
  target = result.receipt.entryId;
}
host.submitComment(author, {
  scope,
  submissionId: "secret",
  audience: "internal",
  body: { format: "plain", text: "承認 confidential" },
});
const db = new DatabaseSync(dbPath);
try {
  const key = "t\x1fticket\x1f1";
  db.exec("BEGIN IMMEDIATE");
  for (const audience of ["participants", "internal"]) {
    ensureSearchPartitionInTransaction(db, key, audience);
    while (
      !backfillSearchBatchInTransaction(
        db,
        key,
        audience,
        searchIndexTerms,
        128,
      ).ready
    ) {}
  }
  db.exec("COMMIT");
} finally {
  db.close();
}
const server = await createServer({ host, port: 0 });
let browser;
try {
  await writeFile(
    join(temp, "entry.js"),
    `import * as search from ${JSON.stringify(root + "/adapters/nobita/dist/search.js")};import * as sync from ${JSON.stringify(root + "/adapters/nobita/dist/sync.js")};import {createSyncHttpClient} from ${JSON.stringify(root + "/examples/host/src/sync-http-client.ts")};globalThis.api={...search,...sync,createSyncHttpClient};`,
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
      value: reader.token,
      url: server.url,
      httpOnly: true,
      sameSite: "Strict",
    },
  ]);
  const page = await context.newPage();
  const requests = [];
  page.on("request", (r) => {
    if (new URL(r.url()).pathname === "/api/v2/timeline/search")
      requests.push({ url: r.url(), method: r.method(), body: r.postData() });
  });
  await page.goto(server.url);
  await page.setContent("<div id=timeline></div><div id=search></div>");
  await page.addScriptTag({
    type: "module",
    content: bundle.outputFiles[0].text,
  });
  await page.waitForFunction(() => globalThis.api);
  const version = host.syncSnapshot(reader, { scope, limit: 50 }).page
    .accessVersion;
  await page.evaluate(
    ({ scope, version, csrf }) => {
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
          onNavigate: (target) => (globalThis.target = target),
        },
      );
      const syncTransport = api.createSyncHttpClient({ scope });
      globalThis.timeline = api.mountSyncView(
        document.querySelector("#timeline"),
        {
          scope,
          transport: syncTransport,
          onContentChange: (change) => search.invalidate(change),
          onAccessLost: () => (globalThis.revoked = true),
        },
      );
      timeline.registerSensitive(search);
    },
    { scope, version, csrf: reader.csrfToken },
  );
  await page.getByRole("searchbox").fill("承認");
  if (requests.length) throw Error("search before submit");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.getByText("30 results shown", { exact: true }).waitFor();
  if ((await page.locator("#search").textContent()).includes("confidential"))
    throw Error("audience leak");
  if (requests.some((r) => new URL(r.url).search || r.method !== "POST"))
    throw Error("query exposed in URL");
  await page.getByRole("button", { name: "Load more results" }).click();
  await page.getByText("35 results shown", { exact: true }).waitFor();
  await page.getByRole("button", { name: /承認 item 34/ }).click();
  if ((await page.evaluate(() => target))?.entryId !== target)
    throw Error("navigation mismatch");
  const projection = host.editProjection(author, scope, target);
  const command = {
    schemaVersion: 2,
    scope,
    operationId: "edit",
    targetId: target,
    expectedWriteRevision: projection.writeRevision,
    audience: "participants",
    action: "edit",
    body: { format: "plain", text: "changed" },
    attachments: [],
    mentions: [],
  };
  host.reserveEdit(author, command);
  if (host.commitEdit(author, command).status !== "committed")
    throw Error("edit setup");
  await page
    .getByText("Results changed. Search again.", { exact: true })
    .waitFor();
  if (await page.getByRole("button", { name: /承認 item 34/ }).count())
    throw Error("stale result remained");
  if (!(await page.getByRole("button", { name: /承認 item 33/ }).count()))
    throw Error("unrelated result lost");
  host.updateAccess(reader, {
    scopes: [{ subject, read: [], comment: [], viewResults: false }],
  });
  await page.waitForFunction(() => globalThis.revoked === true);
  if (await page.locator("#search li").count())
    throw Error("access revoked results retained");
  console.log(
    JSON.stringify(
      {
        engine,
        browser: browser.version(),
        explicitPost: true,
        independentPaging: true,
        audienceFiltered: true,
        navigation: true,
        editRetiredHit: true,
        unrelatedRetained: true,
        accessPurged: true,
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
