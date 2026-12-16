import { DatabaseSync } from 'node:sqlite';
import { ensureSearchPartitionInTransaction, backfillSearchBatchInTransaction } from '../../../examples/host/src/search-index.ts';
import { searchIndexTerms } from '../../../packages/core/dist/v2/search/index.js';
import { verifySession } from './verify-session.mjs';
import { verifyEntryLinks } from './verify-entry-links.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import * as playwright from '@playwright/test';
import { createReferenceTimelineHost, createServer } from '../../../examples/host/src/index.ts';

const root = resolve(import.meta.dirname, '../../..');
const { build } = createRequire(join(process.env.NOBITA_DIR, 'packages/element/package.json'))('esbuild');
const tmp = await mkdtemp(join(tmpdir(), 'tk-direct-'));
const host = createReferenceTimelineHost({ databasePath: join(tmp, 'host.sqlite') });
const scope = { tenantId: 't', subject: { type: 'ticket', id: '1' } };
const session = host.createSession({
  viewer: { tenantId: 't', viewerKey: 'writer', actor: { kind: 'user', id: 'writer', label: 'Writer' } },
  access: { scopes: [{ subject: scope.subject, read: ['participants'], comment: ['participants'], viewResults: true }] },
});
function comment(id) {
  const status = host.submitComment(session, {
    scope, submissionId: id, audience: 'participants', body: { format: 'plain', text: id },
  });
  assert.equal(status.status, 'committed');
  return status.receipt.entryId;
}
function seed(deleted) {
  const parentEntryId = comment(deleted ? 'removed parent' : 'older parent');
  const command = {
    schemaVersion: 2, scope, submissionId: 'reply-' + deleted, rootId: parentEntryId, audience: 'participants',
    body: { format: 'plain', text: 'authorized reply ' + deleted }, attachments: [], mentions: [],
  };
  host.reserveReply(session, command);
  const entryId = host.commitReply(session, command).status.receipt.entryId;
  if (deleted) {
    const remove = {
      schemaVersion: 2, scope, action: 'delete', targetId: parentEntryId, operationId: 'remove',
      expectedWriteRevision: '1', audience: 'participants',
    };
    host.reserveEdit(session, remove);
    assert.equal(host.commitEdit(session, remove).status, 'committed');
  }
  return { entryId, parentEntryId };
}

