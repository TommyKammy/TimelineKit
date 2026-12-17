import assert from 'node:assert/strict';

// Executed in an otherwise empty page. Observe only resources owned by the
// application, without keeping detached nodes or completed requests alive.
function mount(options) {
  const subscriptions = new Map();
  for (const [target, type] of [[window, 'popstate'], [document, 'visibilitychange']]) {
    const active = new Set();
    subscriptions.set(type, active);
    for (const method of ['addEventListener', 'removeEventListener']) {
      const original = target[method];
      target[method] = function (name, listener, ...args) {
        if (name === type) {
          if (method === 'addEventListener') active.add(listener);
          else active.delete(listener);
        }
        return original.call(this, name, listener, ...args);
      };
    }
  }
  const timers = new Set(), urls = new Set();
  const { setTimeout, clearTimeout } = window;
  window.setTimeout = (callback, delay, ...args) => {
    const id = setTimeout(() => {
      timers.delete(id);
      callback(...args);
    }, delay);
    timers.add(id);
    return id;
  };
  window.clearTimeout = id => {
    timers.delete(id);
    clearTimeout(id);
  };
  const { createObjectURL, revokeObjectURL } = URL;
  URL.createObjectURL = blob => {
    const url = createObjectURL(blob);
    urls.add(url);
    return url;
  };
  URL.revokeObjectURL = url => {
    urls.delete(url);
    revokeObjectURL(url);
  };

  const client = api.createConversationHttpClient({ ...options, limit: 4 });
  const streams = new Set(), seen = new Map(), resumed = new Map();
  let starts = 0, closed = 0, losses = 0;
  const transport = {
    ...client,
    async stream(surface, checkpoint, handlers) {
      const controller = new AbortController();
      const signal = AbortSignal.any([handlers.signal, controller.signal]);
      streams.add(controller);
      starts++;
      resumed.set(surface.kind, checkpoint);
      seen.set(surface.kind, checkpoint);
      try {
        await client.stream(surface, checkpoint, {
          ...handlers, signal,
          onFrame(frame) {
            const result = handlers.onFrame(frame);
            if (result.status === 'applied') seen.set(surface.kind, result.checkpoint);
            return result;
          },
        });
      } finally {
        streams.delete(controller);
        closed++;
      }
    },
  };
  const view = api.mountConversationView(document.querySelector('main'), {
    ...options, transport, attachments: () => ({}), newOperationId: () => crypto.randomUUID(),
    onAccessLost: () => { losses++; },
    onContentChange: change => search.invalidate(change),
  });
  const links = api.bindEntryHistory(view);
  const upstream = api.createSearchHttpTransport(options);
  let release, held = false, settled = false;
  const search = api.mountSearchView(document.querySelector('aside'), {
    ...options, budget: view.budget, navigation: links,
    transport: {
      async search(...args) {
        const value = await upstream.search(...args);
        // Simulate an authorized, completed read delivered after a revoke.
        if (globalThis.hold) {
          held = true;
          await new Promise(resolve => { release = resolve; });
          settled = true;
        }
        return value;
      },
    },
    onAccessLost: () => view.destroy(),
  });
  view.registerSensitive(links);
  view.registerSensitive(search);
  globalThis.sessionTest = {
    view, links,
    disconnect() {
      const last = Object.fromEntries(seen);
      resumed.clear();
      for (const stream of streams) stream.abort();
      return last;
    },
    release: () => release(),
    stats: () => ({
      ...view.budget.usage(), streams: streams.size, starts, closed,
      resumed: Object.fromEntries(resumed), timers: timers.size, urls: urls.size,
      visibility: subscriptions.get('visibilitychange').size,
      history: subscriptions.get('popstate').size,
      losses, held, settled,
    }),
  };
}

