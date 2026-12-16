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
