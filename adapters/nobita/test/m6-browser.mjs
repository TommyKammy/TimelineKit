import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
const root = resolve(import.meta.dirname, "../../.."),
  nobita = process.env.NOBITA_DIR || resolve(import.meta.dirname, "../../../../Nobita");
const { build } = createRequire(nobita + "/packages/element/package.json")(
  "esbuild",
);
const { chromium } = createRequire(root + "/package.json")("@playwright/test");
const temp = await mkdtemp(join(tmpdir(), "timeline-m6-"));
let browser;
try {
  await writeFile(
    join(temp, "entry.js"),
    `import * as api from ${JSON.stringify(process.env.TIMELINE_M6_ENTRY ?? root + "/adapters/nobita/dist/search.js")};globalThis.api=api;`,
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
  await page.setContent("<div id=host></div>");
  await page.addScriptTag({
    type: "module",
    content: bundle.outputFiles[0].text,
  });
  await page.waitForFunction(() => globalThis.api);
  await page.evaluate(() => {
    globalThis.calls = [];
    globalThis.nav = [];
    globalThis.scope = { tenantId: "t", subject: { type: "ticket", id: "1" } };
    const transport = {
      search: (query, cursor, signal) =>
        new Promise((resolve) =>
          calls.push({ query, cursor, signal, resolve }),
        ),
    };
    globalThis.view = api.mountSearchView(document.querySelector("#host"), {
      scope,
      accessVersion: "a",
      transport,
      onNavigate: (x) => nav.push(x),
      onAccessLost: () => (globalThis.revoked = true),
    });
  });
  const input = page.getByRole("searchbox");
  await input.fill("承認");
  if (await page.evaluate(() => calls.length))
    throw Error("typing searched without consent");
  const compositionDefaultAllowed = await input.evaluate((e) => {
    e.dispatchEvent(
      new CompositionEvent("compositionstart", { bubbles: true }),
    );
    return e.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        keyCode: 229,
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  if (!compositionDefaultAllowed || (await page.evaluate(() => calls.length)))
    throw Error("IME confirmation was canceled or submitted");
  await input.evaluate((e) =>
    e.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })),
  );
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.waitForFunction(() => calls.length === 1);
  await page.evaluate(() =>
    calls[0].resolve({
      schemaVersion: 2,
      status: "ok",
      scope,
      accessVersion: "a",
      results: [
        {
          entryId: "one",
          projectionVersion: 2,
          snippet: { text: "😀承認<img>", ranges: [{ start: 1, end: 3 }] },
        },
        {
          entryId: "reply",
          parentEntryId: "root",
          projectionVersion: 1,
          snippet: { text: "other", ranges: [] },
        },
      ],
      nextCursor: "c",
    }),
  );
  await page.getByRole("button", { name: /承認/ }).waitFor();
  if (
    (await page.locator("mark").textContent()) !== "承認" ||
    (await page.locator("#host img").count())
  )
    throw Error("unsafe highlight");
  await page.getByRole("button", { name: /other/ }).click();
  const nav = await page.evaluate(() => nav[0]);
  if (nav.entryId !== "reply" || nav.parentEntryId !== "root")
    throw Error("reply navigation lost");
  await page.getByRole("button", { name: "Load more results" }).click();
  await page.waitForFunction(() => calls.length === 2);
  await page.evaluate(() =>
    calls[1].resolve({
      schemaVersion: 2,
      status: "ok",
      scope,
      accessVersion: "a",
      results: [
        {
          entryId: "third",
          projectionVersion: 1,
          snippet: { text: "third", ranges: [] },
        },
      ],
      nextCursor: "c2",
    }),
  );
  await page.getByRole("button", { name: /third/ }).waitFor();
  await page.getByRole("button", { name: "Load more results" }).click();
  await page.waitForFunction(() => calls.length === 3);

  await page.getByRole("button", { name: /承認/ }).focus();
  await page.evaluate(() =>
    view.invalidate({
      entryId: "one",
      projectionVersion: 3,
      contentState: "visible",
    }),
  );
  if (
    (await page.getByRole("button", { name: /承認/ }).count()) ||
    !(await page.getByRole("button", { name: /other/ }).count()) ||
    (await page.getByRole("button", { name: "Load more results" }).isVisible())
  )
    throw Error("stale hit retention failed");
  await page.evaluate(() =>
    calls[2].resolve({
      schemaVersion: 2,
      status: "ok",
      scope,
      accessVersion: "a",
      results: [
        {
          entryId: "one",
          projectionVersion: 2,
          snippet: { text: "stale", ranges: [] },
        },
      ],
      nextCursor: null,
    }),
  );
  await page.evaluate(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  if (await page.getByRole("button", { name: /stale/ }).count())
    throw Error("late page restored stale hit");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.waitForFunction(() => calls.length === 4);
  await page.evaluate(() =>
    calls[3].resolve({
      schemaVersion: 2,
      status: "ok",
      scope,
      accessVersion: "a",
      results: [
        {
          entryId: "safe",
          projectionVersion: 1,
          snippet: { text: "safe", ranges: [] },
        },
      ],
      nextCursor: "next",
    }),
  );
  await page.getByRole("button", { name: /safe/ }).waitFor();
  await page.getByRole("button", { name: "Load more results" }).click();
  await page.waitForFunction(() => calls.length === 5);
  await page.evaluate(() =>
    calls[4].resolve({
      schemaVersion: 2,
      status: "ok",
      scope,
      accessVersion: "a",
      results: [
        {
          entryId: "fresh",
          projectionVersion: 1,
          snippet: { text: "fresh", ranges: [] },
        },
        {
          entryId: "one",
          projectionVersion: 2,
          snippet: { text: "stale", ranges: [] },
        },
      ],
      nextCursor: null,
    }),
  );
  await page
    .getByText("Results changed. Search again.", { exact: true })
    .waitFor();
  if (
    (await page.getByRole("button", { name: /fresh/ }).count()) ||
    !(await page.getByRole("button", { name: /safe/ }).count())
  )
    throw Error("stale page partially rendered");
  const rootResult = { entryId: "root", projectionVersion: 1, snippet: { text: "root hit", ranges: [] } };
  const child = { entryId: "reply", parentEntryId: "root", projectionVersion: 1, snippet: { text: "reply hit", ranges: [] } };
  const submitResults = async (results, accessVersion = "a") => {
    const count = await page.evaluate(() => calls.length);
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await page.waitForFunction((before) => calls.length > before, count);
    await page.evaluate(({ results, accessVersion }) => calls.at(-1).resolve({
      schemaVersion: 2, status: "ok", scope, accessVersion, results, nextCursor: null,
    }), { results, accessVersion });
  };
  const rootHit = page.getByRole("button", { name: "root hit Open result", exact: true });
  const replyHit = page.getByRole("button", { name: "Reply reply hit Open result", exact: true });
  const changed = page.getByRole("status").filter({ hasText: "Results changed. Search again." });

  await submitResults([rootResult, child]);
  await rootHit.waitFor();
  await replyHit.focus();
  await page.evaluate(() => view.invalidate({ entryId: "root", projectionVersion: 2, contentState: "deleted" }));
  if (await rootHit.count() || !(await replyHit.evaluate(node => document.activeElement === node)))
    throw Error("deletion purged a readable reply or retained the root hit");
  await submitResults([rootResult]);
  await changed.waitFor();
  if (await rootHit.count()) throw Error("deleted root was restored by a stale search result");
  await submitResults([child]);
  await replyHit.waitFor();
  await page.evaluate(() => {
    view.invalidate({ entryId: "root", projectionVersion: 3, contentState: "redacted" });
    view.invalidate({ entryId: "root", projectionVersion: 2, contentState: "deleted" });
  });
  if (await replyHit.count()) throw Error("restricted root retained a reply hit");
  await submitResults([child]);
  await changed.waitFor();
  if (await replyHit.count()) throw Error("restricted root's reply was restored");
  await submitResults([], "changed");
  await page.waitForFunction(() => revoked === true);
  if (
    (await input.inputValue()) !== "" ||
    (await page.locator("#host li").count())
  )
    throw Error("revoked search retained data");
  console.log(
    JSON.stringify({
      explicitSubmit: true,
      syntheticIme: true,
      safeCodepointHighlight: true,
      replyNavigation: true,
      deletedRootKeepsReplyHits: true,
      restrictedRootBlocksReplyHits: true,
      independentPaging: true,
      selectiveStalePurge: true,
      latePageDiscarded: true,
      accessPurged: true,
      stalePageAtomic: true,
      imeDefaultAllowed: compositionDefaultAllowed,
    }),
  );
  await page.evaluate(() => {
    view.destroy();
    globalThis.waiting = [];
    view = api.mountSearchView(document.querySelector("#host"), {
      scope,
      accessVersion: "a",
      transport: {
        search: (query, cursor, signal) =>
          new Promise((resolve) => waiting.push({ signal, resolve })),
      },
      onNavigate: () => {},
    });
  });
  await page.getByRole("searchbox").fill("timeout");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page
    .getByText("Search timed out. Try again.", { exact: true })
    .waitFor();
  if (!(await page.evaluate(() => waiting[0].signal.aborted)))
    throw Error("timeout did not abort");
  await page.evaluate(() =>
    waiting[0].resolve({
      schemaVersion: 2,
      status: "ok",
      scope,
      accessVersion: "a",
      results: [
        {
          entryId: "late",
          projectionVersion: 1,
          snippet: { text: "late result", ranges: [] },
        },
      ],
      nextCursor: null,
    }),
  );
  await page.evaluate(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  if (await page.getByRole("button", { name: /late result/ }).count())
    throw Error("timeout response restored data");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.waitForFunction(() => waiting.length === 2);
  await page.evaluate(() =>
    waiting[1].resolve({ schemaVersion: 2, status: "restart" }),
  );
  await page
    .getByText("Results changed. Search again.", { exact: true })
    .waitFor();
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.waitForFunction(() => waiting.length === 3);
  await page.evaluate(() =>
    waiting[2].resolve({ schemaVersion: 2, status: "unavailable" }),
  );
  await page.getByText("Search is unavailable.", { exact: true }).waitFor();
  // Direct navigation races against deletion, stale responses and a new search.
  await page.evaluate(async () => {
    view.destroy();
    const host = document.querySelector("#host");
    let moves = 0, mode = "blocked", release, signal;
    const response = {
      schemaVersion: 2, scope, accessVersion: "a", status: "ok",
      results: ["first", "second"].map(entryId => ({
        entryId, projectionVersion: 3, snippet: { text: entryId, ranges: [] },
      })), nextCursor: "next",
    };
    const handle = api.mountSearchView(host, {
      scope, accessVersion: "a",
      transport: { search: async () => response },
      navigation: {
        async revealEntry(target, options) {
          if (target.projectionVersion !== 3 || options.clearFilter) throw Error("wrong options");
          signal = options.signal;
          moves++;
          if (mode === "delayed") await new Promise(resolve => { release = resolve; });
          return mode === "blocked" ? { status: mode } : { status: "shown", changed: mode === "edited" };
        },
        async restorePosition() { return { status: "shown", changed: false }; },
      },
    });
    const input = host.querySelector("input");
    input.value = "first";
    host.querySelector("form").requestSubmit();
    await Promise.resolve();
    const [first, second] = host.querySelectorAll("li button");
    first.click();
    await Promise.resolve();
    if (!host.textContent.includes("Finish your draft") || host.querySelector("[aria-current]"))
      throw Error("blocked navigation selected a row");
    mode = "delayed";
    second.click();
    handle.invalidate({ entryId: "second", projectionVersion: 4, contentState: "deleted" });
    if (!signal.aborted || second.isConnected) throw Error("deleted hit survived");
    release();
    await Promise.resolve();
    await Promise.resolve();
    if (host.querySelector("[aria-current]")) throw Error("stale navigation won");
    first.click();
    input.value = "edited";
    input.dispatchEvent(new Event("input"));
    if (!signal.aborted || first.isConnected) throw Error("query did not cancel reveal");
    release();
    first.click();
    if (moves !== 3) throw Error("detached hit moved");
    response.results.pop();
    host.querySelector("form").requestSubmit();
    await Promise.resolve();
    mode = "edited";
    host.querySelector("li button").click();
    await Promise.resolve();
    if (host.querySelector("li") || !host.textContent.includes("Results changed"))
      throw Error("newer projection retained stale snippet");
    host.querySelector("form").requestSubmit();
    await Promise.resolve();
    if (host.querySelector("li")) throw Error("late projection was restored");
    handle.destroy();
  });
  console.log(
    JSON.stringify({
      timeoutAborted: true,
      lateTimeoutDiscarded: true,
      restartDistinct: true,
      unavailableDistinct: true,
    }),
  );
} finally {
  await browser?.close();
  await rm(temp, { recursive: true, force: true });
}