let server;
try {
  const ids = Array.from({ length: 32 }, (_, i) => comment('承認 item ' + i));
  const previous = ids.splice(1, 1)[0];
  const replies = Array.from({length: 6}, (_, i) => {
    const command = { schemaVersion: 2, scope, submissionId: 'forward-' + i, rootId: ids[10],
      audience: 'participants', body: { format: 'plain', text: 'next reply ' + i }, attachments: [], mentions: [] };
    host.reserveReply(session, command);
    return host.commitReply(session, command).status.receipt.entryId;
  });
  const edit = {
    schemaVersion: 2, scope, operationId: 'previous', targetId: previous,
    expectedWriteRevision: host.editProjection(session, scope, previous).writeRevision,
    audience: 'participants', action: 'edit', body: { format: 'plain', text: 'already edited' },
    attachments: [], mentions: [],
  };
  host.reserveEdit(session, edit);
  assert.equal(host.commitEdit(session, edit).status, 'committed');
  const change = host.ingestSourceEvent({
    scope, family: 'change', eventType: 'record.fieldsChanged', audience: 'participants',
    sourceName: 'summary', sourceEventId: 'change', actor: {kind: 'system', label: 'System'},
    summary: 'Field changed', content: { kind: 'change', changes: [
      {fieldId: 'status', label: 'Status', before: {state: 'absent'}, after: {state: 'value', value: 'Ready'}},
    ] },
  });
  const edited = comment('summary edit fixture');
  // Enough main entries for a real page to overflow the 500-entry window.
  for (let i = 0; i < 480; i++) comment('history-' + i);
  const stale = new Map(['chromium', 'chrome', 'firefox', 'webkit'].map(engine => [engine, comment('obsolete' + engine)]));
  const deleted = seed(true), visible = seed(false), newest = comment('latest');
  const version = host.attachmentCapabilities(session, scope).accessVersion;
  const main = { kind: 'main' };
  for (const input of [
    { anchorId: deleted.parentEntryId },
    { anchorId: deleted.parentEntryId, replyId: visible.entryId },
    { anchorId: visible.parentEntryId, replyId: 'missing' },
  ]) assert.throws(() => host.conversationSnapshot(session, { scope, surface: main, limit: 1, ...input }));
  const db = new DatabaseSync(join(tmp, 'host.sqlite'));
  try {
    const key = 't\x1fticket\x1f1';
    db.exec('BEGIN IMMEDIATE');
    ensureSearchPartitionInTransaction(db, key, 'participants');
    while (!backfillSearchBatchInTransaction(db, key, 'participants', searchIndexTerms, 128).ready) {}
    db.exec('COMMIT');
  } finally { db.close(); }
  const app = await build({
    entryPoints: [join(import.meta.dirname, 'entry-links-app.mjs')],
    bundle: true, write: false, platform: 'browser', format: 'esm',
  });
  server = await createServer({ host, port: 0 });
  const bundle = await build({
    stdin: { resolveDir: root, contents: `
      import {bindEntryHistory} from './examples/host/src/entry-links.ts';
      import {createTimeline} from './packages/element/dist/index.js';
      import {mountActivitySummary} from './packages/element/dist/history.js';
      import {createHttpTimelineProvider} from './examples/host/src/http-provider.ts';
      import {mountSearchView,createSearchHttpTransport} from './adapters/nobita/dist/search.js';
      import {mountConversationView} from './adapters/nobita/dist/conversation.js';
      import {mountConversationView as mountViewer} from './adapters/nobita/dist/viewer.js';
      import {createConversationHttpClient} from './examples/host/src/conversation-http-client.ts';
      globalThis.api={mountViewer,mountActivitySummary,mountSearchView,createSearchHttpTransport,bindEntryHistory,createTimeline,createHttpTimelineProvider,mountConversationView,createConversationHttpClient};` },
    platform: 'browser', bundle: true, write: false, format: 'esm',
  });
  for (const engine of (process.env.TIMELINE_VIEWER_BROWSERS || 'chromium').split(',')) {
    const browser = engine === 'chrome' ? await playwright.chromium.launch({ channel: 'chrome' }) : await playwright[engine].launch();
    try {
      const context = await browser.newContext();
      await context.addCookies([{ name: 'tk_session', value: session.token, url: server.url, httpOnly: true }]);
      const page = await context.newPage();
      page.setDefaultTimeout(7000);
      const snapshots = [], errors = [], writes = [];
      page.on('pageerror', e => errors.push(e.message));
      page.on('request', request => {
        const url = new URL(request.url());
        if (url.pathname.endsWith('conversation-snapshot')) snapshots.push(url.searchParams.get('anchorId'));
        if (request.method() === 'POST') writes.push(url.pathname);
      });
      await page.goto(server.url);
      await page.setContent('<div id="plain"></div><div id="conversation"></div>');
      await page.addScriptTag({ type: 'module', content: bundle.outputFiles[0].text });
      await page.waitForFunction(() => globalThis.api);
      await verifySummary(page, { scope, accessVersion: version, csrfToken: session.csrfToken }, change.entryId, replies[0], () => {
        const update = { ...edit, operationId: 'summary-' + engine, targetId: edited,
          expectedWriteRevision: host.editProjection(session, scope, edited).writeRevision,
          body: {format: 'plain', text: 'edited again ' + engine} };
        host.reserveEdit(session, update);
        assert.equal(host.commitEdit(session, update).status, 'committed');
      });
      await verifyNewer(page, { scope, accessVersion: version, csrfToken: session.csrfToken }, ids, replies, newest);
      assert.deepEqual(writes, []);
      await page.evaluate(({ scope, version, csrfToken }) => {
        globalThis.standard = api.createTimeline(document.querySelector('#plain'), {
          provider: api.createHttpTimelineProvider({ baseUrl: location.origin }),
          context: { scope, viewerKey: 'writer' }, pageSize: 1, createSubmissionId: () => crypto.randomUUID(),
        });
        const transport = { ...api.createConversationHttpClient({ scope, accessVersion: version, csrfToken, limit: 1 }) };
        const snapshot = transport.snapshot;
        globalThis.delayOnce = () => {
          transport.snapshot = (surface, anchor, signal, replyId) => {
            transport.snapshot = snapshot;
            globalThis.slowSignal = signal;
            return new Promise(resolve => {
              globalThis.release = () => resolve(null);
            });
          };
        };
        globalThis.view = api.mountConversationView(document.querySelector('#conversation'), {
          transport,
          scope, accessVersion: version, attachments: () => ({}), newOperationId: () => crypto.randomUUID(),
        });
      }, { scope, version, csrfToken: session.csrfToken });
      await page.waitForFunction(id => standard.findVisibleEntry(id) && document.querySelector('[data-entry-id]'), newest);
      const reveal = target => page.evaluate(target => view.revealEntry(target), target);
      const restore = () => page.evaluate(() => view.restorePosition());
      assert.equal((await page.evaluate(id => standard.revealEntry({ entryId: id }), visible.parentEntryId)).status, 'shown');
      assert.equal((await page.evaluate(() => standard.restorePosition())).status, 'shown');
      assert.equal(await page.evaluate(id => standard.findVisibleEntry(id)?.matches(':focus'), newest), true);
      assert.equal((await page.evaluate(id => standard.revealEntry({ entryId: id }), deleted.parentEntryId)).status, 'unavailable');
      if (process.argv.includes('--soak') && (engine === 'chrome' || engine === 'chromium')) {
        const input = page.locator('#plain textarea').first();
        const cdp = await context.newCDPSession(page);
        try {
          await input.focus();
          await cdp.send('Input.imeSetComposition', { text: '未確定', selectionStart: 3, selectionEnd: 3 });
          assert.equal(await input.inputValue(), '未確定');
          assert.equal(await page.evaluate(() => standard.getDraftState().hasDraft), true);
          await cdp.send('Input.insertText', { text: '変換済み' });
          assert.equal(await input.inputValue(), '変換済み');
          await input.fill('');
          assert.equal(await page.evaluate(() => standard.getDraftState().hasDraft), false);
        } finally {
          await cdp.detach();
        }
      }
      const race = await page.evaluate(async ({ visible, newest }) => {
        delayOnce();
        const stale = view.revealEntry(visible);
        const current = await view.revealEntry({ entryId: newest });
        release();
        return [(await stale).status, current.status, slowSignal.aborted, document.activeElement.dataset.entryId];
      }, { visible, newest });
      assert.deepEqual(race, ['cancelled', 'shown', true, newest]);
      for (const target of [{ entryId: 'missing' }, { entryId: deleted.parentEntryId },
        { ...visible, entryId: 'missing' }]) {
        assert.equal((await reveal(target)).status, 'unavailable');
        assert.equal((await reveal({ entryId: newest })).status, 'shown');
      }
      const before = snapshots.length;
      assert.equal((await reveal(deleted)).status, 'shown');
      assert.deepEqual(snapshots.slice(before), [deleted.parentEntryId, deleted.entryId]);
      assert.equal(await page.evaluate(() => document.activeElement.dataset.entryId), deleted.entryId);
      assert.equal(await page.locator('#conversation [contenteditable=true]').count(), 0);
      assert(!(await page.locator('#conversation').innerText()).includes('removed parent'));
      assert.equal((await restore()).status, 'shown');
      assert.equal((await reveal(visible)).status, 'shown');
      const editor = page.locator('#conversation [contenteditable=true]:visible').first();
      // A snapshot requested while clean may finish after typing starts.
      let resume, arrived;
      const gate = new Promise(resolve => { resume = resolve; });
      const waiting = new Promise(resolve => { arrived = resolve; });
      await page.route('**/conversation-snapshot?*', async route => {
        const response = await route.fetch();
        arrived();
        await gate;
        await route.fulfill({ response });
      }, { times: 1 });
      const late = reveal({ entryId: newest });
      await waiting;
      await editor.click();
      await page.keyboard.insertText('入力中');
      resume();
      assert.equal((await late).status, 'blocked');
      await page.locator('#conversation').getByRole('button', { name: 'Load older' }).first().click();
      await page.locator('#conversation [data-entry-id="' + deleted.parentEntryId + '"]').waitFor();
      await editor.click();
      const loaded = snapshots.length;
      assert.equal((await reveal(visible)).status, 'shown');
      assert.equal((await reveal({ entryId: newest })).status, 'blocked');
      assert.equal((await restore()).status, 'blocked');
      assert.equal(snapshots.length, loaded);
      assert.equal(await editor.evaluate(node => node.matches(':focus') && node.textContent.includes('入力中')), true);
      for (const name of ['Show new content', 'Refresh']) {
        const button = page.locator('#conversation').getByRole('button', { name, exact: true }).first();
        await button.click();
        await page.getByText('Finish your draft before leaving.').waitFor();
        assert.equal(await editor.textContent(), '入力中');
      }
      assert.equal((await reveal({ ...visible, entryId: 'missing' })).status, 'unavailable');
      assert.equal((await reveal(visible)).status, 'shown');
      assert.equal(await editor.textContent(), '入力中');
      // Force an in-flight read of another reply in the same thread. Revocation
      // must purge the mounted editor and its draft even when transport ignores abort.
      const lost = await page.evaluate(async target => {
        delayOnce();
        const pending = view.revealEntry({ ...target, entryId: 'unloaded' });
        view.updateAccessVersion('revoked');
        release();
        return [(await pending).status, slowSignal.aborted, document.querySelector('#conversation').textContent];
      }, visible);
      assert.deepEqual(lost, ['cancelled', true, '']);
      assert.deepEqual(writes, []);
      assert.deepEqual(errors, []);
      await page.evaluate(() => { view.destroy(); standard.destroy(); });
      await verifyRecovery(page, { scope, accessVersion: version, csrfToken: session.csrfToken }, visible);
      assert.deepEqual(errors, []);
      assert.deepEqual(writes, []);
      await context.close();
      await verifyEntryLinks({ browser, engine, host, scope, server, ids, deleted, visible, newest, author: session, stale: stale.get(engine), app: app.outputFiles[0].text });
      if (process.argv.includes('--soak')) {
        await verifySession({ browser, engine, server, host, scope, author: session,
          script: bundle.outputFiles[0].text, visible, newest, oldest: ids[0] });
      }
      console.log(engine, browser.version(), 'v1 + main/thread HTTP navigation passed');
    } finally { await browser.close(); }
  }
} finally {
  await server?.close();
  host.close();
  await rm(tmp, { recursive: true, force: true });
}

