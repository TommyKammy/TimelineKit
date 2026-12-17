import { expect, test } from '@playwright/test';
import type { TimelineKitElement } from '@timelinekit/element';
import type { Harness } from './support/page-harness.js';
import { openFixture, setupHarness, waitForLoadedEntries } from './support/setup.js';

for (const kind of ['setupFunctional', 'setupElement'] as const) {
  test(`${kind}: local disclosure, independent options, legacy provider and restoration`, async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, kind);
    await waitForLoadedEntries(page, kind === 'setupElement' ? '#timeline-0' : '#host-0');
    await page.evaluate(async () => {
      const h = window.__tk!;
      const base = h.entries[0]!;
      if (base.contentState !== 'visible' || base.family !== 'comment') throw Error();
      const text = '移動対象'.repeat(600);
      const entry = { ...base, projectionVersion: 2, content: { kind: 'comment' as const, body: { format: 'plain' as const, text } } };
      h.setEntries([entry, { ...entry, id: 'second' }]);
      if (h.instance) await h.instance.controller.refresh();
      else (h.element as TimelineKitElement).refresh();
    });
    await expect(page.locator('.body-toggle')).toHaveCount(2);
    const data = await page.evaluate(async () => {
      const h = window.__tk!;
      const view = h.instance ?? h.element as TimelineKitElement;
      const calls = h.calls.length;
      const target = { entryId: 'second' };
      const row = view.findVisibleEntry(target.entryId)!;
      const result = await view.revealEntry(target);
      const focused = row.matches(':focus');
      const expanded = row.querySelector('.body-toggle')?.getAttribute('aria-expanded');
      const highlighted = row.classList.contains('navigation-target');
      const restored = await view.restorePosition();
      const unfocused = await view.revealEntry(target, { focus: false, highlight: false });
      const missing = await view.revealEntry({ entryId: 'missing' });
      const after = row.matches(':focus') || row.classList.contains('navigation-target');
      h.destroy();
      return { result, focused, expanded, highlighted, restored, unfocused, missing, after,
        extra: h.calls.length - calls, destroyed: await view.revealEntry(target) };
    });
    expect(data).toEqual({
      result: { status: 'shown', changed: false }, focused: true, expanded: 'true', highlighted: true,
      restored: { status: 'shown', changed: false }, unfocused: { status: 'shown', changed: false },
      missing: { status: 'unsupported' }, after: false, extra: 0, destroyed: { status: 'cancelled' },
    });
  });
}

test('only the latest authorized anchor can replace a filtered window or restore it', async ({ page }) => {
  await openFixture(page);
  await setupHarness(page, 'setupFunctional');
  await waitForLoadedEntries(page);
  const data = await page.evaluate(async () => {
    const h: Harness = window.__tk!;
    const view = h.instance!;
    const controller = view.controller;
    const first = h.entries[0]!;
    await controller.setFilter({ eventTypes: [first.eventType] });
    const calls: string[] = [];
    let release!: () => void;
    let lateSignal!: AbortSignal;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let lost = false;
    h.provider.listAround = async request => {
      const { entryId, scope, filter } = request;
      calls.push(entryId + ':' + (filter.eventTypes?.[0] ?? '*'));
      if (entryId === 'slow') { lateSignal = request.signal; await gate; }
      return {
        scope, accessVersion: lost ? 'new-access' : 'access-t2', viewId: 'at-' + entryId,
        nextCursor: 'next-' + entryId, entries: [{ ...first, id: entryId, projectionVersion: 3 }],
        capabilities: { commentAudiences: [], maxCommentBytes: 0 },
      };
    };
    const a = view.revealEntry({ entryId: 'slow' });
    const b = await view.revealEntry({ entryId: 'new', projectionVersion: 2 }, { clearFilter: true });
    const old = await a;
    release();
    const cursor = controller.getState().nextCursor;
    const focused = view.findVisibleEntry('new')?.matches(':focus');
    const c = await view.revealEntry({ entryId: 'last' });
    const restored = await view.restorePosition();
    const filter = controller.getState().filter;
    const stale = await view.revealEntry({ entryId: 'another', projectionVersion: 4 });
    await view.revealEntry({ entryId: 'last' });
    lost = true;
    const denied = await view.restorePosition();
    return {
      old, b, c, stale, cursor, focused, restored, filter, calls, denied,
      aborted: lateSignal.aborted, discarded: controller.getState().entries.length === 0 &&
        !view.findVisibleEntry('last'), reset: await view.restorePosition(),
    };
  });
  expect(data).toMatchObject({
    old: { status: 'cancelled' }, b: { status: 'shown', changed: true }, c: { status: 'shown' },
    cursor: 'next-new', focused: true, restored: { status: 'shown' }, stale: { status: 'failed' },
    aborted: true, discarded: true, filter: { eventTypes: ['comment.created'] },
    reset: { status: 'unavailable' },
  });
  expect(data.denied.status).not.toBe('shown');
  expect(data.calls.slice(0, 4)).toEqual(['slow:comment.created', 'new:*', 'last:*', 'evt_t2_comment_1:comment.created']);
});

