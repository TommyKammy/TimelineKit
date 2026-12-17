import { expect, test } from '@playwright/test';
import type { TimelineInstance, TimelineKitElement } from '@timelinekit/element';
import { openFixture, setupHarness, waitForLoadedEntries } from './support/setup.js';

declare const demo: { view: TimelineInstance; calls: string[] };

test('functional view shares one return point across resume, newer, search and a second jump', async ({ page }) => {
  await page.goto('/fixtures/consumers/history/index.html');
  const row = page.locator('main li.entry:focus');
  await expect(row).toContainText('Comment 50');
  await page.evaluate(async () => {
    const url = '/packages/element/src/navigation.ts';
    const { bindHostNavigation }: typeof import('@timelinekit/element/navigation') =
      await import(/* @vite-ignore */ url);
    const search = '/adapters/nobita/src/search.ts';
    const { mountSearchView }: typeof import('../../adapters/nobita/src/search.js') =
      await import(/* @vite-ignore */ search);
    const { view } = demo;
    await view.restorePosition();
    const panel = document.createElement('div');
    panel.id = 'search';
    document.body.prepend(panel);
    const trigger = document.createElement('button');
    trigger.textContent = 'Resume';
    document.body.prepend(trigger);
    let mode = 'comments';
    const nav = bindHostNavigation(view, {
      signal: view.signal, getMode: () => mode,
      modeFor: target => target.entryId === 'row-50' ? 'search' : 'history',
      applyMode(next) { mode = next; panel.dataset.modes = (panel.dataset.modes ?? '') + next + ' '; },
    });
    trigger.onclick = () => void nav.revealEntry({ entryId: 'row-48' }, { revalidate: true });
    const newer = document.createElement('button');
    newer.textContent = 'Newer';
    newer.onclick = () => void nav.showNewer();
    trigger.after(newer);
    const state = view.controller.getState();
    const scope = state.context.scope, accessVersion = state.accessVersion!;
    mountSearchView(panel, {
      scope, accessVersion, navigation: nav,
      transport: {
        search: async () => ({
          schemaVersion: 2, status: 'ok', scope, accessVersion, nextCursor: null,
          results: [{ entryId: 'row-50', projectionVersion: 1, snippet: { text: 'Comment 50', ranges: [] } }],
        }),
      },
    });
  });
  const resume = page.getByRole('button', { name: 'Resume' });
  await resume.press('Enter');
  await expect(row).toContainText('Comment 48');
  await page.getByRole('button', { name: 'Newer' }).press('Enter');
  await expect(page.getByText('Comment 50', { exact: true })).toBeVisible();
  const before = await page.evaluate(() => demo.calls.length);
  await page.getByRole('searchbox').fill('Comment');
  await page.getByRole('searchbox').press('Enter');
  await page.getByRole('button', { name: /Comment 50 Open result/ }).press('Enter');
  await expect(row).toContainText('Comment 50');
  expect(await page.evaluate(() => demo.calls.length)).toBe(before);
  await resume.press('Enter');
  await expect(row).toContainText('Comment 48');
  await page.getByRole('button', { name: 'Back to results' }).press('Enter');
  await expect(page.getByText('Comment 54', { exact: true })).toBeVisible();
  await expect(page.locator('#search')).toHaveAttribute('data-modes', 'history search history comments ');
});

