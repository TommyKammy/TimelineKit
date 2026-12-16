import assert from 'node:assert/strict';

export async function verifyEntryLinks({ browser, engine, host, scope, server, ids, deleted, visible, newest, author, stale, app }) {
  const session = host.createSession({
    viewer: { tenantId: 't', viewerKey: engine, actor: { kind: 'user', id: engine, label: engine } },
    access: { scopes: [{ subject: scope.subject, read: ['participants'], comment: [], viewResults: true }] },
  });
  const bootstrap = {
    scope, accessVersion: host.attachmentCapabilities(session, scope).accessVersion, csrfToken: session.csrfToken,
  };
  const context = await browser.newContext();
  context.setDefaultTimeout(8000);
  const realClipboard = engine === 'chrome' || engine === 'chromium';
  if (realClipboard) await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: server.url });
  await context.addCookies([{ name: 'tk_session', value: session.token, url: server.url, httpOnly: true }]);
  await context.addInitScript(({ bootstrap, realClipboard }) => {
    globalThis.bootstrap = bootstrap;
    if (!realClipboard) Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async text => { globalThis.clip = text; }, readText: async () => globalThis.clip,
    } });
  }, { bootstrap, realClipboard });
  // Only the page shell and its compiled script are fixtures. All data comes from the SQLite host.
  await context.route('**/ticket/1*', route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><meta charset=utf-8><aside></aside><main></main><script type=module src="/app.js"></script>',
  }));
  await context.route('**/app.js', route => route.fulfill({ contentType: 'text/javascript', body: app }));
  const errors = [], posts = [];
  context.on('page', p => p.on('pageerror', error => errors.push(error.message)));
  context.on('request', request => {
    if (request.method() === 'POST') posts.push(new URL(request.url()).pathname);
  });
  const page = await context.newPage();
  const base = new URL('/ticket/1', server.url).href;
  const focused = (id, p = page) => p.waitForFunction(id => document.activeElement?.dataset.entryId === id, id);
  const button = name => page.getByRole('button', { name, exact: true });
  const length = () => page.evaluate(() => history.length);
  const input = page.getByRole('searchbox');
  const results = page.locator('aside li');
  await page.goto(base + '?bootstrap=discard');
  await page.locator('[data-entry-id]').first().waitFor();
  const historySize = await length();
  await input.fill('承認');
  await input.dispatchEvent('compositionstart');
  await input.press('Enter');
  await input.dispatchEvent('compositionend');
  assert.deepEqual(posts, []);
  await input.press('Enter');
  await results.nth(29).waitFor().catch(async error => {
    console.error(engine, posts, errors, await page.locator('aside').innerText());
    throw error;
  });
  await results.nth(29).locator('button').press('Enter');
  await focused(ids[1]);
  assert.equal(await length(), historySize + 1);
  assert.equal(posts.length, 1);
  // The adjacent row was edited before the search. Its snapshot must not retire the cursor.
  assert.equal(await page.getByText('already edited', { exact: true }).count(), 1);
  await button('Next result').click();
  await focused(ids[0]);
  assert.equal(posts.length, 2);
  assert.equal(await results.count(), 31);
  await button('Previous result').click();
  await focused(ids[1]);
  assert.equal(await length(), historySize + 1);
  await button('Back to results').click();
  await page.waitForFunction(() => document.activeElement === document.querySelector('aside [aria-current] button'));
  assert.equal(await input.inputValue(), '承認');
  assert.equal(page.url(), base);
  assert.equal(await page.locator('main [data-entry-id]').first().getAttribute('data-entry-id'), newest);

  await input.fill('authorized');
  await input.press('Enter');
  await results.nth(1).locator('button').click();
  await focused(deleted.entryId);
  assert.equal(await page.locator('main').getByText('removed parent').count(), 0);
  const removed = page.locator('main [data-entry-id="' + deleted.parentEntryId + '"]');
  assert.equal(await removed.getByRole('button', { name: 'Copy link' }).count(), 1);
  await removed.getByRole('button', { name: 'Copy link' }).click();
  await button('Link copied').waitFor();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  assert.equal(copied, base + '#' + new URLSearchParams({ entry: deleted.entryId, parent: deleted.parentEntryId }));
  assert.equal(page.url(), copied);
  const count = await length();
  await page.goBack();
  await page.locator('main [data-entry-id="' + newest + '"]').waitFor();
  await page.goForward();
  await focused(deleted.entryId);
  assert.equal(await length(), count);
  await page.reload();
  await focused(deleted.entryId);
  await button('Show new content').first().waitFor();
  const tab = await context.newPage();
  await tab.bringToFront();
  await tab.goto(copied);
  await focused(deleted.entryId, tab);
  await tab.getByRole('button', { name: 'Show new content' }).first().click();
  await tab.waitForURL(base);
  await tab.locator('main [data-entry-id="' + newest + '"]').waitFor();
  await tab.reload();
  await tab.locator('main [data-entry-id="' + newest + '"]').waitFor();
  await tab.close();

  const staleTab = await context.newPage();
  await staleTab.bringToFront();
  await staleTab.goto(base + '#entry=missing');
  await staleTab.waitForFunction(() => globalThis.lastResult?.status === 'unavailable');
  await staleTab.locator('main [data-entry-id="' + newest + '"]').waitFor();
  // Firefox can wait for the first SSE heartbeat (15 s) before exposing the stream.
  await staleTab.getByText('Live', { exact: true }).first().waitFor({ timeout: 22000 });
  await staleTab.close();
  await page.bringToFront();
  assert.equal((await page.evaluate(target => links.revealEntry(target), visible)).status, 'shown');
  await focused(visible.entryId);
  assert.equal(await length(), count + 1);
  await button('Jump to unread').first().click();
  await focused(ids[0]);
  assert.equal(await length(), count + 2);
  await input.fill('obsolete' + engine);
  await input.press('Enter');
  await results.first().waitFor();
  const edit = {
    schemaVersion: 2, scope, operationId: 'edit-' + engine, targetId: stale,
    expectedWriteRevision: host.editProjection(author, scope, stale).writeRevision,
    audience: 'participants', action: 'edit', body: { format: 'plain', text: 'revised' },
    attachments: [], mentions: [],
  };
  host.reserveEdit(author, edit);
  assert.equal(host.commitEdit(author, edit).status, 'committed');
  await page.getByText('Results changed. Search again.', { exact: true }).waitFor();
  assert.equal(await results.count(), 0);
  assert(posts.every(path => path === '/api/v2/timeline/search'));
  host.updateAccess(session, { scopes: [{ subject: scope.subject, read: [], comment: [], viewResults: false }] });
  await page.waitForFunction(() => globalThis.lost);
  assert.equal(await page.locator('aside,main').evaluateAll(nodes => nodes.map(node => node.textContent).join('')), '');
  await page.goto(copied);
  await page.reload();
  await page.waitForFunction(() => globalThis.lost);
  assert.equal(await page.locator('[data-entry-id]').count(), 0);
  assert.deepEqual(errors, []);
  await context.close();
  console.log(engine, 'search, clipboard, history, reload, new tab and access loss passed');
}