// Reuse the isolated HTTP host. Each browser gets a fresh client and DOM.
async function verifyRecovery(page, options, visible) {
  await page.evaluate(options => {
    const transport = api.createConversationHttpClient({ ...options, limit: 30 });
    globalThis.view = api.mountConversationView(document.querySelector('#conversation'), {
      ...options, transport, attachments: () => ({}), newOperationId: () => crypto.randomUUID(),
    });
    globalThis.links = api.bindEntryHistory(view, r => { globalThis.last = r.status; });
  }, options);
  const roots = page.locator('#conversation summary');
  await roots.nth(29).waitFor();
  const parents = await roots.evaluateAll(items => items.slice(-3).map(e => e.closest('li').dataset.entryId));
  for (const parentEntryId of parents) {
    const result = await page.evaluate(parentEntryId =>
      view.revealEntry({ parentEntryId, entryId: 'not-a-reply' }), parentEntryId);
    assert.equal(result.status, 'unavailable');
    assert.equal(await page.locator('#conversation details[open]').count(), 0);
  }
  const base = page.url();
  const length = await page.evaluate(() => history.length);
  assert.equal((await page.evaluate(t => links.revealEntry(t), visible)).status, 'shown');
  const url = page.url();
  const editor = page.locator('#conversation [contenteditable=true]:visible').first();
  await editor.click();
  await page.keyboard.insertText('保持');
  // Simulate the remaining capacity being occupied by another search surface.
  await page.evaluate(() => {
    const { entries } = view.budget.usage();
    globalThis.searchLease = view.budget.lease();
    if (!searchLease.replace(Array.from({ length: 500 - entries }, (_, i) => 'hit-' + i), 100000))
      throw Error('failed to reserve search budget');
  });
  const older = page.locator('#conversation').getByRole('button', { name: 'Load older' }).first();
  await older.click();
  await page.getByText('Display limit reached').waitFor();
  assert.equal(await editor.textContent(), '保持');
  assert.equal(await page.evaluate(() => view.budget.usage().entries), 500);
  await page.evaluate(() => searchLease.release());
  await older.click();
  await roots.nth(31).waitFor();
  assert.equal(await editor.textContent(), '保持');
  await page.goBack();
  await page.waitForFunction(url => last === 'blocked' && location.href === url, url);
  assert.equal(await editor.textContent(), '保持');
  assert.equal(await page.evaluate(() => history.length), length + 1);
  await editor.click();
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  await page.goBack();
  await page.waitForURL(base);
  await page.waitForFunction(() => last === 'shown' && !document.querySelector('details[open]'));
  await page.goForward();
  await page.waitForURL(url);
  await editor.waitFor();
  // The saved first row is no longer addressable. A fresh unanchored read is required.
  await page.route('**/conversation-snapshot?*', route => {
    const params = new URL(route.request().url()).searchParams;
    assert.equal(params.get('surface'), 'main');
    assert.ok(params.get('anchorId'));
    return route.fulfill({ status: 404 });
  }, { times: 1 });
  assert.equal((await page.evaluate(() => links.restorePosition())).status, 'unavailable');
  assert.equal(page.url(), base);
  assert.equal(await page.locator('#conversation details[open]').count(), 0);
  assert.equal(await page.evaluate(() => view.budget.usage().entries), 30);

  // Cover the reducer's own overflow separately from a shared lease refusal.
  if (page.context().browser().browserType().name() === 'chromium') {
    assert.equal((await page.evaluate(t => view.revealEntry(t), visible)).status, 'shown');
    await editor.click();
    await page.keyboard.insertText('keep this draft');
    for (let i = 1; i <= 15; i++) {
      await older.click();
      await page.waitForFunction(n => view.budget.usage().entries === n, 31 + i * 30);
    }
    await older.click();
    await page.getByText('Display limit reached').waitFor();
    assert.equal(await page.evaluate(() => view.budget.usage().entries), 481);
    assert.equal(await editor.textContent(), 'keep this draft');
  }
  await page.evaluate(() => { links.destroy(); view.destroy(); });
}

