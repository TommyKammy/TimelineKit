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
const temp = await mkdtemp(join(tmpdir(), "timeline-m3-browser-"));
let browser;
try {
  await writeFile(
    join(temp, "entry.js"),
    `import * as api from ${JSON.stringify(process.env.TIMELINE_M3_ENTRY ?? root + "/adapters/nobita/dist/m3.js")}; globalThis.api=api;`,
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
  await page.setContent('<div id="host"></div>');
  await page.addScriptTag({
    type: "module",
    content: bundle.outputFiles[0].text,
  });
  await page.evaluate(() => {
    const scope = { tenantId: "t", subject: { type: "ticket", id: "1" } },
      audience = "internal",
      context = { schemaVersion: 2, scope, audience };
    let file;
    globalThis.sent = [];
    globalThis.transport = {
      create: async (f) => {
        file = f;
        return { ...context, uploadId: "u", status: "awaiting_upload" };
      },
      upload: async (id, f, a, s, progress) => {
        progress(f.size, f.size);
        return { ...context, uploadId: id, status: "scanning" };
      },
      state: async (id) => ({
        ...context,
        uploadId: id,
        status: "ready",
        file,
      }),
      cancel: async (id) => ({ ...context, uploadId: id, status: "cancelled" }),
      candidates: async (a, q) => ({
        ...context,
        accessVersion: "a",
        candidates: [
          { userId: "stable-1", label: "Alice" },
          { userId: "stable-2", label: "Alice" },
        ],
      }),
      submit: async (request) => {
        sent.push(request);
        return { status: "unknown" };
      },
      lookup: async () => ({ status: "unknown" }),
      download: async () => new Blob(["hello"]),
    };
    globalThis.handle = api.mountAttachmentComposer(
      document.querySelector("#host"),
      {
        scope,
        audience,
        accessVersion: "a",
        newSubmissionId: () => "submission",
        transport,
      },
    );
    handle.focus();
  });
  await page.keyboard.insertText("😀 ");
  await page.keyboard.type("@");
  await page.waitForFunction(() =>
    document
      .querySelector("#host")
      .firstElementChild.firstElementChild.shadowRoot.textContent.includes(
        "Alice",
      ),
  );
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText(" hello");
  await page.locator("input[type=file]").setInputFiles({
    name: "note.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("hello"),
  });
  await page.getByText("ready", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.waitForFunction(() => sent.length === 1);
  const result = await page.evaluate(() => ({
    sent: sent[0],
    frozen: document.querySelector("input[type=file]").disabled,
    progress: document.querySelector("progress")?.value,
  }));
  console.log(JSON.stringify(result, null, 2));
  if (
    result.sent.mentions[0]?.userId !== "stable-2" ||
    result.sent.mentions[0]?.start !== 2 ||
    result.sent.mentions[0]?.end !== 8 ||
    result.sent.attachments[0]?.name !== "note.txt" ||
    !result.frozen
  )
    throw Error("M3 flow failed");
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await page.waitForFunction(() => sent.length === 2);
  const retrySame = await page.evaluate(
    () =>
      sent[0] === sent[1] &&
      Object.isFrozen(sent[0]) &&
      Object.isFrozen(sent[0].attachments),
  );
  if (!retrySame) throw Error("retry changed snapshot");

  await page.evaluate(() => {
    handle.destroy();
    sent.length = 0;
    const scope = { tenantId: "t", subject: { type: "ticket", id: "1" } };
    globalThis.handle = api.mountAttachmentComposer(
      document.querySelector("#host"),
      {
        scope,
        audience: "internal",
        accessVersion: "a",
        newSubmissionId: () => "edited",
        transport,
      },
    );
    handle.focus();
  });
  await page.keyboard.type("@");
  await page.waitForFunction(() =>
    document
      .querySelector("#host")
      .firstElementChild.firstElementChild.shadowRoot.textContent.includes(
        "Alice",
      ),
  );
  await page.keyboard.press("Enter");
  await page.keyboard.press("Backspace");
  await page.keyboard.insertText("Bob");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.waitForFunction(() => sent.length === 1);
  const edited = await page.evaluate(() => sent[0]);
  if (edited.mentions.length || !edited.body.plainText.includes("Bob"))
    throw Error("edited mention retained recipient");
  await page.evaluate(() => {
    handle.destroy();
    sent.length = 0;
    const scope = { tenantId: "t", subject: { type: "ticket", id: "1" } };
    globalThis.handle = api.mountAttachmentComposer(
      document.querySelector("#host"),
      {
        scope,
        audience: "internal",
        accessVersion: "a",
        newSubmissionId: () => "file-only",
        transport,
      },
    );
  });
  await page.locator("input[type=file]").setInputFiles({
    name: "only.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("data"),
  });
  await page.getByText("ready", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.waitForFunction(() => sent.length === 1);
  const fileOnly = await page.evaluate(() => sent[0]);
  if (
    fileOnly.body.format !== "plain" ||
    fileOnly.body.text !== "" ||
    fileOnly.attachments.length !== 1
  )
    throw Error("attachment-only send failed");
  console.log(
    JSON.stringify({ editedMentionRemoved: true, attachmentOnly: true }),
  );
  await page.evaluate(() => {
    handle.destroy();
    const scope = { tenantId: "t", subject: { type: "ticket", id: "1" } },
      context = { schemaVersion: 2, scope, audience: "internal" };
    globalThis.calls = [];
    globalThis.cancelled = [];
    const gated = {
      ...transport,
      candidates: (a, q, signal) =>
        new Promise((resolve) => calls.push({ q, signal, resolve })),
      create: () =>
        new Promise((resolve) => (globalThis.resolveCreate = resolve)),
      cancel: async (id) => {
        cancelled.push(id);
        return { ...context, uploadId: id, status: "cancelled" };
      },
    };
    globalThis.handle = api.mountAttachmentComposer(
      document.querySelector("#host"),
      {
        scope,
        audience: "internal",
        accessVersion: "a",
        newSubmissionId: () => "race",
        transport: gated,
      },
    );
    handle.focus();
  });
  await page.getByRole("button", { name: "Mention", exact: true }).click();
  await page.waitForFunction(() => calls.length === 1);
  const combo = page.getByRole("combobox");
  await combo.fill("A");
  await page.waitForFunction(() => calls.length === 2);
  await page.evaluate(() => {
    const scope = { tenantId: "t", subject: { type: "ticket", id: "1" } },
      base = {
        schemaVersion: 2,
        scope,
        audience: "internal",
        accessVersion: "a",
      };
    calls[1].resolve({
      ...base,
      candidates: [{ userId: "new", label: "New" }],
    });
    calls[0].resolve({
      ...base,
      candidates: [{ userId: "old", label: "Old" }],
    });
  });
  await page.getByRole("option", { name: "New" }).waitFor();
  const stale = await page.evaluate(
    () =>
      calls[0].signal.aborted &&
      !document.querySelector("[role=listbox]").textContent.includes("Old"),
  );
  if (!stale) throw Error("stale candidate visible");
  await page.keyboard.press("Escape");
  await page.locator("input[type=file]").setInputFiles({
    name: "late.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("late"),
  });
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await page.evaluate(() =>
    resolveCreate({
      schemaVersion: 2,
      scope: { tenantId: "t", subject: { type: "ticket", id: "1" } },
      audience: "internal",
      uploadId: "late",
      status: "awaiting_upload",
    }),
  );
  await page.waitForFunction(() => cancelled.includes("late"));
  if (await page.getByText("late.txt").count())
    throw Error("cancelled upload resurrected");
  console.log(
    JSON.stringify({
      staleCandidatesDiscarded: true,
      lateCreateCancelled: true,
    }),
  );
  await page.evaluate(() => {
    handle.destroy();
    const scope = { tenantId: "t", subject: { type: "ticket", id: "1" } };
    globalThis.attempts = [];
    const resumed = {
      ...transport,
      submit: async (request) => {
        attempts.push(request);
        return attempts.length === 1
          ? { status: "unknown" }
          : {
              status: "committed",
              receipt: {
                submissionId: request.submissionId,
                scope,
                entryId: "entry",
                committedAt: "2026-12-02T00:00:00Z",
                projection: "ready",
              },
            };
      },
      lookup: async () => ({ status: "pending" }),
    };
    globalThis.handle = api.mountAttachmentComposer(
      document.querySelector("#host"),
      {
        scope,
        audience: "internal",
        accessVersion: "a",
        newSubmissionId: () => "reserve-lost",
        transport: resumed,
      },
    );
    handle.focus();
  });
  await page.keyboard.insertText("recover reservation");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await page
    .getByRole("button", { name: "Continue submission", exact: true })
    .waitFor();
  if ((await page.evaluate(() => attempts.length)) !== 1)
    throw Error("pending was blindly resent");
  await page
    .getByRole("button", { name: "Continue submission", exact: true })
    .click();
  await page.waitForFunction(
    () =>
      attempts.length === 2 &&
      document.querySelector("[role=status]").textContent === "committed",
  );
  if (
    !(await page.evaluate(
      () => attempts[0] === attempts[1] && Object.isFrozen(attempts[0]),
    ))
  )
    throw Error("resume changed snapshot");
  console.log(
    JSON.stringify({
      pendingRequiresExplicitContinue: true,
      continuedSameSnapshot: true,
    }),
  );
  await page.evaluate(() => {
    handle.destroy();
    const scope = { tenantId: "t", subject: { type: "ticket", id: "1" } },
      context = { schemaVersion: 2, scope, audience: "internal" };
    let n = 0;
    const gated = {
      ...transport,
      create: async () => ({
        ...context,
        uploadId: "f" + ++n,
        status: "awaiting_upload",
      }),
      upload: (id, file, a, signal, progress) =>
        new Promise((resolve) => {
          globalThis.reportProgress = progress;
        }),
    };
    globalThis.handle = api.mountAttachmentComposer(
      document.querySelector("#host"),
      {
        scope,
        audience: "internal",
        accessVersion: "a",
        newSubmissionId: () => "limits",
        transport: gated,
      },
    );
  });
  await page.locator("input[type=file]").setInputFiles(
    Array.from({ length: 6 }, (_, i) => ({
      name: `file${i}.txt`,
      mimeType: "text/plain",
      buffer: Buffer.from("x"),
    })),
  );
  await page.waitForFunction(
    () => document.querySelectorAll("progress").length === 5,
  );
  const remove = page
    .getByRole("button", { name: "Remove", exact: true })
    .first();
  await remove.focus();
  await page.evaluate(() => reportProgress(1, 2));
  const keptFocus = await remove.evaluate((e) => document.activeElement === e);
  if (!keptFocus) throw Error("progress stole focus");
  await page.evaluate(() => {
    handle.destroy();
    const scope = { tenantId: "t", subject: { type: "ticket", id: "1" } },
      context = { schemaVersion: 2, scope, audience: "internal" };
    const gated = { ...transport, create: () => new Promise(() => {}) };
    globalThis.handle = api.mountAttachmentComposer(
      document.querySelector("#host"),
      {
        scope,
        audience: "internal",
        accessVersion: "a",
        newSubmissionId: () => "bytes",
        transport: gated,
      },
    );
  });
  await page.locator("input[type=file]").setInputFiles({
    name: "oversize.txt",
    mimeType: "text/plain",
    buffer: Buffer.alloc(10485761),
  });
  if (await page.locator("progress").count())
    throw Error("10 MiB limit failed");
  await page.locator("input[type=file]").setInputFiles(
    Array.from({ length: 3 }, (_, i) => ({
      name: `big${i}.txt`,
      mimeType: "text/plain",
      buffer: Buffer.alloc(10485760),
    })),
  );
  if ((await page.locator("progress").count()) !== 2)
    throw Error("25 MiB total limit failed");
  console.log(
    JSON.stringify({
      fileCountLimit: true,
      perFileLimit: true,
      totalLimit: true,
      progressKeepsFocus: keptFocus,
    }),
  );
  await page.evaluate(() => {
    handle.destroy();
    const scope = { tenantId: "t", subject: { type: "ticket", id: "1" } };
    globalThis.sent = [];
    const delayed = {
      ...transport,
      submit: () =>
        new Promise((resolve) => (globalThis.resolveLate = resolve)),
    };
    globalThis.handle = api.mountAttachmentComposer(
      document.querySelector("#host"),
      {
        scope,
        audience: "internal",
        accessVersion: "a",
        newSubmissionId: () => "revoked",
        transport: delayed,
      },
    );
    handle.focus();
  });
  await page.keyboard.insertText("secret");
  await page.evaluate(() => {
    const root =
      document.querySelector("#host").firstElementChild.firstElementChild
        .shadowRoot;
    root.activeElement.dispatchEvent(
      new CompositionEvent("compositionstart", {
        bubbles: true,
        composed: true,
      }),
    );
  });
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const imeBlocked = await page.evaluate(
    () => typeof resolveLate === "undefined",
  );
  if (!imeBlocked) throw Error("IME send not blocked");
  await page.evaluate(() => {
    const root =
      document.querySelector("#host").firstElementChild.firstElementChild
        .shadowRoot;
    root.dispatchEvent(
      new CompositionEvent("compositionend", { bubbles: true, composed: true }),
    );
  });
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.waitForFunction(() => typeof resolveLate === "function");
  await page.evaluate(() => {
    handle.updateAccessVersion("changed");
    resolveLate({ status: "unknown" });
  });
  await page.waitForFunction(
    () => document.querySelector("#host").textContent === "",
  );
  if (await page.evaluate(() => handle.snapshot() !== null))
    throw Error("revoked snapshot retained");
  console.log(
    JSON.stringify({
      syntheticImeBlocked: imeBlocked,
      lateSubmissionDiscarded: true,
    }),
  );
  const downloads = await page.evaluate(async () => {
    const scope = { tenantId: "t", subject: { type: "ticket", id: "1" } },
      projection = {
        schemaVersion: 2,
        scope,
        entryId: "entry-1",
        accessVersion: "a",
        body: { format: "plain", text: "" },
        attachments: [
          {
            attachmentId: "attachment-1",
            name: "safe.txt",
            mimeType: "text/plain",
            size: 4,
          },
        ],
        mentions: [],
      };
    const host = document.createElement("div");
    document.body.append(host);
    let args,
      release,
      saves = 0;
    const oldCreate = URL.createObjectURL,
      oldClick = HTMLAnchorElement.prototype.click;
    URL.createObjectURL = () => {
      saves++;
      return "blob:test";
    };
    HTMLAnchorElement.prototype.click = function () {};
    const d = api.mountAttachmentDownloads(host, {
      scope,
      projection,
      accessVersion: "a",
      transport: {
        ...transport,
        download: (entry, id, signal) => {
          args = { entry, id, signal };
          return new Promise((resolve) => (release = resolve));
        },
      },
    });
    host.querySelector("button").click();
    d.updateAccessVersion("changed");
    release(new Blob(["data"]));
    await Promise.resolve();
    await Promise.resolve();
    URL.createObjectURL = oldCreate;
    HTMLAnchorElement.prototype.click = oldClick;
    return (
      args.entry === "entry-1" &&
      args.id === "attachment-1" &&
      args.signal.aborted &&
      saves === 0 &&
      host.textContent === ""
    );
  });
  if (!downloads) throw Error("late authorized download not revoked");
  console.log(JSON.stringify({ authorizedDownloadRevoked: downloads }));
  const rendered = await page.evaluate(() => {
    const scope = { tenantId: "t", subject: { type: "ticket", id: "1" } },
      target = document.createElement("div");
    const body = {
      format: "structured",
      codec: "timelinekit.richtext",
      formatVersion: 1,
      data: {
        blocks: [
          {
            type: "paragraph",
            children: [
              { type: "text", text: "😀 ", marks: [] },
              {
                type: "text",
                text: "@Alice",
                marks: [
                  { type: "bold" },
                  { type: "link", href: "https://example.com/" },
                ],
              },
              { type: "text", text: " @Alice", marks: [] },
            ],
          },
        ],
      },
      plainText: "😀 @Alice @Alice",
    };
    const projection = {
      schemaVersion: 2,
      scope,
      entryId: "entry",
      accessVersion: "a",
      body,
      attachments: [],
      mentions: [{ userId: "private-id", label: "Alice", start: 2, end: 8 }],
    };
    const text = (text, marks = []) => ({ type: "text", text, marks });
    const paragraph = (...children) => ({ type: "paragraph", children });
    const multiple = {
      ...projection,
      body: {
        ...body,
        data: { blocks: [
          paragraph(text("😀"), { type: "break" }, text("@Al", [{ type: "bold" }]),
            text("ice", [{ type: "italic" }])),
          { type: "bulletList", items: [paragraph(text("@Bob")), paragraph(text("😀 @Bob!"))] },
        ] },
        plainText: "😀\n@Alice\n@Bob\n😀 @Bob!",
      },
      mentions: [
        projection.mentions[0],
        { userId: "private-bob", label: "Bob", start: 16, end: 20 },
      ],
    };
    if (!api.renderAttachmentProjection(target, multiple) ||
        target.querySelector("strong .timeline-mention")?.textContent !== "@Al" ||
        target.querySelector("em .timeline-mention")?.textContent !== "ice" ||
        target.querySelector("li:first-child .timeline-mention") ||
        target.querySelector("li:last-child .timeline-mention")?.textContent !== "@Bob" ||
        target.innerHTML.includes("private-")) return false;
    if (!api.renderAttachmentProjection(target, {
      ...multiple, body: { format: "plain", text: multiple.body.plainText },
    }) || target.querySelectorAll("br").length !== 3 ||
      [...target.querySelectorAll(".timeline-mention")].map(x => x.textContent).join() !== "@Alice,@Bob")
      return false;
    const ok = api.renderAttachmentProjection(target, projection);
    return (
      ok &&
      target.textContent === "😀 @Alice @Alice" &&
      target.querySelectorAll(".timeline-mention").length === 1 &&
      target.querySelector("a strong .timeline-mention")?.textContent ===
        "@Alice" &&
      !target.innerHTML.includes("private-id")
    );
  });
  if (!rendered)
    throw Error("mention projection lost formatting or codepoint offset");
  console.log(JSON.stringify({ richProjectionSafe: true }));
} finally {
  await browser?.close();
  await rm(temp, { recursive: true, force: true });
}
