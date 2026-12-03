import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import {
  createReferenceTimelineHost,
  createServer,
} from "../../../examples/host/src/index.ts";
const root = resolve(import.meta.dirname, "../../.."),
  nobita = process.env.NOBITA_DIR || resolve(import.meta.dirname, "../../../../Nobita");
const { build } = createRequire(nobita + "/packages/element/package.json")(
  "esbuild",
);
const playwright = createRequire(root + "/package.json")("@playwright/test");
const engine = process.env.TIMELINE_BROWSER ?? "chromium";
if (!["chromium", "firefox", "webkit"].includes(engine))
  throw Error("Unsupported TIMELINE_BROWSER");
const temp = await mkdtemp(join(tmpdir(), "timeline-m3-http-")),
  blobs = new Map();
const storage = {
  acquire(key) {
    if (blobs.has(key)) throw Error("already acquired");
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
const scanner = {
  async scan() {
    return "clean";
  },
};
const scope = {
  tenantId: "tenant_a",
  subject: { type: "incident", id: "INC-1" },
};
const host = createReferenceTimelineHost({
  databasePath: join(temp, "host.sqlite"),
  attachmentStorage: storage,
  attachmentScanner: scanner,
});
const access = {
  scopes: [
    {
      subject: scope.subject,
      read: ["participants", "internal"],
      comment: ["participants", "internal"],
      viewResults: true,
    },
  ],
};
const session = host.createSession({
  viewer: {
    tenantId: "tenant_a",
    viewerKey: "author",
    actor: { kind: "user", id: "author", label: "Author" },
  },
  access,
});
host.createSession({
  viewer: {
    tenantId: "tenant_a",
    viewerKey: "recipient",
    actor: { kind: "user", id: "recipient", label: "Alice" },
  },
  access: {
    scopes: [{ subject: scope.subject, read: ["internal"], viewResults: true }],
  },
});
host.provisionMentionUser({
  tenantId: "tenant_a",
  viewerKey: "recipient",
  label: "Alice",
  active: true,
});
const server = await createServer({ host, port: 0 });
let browser;
try {
  await writeFile(
    join(temp, "entry.js"),
    `import * as api from ${JSON.stringify(root + "/adapters/nobita/dist/m3.js")}; import {createAttachmentHttpClient} from ${JSON.stringify(root + "/examples/host/src/attachments-http-client.ts")}; globalThis.api={...api,createAttachmentHttpClient};`,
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
  const context = await browser.newContext({ acceptDownloads: true });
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
  await page.setContent(
    '<div id="host"></div><div id="body"></div><div id="files"></div>',
  );
  await page.addScriptTag({
    type: "module",
    content: bundle.outputFiles[0].text,
  });
  await page.waitForFunction(() => typeof globalThis.api !== "undefined");
  const cap = host.attachmentCapabilities(session, scope);
  if (!cap.available) throw Error("attachment capability absent");
  await page.evaluate(
    ({ scope, csrf, version }) => {
      globalThis.client = api.createAttachmentHttpClient({
        scope,
        accessVersion: version,
        csrfToken: csrf,
      });
      let n = 0;
      globalThis.composer = api.mountAttachmentComposer(
        document.querySelector("#host"),
        {
          scope,
          audience: "internal",
          accessVersion: version,
          newSubmissionId: () => `m3-http-${++n}`,
          transport: client,
        },
      );
      composer.focus();
    },
    { scope, csrf: session.csrfToken, version: cap.accessVersion },
  );
  const audienceSafe = await page.evaluate(async () => {
    const internal = await client.candidates("internal", "Alice");
    const participants = await client.candidates("participants", "Alice");
    return (
      internal.candidates.some((x) => x.userId === "recipient") &&
      !participants.candidates.some((x) => x.userId === "recipient")
    );
  });
  if (!audienceSafe) throw Error("candidate audience leak");
  if (engine === "webkit") await page.keyboard.insertText("@");
  else await page.keyboard.type("@");
  await page.waitForFunction(
    () =>
      document
        .querySelector("#host")
        .firstElementChild.firstElementChild.shadowRoot.textContent.includes(
          "Alice",
        ) ||
      document.querySelector("[role=listbox]")?.textContent.includes("Alice"),
  );
  await page.keyboard.press("Enter");
  await page.keyboard.insertText(" hello");
  await page.locator("input[type=file]").setInputFiles({
    name: "note.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("safe attachment"),
  });
  await page.getByText("ready", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.waitForFunction(() =>
    Array.from(document.querySelectorAll("[role=status]")).some(
      (e) => e.textContent === "committed",
    ),
  );
  const list = host.listV2(session, { scope, limit: 10 });
  const entryId = list.entries[0].entry.id;
  await page.reload();
  await page.setContent(
    '<div id="host"></div><div id="body"></div><div id="files"></div>',
  );
  await page.addScriptTag({
    type: "module",
    content: bundle.outputFiles[0].text,
  });
  await page.waitForFunction(() => typeof globalThis.api !== "undefined");
  const projection = await page.evaluate(
    async ({ scope, csrf, version, entryId }) => {
      globalThis.client = api.createAttachmentHttpClient({
        scope,
        accessVersion: version,
        csrfToken: csrf,
      });
      globalThis.composer = api.mountAttachmentComposer(
        document.querySelector("#host"),
        {
          scope,
          audience: "internal",
          accessVersion: version,
          newSubmissionId: (() => {
            let n = 0;
            return () => `reselect-${++n}`;
          })(),
          transport: client,
        },
      );
      return client.projection(entryId);
    },
    { scope, csrf: session.csrfToken, version: cap.accessVersion, entryId },
  );
  if (
    projection.mentions[0]?.userId !== "recipient" ||
    projection.attachments[0]?.name !== "note.txt" ||
    projection.body.plainText !== "@Alice hello"
  )
    throw Error("bad stored projection");
  await page.evaluate(
    ({ scope, projection, version }) => {
      globalThis.downloadView = api.mountAttachmentProjection(
        document.querySelector("#files"),
        { scope, projection, accessVersion: version, transport: client },
      );
    },
    { scope, projection, version: cap.accessVersion },
  );
  const renderedMention = await page.evaluate(() => {
    const body = document.querySelector("#files");
    return (
      body.textContent.includes("@Alice hello") &&
      body.querySelector(".timeline-mention")?.textContent === "@Alice" &&
      !body.querySelector("[data-user-id]")
    );
  });
  if (!renderedMention) throw Error("mention projection render failed");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Download", exact: true }).click(),
  ]);
  const bytes = await readFile(await download.path());
  if (bytes.toString() !== "safe attachment") throw Error("download mismatch");

  await page.evaluate(() => composer.focus());
  if (engine === "webkit") await page.keyboard.insertText("@");
  else await page.keyboard.type("@");
  await page.waitForFunction(
    () =>
      document
        .querySelector("#host")
        .firstElementChild.firstElementChild.shadowRoot.textContent.includes(
          "Alice",
        ) ||
      document.querySelector("[role=listbox]")?.textContent.includes("Alice"),
  );
  await page.keyboard.press("Enter");
  await page.locator("input[type=file]").setInputFiles({
    name: "preserved.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("draft file"),
  });
  await page.getByText("ready", { exact: true }).waitFor();
  host.provisionMentionUser({
    tenantId: "tenant_a",
    viewerKey: "recipient",
    label: "Renamed",
    active: true,
  });
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page
    .getByText("Mention candidates changed. Select them again.", {
      exact: true,
    })
    .waitFor();
  const preserved = await page.evaluate(
    () =>
      document
        .querySelector("#host")
        .firstElementChild.firstElementChild.shadowRoot.textContent.includes(
          "@Alice",
        ) &&
      document.querySelector("#host").textContent.includes("preserved.txt") &&
      !document.querySelector("input[type=file]").disabled,
  );
  if (!preserved) throw Error("stale mention rejection lost draft");
  host.updateAccess(session, {
    scopes: [
      {
        subject: scope.subject,
        read: ["participants"],
        comment: ["participants"],
        viewResults: true,
      },
    ],
  });
  const deniedDownload = await page.evaluate(
    async ({ entryId, attachmentId }) => {
      try {
        await client.download(entryId, attachmentId);
        return false;
      } catch {
        return true;
      }
    },
    { entryId, attachmentId: projection.attachments[0].attachmentId },
  );
  if (!deniedDownload)
    throw Error("download remained available after access loss");
  const updated = host.attachmentCapabilities(session, scope);
  const cleared = await page.evaluate((version) => {
    composer.updateAccessVersion(version);
    downloadView.updateAccessVersion(version);
    return (
      document.querySelector("#host").textContent === "" &&
      document.querySelector("#files").textContent === ""
    );
  }, updated.accessVersion);
  if (!cleared) throw Error("access loss retained UI");
  console.log(
    JSON.stringify(
      {
        browser: browser.version(),
        engine,
        mention: projection.mentions[0],
        attachment: projection.attachments[0].name,
        downloadBytes: bytes.length,
        accessLossCleared: cleared,
        audienceSafe,
        projectionReloadedViaHttp: true,
        revokedDownloadDenied: deniedDownload,
        staleMentionDraftPreserved: preserved,
        renderedMention,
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
