import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
const root = resolve(import.meta.dirname, "../../..");
const nobita = process.env.NOBITA_DIR || resolve(import.meta.dirname, "../../../../Nobita");
const { build } = createRequire(nobita + "/packages/element/package.json")(
  "esbuild",
);
const playwright = createRequire(root + "/package.json")("@playwright/test");
const engine = process.env.TIMELINE_BROWSER || "chromium";
if (!["chromium", "firefox", "webkit"].includes(engine))
  throw Error("Invalid browser");
const temp = await mkdtemp(join(tmpdir(), "timeline-tab-"));
let browser;
try {
  await writeFile(
    join(temp, "entry.js"),
    `import * as rich from ${JSON.stringify(root + "/adapters/nobita/dist/index.js")}; import * as attachments from ${JSON.stringify(root + "/adapters/nobita/dist/m3.js")}; globalThis.api={...rich,...attachments};`,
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
  const page = await browser.newPage();
  await page.setContent(
    '<button id="before">Before</button><div id="host"></div><button id="after">After</button>',
  );
  await page.addScriptTag({
    type: "module",
    content: bundle.outputFiles[0].text,
  });
  await page.waitForFunction(() => globalThis.api);
  const deepFocus = () => {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    return {
      role: el?.getAttribute("role"),
      multiline: el?.getAttribute("aria-multiline"),
      text: el?.textContent,
      label: el?.getAttribute("aria-label"),
    };
  };
  const forward = engine === "webkit" ? "Alt+Tab" : "Tab";
  const backward = engine === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab";
  for (const mode of ["rich", "attachments"]) {
    await page.evaluate((mode) => {
      const host = document.querySelector("#host");
      globalThis.sent = [];
      if (mode === "rich")
        globalThis.handle = api.mountManagedNobitaComposer(host, {
          scope: { tenantId: "t", subject: { type: "ticket", id: "1" } },
          audience: "participants",
          accessVersion: "a",
          newSubmissionId: () => "one",
          transport: {
            submit: async (request) => {
              sent.push(request);
              return { status: "pending" };
            },
            lookup: async () => ({ status: "unknown" }),
          },
        });
      else
        globalThis.handle = api.mountAttachmentComposer(host, {
          scope: { tenantId: "t", subject: { type: "ticket", id: "1" } },
          audience: "participants",
          accessVersion: "a",
          newSubmissionId: () => "two",
          transport: {
            submit: async (request) => {
              sent.push(request);
              return { status: "pending" };
            },
            lookup: async () => ({ status: "unknown" }),
            candidates: async () => ({
              schemaVersion: 2,
              scope: { tenantId: "t", subject: { type: "ticket", id: "1" } },
              audience: "participants",
              accessVersion: "a",
              candidates: [],
            }),
          },
        });
    }, mode);
    await page.locator("#before").focus();
    let entered = false;
    for (let i = 0; i < 30; i++) {
      await page.keyboard.press(forward);
      const f = await page.evaluate(deepFocus);
      if (f.role === "textbox" && f.multiline === "true") {
        entered = true;
        break;
      }
    }
    if (!entered) throw Error(`${mode}: Tab did not enter editor`);
    await page.keyboard.insertText("keyboard draft");
    let send = false;
    for (let i = 0; i < 30; i++) {
      await page.keyboard.press(forward);
      const f = await page.evaluate(deepFocus);
      if (f.text === "Send") {
        send = true;
        break;
      }
    }
    if (!send) throw Error(`${mode}: Tab did not leave editor for Send`);
    let reversed = false;
    for (let i = 0; i < 30; i++) {
      await page.keyboard.press(backward);
      const f = await page.evaluate(deepFocus);
      if (f.role === "textbox" && f.multiline === "true") {
        reversed = true;
        break;
      }
    }
    if (!reversed) throw Error(`${mode}: Shift+Tab did not return to editor`);
    let forwardReached = false;
    for (let i = 0; i < 30; i++) {
      await page.keyboard.press(forward);
      const f = await page.evaluate(deepFocus);
      if (f.text === "Send") {
        forwardReached = true;
        break;
      }
    }
    if (!forwardReached)
      throw Error(`${mode}: second Tab did not leave editor`);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => sent.length === 1, undefined, {
      timeout: 5000,
    });
    if (
      (await page.evaluate(() => sent[0].body.plainText)) !== "keyboard draft"
    )
      throw Error(`${mode}: wrong submission`);
    await page.evaluate(() => handle.destroy());
  }
  console.log(
    JSON.stringify({
      engine,
      managedRich: true,
      attachments: true,
      tabEntry: true,
      tabExit: true,
      reverse: true,
      keyboardSend: true,
    }),
  );
} finally {
  await browser?.close();
  await rm(temp, { recursive: true, force: true });
}
