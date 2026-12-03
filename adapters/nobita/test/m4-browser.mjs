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
const temp = await mkdtemp(join(tmpdir(), "timeline-m4-"));
let browser;
try {
  await writeFile(
    join(temp, "entry.js"),
    `import * as api from ${JSON.stringify(process.env.TIMELINE_M4_ENTRY ?? root + "/adapters/nobita/dist/edits.js")};globalThis.api=api;`,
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
  await page.evaluate(() => {
    const scope = { tenantId: "t", subject: { type: "ticket", id: "1" } },
      audience = "internal",
      base = {
        schemaVersion: 2,
        scope,
        accessVersion: "a",
        entryId: "entry",
        contentState: "visible",
        writeRevision: "r1",
        audience,
        editedAt: null,
        body: {
          format: "structured",
          codec: "timelinekit.richtext",
          formatVersion: 1,
          data: {
            blocks: [
              {
                type: "paragraph",
                children: [
                  { type: "text", text: "@Alice", marks: [{ type: "bold" }] },
                ],
              },
            ],
          },
          plainText: "@Alice",
        },
        attachments: [
          {
            attachmentId: "old",
            name: "old.txt",
            mimeType: "text/plain",
            size: 3,
          },
        ],
        mentions: [{ userId: "uid", label: "Alice", start: 0, end: 6 }],
        capabilities: {
          edit: true,
          delete: true,
          requiresDeleteReason: false,
          editableFormats: [
            {
              format: "structured",
              codec: "timelinekit.richtext",
              formatVersion: 1,
            },
          ],
        },
      };
    globalThis.base = base;
    globalThis.calls = [];
    let file;
    const ctx = { schemaVersion: 2, scope, audience };
    const uploads = {
      create: async (f) => {
        file = f;
        return { ...ctx, uploadId: "u", status: "awaiting_upload" };
      },
      upload: async (id) => ({ ...ctx, uploadId: id, status: "ready", file }),
      state: async (id) => ({ ...ctx, uploadId: id, status: "ready", file }),
      cancel: async (id) => ({ ...ctx, uploadId: id, status: "cancelled" }),
      candidates: async () => ({ ...ctx, accessVersion: "a", candidates: [] }),
      submit: async () => ({ status: "unknown" }),
      lookup: async () => ({ status: "unknown" }),
      download: async () => new Blob([]),
    };
    let submissions = 0;
    globalThis.editTransport = {
      projection: async () => ({
        ...base,
        writeRevision: "r2",
        body: {
          ...base.body,
          data: {
            blocks: [
              {
                type: "paragraph",
                children: [{ type: "text", text: "current", marks: [] }],
              },
            ],
          },
          plainText: "current",
        },
        mentions: [],
        attachments: [
          ...base.attachments,
          {
            attachmentId: "new-peer",
            name: "peer.txt",
            mimeType: "text/plain",
            size: 4,
          },
        ],
        capabilities: base.capabilities,
      }),
      submit: async (command) => {
        calls.push(command);
        submissions++;
        if (submissions === 1)
          return {
            schemaVersion: 2,
            status: "unknown",
            operationId: command.operationId,
          };
        if (submissions === 2)
          return {
            schemaVersion: 2,
            status: "rejected",
            operationId: command.operationId,
            code: "REVISION_CONFLICT",
          };
        return {
          schemaVersion: 2,
          status: "committed",
          scope,
          operationId: command.operationId,
          targetId: "entry",
          writeRevision: "r3",
          projectionVersion: 3,
        };
      },
      lookup: async (id) => ({
        schemaVersion: 2,
        status: "pending",
        operationId: id,
      }),
    };
    let n = 0;
    globalThis.handle = api.mountEditView(document.querySelector("#host"), {
      scope,
      accessVersion: "a",
      projection: base,
      transport: editTransport,
      attachments: uploads,
      newOperationId: () => `op-${++n}`,
    });
  });
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.keyboard.insertText("Hello ");
  await page
    .getByRole("button", { name: "Remove", exact: true })
    .first()
    .click();
  await page.locator("input[type=file]").setInputFiles({
    name: "new.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("new"),
  });
  await page.getByText("ready", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByRole("button", { name: "Retry", exact: true }).waitFor();
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await page.getByRole("button", { name: "Continue", exact: true }).waitFor();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await page.getByRole("button", { name: "Re-edit", exact: true }).waitFor();
  const conflict = await page.evaluate(() => ({
    same: calls[0] === calls[1],
    body: calls[0].body,
    mentions: calls[0].mentions,
    attachments: calls[0].attachments,
    text: document.querySelector("#host").textContent,
  }));
  if (
    !conflict.same ||
    conflict.mentions[0]?.start !== 6 ||
    conflict.attachments[0]?.uploadId !== "u" ||
    !conflict.text.includes("current") ||
    !conflict.text.includes("Hello @Alice")
  )
    throw Error("conflict workflow failed " + JSON.stringify(conflict));
  await page.getByRole("button", { name: "Re-edit", exact: true }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.waitForFunction(() => calls.length === 3);
  const after = await page.evaluate(() => calls[2]);
  if (
    after.expectedWriteRevision !== "r2" ||
    !after.attachments.some((a) => a.attachmentId === "new-peer") ||
    after.attachments.some((a) => a.attachmentId === "old")
  )
    throw Error("attachment merge failed");
  console.log(
    JSON.stringify({
      unknownPendingContinue: true,
      conflictComparison: true,
      reeditRevision: true,
      peerAttachmentPreserved: true,
      mentionsPreserved: true,
    }),
  );
  await page.evaluate(() => {
    handle.destroy();
    const scope = base.scope;
    const unsupported = {
      ...base,
      body: {
        format: "unsupported",
        codec: "other",
        formatVersion: 9,
        plainText: "secret body",
      },
      attachments: [],
      mentions: [],
      capabilities: {
        edit: false,
        delete: true,
        requiresDeleteReason: true,
        editableFormats: [],
      },
    };
    globalThis.deletedCalls = [];
    const transport = {
      submit: async (cmd) => {
        deletedCalls.push(cmd);
        return {
          schemaVersion: 2,
          status: "committed",
          scope,
          operationId: cmd.operationId,
          targetId: "entry",
          writeRevision: "r2",
          projectionVersion: 2,
        };
      },
      lookup: async () => {
        throw Error("unexpected");
      },
      projection: () =>
        new Promise((resolve) => (globalThis.resolveRead = resolve)),
    };
    const attachments = {
      create: async () => {},
      upload: async () => {},
      state: async () => {},
      cancel: async () => {},
      candidates: async () => {},
      submit: async () => {},
      lookup: async () => {},
      download: async () => new Blob([]),
    };
    globalThis.handle = api.mountEditView(document.querySelector("#host"), {
      scope,
      accessVersion: "a",
      projection: unsupported,
      transport,
      attachments,
      newOperationId: () => "delete-op",
    });
  });
  if (await page.getByRole("button", { name: "Edit", exact: true }).count())
    throw Error("unsupported format editable");
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  if (
    !(await page.evaluate(
      () => document.activeElement?.textContent === "Cancel",
    ))
  )
    throw Error("unsafe initial focus");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  if (await page.evaluate(() => deletedCalls.length))
    throw Error("stale dialog return");
  await page.getByLabel("Reason").fill("admin reason");
  await page
    .locator("dialog")
    .getByRole("button", { name: "Delete", exact: true })
    .click();
  await page.waitForFunction(() => typeof resolveRead === "function");
  if ((await page.locator("#host").textContent()).includes("secret body"))
    throw Error("committed delete retained body");
  await page.evaluate(() =>
    resolveRead({
      ...base,
      body: {
        format: "unsupported",
        codec: "other",
        formatVersion: 9,
        plainText: "secret body",
      },
      attachments: [],
      mentions: [],
      capabilities: {
        edit: false,
        delete: true,
        requiresDeleteReason: true,
        editableFormats: [],
      },
    }),
  );
  await page.waitForFunction(() =>
    document.querySelector("#host").textContent.includes("current content could not be verified"),
  );
  if ((await page.locator("#host").textContent()).includes("secret body"))
    throw Error("stale read resurrected body");
  console.log(
    JSON.stringify({
      unknownFormatReadOnly: true,
      adminReasonAndSafeDialog: true,
      deleteReadbackCannotResurrect: true,
    }),
  );
  await page.evaluate(() => {
    handle.destroy();
    const scope = base.scope;
    const transport = {
      submit: async (cmd) => ({
        schemaVersion: 2,
        status: "committed",
        scope,
        operationId: cmd.operationId,
        targetId: "entry",
        writeRevision: "r2",
        projectionVersion: 2,
      }),
      lookup: async () => {
        throw Error("unexpected");
      },
      projection: async () => {
        throw Error("offline");
      },
    };
    const attachments = {
      create: async () => {},
      upload: async () => {},
      state: async () => {},
      cancel: async () => {},
      candidates: async () => {},
      submit: async () => {},
      lookup: async () => {},
      download: async () => new Blob([]),
    };
    globalThis.handle = api.mountEditView(document.querySelector("#host"), {
      scope,
      accessVersion: "a",
      projection: base,
      transport,
      attachments,
      newOperationId: () => "offline-delete",
    });
  });
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page
    .locator("dialog")
    .getByRole("button", { name: "Delete", exact: true })
    .click();
  await page
    .getByText("Saved, but current content could not be verified.", {
      exact: true,
    })
    .waitFor();
  if ((await page.locator("#host").textContent()).includes("@Alice"))
    throw Error("readback failure restored deleted body");
  await page.evaluate(() => {
    handle.destroy();
    const scope = base.scope;
    const tombstone = {
      schemaVersion: 2,
      scope,
      accessVersion: "a",
      entryId: "entry",
      contentState: "deleted",
      writeRevision: null,
      capabilities: {
        edit: false,
        delete: false,
        requiresDeleteReason: false,
        editableFormats: [],
      },
    };
    const transport = {
      submit: async (cmd) => ({
        schemaVersion: 2,
        status: "rejected",
        operationId: cmd.operationId,
        code: "REVISION_CONFLICT",
      }),
      lookup: async () => {},
      projection: async () => tombstone,
    };
    const attachments = {
      create: async () => {},
      upload: async () => {},
      state: async () => {},
      cancel: async () => {},
      candidates: async () => {},
      submit: async () => {},
      lookup: async () => {},
      download: async () => new Blob([]),
    };
    globalThis.handle = api.mountEditView(document.querySelector("#host"), {
      scope,
      accessVersion: "a",
      projection: base,
      transport,
      attachments,
      newOperationId: () => "peer-delete",
    });
  });
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.keyboard.insertText("draft ");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByText("deleted", { exact: true }).waitFor();
  const purged = await page.locator("#host").textContent();
  if (purged.includes("@Alice") || purged.includes("draft "))
    throw Error("peer delete retained draft");
  console.log(
    JSON.stringify({
      failedReadbackNoResurrection: true,
      peerDeletePurged: true,
    }),
  );
  await page.evaluate(() => {
    handle.destroy();
    const scope = base.scope;
    globalThis.readbackVersion = 1;
    globalThis.verifyCalls = 0;
    const transport = {
      submit: async (cmd) => ({
        schemaVersion: 2,
        status: "committed",
        scope,
        operationId: cmd.operationId,
        targetId: "entry",
        writeRevision: "r2",
        projectionVersion: 2,
      }),
      lookup: async () => {
        throw Error("must not lookup");
      },
      projection: async () => {
        verifyCalls++;
        return readbackVersion > 1
          ? {
              ...base,
              writeRevision: "peer-revision",
              projectionVersion: readbackVersion,
              body: {
                ...base.body,
                data: {
                  blocks: [
                    {
                      type: "paragraph",
                      children: [{ type: "text", text: "verified", marks: [] }],
                    },
                  ],
                },
                plainText: "verified",
              },
              mentions: [],
            }
          : { ...base, projectionVersion: 1 };
      },
    };
    const attachments = {
      create: async () => {},
      upload: async () => {},
      state: async () => {},
      cancel: async () => {},
      candidates: async () => {},
      submit: async () => {},
      lookup: async () => {},
      download: async () => new Blob([]),
    };
    globalThis.handle = api.mountEditView(document.querySelector("#host"), {
      scope,
      accessVersion: "a",
      projection: base,
      transport,
      attachments,
      newOperationId: () => "verify-edit",
    });
  });
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.keyboard.insertText("new ");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page
    .getByRole("button", { name: "Verify saved result", exact: true })
    .waitFor();
  if ((await page.locator("#host").textContent()).includes("@Alice"))
    throw Error("old content reappeared during verification");
  if (await page.getByRole("button", { name: "Retry", exact: true }).count())
    throw Error("committed edit offered resubmit");
  await page.evaluate(() => (readbackVersion = 2));
  const verifyButton = page.getByRole("button", { name: "Verify saved result", exact: true });
  await verifyButton.click();
  await verifyButton.waitFor();
  if (await page.getByText("verified", { exact: true }).count())
    throw Error("equal projection version accepted a mismatched write revision");
  await page.evaluate(() => (readbackVersion = 3));
  await page
    .getByRole("button", { name: "Verify saved result", exact: true })
    .click();
  await page.getByText("verified", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Edit", exact: true }).waitFor();
  if (await page.getByText("Saved, but current content could not be verified.", { exact: true }).count())
    throw Error("verification warning remained after successful readback");
  if ((await page.evaluate(() => verifyCalls)) !== 3)
    throw Error("verification not read-only");
  console.log(
    JSON.stringify({
      committedStaleReadbackBlocked: true,
      verifiedNewerProjection: true,
    }),
  );
} finally {
  await browser?.close();
  await rm(temp, { recursive: true, force: true });
}