async function verifyNewer(page, options, ids, replies, newest) {
  const calls = [];
  const count = request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/')) calls.push(path);
  };
  await page.evaluate(options => {
    const transport = api.createConversationHttpClient({ ...options, limit: 3, newer: true });
    globalThis.standard = api.createTimeline(document.querySelector('#plain'), {
      provider: api.createHttpTimelineProvider({ baseUrl: location.origin, newer: true }),
      context: { scope: options.scope, viewerKey: 'writer' }, pageSize: 3, createSubmissionId: () => crypto.randomUUID(),
    });
    globalThis.view = api.mountConversationView(document.querySelector('#conversation'), {
      ...options, transport, attachments: () => ({}), newOperationId: () => crypto.randomUUID(),
    });
  }, options);
  const main = page.locator('#conversation .tkc > div > ol > li');
  const rows = locator => locator.evaluateAll(items => items.map(item => item.dataset.entryId));
  const plain = () => page.evaluate(() => standard.controller.getState().entries.map(item => item.id));
  const navigate = (target, name = 'view') => page.evaluate(({ target, name }) =>
    globalThis[name].revealEntry(target), { target, name });
  await page.waitForFunction(id => standard.findVisibleEntry(id) && document.querySelector('#conversation [data-entry-id]'), newest);
  const draft = page.locator('#plain textarea').first();
  await draft.fill('standard draft');
  assert.equal((await navigate({entryId: ids[5]}, 'standard')).status, 'shown');
  // Browser engines can buffer the SSE open event. Count from the point
  // the anchored subscription was actually requested.
  const subscribed = page.waitForRequest('**/conversation-stream?*');
  assert.equal((await navigate({entryId: ids[5]})).status, 'shown');
  await subscribed;
  page.on('request', count);
  for (const i of [7, 9]) {
    assert.equal((await page.evaluate(() => standard.showNewer())).status, 'shown');
    assert.equal((await page.evaluate(() => view.showNewer())).status, 'shown');
    assert.deepEqual(await plain(), ids.slice(i-2,i+1).reverse());
    assert.deepEqual(await rows(main), await plain());
    assert.equal(await page.evaluate(() => document.activeElement.dataset.entryId), ids[i-2]);
  }
  await page.keyboard.press('ArrowUp');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.entryId), ids[8]);
  assert.deepEqual(calls, Array(2).fill(['/api/timeline/newer', '/api/v2/timeline/conversation-newer']).flat());
  assert.equal(await draft.inputValue(), 'standard draft');
  await page.locator('#plain .load-older').click();
  await page.locator('#conversation').getByRole('button', { name: 'Load older' }).click();
  await page.waitForFunction(() => standard.controller.getState().entries.length === 6 &&
    document.querySelectorAll('#conversation .tkc > div > ol > li').length === 6);
  assert.deepEqual(await plain(), ids.slice(4,10).reverse());
  assert.deepEqual(await rows(main), await plain());
  for (const name of ['standard', 'view'])
    assert.equal((await page.evaluate(n => globalThis[n].restorePosition(), name)).status, 'shown');
  assert.equal((await plain())[0], newest);
  assert.equal((await rows(main))[0], newest);
  const parentEntryId = ids[10];
  assert.equal((await navigate({parentEntryId, entryId: replies[0]})).status, 'shown');
  const thread = page.locator('#conversation details ol > li');
  const editor = page.locator('#conversation [contenteditable=true]:visible').first();
  await editor.click();
  await page.keyboard.insertText('保持する下書き');
  for (const i of [2, 4, 5]) {
    const result = await page.evaluate(parentEntryId => view.showNewer({ parentEntryId }), parentEntryId);
    assert.equal(result.status, 'shown');
    assert.deepEqual(await rows(thread), replies.slice(i === 5 ? 4 : i-2,i+1));
    assert.equal(await editor.evaluate(e => e.matches(':focus') && e.textContent.includes('保持する下書き')), true);
  }
  const n = calls.length;
  assert.equal((await page.evaluate(parentEntryId => view.showNewer({ parentEntryId }), parentEntryId)).status, 'end');
  assert.equal(calls.length, n);
  assert.equal(calls.filter(path => path.endsWith('conversation-newer')).length, 5);
  assert.equal((await page.evaluate(() => view.restorePosition())).status, 'blocked');
  page.off('request', count);
  await page.evaluate(() => { view.destroy(); standard.destroy(); });
}

