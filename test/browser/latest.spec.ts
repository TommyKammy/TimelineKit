import { test, expect, type Page } from '@playwright/test';
import type { TimelineKitElement } from '@timelinekit/element';
import { openFixture } from './support/setup.js';

const latest = (page: Page) => page.getByRole('button', { name: 'Return to latest' });
const first = (page: Page) => page.locator('[part~=entry]').first();

async function expectFirst(page: Page, id: string) {
  await expect.poll(() => first(page).evaluate((row, entryId) => {
    const h = window.__tk!;
    return (h.instance ?? h.element as TimelineKitElement).findVisibleEntry(entryId) === row;
  }, id)).toBe(true);
}

async function older(page: Page, kind: 'setupFunctional' | 'setupElement' = 'setupFunctional', filter = false) {
  await openFixture(page);
  await page.evaluate(async setup => {
    const url = '/test/browser/support/page-harness.ts';
    const harness: typeof import('./support/page-harness.js') = await import(/* @vite-ignore */ url);
    const samples = harness.sampleEntries();
    const entries = Array.from({ length: 31 }, (_, i) => ({
      ...samples[i === 0 ? 3 : 0]!, id: 'row-' + i,
      source: { name: 'history', eventId: 'activity-' + i },
      recordedAt: new Date(Date.UTC(2026, 11, 16, 12, -i)).toISOString(),
    }));
    const h = await harness[setup]({ entries, pageSize: 10, retentionLimit: 10,
      get manual() { return document.body.hasAttribute('data-hold'); },
      commenting: true, ignoreAbort: true });
    const pane = h.container;
    pane.id = 'pane';
    pane.style.cssText = 'height:510px;overflow:auto;scroll-padding:60px 0 155px;overflow-anchor:none';
    const header = document.createElement('header');
    header.style.cssText = 'position:sticky;top:0;height:60px;background:white;z-index:5';
    pane.prepend(header);
  }, kind);
  await expectFirst(page, 'row-0');
  await page.locator('[part~=composer]').evaluate(node => {
    node.style.cssText = 'position:sticky;bottom:0;height:155px;background:white;z-index:4';
  });
  if (filter) {
    await page.locator('select').first().selectOption('comment.created');
    await expectFirst(page, 'row-1');
  }
  await page.getByRole('button', { name: 'Load older activity' }).click();
  await expect(latest(page)).toBeVisible();
  await expectFirst(page, filter ? 'row-11' : 'row-10');
}

async function bounds(page: Page) {
  return first(page).evaluate(row => {
    const { top, bottom } = row.getBoundingClientRect();
    const header = document.querySelector('#pane > header')!.getBoundingClientRect().bottom;
    const composer = (row.getRootNode() as ShadowRoot).querySelector('[part~=composer]')!.getBoundingClientRect().top;
    return { top, bottom, header, composer };
  });
}

for (const kind of ['setupFunctional', 'setupElement'] as const) {
  test(kind + ' shows the latest visible item between sticky controls', async ({ page }) => {
    const filter = kind === 'setupElement';
    await older(page, kind, filter);
    if (filter) await latest(page).press('Enter');
    else await latest(page).click();
    await expect(latest(page)).toBeHidden();
    await expectFirst(page, filter ? 'row-1' : 'row-0');
    const { top, bottom, header, composer } = await bounds(page);
    expect(top).toBeGreaterThanOrEqual(header - 1);
    expect(bottom).toBeLessThanOrEqual(composer + 1);
    if (filter) await expect(first(page)).toBeFocused();
  });
}

test('a tall latest activity starts below the header and a normal refresh leaves the reader in place', async ({ page }) => {
  await older(page);
  await first(page).evaluate(row => {
    const style = document.createElement('style');
    style.textContent = '[part~=entry] { min-height: 800px }';
    (row.getRootNode() as ShadowRoot).append(style);
  });
  await latest(page).click();
  await expectFirst(page, 'row-0');
  const { top, header, composer } = await bounds(page);
  expect(top).toBeGreaterThanOrEqual(header - 1);
  expect(top).toBeLessThan(composer - 100);
  const position = await page.evaluate(async () => {
    const { container, controller } = window.__tk!;
    container.scrollTop = 650;
    const before = container.scrollTop;
    controller!.invalidate({ reason: 'data' });
    await controller!.refresh();
    return [before, container.scrollTop];
  });
  expect(position).toEqual([650, 650]);
});

test('latest leaves an already readable item in place', async ({ page }) => {
  await older(page);
  // A short replacement page in a pane with extra content below the timeline.
  const previous = await page.evaluate(() => {
    const h = window.__tk!;
    h.setEntries(h.entries.slice(0, 1));
    const footer = document.createElement('div');
    footer.style.height = '2000px';
    h.container.append(footer);
    h.container.scrollTop = 12;
    return h.container.scrollTop;
  });
  await latest(page).evaluate(button => (button as HTMLElement).click());
  await expectFirst(page, 'row-0');
  expect(await page.locator('#pane').evaluate(el => el.scrollTop)).toBe(previous);
});