test('delayed host render preserves IME input, a draft mention and the new selection', async ({ page }) => {
  await openFixture(page);
  await setupHarness(page, 'setupElement', { commenting: true });
  await waitForLoadedEntries(page, '#timeline-0');
  const actual = await page.evaluate(async () => {
    const url = '/packages/element/src/navigation.ts';
    const { bindHostNavigation }: typeof import('@timelinekit/element/navigation') =
      await import(/* @vite-ignore */ url);
    const h = window.__tk!;
    const view = h.element as TimelineKitElement;
    const input = view.shadowRoot!.querySelector('textarea')!;
    const nav = bindHostNavigation(view, {
      signal: new AbortController().signal, getMode: () => false, modeFor: () => true,
      async applyMode() {
        view.dictionary = { 'timeline.filterAll': 'All entries' };
        input.focus();
        input.value = '@利用者 ';
        input.dispatchEvent(new InputEvent('input', { bubbles: true }));
        input.dispatchEvent(new CompositionEvent('compositionstart'));
        input.value += '変換中';
        input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true, inputType: 'insertCompositionText' }));
        input.setSelectionRange(5, 8);
        await new Promise(resolve => requestAnimationFrame(resolve));
      },
    });
    const result = await nav.revealEntry({ entryId: h.entries[0]!.id });
    input.form!.requestSubmit();
    input.dispatchEvent(new CompositionEvent('compositionend', { data: '変換中' }));
    return [result.status, input.matches(':focus'), input.selectionStart, input.selectionEnd, input.value,
      view.getDraftState().hasDraft];
  });
  expect(actual).toEqual(['shown', true, 5, 8, '@利用者 変換中', true]);
});