export async function verifySession({ browser, engine, host, server, scope, author, script, visible, newest, oldest }) {
  const viewer = 'soak-' + engine;
  const session = host.createSession({
    viewer: { tenantId: scope.tenantId, viewerKey: viewer, actor: { kind: 'user', id: viewer, label: viewer } },
    access: { scopes: [{ subject: scope.subject, read: ['participants'], comment: ['participants'], viewResults: true }] },
  });
  const context = await browser.newContext();
  try {
    await context.addCookies([{ name: 'tk_session', value: session.token, url: server.url, httpOnly: true }]);
    const page = await context.newPage();
    const errors = [], writes = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (request.method() === 'POST' && !path.endsWith('/search')) writes.push(path);
    });
    page.setDefaultTimeout(12000);
    await page.goto(server.url);
    await page.setContent('<!doctype html><html lang="ja"><title>TimelineKit</title><body><aside></aside><main></main>');
    await page.addScriptTag({ type: 'module', content: script });
    await page.waitForFunction(() => globalThis.api);
    await page.evaluate(mount, {
      scope, csrfToken: session.csrfToken,
      accessVersion: host.attachmentCapabilities(session, scope).accessVersion,
    });
    const stats = () => page.evaluate(() => sessionTest.stats());
    const input = page.getByRole('searchbox', { name: 'Search timeline' });
    await page.locator('main summary').nth(3).waitFor();
    await input.fill('authorized');
    await input.press('Enter');
    await page.locator('aside li').nth(1).waitFor();
    // The restored window accounts for its anchor ID, unlike a cold first page.
    await input.focus();
    await page.evaluate(async target => {
      const { links } = sessionTest;
      if ((await links.revealEntry(target, { replace: true })).status !== 'shown' ||
          (await links.restorePosition()).status !== 'shown') throw Error('warmup');
    }, visible);
    await page.waitForFunction(() => sessionTest.stats().streams === 1);
    const baseline = await stats();
    const seconds = Number(process.env.TIMELINE_SOAK_SECONDS ?? 0);
    assert.ok(Number.isSafeInteger(seconds) && seconds >= 0);
    const summary = await page.evaluate(async ({ seconds, visible, oldest, newest }) => {
      const { links, stats } = sessionTest;
      const focus = document.activeElement;
      const origin = location.href, highlight = () => document.activeElement?.dataset.entryId;
      let peakEntries = 0, peakBytes = 0;
      const times = [], started = performance.now();
      for (let i = 0; i < 100 || performance.now() - started < seconds * 1000; i++) {
        // Leave the same tab and stream alive between bursts of activity.
        if (i && i % 100 === 0) await new Promise(resolve => setTimeout(resolve, 5000));
        const target = i % 2 ? { entryId: oldest } : visible;
        const start = performance.now();
        const result = await links.revealEntry(target, { replace: true });
        if (result.status !== 'shown' || highlight() !== target.entryId) throw Error('move ' + i);
        times.push(performance.now() - start);
        const { entries, bytes } = stats();
        peakEntries = Math.max(peakEntries, entries);
        peakBytes = Math.max(peakBytes, bytes);
        if (entries > 500 || bytes > 8 * 1024 * 1024) throw Error('retention limit');
        if ((await links.restorePosition()).status !== 'shown' || location.href !== origin ||
            document.activeElement !== focus || document.querySelector('main [data-entry-id]')?.dataset.entryId !== newest ||
            document.querySelector('details[open]')) throw Error('restore ' + i);
      }
      const p95 = times.sort((a, b) => a - b)[Math.ceil(times.length * .95) - 1];
      return { iterations: times.length, elapsedMs: Math.round(performance.now() - started),
        peakEntries, peakBytes, p95: Number(p95.toFixed(1)) };
    }, { seconds, visible, oldest, newest });
    await page.waitForFunction(() => sessionTest.stats().streams === 1);
    const after = await stats();
    // Generation counters and opaque cursors vary in length. Check the cap
    // during use and exact zero after disposal, not byte equality across pages.
    assert.ok(after.bytes > 0 && after.bytes <= 8 * 1024 * 1024);
    for (const key of ['entries', 'visibility', 'history', 'timers', 'urls'])
      assert.equal(after[key], baseline[key], key);
    assert.equal(after.starts - after.closed, 1);

    // The item count and byte cap are independent. Refusing one more byte
    // must leave the previously accepted lease untouched.
    assert.deepEqual(await page.evaluate(() => {
      const { budget } = sessionTest.view;
      const bytes = 8 * 1024 * 1024 - budget.usage().bytes;
      const lease = budget.lease();
      try {
        return [lease.replace(['extra'], bytes), lease.replace(['extra'], bytes + 1), budget.usage().bytes];
      } finally {
        lease.release();
      }
    }), [true, false, 8 * 1024 * 1024]);
    // Fill the remaining slots beside the live surfaces. A failed replacement
    // must preserve both the accepted IDs and their byte accounting.
    assert.deepEqual(await page.evaluate(() => {
      const { budget } = sessionTest.view;
      const before = budget.usage();
      const ids = Array.from({ length: 500 - before.entries }, (_, i) => 'slot-' + i);
      const lease = budget.lease();
      try {
        return [
          lease.replace(ids, ids.length),
          lease.replace([...ids, 'overflow'], ids.length + 1),
          budget.usage().entries,
          budget.usage().bytes - before.bytes,
        ];
      } finally {
        lease.release();
      }
    }), [true, false, 500, 500 - baseline.entries]);
    assert.equal((await stats()).entries, baseline.entries);
    const open = await page.evaluate(() => {
      const roots = [...document.querySelectorAll('main summary')].map(item => item.closest('li').dataset);
      return roots.map(({ entryId, audience }) => sessionTest.view.openThread(entryId, audience));
    });
    assert.deepEqual(open, [true, true, true, false]);
    await page.waitForFunction(() => sessionTest.stats().streams === 4);
    await page.evaluate(() => {
      for (const thread of document.querySelectorAll('main details[open]')) thread.open = false;
    });
    await page.waitForFunction(() => sessionTest.stats().streams === 1 && sessionTest.stats().visibility === 1);
    assert.equal((await stats()).entries, baseline.entries);

    // Use native keyboard activation for the search hit and the return path.
    const hit = page.locator('aside li button').first();
    await hit.press('Enter');
    await page.waitForFunction(id => document.activeElement?.dataset.entryId === id, visible.entryId);
    await page.getByRole('button', { name: 'Back to results' }).press('Enter');
    await page.waitForFunction(() => document.activeElement === document.querySelector('aside [aria-current] button'));
    await hit.press('Enter');
    await page.waitForFunction(id => document.activeElement?.dataset.entryId === id, visible.entryId);
    const editor = page.locator('main [contenteditable=true]:visible').first();
    await editor.click();
    const chromium = engine === 'chrome' || engine === 'chromium';
    if (process.env.TIMELINE_AXE && engine === 'chrome') {
      await page.addScriptTag({ path: process.env.TIMELINE_AXE });
      const violations = await page.evaluate(async () => {
        const { violations } = await axe.run(document, {
          runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] },
        });
        return violations.map(v => [v.id, v.nodes.length, v.nodes[0].failureSummary]);
      });
      assert.deepEqual(violations, []);
      console.log('axe', await page.evaluate(() => axe.version), 'no applicable A/AA violations');
    }
    const draft = '通信断でも保持';
    if (chromium) {
      const cdp = await context.newCDPSession(page);
      try {
        const { nodes } = await cdp.send('Accessibility.getFullAXTree');
        const exposed = (role, name) => nodes.some(node => !node.ignored &&
          node.role?.value === role && (!name || node.name?.value === name));
        assert.ok(exposed('searchbox', 'Search timeline'));
        assert.ok(exposed('button', 'Back to results'));
        assert.ok(exposed('button', 'Reply'));
        assert.ok(exposed('status'));
        assert.ok(nodes.some(n => n.role?.value === 'textbox' && n.name?.value &&
          n.properties?.some(p => p.name === 'multiline' && p.value.value)));
        await editor.click();
        await cdp.send('Input.imeSetComposition', { text: '未確定', selectionStart: 3, selectionEnd: 3 });
        assert.equal(await editor.textContent(), '未確定');
        await page.getByRole('button', { name: 'Reply', exact: true }).evaluate(button => button.click());
        const blocked = await page.evaluate(id => sessionTest.links.revealEntry({ entryId: id }), oldest);
        assert.equal(blocked.status, 'blocked');
        await cdp.send('Input.insertText', { text: draft });
      } finally {
        await cdp.detach();
      }
    } else {
      await page.keyboard.insertText(draft);
    }
    assert.equal(await editor.textContent(), draft);
    const live = () => page.waitForFunction(() => [...document.querySelectorAll('main .tkc-st')]
      .filter(node => node.textContent === 'Live').length === 2, null, { timeout: 25000 });
    await live();
    // setOffline can leave established SSE sockets open. Drop those as well.
    const drop = async () => {
      const previous = await stats();
      await context.setOffline(true);
      const checkpoints = await page.evaluate(() => sessionTest.disconnect());
      await page.waitForFunction(starts => {
        const s = sessionTest.stats();
        return s.starts >= starts + 2 && !s.streams && s.timers >= 2;
      }, previous.starts);
      return checkpoints;
    };
    const checkpoints = await drop();
    const edit = {
      schemaVersion: 2, scope, action: 'edit', operationId: 'offline-' + engine,
      targetId: newest, expectedWriteRevision: host.editProjection(author, scope, newest).writeRevision,
      audience: 'participants', body: { format: 'plain', text: 'replayed-' + engine }, attachments: [], mentions: [],
    };
    host.reserveEdit(author, edit);
    assert.equal(host.commitEdit(author, edit).status, 'committed');
    await context.setOffline(false);
    await live();
    await page.getByText('replayed-' + engine, { exact: true }).waitFor();
    assert.deepEqual((await stats()).resumed, checkpoints);
    assert.equal(await editor.textContent(), draft);

    await page.evaluate(() => { globalThis.hold = true; });
    await input.fill('承認');
    await input.press('Enter');
    await page.waitForFunction(() => sessionTest.stats().held);
    await drop();
    host.updateAccess(session, { scopes: [{ subject: scope.subject, read: [], comment: [], viewResults: false }] });
    await context.setOffline(false);
    await page.waitForFunction(() => sessionTest.stats().losses === 1);
    await page.evaluate(() => sessionTest.release());
    await page.waitForFunction(() => sessionTest.stats().settled && !sessionTest.stats().streams);
    assert.equal(await page.locator('main,aside').evaluateAll(nodes => nodes.map(n => n.textContent).join('')), '');
    assert.equal(await editor.count(), 0);
    const end = await stats();
    assert.equal(end.losses, 1);
    for (const key of ['entries', 'bytes', 'visibility', 'history', 'streams', 'timers', 'urls'])
      assert.equal(end[key], 0, key);
    assert.equal(end.starts, end.closed);
    assert.deepEqual(errors, []);
    assert.deepEqual(writes, []);
    delete after.resumed;
    delete end.resumed;
    console.log(engine, JSON.stringify({ ...summary, after, end }));
  } finally {
    await context.close();
  }
}
