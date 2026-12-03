import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
const root = resolve(import.meta.dirname, "../../.."),
  nobita = process.env.NOBITA_DIR || resolve(import.meta.dirname, "../../../../Nobita");
const { build } = createRequire(nobita + "/packages/element/package.json")(
  "esbuild",
);
const { chromium } = createRequire(root + "/package.json")("@playwright/test");
const fixture = JSON.parse(
  await readFile(root + "/packages/core/fixtures/v2/valid-page.json", "utf8"),
);
const temp = await mkdtemp(join(tmpdir(), "timeline-m6-sync-"));
let browser;
try {
  await writeFile(
    join(temp, "entry.js"),
    `import * as search from ${JSON.stringify(root + "/adapters/nobita/dist/search.js")};import * as sync from ${JSON.stringify(root + "/adapters/nobita/dist/sync.js")};globalThis.api={...search,...sync};`,
  );
  const bundle = await build({
    entryPoints: [join(temp, "entry.js")],
    bundle: true,
    format: "esm",
    platform: "browser",
    write: false,
    logLevel: "silent",
  });
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  await page.setContent("<div id=timeline></div><div id=search></div>");
  await page.addScriptTag({
    type: "module",
    content: bundle.outputFiles[0].text,
  });
  await page.waitForFunction(() => globalThis.api);
  await page.evaluate((fixture) => {
    const item = fixture.entries[0];
    globalThis.entry = item;
    globalThis.calls = [];
    const transport = {
      search: async () => ({
        schemaVersion: 2,
        status: "ok",
        scope: fixture.scope,
        accessVersion: fixture.accessVersion,
        results: [
          {
            entryId: item.entry.id,
            projectionVersion: 1,
            snippet: {
              text: "matching result",
              ranges: [{ start: 0, end: 8 }],
            },
          },
        ],
        nextCursor: "cursor",
      }),
    };
    globalThis.search = api.mountSearchView(document.querySelector("#search"), {
      scope: fixture.scope,
      accessVersion: fixture.accessVersion,
      transport,
      onNavigate: () => {},
    });
    const syncTransport = {
      snapshot: async () => ({
        schemaVersion: 2,
        kind: "snapshot",
        checkpoint: "c0",
        page: { ...fixture, nextCursor: null },
        companions: [],
      }),
      page: async () => {},
      stream: (checkpoint, options) =>
        new Promise((resolve) => {
          globalThis.frame = options.onFrame;
          options.signal.addEventListener("abort", resolve, { once: true });
        }),
    };
    globalThis.timeline = api.mountSyncView(
      document.querySelector("#timeline"),
      {
        scope: fixture.scope,
        transport: syncTransport,
        onContentChange: (change) => {
          calls.push(change);
          search.invalidate(change);
        },
      },
    );
    timeline.registerSensitive(search);
    globalThis.fixture = fixture;
  }, fixture);
  await page.waitForFunction(() => typeof frame === "function");
  await page.getByRole("searchbox").fill("matching");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.getByRole("button", { name: /matching result/ }).waitFor();
  await page.evaluate(async () => {
    for (let i = 0; i < 5; i++) {
      const entry = {
        ...globalThis.entry,
        entry: { ...globalThis.entry.entry, id: `brand-new-${i}` },
      };
      await frame({
        schemaVersion: 2,
        kind: "delta",
        scope: fixture.scope,
        viewId: fixture.viewId,
        accessVersion: fixture.accessVersion,
        base: `c${i}`,
        next: `c${i + 1}`,
        changes: [{ type: "upsert", placement: "new", entry }],
      });
    }
  });
  if (
    (await page.evaluate(() => calls.length)) !== 0 ||
    !(await page.getByRole("button", { name: /matching result/ }).count())
  )
    throw Error("new append invalidated search");
  await page.evaluate(async () => {
    const entry = {
      ...globalThis.entry,
      entry: {
        ...globalThis.entry.entry,
        projectionVersion: 2,
        content: { kind: "comment", body: { format: "plain", text: "edited" } },
      },
    };
    await frame({
      schemaVersion: 2,
      kind: "delta",
      scope: fixture.scope,
      viewId: fixture.viewId,
      accessVersion: fixture.accessVersion,
      base: "c5",
      next: "c6",
      changes: [{ type: "upsert", placement: "existing", entry }],
    });
  });
  if (
    (await page.getByRole("button", { name: /matching result/ }).count()) ||
    (await page.getByRole("button", { name: "Load more results" }).isVisible())
  )
    throw Error("edit left stale search result");
  console.log(
    JSON.stringify({
      fiveAppendsPreservedSearch: true,
      editPurgedAndRetiredCursor: true,
    }),
  );
} finally {
  await browser?.close();
  await rm(temp, { recursive: true, force: true });
}