for (const action of ['manual', 'viewer', 'supersede', 'caller'] as const) {
  test('interrupt a pending render on ' + action, async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional');
    await waitForLoadedEntries(page);
    const result = await page.evaluate(async action => {
      const url = '/packages/element/src/navigation.ts';
      const { bindHostNavigation }: typeof import('@timelinekit/element/navigation') =
        await import(/* @vite-ignore */ url);
      const h = window.__tk!, view = h.instance!, controller = view.controller;
      const connection = new AbortController(), caller = new AbortController();
      let start!: () => void, release!: () => void;
      const started = new Promise<void>(resolve => { start = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      let late = false;
      const nav = bindHostNavigation(view, {
        signal: connection.signal, getMode: () => false,
        modeFor: target => target.entryId === h.entries[0]!.id,
        async applyMode(_, signal) {
          start();
          await gate;
          if (!signal.aborted) late = true;
        },
      });
      const pending = nav.revealEntry({ entryId: h.entries[0]!.id }, { signal: caller.signal });
      await started;
      if (action === 'manual') {
        connection.abort();
        await controller.setFilter({ eventTypes: ['comment.created'] });
      } else if (action === 'viewer') {
        await controller.setContext({ ...controller.getState().context, viewerKey: 'another' });
      } else if (action === 'caller') caller.abort();
      else await nav.revealEntry({ entryId: h.entries[1]!.id });
      const status = (await pending).status;
      release();
      await Promise.resolve();
      const stopped = nav.signal.aborted;
      const restore = (await nav.restorePosition()).status;
      const raw = (await view.restorePosition()).status;
      return { status, late, stopped, restore, raw };
    }, action);
    const stopped = action === 'manual' || action === 'viewer';
    expect(result).toEqual({ status: 'cancelled', late: false, stopped,
      restore: stopped ? 'cancelled' : 'shown', raw: 'unavailable' });
  });
}

test('failed moves preserve the first mode and a missing return anchor consumes it', async ({ page }) => {
  await openFixture(page);
  await setupHarness(page, 'setupFunctional');
  await waitForLoadedEntries(page);
  const result = await page.evaluate(async () => {
    const url = '/packages/element/src/navigation.ts';
    const { bindHostNavigation }: typeof import('@timelinekit/element/navigation') =
      await import(/* @vite-ignore */ url);
    const h = window.__tk!, view = h.instance!, first = h.entries[0]!;
    await view.controller.setFilter({ eventTypes: [first.eventType] });
    let mode = 'original';
    const events: string[] = [];
    h.provider.listAround = async ({ scope, entryId }) => {
      if (entryId === 'offline') throw Error('offline');
      return { scope, accessVersion: 'access-t2', viewId: 'view-' + entryId, nextCursor: null,
        entries: entryId === first.id ? [] : [{ ...first, id: entryId }],
        capabilities: { commentAudiences: [], maxCommentBytes: 0 } };
    };
    const nav = bindHostNavigation(view, {
      signal: view.signal, getMode: () => mode, modeFor: () => 'all',
      applyMode(next) { events.push(next); mode = next; },
    });
    const jump = (entryId: string) => nav.revealEntry({ entryId }, { clearFilter: true });
    const statuses = [(await jump('one')).status, (await jump('offline')).status];
    h.setEntries([{ ...first, id: 'replacement' }]);
    statuses.push((await nav.restorePosition()).status);
    const filter = view.controller.getState().filter;
    mode = 'another';
    statuses.push((await jump('two')).status, (await nav.restorePosition()).status);
    return { statuses, filter, events };
  });
  expect(result).toEqual({
    statuses: ['shown', 'failed', 'unavailable', 'shown', 'shown'],
    filter: { eventTypes: ['comment.created'] }, events: ['all', 'original', 'all', 'another'],
  });
});

test('blocked navigation, repeated teardown and stale resets leave the next connection intact', async ({ page }) => {
  await openFixture(page);
  await setupHarness(page, 'setupFunctional');
  await waitForLoadedEntries(page);
  const result = await page.evaluate(async () => {
    const url = '/packages/element/src/navigation.ts';
    const { bindHostNavigation }: typeof import('@timelinekit/element/navigation') =
      await import(/* @vite-ignore */ url);
    const h = window.__tk!, view = h.instance!;
    let listeners = 0;
    const subscribe = view.controller.subscribe.bind(view.controller);
    view.controller.subscribe = listener => {
      listeners++;
      const stop = subscribe(listener);
      return () => { listeners--; stop(); };
    };
    const target = { entryId: h.entries[0]!.id };
    let mode = false, redraws = 0;
    const bind = (signal: AbortSignal) => bindHostNavigation(view, {
      signal, getMode: () => mode, modeFor: () => true,
      applyMode(next) { mode = next; redraws++; },
    });
    const connection = new AbortController();
    const old = bind(connection.signal);
    const move = view.revealEntry;
    view.revealEntry = async () => ({ status: 'blocked' });
    const blocked = await old.revealEntry(target);
    view.revealEntry = move;
    connection.abort();
    for (let i = 0; i < 100; i++) {
      const token = new AbortController();
      bind(token.signal);
      token.abort();
    }
    const remaining = listeners;
    const fresh = bind(view.signal);
    await fresh.revealEntry(target);
    old.resetNavigation();
    await fresh.revealEntry(target);
    const restored = await fresh.restorePosition();
    view.destroy();
    return [blocked.status, remaining, restored.status, redraws, listeners, fresh.signal.aborted];
  });
  expect(result).toEqual(['blocked', 0, 'shown', 2, 0, true]);
});

for (const action of [
  'restore', 'no trigger', 'scroll before redraw', 'scroll', 'cancel', 'reset', 'input', 'move', 'viewer', 'remove',
] as const) {
  test('restore across a host redraw and toolbar resize: ' + action, async ({ page }) => {
    await openFixture(page);
    const actual = await page.evaluate(async action => {
      const url = '/packages/element/src/navigation.ts';
      const { bindHostNavigation }: typeof import('@timelinekit/element/navigation') = await import(/* @vite-ignore */ url);
      const support = '/test/browser/support/page-harness.ts';
      const harness: typeof import('./support/page-harness.js') = await import(/* @vite-ignore */ support);
      const sample = harness.sampleEntries()[0]!;
      const entries = Array.from({ length: 55 }, (_, i) => ({
        ...sample, id: 'position-' + (54 - i),
        source: { name: 'task', eventId: 'comment-' + i },
        recordedAt: new Date(Date.UTC(2026, 11, 16, 12, -i)).toISOString(),
      }));
      const h = await harness.setupElement({ entries, pageSize: 50, commenting: true });
      const view = h.element as TimelineKitElement;
      const pane = h.container;
      pane.style.cssText = 'height:500px;overflow:auto;overflow-anchor:none';
      const toolbar = document.createElement('div');
      const bucket = document.createElement('button');
      const back = document.createElement('button');
      bucket.textContent = 'Comments 55';
      back.textContent = 'Return';
      back.style.height = '58px';
      back.hidden = true;
      toolbar.append(bucket, back);
      pane.prepend(toolbar);
      const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      await frame();
      const reads: string[] = [];
      h.provider.listAround = async ({ scope, entryId }) => {
        reads.push(entryId);
        return { scope, accessVersion: 'access-t2', viewId: 'window-' + reads.length,
          entries: entries.slice(entries.findIndex(entry => entry.id === entryId)).slice(0, 50), nextCursor: null,
          capabilities: { commentAudiences: ['participants', 'internal'], maxCommentBytes: 16384 } };
      };
      let comments = true;
      const caller = new AbortController();
      const input = view.shadowRoot!.querySelector('textarea')!;
      const row = () => view.findVisibleEntry('position-47')!;
      const top = () => row().getBoundingClientRect().top;
      const nav = bindHostNavigation(view, {
        signal: new AbortController().signal, getMode: () => comments, modeFor: () => false,
        async applyMode(next) {
          comments = next;
          if (next && action === 'scroll before redraw') {
            await frame();
            pane.scrollTop = 120;
          }
          view.controls = { filter: !next };
          view.dictionary = { 'timeline.label': next ? 'Comments' : 'Activity' };
          if (!next) return;
          await frame();
          if (action === 'scroll') pane.scrollTop = 120;
          if (action === 'input') {
            input.focus({ preventScroll: true });
            input.dispatchEvent(new CompositionEvent('compositionstart'));
            input.value = '変換中';
            input.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
            input.setSelectionRange(1, 2);
          }
        },
      });
      // Programmatic navigation can start with only the document body focused.
      if (action !== 'no trigger') bucket.focus();
      row().scrollIntoView({ block: 'center', behavior: 'instant' });
      const before = top();
      const jump = await nav.revealEntry({ entryId: 'position-0' });
      back.hidden = false;
      back.focus();
      const restored = await nav.restorePosition({ signal: caller.signal });
      // As in Prood, the host hides its return control only after the await.
      back.hidden = true;
      if (action === 'cancel') caller.abort();
      if (action === 'reset') nav.resetNavigation();
      if (action === 'move') await nav.revealEntry({ entryId: 'position-46' });
      if (action === 'viewer') view.setContext({ ...view.context!, viewerKey: 'another' });
      if (action === 'remove') {
        h.setEntries(entries.filter(entry => entry.id !== reads[1]));
        view.refresh();
      }
      const scroll = pane.scrollTop;
      await frame();
      await frame();
      return { before, after: top(), scroll, finalScroll: pane.scrollTop, reads,
        visible: top() >= pane.getBoundingClientRect().top && top() < pane.getBoundingClientRect().bottom,
        stopped: nav.signal.aborted, removed: !view.findVisibleEntry(reads[1]!),
        anchorFocused: view.findVisibleEntry(reads[1]!)?.matches(':focus'),
        moved: view.findVisibleEntry('position-46')?.matches(':focus'),
        focused: document.activeElement === bucket, statuses: [jump.status, restored.status],
        draft: [input.matches(':focus'), input.value, input.selectionStart, input.selectionEnd] };
    }, action);
    expect(actual.statuses).toEqual(['shown', 'shown']);
    expect(actual.reads).toHaveLength(2);
    if (action === 'input') expect(actual.draft).toEqual([true, '変換中', 1, 2]);
    else if (action === 'no trigger') expect(actual.anchorFocused).toBe(true);
    else if (action === 'move') expect(actual.moved).toBe(true);
    else expect(actual.focused).toBe(true);
    if (action === 'viewer') expect(actual.stopped).toBe(true);
    if (action === 'remove') expect(actual.removed).toBe(true);
    if (action === 'restore' || action === 'no trigger') {
      expect(actual.visible).toBe(true);
      expect(Math.abs(actual.after - actual.before)).toBeLessThan(2);
    } else {
      if (action === 'scroll' || action === 'scroll before redraw') expect(actual.scroll).toBe(120);
      expect(actual.finalScroll).toBe(actual.scroll);
    }
  });
}