// Delay only the explicit return. Later requests must be able to win even
// when this provider ignores abort and delivers the old page afterwards.
async function holdLatest(page: Page) {
  await page.evaluate(() => {
    document.body.setAttribute('data-hold', '');
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (options) {
      if (this.matches('[part~=entry]')) document.body.dataset.scrolled = 'true';
      original.call(this, options);
    };
  });
  await latest(page).click();
  await expect(latest(page)).toBeDisabled();
  await page.evaluate(() => document.body.removeAttribute('data-hold'));
}

async function release(page: Page) {
  await page.evaluate(async () => {
    window.__tk!.release();
    await new Promise(requestAnimationFrame);
  });
}

test('a pending return respects a draft, IME selection and focus', async ({ page }) => {
  await older(page);
  await holdLatest(page);
  const input = page.locator('textarea');
  await input.fill('入力を継続');
  await input.evaluate((node: HTMLTextAreaElement) => {
    node.setSelectionRange(2, 4);
    node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
  });
  await release(page);
  await expectFirst(page, 'row-0');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('入力を継続');
  expect(await input.evaluate((node: HTMLTextAreaElement) => [node.selectionStart, node.selectionEnd])).toEqual([2, 4]);
  await expect(page.locator('body')).not.toHaveAttribute('data-scrolled', 'true');
});

for (const reason of ['scroll', 'reset', 'refresh', 'context', 'access', 'reveal'] as const) {
  test('a delayed latest action cannot scroll after ' + reason, async ({ page }) => {
    await older(page);
    await holdLatest(page);
    await page.evaluate(async reason => {
      const { container, instance, controller } = window.__tk!;
      if (reason === 'scroll') container.scrollTop -= 150;
      if (reason === 'reset') instance!.resetNavigation();
      if (reason === 'refresh') await controller!.refresh();
      if (reason === 'access') controller!.invalidate({ reason: 'access' });
      if (reason === 'context') await controller!.setContext({ ...controller!.getState().context, viewerKey: 'other' });
      if (reason === 'reveal') {
        const result = await instance!.revealEntry({ entryId: 'row-14' });
        if (result.status !== 'shown') throw Error(result.status);
        delete document.body.dataset.scrolled;
      }
    }, reason);
    await release(page);
    if (reason === 'access') await expect(first(page)).toHaveCount(0);
    else await expectFirst(page, 'row-0');
    expect(await page.locator('body').getAttribute('data-scrolled')).toBeNull();
  });
}

test('failed latest fetch keeps the older window and allows a retry', async ({ page }) => {
  await older(page);
  await page.evaluate(() => window.__tk!.setError({ code: 'UNAVAILABLE' }));
  await latest(page).click();
  await expect(latest(page)).toBeEnabled();
  await expectFirst(page, 'row-10');
  expect((await bounds(page)).bottom).toBeLessThan(0);
  await latest(page).click();
  await expectFirst(page, 'row-0');
  const { top, header } = await bounds(page);
  expect(top).toBeGreaterThanOrEqual(header - 1);
});

test('an automatic scroll adjustment during loading does not cancel latest', async ({ page }) => {
  await older(page, 'setupFunctional', true);
  await page.evaluate(() => {
    const { controller, container } = window.__tk!;
    // Simulate a host panel collapsing and the browser compensating on load.
    controller!.subscribe(state => {
      if (state.phase === 'loading') container.scrollTop -= 62;
    });
  });
  await holdLatest(page);
  await release(page);
  await expectFirst(page, 'row-1');
  const { top, bottom, header, composer } = await bounds(page);
  expect(top).toBeGreaterThanOrEqual(header - 1);
  expect(bottom).toBeLessThanOrEqual(composer + 1);
  expect(await page.evaluate(() => window.__tk!.calls.at(-1)?.filter.eventTypes)).toEqual(['comment.created']);
});

test('empty latest results do not select an unrelated row', async ({ page }) => {
  await older(page);
  await page.evaluate(() => window.__tk!.setEntries([]));
  await holdLatest(page);
  await release(page);
  await expect(first(page)).toHaveCount(0);
  await expect(latest(page)).toBeHidden();
  expect(await page.locator('body').getAttribute('data-scrolled')).toBeNull();
});

test('latest skips a redacted first row', async ({ page }) => {
  await older(page);
  await page.evaluate(async () => {
    const h = window.__tk!;
    const url = '/test/browser/support/page-harness.ts';
    const { sampleEntries }: typeof import('./support/page-harness.js') = await import(/* @vite-ignore */ url);
    const redacted = sampleEntries()[4]!;
    h.setEntries([{ ...redacted, recordedAt: h.entries[0]!.recordedAt }, ...h.entries.slice(1)]);
  });
  await latest(page).press('Enter');
  await expect(latest(page)).toBeHidden();
  expect(await page.evaluate(() => window.__tk!.instance!.findVisibleEntry('row-1')?.matches(':focus'))).toBe(true);
});