test('restore an empty filter and reject a pre-invalidation anchor', async ({ page }) => {
  await openFixture(page);
  await setupHarness(page, 'setupFunctional');
  await waitForLoadedEntries(page);
  const result = await page.evaluate(async () => {
    const h = window.__tk!;
    const view = h.instance!;
    const controller = view.controller;
    const first = h.entries[0]!;
    const filter = { eventTypes: ['no.matches'] };
    await controller.setFilter(filter);
    const before = controller.getState().entries.length;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    h.provider.listAround = async ({ entryId, scope }) => {
      if (entryId === 'stale') await gate;
      return {
        scope, accessVersion: 'access-t2', viewId: 'at-' + entryId,
        nextCursor: null, entries: [{ ...first, id: entryId }],
        capabilities: { commentAudiences: [], maxCommentBytes: 0 },
      };
    };
    const shown = await view.revealEntry({ entryId: 'found' }, { clearFilter: true });
    const restored = await view.restorePosition();
    const after = controller.getState();
    const pending = view.revealEntry({ entryId: 'stale' }, { clearFilter: true });
    controller.invalidate({ reason: 'data' });
    release();
    const late = await pending;
    const state = controller.getState();
    return {
      before, shown, restored, filter: after.filter, count: after.entries.length, late,
      stale: state.stale, current: state.filter, visible: !!view.findVisibleEntry('stale'),
    };
  });
  expect(result).toMatchObject({
    before: 0, shown: { status: 'shown' }, restored: { status: 'shown' }, count: 0,
    filter: { eventTypes: ['no.matches'] }, current: { eventTypes: ['no.matches'] },
    late: { status: 'cancelled' }, stale: true, visible: false,
  });
});

test('100 round trips preserve the nested scroll offset, draft and focus without loading extra pages', async ({ page }) => {
  await openFixture(page);
  await setupHarness(page, 'setupFunctional', { commenting: true });
  await waitForLoadedEntries(page);
  const result = await page.evaluate(async () => {
    const h = window.__tk!;
    const view = h.instance!;
    const base = h.entries[0]!;
    h.setEntries(Array.from({ length: 24 }, (_, i) => ({ ...base, id: 'entry-' + i })));
    await view.controller.refresh();
    const root = view.element.shadowRoot!;
    const input = root.querySelector('textarea')!;
    input.value = '下書き';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    h.container.style.cssText = 'height:260px;overflow:auto';
    h.container.scrollTop = 350;
    const before = h.container.scrollTop;
    const calls = h.calls.length;
    let moved = false;
    for (let i = 0; i < 100; i++) {
      if ((await view.revealEntry({ entryId: 'entry-23' })).status !== 'shown') throw Error('move');
      moved = h.container.scrollTop > before;
      if ((await view.restorePosition()).status !== 'shown') throw Error('restore');
    }
    return { moved, before, after: h.container.scrollTop, calls: h.calls.length - calls,
      focus: root.activeElement === input, text: input.value, rows: root.querySelectorAll('[part~=entry]').length };
  });
  expect(result).toMatchObject({ moved: true, calls: 0, focus: true, text: '下書き', rows: 24 });
  expect(Math.abs(result.after - result.before)).toBeLessThanOrEqual(1);
});

