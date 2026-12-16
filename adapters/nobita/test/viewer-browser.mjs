import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import * as engines from '@playwright/test';

const fixture = async name => JSON.parse(await readFile(
  join(import.meta.dirname, '../../../packages/core/fixtures', name + '.json'), 'utf8'));
const data = {
  main: await fixture('conversation/main'), thread: await fixture('conversation/thread'),
  results: await fixture('search/valid-results'), projection: await fixture('edits/visible'),
  first: await fixture('pages/first-page'),
};
const csp = "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; require-trusted-types-for 'script'; trusted-types 'none'";

function mount({ main, thread, results, projection, first, mode }) {
  const el = id => document.getElementById(id);
  const rootId = main.sync.page.entries[0].entry.id;
  thread.surface.rootId = thread.parents[0].parentId = rootId;
  thread.sync.page.accessVersion = 'thread-access';
  thread.parents[0].entryId = thread.sync.page.entries[0].entry.id = thread.reactions[0].targetId = 'reply1';
  thread.summaries[0].rootId = rootId;
  thread.anchorId = null;
  globalThis.loads = 0;
  let id = 0;
  const gate = new Promise(resolve => { globalThis.release = resolve; });
  const load = async () => {
    loads++;
    if (mode.endsWith('retry') && loads === 1) throw Error('private loader failure');
    if (mode === 'lost' || mode === 'close' || mode === 'shared') await gate;
    const module = await loadEditor();
    globalThis.editorLoaded = true;
    return module;
  };
  const options = { newOperationId: () => 'op' + ++id, ...(mode === 'view' ? {} : { loadEditor: load }) };
  timeline(el('plain'), {
    context: { scope: first.scope, viewerKey: 'viewer' }, provider: { list: async () => first },
    createSubmissionId: () => 'test',
  });
  globalThis.view = mountConversationView(el('conversation'), {
    ...options, scope: main.sync.page.scope, accessVersion: main.sync.page.accessVersion,
    attachments: () => ({}),
    transport: {
      snapshot: async (surface, anchor) => {
        if (surface.kind === 'main') return main;
        if (!anchor) return thread;
        const state = structuredClone(thread);
        state.anchorId = state.parents[0].entryId = state.sync.page.entries[0].entry.id =
          state.reactions[0].targetId = anchor;
        return state;
      },
      ...(mode === 'view' && {newer: {
        limit: 2,
        async load(surface, id, token) {
          if (surface.rootId !== rootId || id !== 'reply0' || token !== thread.sync.checkpoint) throw Error('wrong boundary');
          const item = structuredClone(thread.sync.page.entries[0]);
          item.entry.id = id;
          return {hasNewer: false, page: {
            schemaVersion: 2, kind: 'conversation_page', surface,
            page: {schemaVersion: 2, kind: 'page', companions: [],
              page: {...thread.sync.page, entries: [thread.sync.page.entries[0], item], nextCursor: null}},
            parents: [...thread.parents, {entryId: id, parentId: rootId}], summaries: [], reactions: [],
          }};
        },
      }}),
      stream: (_s, _c, { signal, onOpen }) => {
        onOpen?.();
        return new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      },
      reply: async command => {
        globalThis.sent = command;
        return { schemaVersion: 2, submissionId: command.submissionId, status: { status: 'pending' } };
      },
    },
  });
  search.mountSearchView(el('search'), {
    scope: results.scope, accessVersion: results.accessVersion,
    transport: { search: async () => results }, onNavigate() {},
  });
  globalThis.editView = mountEditView(el('edit'), {
    ...options, projection, scope: projection.scope, accessVersion: projection.accessVersion,
    attachments: {}, transport: {},
  });
}

