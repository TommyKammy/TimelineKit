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
const temp = await mkdtemp(join(tmpdir(), "timeline-m5-"));
let browser;
try {
  await writeFile(
    join(temp, "entry.js"),
    `import * as api from ${JSON.stringify(process.env.TIMELINE_M5_ENTRY ?? root + "/adapters/nobita/dist/sync.js")};globalThis.api=api;`,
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
  await page.evaluate((page) => {
    const row = (id, text, version = 1) => ({
      ...page.entries[0],
      entry: {
        ...page.entries[0].entry,
        id,
        projectionVersion: version,
        content: { kind: "comment", body: { format: "plain", text } },
      },
    });
    globalThis.first = row("first", "old");
    globalThis.second = row("second", "stable");
    globalThis.older = row("older", "old page");
    globalThis.basePage = {
      ...page,
      entries: [first, second],
      nextCursor: "cursor",
    };
    globalThis.streams = [];
    globalThis.cancelled = 0;
    let snapshots = 0;
    globalThis.transport = {
      snapshot: async () => ({
        schemaVersion: 2,
        kind: "snapshot",
        checkpoint: "c0",
        page: basePage,
        companions: [],
      }),
      page: () => new Promise((resolve) => (globalThis.resolvePage = resolve)),
      stream: (checkpoint, { signal, onFrame }) =>
        new Promise((resolve) => {
          const stream = { checkpoint, onFrame, resolve, signal };
          streams.push(stream);
          signal.addEventListener(
            "abort",
            () => {
              cancelled++;
              resolve();
            },
            { once: true },
          );
        }),
    };
    globalThis.handle = api.mountSyncView(document.querySelector("#host"), {
      scope: page.scope,
      transport,
      onAccessLost: () => (globalThis.revoked = true),
    });
    globalThis.sensitive = 0;
    globalThis.rowSensitive = 0;
    handle.registerSensitive(
      {
        destroy() {
          rowSensitive++;
        },
      },
      "older",
    );
    handle.registerSensitive({
      destroy() {
        sensitive++;
      },
    });
    globalThis.frame = (base, next, changes) => ({
      schemaVersion: 2,
      kind: "delta",
      scope: page.scope,
      viewId: page.viewId,
      accessVersion: page.accessVersion,
      base,
      next,
      changes,
    });
  }, fixture);
  await page.waitForFunction(
    () =>
      streams.length === 1 &&
      document.querySelectorAll("#host li").length === 2,
  );
  const stable = await page.locator("[data-entry-id=second]").elementHandle();
  await stable.evaluate((e) => {
    e.tabIndex = -1;
    e.focus();
  });
  const r = await page.evaluate(async () => {
    const entry = {
      ...first,
      entry: {
        ...first.entry,
        projectionVersion: 2,
        content: { kind: "comment", body: { format: "plain", text: "edited" } },
      },
    };
    globalThis.firstFrame = frame("c0", "c1", [
      { type: "upsert", placement: "existing", entry },
    ]);
    return streams[0].onFrame(firstFrame);
  });
  if (
    r.status !== "applied" ||
    r.checkpoint !== "c1" ||
    !(await page.locator("[data-entry-id=first]").textContent()).includes(
      "edited",
    )
  )
    throw Error("delta not applied");
  if (!(await stable.evaluate((e) => document.activeElement === e)))
    throw Error("unrelated focus lost");
  await page.evaluate(async () => {
    const fresh = {
      ...first,
      entry: {
        ...first.entry,
        id: "new",
        content: {
          kind: "comment",
          body: { format: "plain", text: "new secret" },
        },
      },
    };
    await streams[0].onFrame(
      frame("c1", "c2", [{ type: "upsert", placement: "new", entry: fresh }]),
    );
  });
  const duplicate = await page.evaluate(() => streams[0].onFrame(firstFrame));
  if (duplicate.status !== "duplicate" || duplicate.checkpoint !== "c2")
    throw Error("old replay advanced checkpoint");
  if (await page.locator("[data-entry-id=new]").count())
    throw Error("new item entered baseline");
  await page.getByRole("button", { name: "Show new content (1)" }).waitFor();
  await page.getByRole("button", { name: "Load older" }).click();
  await page.waitForFunction(() => typeof resolvePage === "function");
  await page.evaluate(async () => {
    await streams[0].onFrame(
      frame("c2", "c3", [{ type: "remove", entryId: "older" }]),
    );
    resolvePage({
      schemaVersion: 2,
      kind: "page",
      page: { ...basePage, entries: [older], nextCursor: null },
      companions: [],
    });
  });
  await page.waitForFunction(
    () =>
      document.querySelector("button") &&
      ![...document.querySelectorAll("button")].some(
        (b) => b.textContent === "Load older" && !b.hidden,
      ),
  );
  if ((await page.evaluate(() => rowSensitive)) !== 1)
    throw Error("row handle survived removal");
  if (await page.locator("[data-entry-id=older]").count())
    throw Error("late page resurrected");
  await page.evaluate(() => streams[0].resolve());
  await page.waitForFunction(() => streams.length === 2);
  const resumed = await page.evaluate(() => streams[1].checkpoint);
  if (resumed !== "c3") throw Error("wrong resume checkpoint");
  await page.evaluate(async () => {
    await streams[1].onFrame({
      schemaVersion: 2,
      kind: "reset",
      reason: "access_changed",
    });
  });
  await page.waitForFunction(() => revoked === true);
  const purged = await page.evaluate(
    () =>
      document.querySelectorAll("#host li").length === 0 &&
      sensitive === 1 &&
      streams[1].signal.aborted,
  );
  if (!purged) throw Error("revocation failed");
  console.log(
    JSON.stringify({
      actualDelta: true,
      unrelatedFocusRetained: true,
      newBufferSeparate: true,
      latePageSuppressed: true,
      resumedFromApplied: resumed,
      revocationPurged: purged,
      duplicateKeptCheckpoint: true,
      rowHandleRevoked: true,
    }),
  );
  const lifecycle = await page.evaluate(async (fixture) => {
    handle.destroy();
    Object.defineProperty(document, "hidden", {
      value: false,
      writable: true,
      configurable: true,
    });
    let snapshots = 0,
      resolveOldPage;
    const connections = [];
    let pageCalls = 0;
    const olderEntry = {
      ...fixture.entries[0],
      entry: { ...fixture.entries[0].entry, id: "loaded-older" },
    };
    const newEntry = {
      ...fixture.entries[0],
      entry: { ...fixture.entries[0].entry, id: "buffered-new" },
    };
    const transport = {
      snapshot: async () => {
        snapshots++;
        return {
          schemaVersion: 2,
          kind: "snapshot",
          checkpoint: "x",
          page: { ...fixture, nextCursor: "cursor" },
          companions: [],
        };
      },
      page: () =>
        ++pageCalls === 1
          ? Promise.resolve({
              schemaVersion: 2,
              kind: "page",
              page: {
                ...fixture,
                entries: [olderEntry],
                nextCursor: "cursor2",
              },
              companions: [],
            })
          : new Promise((resolve) => { if(pageCalls===2) resolveOldPage = resolve; }),
      stream: (checkpoint, opts) =>
        new Promise((resolve) => {
          connections.push({ checkpoint, ...opts });
          opts.signal.addEventListener("abort", resolve, { once: true });
        }),
    };
    const host = document.querySelector("#host");
    const view = api.mountSyncView(host, { scope: fixture.scope, transport });
    await new Promise((r) => setTimeout(r, 0));
    host.querySelectorAll("button")[2].click();
    await new Promise((r) => setTimeout(r, 0));
    await connections[0].onFrame({
      schemaVersion: 2,
      kind: "delta",
      scope: fixture.scope,
      viewId: fixture.viewId,
      accessVersion: fixture.accessVersion,
      base: "x",
      next: "y",
      changes: [{ type: "upsert", placement: "new", entry: newEntry }],
    });
    const focused = host.querySelector("[data-entry-id=loaded-older]");
    focused.tabIndex = -1;
    focused.focus();
    host.querySelectorAll("button")[2].click();
    await new Promise((r) => setTimeout(r, 0));
    document.hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    const stopped =
      connections[0].signal.aborted &&
      !host.querySelectorAll("button")[2].disabled;
    document.hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((r) => setTimeout(r, 0));
    const resumed =
      snapshots === 1 &&
      connections.length === 2 &&
      connections[1].checkpoint === "y" &&
      document.activeElement === focused &&
      !!host.querySelector("[data-entry-id=loaded-older]") &&
      !host.querySelectorAll("button")[1].hidden;
    host.querySelectorAll("button")[2].click();
    await new Promise((r) => setTimeout(r, 0));
    resolveOldPage({
      schemaVersion: 2,
      kind: "page",
      page: { ...fixture, entries: [], nextCursor: null },
      companions: [],
    });
    await new Promise((r) => setTimeout(r, 0));
    const newerPageStillBusy = host.querySelectorAll("button")[2].disabled;
    view.destroy();
    const disposed = connections[1]?.signal.aborted;
    delete document.hidden;
    return { stopped, resumed, disposed, newerPageStillBusy };
  }, fixture);
  if (
    !lifecycle.stopped ||
    !lifecycle.resumed ||
    !lifecycle.disposed ||
    !lifecycle.newerPageStillBusy
  )
    throw Error("visibility lifecycle failed " + JSON.stringify(lifecycle));
  console.log(
    JSON.stringify({
      hiddenStreamStopped: true,
      visibleResumedCheckpoint: true,
      loadedRowsAndFocusPreserved: true,
      stalePageDidNotUnlockNewRequest: true,
      teardownStopped: true,
    }),
  );
  const recovery = await page.evaluate(async (fixture) => {
    const host = document.createElement("div");
    document.body.append(host);
    let snapshots = 0,
      stream,
      resolveReload,
      firstDestroyed = 0,
      allDestroyed = 0;
    const target = {
      ...fixture.entries[0],
      entry: { ...fixture.entries[0].entry, id: "older" },
    };
    const { content, ...base } = target.entry;
    const tombstone = {
      ...target,
      entry: { ...base, contentState: "deleted", projectionVersion: 2 },
      writeRevision: null,
      capabilities: { edit: false, delete: false },
    };
    const transport = {
      snapshot: () =>
        ++snapshots === 1
          ? Promise.resolve({
              schemaVersion: 2,
              kind: "snapshot",
              checkpoint: "g0",
              page: { ...fixture, nextCursor: "older" },
              companions: [],
            })
          : new Promise((resolve) => (resolveReload = resolve)),
      page: async () => ({
        schemaVersion: 2,
        kind: "page",
        page: { ...fixture, entries: [tombstone], nextCursor: null },
        companions: [],
      }),
      stream: (checkpoint, opts) =>
        new Promise((resolve) => {
          stream = { ...opts, resolve };
          opts.signal.addEventListener("abort", resolve, { once: true });
        }),
    };
    const view = api.mountSyncView(host, { scope: fixture.scope, transport });
    view.registerSensitive(
      {
        destroy() {
          firstDestroyed++;
        },
      },
      "older",
    );
    await new Promise((r) => setTimeout(r, 0));
    host.querySelectorAll("button")[2].click();
    await new Promise((r) => setTimeout(r, 0));
    view.registerSensitive({
      destroy() {
        allDestroyed++;
      },
    });
    await stream.onFrame({ schemaVersion: 2, kind: "reset", reason: "gap" });
    const beforeReload =
      firstDestroyed === 1 &&
      allDestroyed === 1 &&
      host.querySelectorAll("li").length === 0 &&
      typeof resolveReload === "function";
    view.destroy();
    host.remove();
    return beforeReload;
  }, fixture);
  if (!recovery)
    throw Error("tombstone or deferred gap reset retained a handle");
  console.log(
    JSON.stringify({ pageTombstonePurged: true, gapPurgedBeforeReload: true }),
  );
  const expired = await page.evaluate(async (fixture) => {
    const host = document.createElement("div");
    document.body.append(host);
    let snapshots = 0,
      destroyed = 0;
    const transport = {
      snapshot: () =>
        ++snapshots === 1
          ? Promise.resolve({
              schemaVersion: 2,
              kind: "snapshot",
              checkpoint: "x",
              page: { ...fixture, nextCursor: "cursor" },
              companions: [],
            })
          : new Promise(() => {}),
      page: async () => {
        throw Object.assign(new Error("expired"), { code: "CURSOR_EXPIRED" });
      },
      stream: (checkpoint, { signal }) =>
        new Promise((resolve) =>
          signal.addEventListener("abort", resolve, { once: true }),
        ),
    };
    const view = api.mountSyncView(host, { scope: fixture.scope, transport });
    view.registerSensitive({
      destroy() {
        destroyed++;
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    host.querySelectorAll("button")[2].click();
    await new Promise((r) => setTimeout(r, 0));
    const ok = destroyed === 1 && !host.querySelector("li") && snapshots === 2;
    view.destroy();
    host.remove();
    return ok;
  }, fixture);
  if (!expired) throw Error("cursor expiry retained protected state");
  const protocol = await page.evaluate(async (fixture) => {
    const host = document.createElement("div");
    document.body.append(host);
    let snapshots = 0,
      destroyed = 0,
      rejectStream;
    const transport = {
      snapshot: () =>
        ++snapshots === 1
          ? Promise.resolve({
              schemaVersion: 2,
              kind: "snapshot",
              checkpoint: "x",
              page: { ...fixture, nextCursor: null },
              companions: [],
            })
          : new Promise(() => {}),
      page: async () => {},
      stream: () => new Promise((resolve, reject) => (rejectStream = reject)),
    };
    const view = api.mountSyncView(host, { scope: fixture.scope, transport });
    view.registerSensitive({
      destroy() {
        destroyed++;
      },
    });
    await new Promise((r) => setTimeout(r, 0));
    rejectStream(
      Object.assign(new Error("invalid"), { code: "CONTRACT_INVALID" }),
    );
    await new Promise((r) => setTimeout(r, 0));
    const ok = destroyed === 1 && !host.querySelector("li") && snapshots === 2;
    view.destroy();
    host.remove();
    return ok;
  }, fixture);
  if (!protocol) throw Error("protocol failure did not reset");
  console.log(
    JSON.stringify({
      expiredCursorPurged: true,
      protocolFailureRecovered: true,
    }),
  );
} finally {
  await browser?.close();
  await rm(temp, { recursive: true, force: true });
}