test('a missing return anchor restores the filter and retires the old position', async ({ page }) => {
  await openFixture(page);
  await setupHarness(page, 'setupFunctional');
  await waitForLoadedEntries(page);
  const result = await page.evaluate(async () => {
    const h = window.__tk!;
    const view = h.instance!;
    const original = h.entries[0]!;
    const filter = { eventTypes: [original.eventType] };
    await view.controller.setFilter(filter);
    const calls: string[] = [];
    h.provider.listAround = async ({ scope, entryId }) => {
      calls.push(entryId);
      return {
        scope, accessVersion: 'access-t2', viewId: 'at-' + entryId, nextCursor: null,
        entries: entryId === original.id ? [] : [{ ...original, id: entryId }],
        capabilities: { commentAudiences: [], maxCommentBytes: 0 },
      };
    };
    await view.revealEntry({ entryId: 'one' }, { clearFilter: true });
    h.setEntries([{ ...original, id: 'replacement' }]);
    const restored = await view.restorePosition();
    const state = view.controller.getState();
    await view.revealEntry({ entryId: 'two' }, { clearFilter: true });
    await view.restorePosition();
    return [restored.status, state.filter, calls.at(-1)];
  });
  expect(result).toEqual(['unavailable', { eventTypes: ['comment.created'] }, 'replacement']);
});

for (const missing of [false, true]) {
  test('cancel fallback restoration from ' + (missing ? 'a missing anchor' : 'an empty window'), async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', { manual: true, ignoreAbort: true });
    await page.evaluate(() => window.__tk!.release());
    await waitForLoadedEntries(page);
    const result = await page.evaluate(async missing => {
      const h = window.__tk!;
      const view = h.instance!;
      const first = h.entries[0]!;
      const controller = view.controller;
      const initial = controller.setFilter({ eventTypes: [missing ? first.eventType : 'no.matches'] });
      h.release();
      await initial;
      h.provider.listAround = async ({ entryId, scope }) => ({
        scope, accessVersion: 'access-t2', viewId: 'at-' + entryId, nextCursor: null,
        entries: entryId === first.id ? [] : [{ ...first, id: entryId }],
        capabilities: { commentAudiences: [], maxCommentBytes: 0 },
      });
      await view.revealEntry({ entryId: 'one' }, { clearFilter: true });
      const before = h.calls.length;
      const abort = new AbortController();
      const pending = view.restorePosition({ signal: abort.signal });
      // Wait for list(), including when listAround first rejects the missing anchor.
      for (let i = 0; i < 30 && h.calls.length === before; i++) await Promise.resolve();
      if (h.calls.length !== before + 1) throw Error('Fallback never reached list');
      if (!missing) abort.abort();
      const newer = missing ? await view.revealEntry({ entryId: 'two' }) : undefined;
      const restored = await pending;
      h.release(); // The provider deliberately completes after cancellation.
      await new Promise(resolve => setTimeout(resolve, 0));
      const state = controller.getState();
      const expected = missing ? 'two' : 'one';
      return { newer: newer?.status, restored: restored.status, filter: state.filter.eventTypes ?? [],
        phase: state.phase, ids: state.entries.map(row => row.id), focus: view.findVisibleEntry(expected)?.matches(':focus') };
    }, missing);
    expect(result).toEqual({ newer: missing ? 'shown' : undefined, restored: 'cancelled', filter: [],
      phase: 'ready', ids: [missing ? 'two' : 'one'], focus: true });
  });
}