// Exercise the actual packed viewer with an interleaved stream frame. A content
// update supersedes a page, but never supersedes loss of the same viewer's access.
async function checkForwardRaces(page) {
  const results = await page.evaluate(async ({ main, delta }) => {
    const runs = [];
    for (const mode of ['denied', 'access', 'offline', 'deleted', 'aborted']) {
      const root = document.createElement('div');
      document.body.append(root);
      const entryId = main.sync.page.entries[0].entry.id;
      let push, connected, lost = 0;
      const ready = new Promise(resolve => { connected = resolve; });
      const abort = new AbortController();
      const view = mountConversationView(root, {
        scope: main.sync.page.scope, accessVersion: main.sync.page.accessVersion,
        attachments: () => ({}), newOperationId: () => 'op', onAccessLost: () => lost++,
        transport: {
          snapshot: async (_, anchorId) => ({ ...main, anchorId }),
          stream: (_, token, { signal, onFrame }) => {
            push = onFrame;
            connected();
            return new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
          },
          newer: { limit: 2, async load(surface) {
            if (mode === 'aborted') abort.abort();
            else if (push(delta).status !== 'applied') throw Error('stream not applied');
            if (mode === 'access') return { hasNewer: false, page: {
              schemaVersion: 2, kind: 'conversation_page', surface,
              page: {schemaVersion: 2, kind: 'page', companions: [],
                page: {...main.sync.page, accessVersion: 'other', nextCursor: null}},
              parents: main.parents, summaries: [], reactions: [],
            }};
            throw { code: mode === 'offline' ? 'UNAVAILABLE' : 'ACCESS_DENIED' };
          } },
        },
      });
      await ready;
      if ((await view.revealEntry({entryId}, {revalidate: true})).status !== 'shown') throw Error('missing anchor');
      if (mode === 'deleted') {
        const row = structuredClone(main.sync.page.entries[0]);
        delete row.entry.content;
        Object.assign(row.entry, { contentState: 'deleted', projectionVersion: 2 });
        row.writeRevision = null;
        row.capabilities = { edit: false, delete: false };
        push({...delta, summaries: [], changes: [{type:'upsert', placement:'existing', entry:row, parentId:null}]});
      }
      const result = await view.showNewer({ signal: abort.signal });
      runs.push([mode, lost, root.querySelectorAll('[data-entry-id]').length,
        result.status, root.innerText.includes('Show newer activity'), root.innerText.includes('Refresh the timeline.')]);
      view.destroy();
      root.remove();
    }
    return runs;
  }, { main: data.main, delta: await fixture('conversation/delta') });
  assert.deepEqual(results, [
    ['denied', 1, 0, 'cancelled', false, false],
    ['access', 1, 0, 'cancelled', false, false],
    ['offline', 0, 1, 'cancelled', true, false],
    ['deleted', 0, 1, 'unavailable', false, true],
    ['aborted', 0, 1, 'cancelled', true, false],
  ]);
}