async function verifySummary(page, options, changeId, replyId, update) {
  const calls = [];
  const track = request => calls.push(new URL(request.url()).pathname);
  page.on('request', track);
  const url = page.url();
  await page.evaluate(options => {
    const provider = api.createHttpTimelineProvider({ baseUrl: location.origin, newer: true, summary: true });
    const transport = api.createConversationHttpClient({ ...options, limit: 3, newer: true, summary: true });
    if (api.createConversationHttpClient(options).getActivitySummary ||
        api.createHttpTimelineProvider({baseUrl: location.origin, newer: true}).getActivitySummary)
      throw Error('unexpected summary capability');
    const standard = api.createTimeline(document.querySelector('#plain'), {
      provider, context: { scope: options.scope, viewerKey: 'writer' }, pageSize: 3,
      filter: { eventTypes: ['comment.created'] }, createSubmissionId: () => crypto.randomUUID(),
    });
    globalThis.editorRequests = 0;
    const view = api.mountViewer(document.querySelector('#conversation'), {
      loadEditor: async () => { editorRequests++; throw Error('unexpected editor load'); },
      ...options, transport, attachments: () => ({}), newOperationId: () => crypto.randomUUID(),
    });
    const open = document.createElement('button'), output = document.createElement('aside');
    open.textContent = 'Recent changes';
    document.body.prepend(open, output);
    open.onclick = () => api.mountActivitySummary(open, output, { provider, view: standard });
    globalThis.summaryTest = { standard, view,
      switchToConversation() {
        open.onclick = () => api.mountActivitySummary(open, output, { ...options, transport, view });
      },
      destroy() { standard.destroy(); view.destroy(); open.remove(); output.remove(); },
    };
  }, options);
  await page.waitForFunction(() => summaryTest.standard.controller.getState().phase === 'ready' &&
    document.querySelector('#conversation [data-entry-id]'));
  const draft = page.locator('#plain textarea').first();
  await draft.fill('keep this draft');
  const trigger = page.getByRole('button', {name: 'Recent changes'});
  assert(!calls.some(path => path.endsWith('/summary')));
  await page.route('**/api/timeline/summary?*', route => route.fulfill({ status: 503, body: '' }), { times: 1 });
  await trigger.click();
  const panel = page.locator('aside');
  await panel.getByText(/Could not load/).waitFor();
  assert.equal(await draft.inputValue(), 'keep this draft');
  await panel.getByRole('button', {name: 'Refresh'}).click();
  await panel.getByText('Opening a result clears the filter.').waitFor();
  assert(await panel.getByText('Activities 0').isDisabled());
  assert.equal(await panel.getByText(/^Replies /).count(), 0);
  const change = panel.getByText('Changes 1');
  await change.click();
  await page.waitForFunction(id => summaryTest.standard.findVisibleEntry(id)?.matches(':focus'), changeId);
  assert.equal(await page.evaluate(() => summaryTest.standard.controller.getState().filter.eventTypes?.length ?? 0), 0);
  // The second click must reauthorize even though the first entry is retained.
  const again = page.waitForRequest(request => new URL(request.url()).searchParams.get('entryId') === changeId);
  await change.click();
  await again;
  await page.waitForFunction(id => summaryTest.standard.findVisibleEntry(id)?.matches(':focus'), changeId);
  assert.equal((await page.evaluate(() => summaryTest.standard.restorePosition())).status, 'shown');
  assert.deepEqual(await page.evaluate(() => summaryTest.standard.controller.getState().filter.eventTypes), ['comment.created']);
  assert.equal(await draft.inputValue(), 'keep this draft');
  // Switching periods offline must clear the previous period's targets.
  // A retry must ask for the selected period, not silently fall back to 24 h.
  await page.context().setOffline(true);
  try {
    await panel.getByRole('button', { name: '7 days' }).press('Enter');
    await panel.getByText(/Could not load/).waitFor();
    assert.equal(await panel.locator('[role=status] button').count(), 0);
    assert.equal(await draft.inputValue(), 'keep this draft');
    assert.deepEqual(await page.evaluate(() => summaryTest.standard.controller.getState().filter.eventTypes), ['comment.created']);
  } finally {
    await page.context().setOffline(false);
  }
  const retry = page.waitForResponse(response => new URL(response.url()).pathname === '/api/timeline/summary');
  await panel.getByRole('button', {name: 'Refresh'}).press('Enter');
  const response = await retry;
  assert.equal(new URL(response.url()).searchParams.get('periodHours'), '168');
  assert.equal(response.status(), 200);
  await change.waitFor();
  assert.equal(await draft.inputValue(), 'keep this draft');
  await panel.getByText('Close').click();
  await page.evaluate(() => summaryTest.switchToConversation());
  await trigger.click();
  await panel.getByText(/^Replies [1-9]/).waitFor();
  update();
  await panel.getByText(/History changed/).waitFor();
  assert.equal(await panel.locator('[role=status] button').count(), 0);
  await panel.getByRole('button', {name: 'Refresh'}).click();
  await panel.getByText(/^Replies [1-9]/).click();
  await page.waitForFunction(id => document.activeElement.dataset.entryId === id, replyId);
  assert.deepEqual(calls.filter(path => path.endsWith('/summary')), [
    ...Array(4).fill('/api/timeline/summary'), '/api/v2/timeline/summary', '/api/v2/timeline/summary',
  ]);
  assert.equal(await page.evaluate(() => editorRequests), 0);
  assert.equal(page.url(), url);
  assert.equal((await page.evaluate(() => summaryTest.view.restorePosition())).status, 'shown');
  await page.evaluate(() => summaryTest.view.updateAccessVersion('revoked'));
  assert.equal(await panel.innerText(), '');
  await page.evaluate(() => summaryTest.destroy());
  // A host-supplied transport may use v2 error names instead of the reference
  // HTTP client's normalized ones. Start with an actual authorized snapshot.
  for (const code of ['FORBIDDEN', 'UNAUTHENTICATED']) {
    await page.evaluate(({ options, code }) => {
      const transport = api.createConversationHttpClient({ ...options, limit: 3 });
      const view = api.mountViewer(document.querySelector('#conversation'), {
        ...options, transport, attachments: () => ({}), newOperationId: () => crypto.randomUUID(),
      });
      const open = document.createElement('button'), container = document.createElement('aside');
      document.body.prepend(open, container);
      open.textContent = 'Open summary';
      open.onclick = () => api.mountActivitySummary(open, container, {
        ...options, view, transport: { async getActivitySummary() { throw { code }; } },
      });
      globalThis.summaryTest = { destroy() { view.destroy(); open.remove(); container.remove(); } };
    }, { options, code });
    await page.locator('#conversation [data-entry-id]').first().waitFor();
    await page.getByRole('button', { name: 'Open summary' }).click();
    await page.waitForFunction(() => !document.querySelector('#conversation [data-entry-id], aside section'));
    await page.evaluate(() => summaryTest.destroy());
  }
  page.off('request', track);
}
