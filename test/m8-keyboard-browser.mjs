import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import {
  createReferenceTimelineHost,
  createServer,
} from '../examples/host/src/index.ts';

const root = resolve(import.meta.dirname, '..'),
  nobita = process.env.NOBITA_DIR || resolve(root, '../Nobita');
const playwright = createRequire(root + '/package.json')('@playwright/test');
const { build } = createRequire(nobita + '/packages/element/package.json')(
  'esbuild',
);
const engine = process.env.TIMELINE_BROWSER || 'chromium';
if (!['chromium', 'firefox', 'webkit'].includes(engine))
  throw Error('unsupported engine');
const temp = await mkdtemp(join(tmpdir(), 'timeline-m8-keyboard-'));
const blobs = new Map();
const storage = {
  acquire(key) {
    if (blobs.has(key)) throw Error('duplicate');
    blobs.set(key, new Uint8Array());
    return {
      async writeAndSync(bytes) {
        blobs.set(key, Uint8Array.from(bytes));
      },
      async close() {},
    };
  },
  async read(key) {
    const data = blobs.get(key);
    if (!data) throw Error('missing');
    return data;
  },
  async delete(key) {
    blobs.delete(key);
  },
};
const scope = { tenantId: 'keyboard', subject: { type: 'ticket', id: '1' } };
const host = createReferenceTimelineHost({
  databasePath: join(temp, 'host.sqlite'),
  attachmentStorage: storage,
  attachmentScanner: {
    async scan() {
      return 'clean';
    },
  },
});
const session = host.createSession({
  viewer: {
    tenantId: scope.tenantId,
    viewerKey: 'author',
    actor: { kind: 'user', id: 'author', label: 'Author' },
  },
  access: {
    scopes: [
      {
        subject: scope.subject,
        read: ['participants'],
        comment: ['participants'],
        viewResults: true,
      },
    ],
  },
});
const result = host.submitComment(session, {
  scope,
  submissionId: 'keyboard-root',
  audience: 'participants',
  body: { format: 'plain', text: 'keyboard root' },
});
if (result.status !== 'committed') throw Error('setup failed');
const entryId = result.receipt.entryId,
  server = await createServer({ host, port: 0 });
