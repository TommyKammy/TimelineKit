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
const temp = await mkdtemp(join(tmpdir(), "timeline-m7-budget-"));
let browser;
try {
  await writeFile(
    join(temp, "entry.js"),
    `import * as retention from ${JSON.stringify(root + "/adapters/nobita/dist/retention.js")};import * as search from ${JSON.stringify(root + "/adapters/nobita/dist/search.js")};import * as sync from ${JSON.stringify(root + "/adapters/nobita/dist/sync.js")};globalThis.api={...retention,...search,...sync};`,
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
    globalThis.budget = api.createRetentionBudget({ entries: 1 });
    const item = fixture.entries[0];
    const syncTransport = {
      snapshot: async () => ({
        schemaVersion: 2,
        kind: "snapshot",
        checkpoint: "c",
        page: { ...fixture, nextCursor: null },
        companions: [],
      }),
      page: async () => {},
      stream: (checkpoint, { signal }) =>
        new Promise((resolve) =>
          signal.addEventListener("abort", resolve, { once: true }),
        ),
    };
    globalThis.sync = api.mountSyncView(document.querySelector("#timeline"), {
      scope: fixture.scope,
      transport: syncTransport,
      budget,
    });
    const searchTransport = {
      search: async () => ({
        schemaVersion: 2,
        status: "ok",
        scope: fixture.scope,
        accessVersion: fixture.accessVersion,
        results: [
          {
            entryId: item.entry.id,
            projectionVersion: item.entry.projectionVersion,
            snippet: { text: "same id", ranges: [] },
          },
        ],
        nextCursor: null,
      }),
    };
    globalThis.search = api.mountSearchView(document.querySelector("#search"), {
      scope: fixture.scope,
      accessVersion: fixture.accessVersion,
      transport: searchTransport,
      budget,
      onNavigate: () => {},
    });
  }, fixture);
  await page.waitForFunction(() => budget.usage().entries === 1);
  await page.getByRole("searchbox").fill("same");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page
    .getByText("Result limit reached. Refine your search.", { exact: true })
    .waitFor();
  if (
    (await page.locator("#search li").count()) ||
    (await page.evaluate(() => budget.usage().entries)) !== 1
  )
    throw Error("over-budget update was not atomic");
  await page.evaluate(() => sync.destroy());
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.getByRole("button", { name: /same id/ }).waitFor();
  const usage = await page.evaluate(() => budget.usage());
  if (usage.entries !== 1) throw Error("budget not released");
  await page.evaluate(() => search.destroy());
  if ((await page.evaluate(() => budget.usage().entries)) !== 0)
    throw Error("search lease retained");
  console.log(
    JSON.stringify({
      sharedSameIdCountsTwice: true,
      refusalAtomic: true,
      releasedOnDestroy: true,
    }),
  );
} finally {
  await browser?.close();
  await rm(temp, { recursive: true, force: true });
}