async function check(browser, origin, files, mode, encoding) {
  const page = await browser.newPage({
    viewport: { width: 320, height: 760 },
    colorScheme: mode === 'shared' ? 'light' : 'dark',
    ...(mode === 'edit-retry' && browser.browserType().name() === 'chromium' ? { forcedColors: 'active' } : {}),
  });
  const errors = [], requests = [];
  page.setDefaultTimeout(8000);
  page.on('pageerror', e => errors.push(e.message));
  const responses = [];
  page.on('response', r => {
    if (r.request().resourceType() === 'script') responses.push(r.headers()['content-encoding']);
  });
  page.on('request', r => {
    if (r.resourceType() === 'script') requests.push(new URL(r.url()).pathname);
  });
  await page.addInitScript(() => {
    globalThis.violations = [];
    addEventListener('securitypolicyviolation', e => violations.push(e.violatedDirective));
  });
  try {
    await page.goto(origin);
    await page.evaluate(mount, { ...data, mode });
    await page.locator('#plain').getByText('画面が固まります', { exact: false }).first().waitFor();
    await page.locator('#search input').fill('承認');
    await page.locator('#search input').press('Enter');
    await page.locator('#search mark').first().waitFor();
    const summary = page.locator('#conversation summary').first();
    await summary.click();
    await page.locator('#conversation details [data-entry-id]').waitFor();
    const reply = page.getByRole('button', { name: 'Reply', exact: true });
    const edit = page.getByRole('button', { name: 'Edit', exact: true });
    const editor = page.locator('#conversation [contenteditable=true]:visible').first();
    const initial = [...files].filter(([, file]) => file.initial).map(([path]) => path);
    assert.deepEqual([...requests].sort(), initial.sort());
    assert.equal(await page.evaluate(() => loads || !!customElements.get('nobita-editor')), false);
    if (mode === 'view') {
      assert.equal(await reply.count(), 0);
      assert.equal(await edit.count(), 0);
      const moved = await page.evaluate(async () => {
        const parentEntryId = document.querySelector('#conversation [data-entry-id]').dataset.entryId;
        const start = await view.revealEntry({parentEntryId, entryId: 'reply0'});
        const next = await view.showNewer({parentEntryId});
        const end = await view.showNewer({parentEntryId});
        return [start.status, next.status, end.status,
          [...document.querySelectorAll('#conversation details [data-entry-id]')].map(row => row.dataset.entryId)];
      });
      assert.deepEqual(moved, ['shown', 'shown', 'end', ['reply0', 'reply1']]);
      assert.deepEqual([...requests].sort(), initial.sort());
      await checkForwardRaces(page);
    } else if (mode === 'edit-retry') {
      await edit.click();
      await page.getByText('Editor unavailable. Try again.').waitFor();
      assert.deepEqual([...requests].sort(), initial.sort());
      await edit.click();
      await page.locator('#edit [contenteditable=true]:visible').first().waitFor();
      assert.equal(await page.evaluate(() => loads), 2);
      assert.equal(await editor.count(), 0);
    } else {
      await reply.click();
      if (mode === 'retry') {
        await page.getByRole('button', { name: 'Retry loading editor' }).click();
      } else {
        await page.getByRole('button', { name: 'Loading editor…' }).waitFor();
        if (mode === 'close') await summary.click();
        else await edit.click();
        assert.equal(await page.evaluate(() => loads), 1);
        await page.evaluate(mode => {
          if (mode === 'lost') {
            view.updateAccessVersion('lost');
            editView.updateAccessVersion('lost');
          }
          release();
        }, mode);
      }
      await page.waitForFunction(() => globalThis.editorLoaded === true);
      if (mode === 'lost' || mode === 'close') {
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
        assert.equal(await page.locator('[contenteditable=true]').count(), 0);
      } else {
        await editor.waitFor();
        if (mode === 'shared') {
          await page.locator('#edit [contenteditable=true]:visible').first().waitFor();
          await page.getByRole('button', { name: 'Cancel', exact: true }).click();
        }
        await editor.click();
        await page.keyboard.insertText('確認 reply');
        const expectedText = mode === 'shared' ? '確認 replyA\tB' : '確認 reply';
        if (mode === 'shared') {
          // A tab-separated paste with HTML must stay literal. A table renderer
          // request also fails the exact chunk comparison below.
          await editor.evaluate(node => {
            const data = new DataTransfer();
            data.setData('text/plain', 'A\tB');
            data.setData('text/html', '<table><tr><td>ignored</td></tr></table>');
            // Some engines ignore clipboardData in synthetic ClipboardEvents.
            const paste = new Event('paste', { bubbles: true, composed: true, cancelable: true });
            Object.defineProperty(paste, 'clipboardData', { value: data });
            if (node.dispatchEvent(paste)) throw Error('Default paste was not blocked');
          });
        }
        await reply.click();
        await page.waitForFunction(() => globalThis.sent?.body);
        assert.equal(await page.evaluate(() => sent.body.plainText), expectedText);
        await summary.click();
        await editor.waitFor({ state: 'detached' });
        await summary.click();
        await reply.click();
        await editor.waitFor();
        assert.equal(await page.evaluate(() => loads), mode === 'retry' ? 2 : 1);
      }
    }
    assert.equal(await page.evaluate(() => !!customElements.get('nobita-editor')), false);
    if (mode !== 'view') {
      assert.equal(await page.evaluate(() => globalThis.editorLoaded), true);
      const expected = [...files].filter(([, file]) => file.onReply).map(([path]) => path);
      assert.deepEqual([...requests].sort(), expected.sort());
    }
    assert.deepEqual(responses, requests.map(() => encoding));
    const resources = await page.evaluate(() => performance.getEntriesByType('resource')
      .filter(item => item.initiatorType === 'script')
      .map(item => [new URL(item.name).pathname, item.encodedBodySize]));
    for (const [path, bytes] of resources) {
      if (bytes) assert.equal(bytes, files.get(path)[encoding].length);
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(await page.evaluate(() => violations), []);
    return requests;
  } catch (error) {
    throw Error(browser.version() + ' ' + mode + ': ' + error.message + ' ' + JSON.stringify(errors), { cause: error });
  } finally {
    await page.close();
  }
}

export async function verifyViewerBrowser(files) {
  let preferBrotli = false, acceptsBrotli = false;
  const server = createServer((req, res) => {
    const file = files.get(req.url);
    const accepted = (req.headers['accept-encoding'] ?? '').split(',').map(s => s.trim());
    if (req.url === '/') {
      acceptsBrotli = accepted.includes('br');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp });
      res.end('<!doctype html><div id="plain"></div><div id="conversation"></div><div id="search"></div><div id="edit"></div><script type="module" src="/split.js"></script>');
    } else if (file) {
      // Only serve a representation that this browser explicitly advertised.
      const encoding = preferBrotli && accepted.includes('br') ? 'br' : 'gzip';
      if (!accepted.includes(encoding)) return res.writeHead(406).end();
      const bytes = file[encoding];
      res.writeHead(200, { 'content-type': 'text/javascript', 'content-encoding': encoding,
        'vary': 'Accept-Encoding', 'content-length': bytes.length, 'cache-control': 'no-store' });
      res.end(bytes);
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const results = {};
  try {
    for (const name of (process.env.TIMELINE_VIEWER_BROWSERS || 'chromium').split(',')) {
      const browser = name === 'chrome' ? await engines.chromium.launch({ channel: 'chrome' }) : await engines[name].launch();
      try {
        const cases = {};
        const origin = 'http://127.0.0.1:' + server.address().port;
        preferBrotli = false;
        for (const mode of ['view', 'shared', 'retry', 'edit-retry', 'close', 'lost']) {
          cases[mode] = await check(browser, origin, files, mode, 'gzip');
        }
        preferBrotli = true;
        // WebKit on macOS advertises only gzip/deflate over loopback HTTP.
        const expected = acceptsBrotli ? 'br' : 'gzip';
        if (name === 'chrome' || name === 'chromium') assert.equal(expected, 'br');
        for (const mode of ['view', 'shared']) {
          cases['negotiated-' + mode] = await check(browser, origin, files, mode, expected);
        }
        results[name] = { version: browser.version(), negotiated: expected, cases };
      } finally {
        await browser.close();
      }
    }
    return results;
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}