let browser;
async function tabTo(page, locator) {
  for (let i = 0; i < 100; i++) {
    if (
      (await locator.count()) === 1 &&
      (await locator.evaluate((element) => element.matches(':focus')))
    )
      return;
    await page.keyboard.press(
      engine === 'webkit' && process.platform === 'darwin' ? 'Alt+Tab' : 'Tab',
    );
  }
  throw Error('Tab could not reach ' + locator);
}
try {
  await writeFile(
    join(temp, 'entry.js'),
    `import * as edit from ${JSON.stringify(root + '/adapters/nobita/dist/edits.js')};import * as conversation from ${JSON.stringify(root + '/adapters/nobita/dist/conversation.js')};import {createEditHttpClient} from ${JSON.stringify(root + '/examples/host/src/edits-http-client.ts')};import {createConversationHttpClient} from ${JSON.stringify(root + '/examples/host/src/conversation-http-client.ts')};import {createAttachmentHttpClient} from ${JSON.stringify(root + '/examples/host/src/attachments-http-client.ts')};globalThis.api={...edit,...conversation,createEditHttpClient,createConversationHttpClient,createAttachmentHttpClient};`,
  );
  const bundle = await build({
    entryPoints: [join(temp, 'entry.js')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
  });
  browser = await playwright[engine].launch({ headless: true });
  const context = await browser.newContext();
  await context.addCookies([
    {
      name: 'tk_session',
      value: session.token,
      url: server.url,
      httpOnly: true,
      sameSite: 'Strict',
    },
  ]);
  const version = host.editProjection(session, scope, entryId).accessVersion;
  let chooserCount = 0;
  async function newPage(kind) {
    const page = await context.newPage();
    // Playwright enables native file chooser interception asynchronously on
    // the first listener. Arm it before navigation, well before pressing Enter.
    if (kind === 'conversation')
      page.on('filechooser', () => { chooserCount++; });
    await page.goto(server.url);
    await page.setContent('<main id="host"></main>');
    await page.addScriptTag({
      type: 'module',
      content: bundle.outputFiles[0].text,
    });
    await page.waitForFunction(() => globalThis.api);
    await page.evaluate(
      async ({ scope, version, csrf, entryId, kind }) => {
        const attachments = () =>
          api.createAttachmentHttpClient({
            scope,
            accessVersion: version,
            csrfToken: csrf,
          });
        let n = 0;
        if (kind === 'edit') {
          const transport = api.createEditHttpClient({
            scope,
            accessVersion: version,
            csrfToken: csrf,
          });
          const projection = await transport.projection(entryId);
          globalThis.view = api.mountEditView(document.querySelector('#host'), {
            scope,
            accessVersion: version,
            projection,
            transport,
            attachments: attachments(),
            newOperationId: () => `keyboard-${++n}`,
          });
        } else {
          const transport = api.createConversationHttpClient({
            scope,
            accessVersion: version,
            csrfToken: csrf,
          });
          globalThis.view = api.mountConversationView(
            document.querySelector('#host'),
            {
              scope,
              accessVersion: version,
              transport,
              attachments,
              newOperationId: () => `keyboard-${++n}`,
            },
          );
        }
      },
      { scope, version, csrf: session.csrfToken, entryId, kind },
    );
    return page;
  }
  const edit = await newPage('edit');
  const editButton = edit.getByRole('button', { name: 'Edit', exact: true });
  await editButton.waitFor();
  await tabTo(edit, editButton);
  await edit.keyboard.press('Enter');
  await edit.getByRole('button', { name: 'Save', exact: true }).waitFor();
  const cancelEdit = edit.getByRole('button', { name: 'Cancel', exact: true });
  await tabTo(edit, cancelEdit);
  await edit.keyboard.press('Enter');
  if (
    !(await editButton.evaluate(
      (element) => element === document.activeElement,
    ))
  )
    throw Error('Edit cancel did not restore focus');
  const deleteButton = edit.getByRole('button', {
    name: 'Delete',
    exact: true,
  });
  await tabTo(edit, deleteButton);
  await edit.keyboard.press('Enter');
  const dialog = edit.locator('dialog');
  await dialog.waitFor();
  if (!(await dialog.evaluate((element) => element.open)))
    throw Error('delete dialog not open');
  const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
  if (!(await cancel.evaluate((element) => element === document.activeElement)))
    throw Error('delete dialog did not focus Cancel');
  await edit.keyboard.press('Escape');
  if (
    !(await deleteButton.evaluate(
      (element) => element === document.activeElement,
    ))
  )
    throw Error('Escape did not return focus to Delete');
  await edit.keyboard.press('Enter');
  if (!(await cancel.evaluate((element) => element === document.activeElement)))
    throw Error('Cancel not focused');
  await edit.keyboard.press('Enter');
  if (await dialog.evaluate((element) => element.open))
    throw Error('keyboard Cancel failed');
  if (
    !(await deleteButton.evaluate(
      (element) => element === document.activeElement,
    ))
  )
    throw Error('Cancel did not return focus to Delete');
  const page = await newPage('conversation');
  await page.getByText('keyboard root', { exact: true }).waitFor();
  const like = page.getByRole('button', { name: 'Thumbs up 0' });
  await tabTo(page, like);
  await page.keyboard.press('Enter');
  await page
    .getByRole('button', { name: 'Thumbs up 1', pressed: true })
    .waitFor();
  const mark = page.getByRole('button', {
    name: 'Mark through here',
    exact: true,
  });
  await tabTo(page, mark);
  const markResponse = page.waitForResponse(
    (response) =>
      response.url().includes('/read-commands') &&
      response.request().method() === 'POST',
  );
  await page.keyboard.press('Enter');
  if ((await (await markResponse).json()).status !== 'committed')
    throw Error('mark-read failed');
  const summary = page.locator('summary').first();
  await tabTo(page, summary);
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Reply', exact: true }).waitFor();
  const editor = page
    .locator('[role="textbox"][contenteditable="true"]')
    .last();
  await tabTo(page, editor);
  await page.keyboard.insertText('keyboard reply');
  const file = page.getByLabel('Attach files');
  await tabTo(page, file);
  const [picker] = await Promise.all([
    page.waitForEvent('filechooser', { timeout: 5000 }),
    page.keyboard.press('Enter'),
  ]);
  if (chooserCount !== 1 ||
      !(await file.evaluate((input, chosen) => input === chosen, picker.element())))
    throw Error('Enter must open exactly one chooser for the focused attachment input');
  await picker.setFiles([]);
  const replyButton = page.getByRole('button', { name: 'Reply', exact: true });
  await tabTo(page, replyButton);
  const sent = page
    .waitForResponse(
      (response) =>
        response.url().endsWith('/api/v2/timeline/replies') &&
        response.request().method() === 'POST',
      { timeout: 5000 },
    )
    .catch(async (error) => {
      console.error(
        'reply debug',
        await page.locator('#host').innerText(),
        await editor.textContent(),
        await replyButton.isDisabled(),
      );
      throw error;
    });
  await page.keyboard.press('Enter');
  const replyResult = await (await sent).json();
  if (replyResult.status.status !== 'committed')
    throw Error('keyboard reply not committed');
  const saved = host.editProjection(
    session,
    scope,
    replyResult.status.receipt.entryId,
  );
  if (
    saved.contentState !== 'visible' ||
    saved.body.plainText !== 'keyboard reply'
  )
    throw Error('keyboard reply text was not persisted');
  await page.evaluate(() => globalThis.view.destroy());
  await edit.evaluate(() => globalThis.view.destroy());
  await page.close();
  await edit.close();
  console.log(
    JSON.stringify({
      engine,
      editByKeyboard: true,
      editTabExit: true,
      deleteEscapeAndCancel: true,
      focusRestored: true,
      reaction: true,
      markRead: true,
      thread: true,
      keyboardReplyCommitted: true,
      fileInputActivated: true,
      nativeFileDialogInspected: false,
    }),
  );
} finally {
  await browser?.close();
  await server.close();
  host.close();
  await rm(temp, { recursive: true, force: true });
}