for (const kind of ['setupElement', 'setupFunctional'] as const) {
  test(kind + ': a late newer window cannot replace a restored origin or resurrect revoked rows', async ({page}) => {
    await openFixture(page);
    await setupHarness(page, kind);
    await waitForLoadedEntries(page, kind === 'setupElement' ? '#timeline-0' : '#host-0');
    const result = await page.evaluate(async () => {
      const h = window.__tk!;
      const view = h.instance ?? h.element as TimelineKitElement;
      const first = h.entries[0]!;
      const statuses: string[] = [];
      const pageAt = (viewId: string, ...ids: string[]) => ({
        scope: first.scope, accessVersion: 'access-t2', viewId, nextCursor: null,
        entries: ids.map(id => ({ ...first, id })),
        capabilities: { commentAudiences: [], maxCommentBytes: 0 },
      });
      statuses.push((await view.showNewer()).status);
      h.provider.listAround = async ({entryId}) => pageAt('at-' + entryId, entryId);
      let release!: () => void;
      let request!: AbortSignal;
      h.provider.listNewer = ({ signal, entryId }) => new Promise(resolve => {
        request = signal;
        release = () => resolve({page: pageAt('next', 'late', entryId), hasNewer: true});
      });
      statuses.push((await view.revealEntry({entryId: 'anchor'})).status);
      const pending = view.showNewer();
      statuses.push((await view.restorePosition()).status);
      release();
      statuses.push((await pending).status);
      const aborted = request.aborted;
      const restored = !!view.findVisibleEntry(first.id);
      await view.revealEntry({entryId: 'anchor'});
      const other = document.createElement('input');
      document.body.append(other);
      const loading = view.showNewer();
      other.focus();
      release();
      statuses.push((await loading).status);
      const keptFocus = document.activeElement === other;
      h.provider.listNewer = async () => { throw { code: 'ACCESS_DENIED' }; };
      await view.showNewer();
      return { statuses, aborted, restored, keptFocus, anchor: !!view.findVisibleEntry('anchor'), late: !!view.findVisibleEntry('late') };
    });
    expect(result).toEqual({statuses: ['unsupported','shown','shown','cancelled','shown'], aborted: true, restored: true, keptFocus: true,
      anchor: false, late: false});
  });
}

for (const missing of [false, true]) {
  test('showNewer supersedes a fallback for a ' + (missing ? 'lost anchor' : 'previously empty list'), async ({page}) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', { manual: true, ignoreAbort: true });
    await page.evaluate(() => window.__tk!.release());
    await waitForLoadedEntries(page);
    const result = await page.evaluate(async missing => {
      const h = window.__tk!, view = h.instance!, first = h.entries[0]!;
      const setup = view.controller.setFilter({ eventTypes: [missing ? first.eventType : 'none'] });
      h.release();
      await setup;
      const pageAt = (viewId: string, ...ids: string[]) => ({
        scope: first.scope, accessVersion: 'access-t2', viewId, nextCursor: null,
        entries: ids.map(id => ({...first, id})), capabilities: {commentAudiences: [], maxCommentBytes: 0},
      });
      h.provider.listAround = async ({entryId}) => pageAt('at-' + entryId, ...(entryId === first.id ? [] : [entryId]));
      h.provider.listNewer = async ({entryId}) => ({page: pageAt('next', 'two', entryId), hasNewer: true});
      await view.revealEntry({ entryId: 'one' }, { clearFilter: true });
      const count = h.calls.length;
      const restore = view.restorePosition();
      for (let i = 0; i < 30 && h.calls.length === count; i++) await Promise.resolve();
      if (h.calls.length !== count + 1) throw Error('missing fallback');
      const next = await view.showNewer();
      h.release();
      await new Promise(resolve => setTimeout(resolve, 0));
      return [(await restore).status, next.status, view.controller.getState().entries.map(row => row.id),
        view.controller.getState().filter.eventTypes ?? [], view.findVisibleEntry('one')?.matches(':focus')];
    }, missing);
    expect(result).toEqual(['cancelled', 'shown', ['two', 'one'], [], true]);
  });
}
