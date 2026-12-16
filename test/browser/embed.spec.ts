import { expect, test } from '@playwright/test';
import type { TimelineKitElement } from '@timelinekit/element';
import { openFixture, waitForLoadedEntries } from './support/setup.js';

for (const kind of ['setupElement', 'setupFunctional'] as const) {
  test(`${kind} compact controls, scoped drafts and extension lifetime`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce', forcedColors: 'active' });
    await openFixture(page);
    await page.evaluate(async kind => {
      const url = '/test/browser/support/page-harness.ts';
      const harness = await import(/* @vite-ignore */ url);
      document.documentElement.style.fontSize = '200%';
      const state = document.body.dataset;
      state.events = '';
      const mounted = await harness[kind]({
        commenting: true, density: 'compact',
        dictionary: kind === 'setupElement' ? 'ja' : 'en',
        theme: kind === 'setupElement' ? 'dark' : 'light',
        controls: { filter: false, refresh: false, details: false },
        onComposerMount({ textarea, container, signal }: Parameters<NonNullable<TimelineKitElement['onComposerMount']>>[0]) {
          if (!container.contains(textarea)) throw Error('detached extension');
          state.events += '+';
          signal.addEventListener('abort', () => { state.events += '-'; });
        },
      });
      const api = mounted.instance ?? mounted.element;
      Object.defineProperty(window, 'draft', { get: () => api.getDraftState() });
    }, kind);
    const selector = kind === 'setupElement' ? '#timeline-0' : '#host-0';
    await waitForLoadedEntries(page, selector);
    const host = page.locator(selector);
    const input = host.locator('[part=composer-text]');
    const events = (value: string) => expect(page.locator('body')).toHaveAttribute('data-events', value);
    await events('+');
    await expect(input).toBeVisible();
    await expect(host.locator('[part=content]').first()).toBeVisible();
    await expect(host.locator('[part=meta]').first()).toBeVisible();
    await expect(host.locator('select:visible, .refresh:visible, .details:visible')).toHaveCount(0);
    await input.fill('private');
    await host.locator('input[value=participants]').check();
    await expect(input).toHaveValue('');
    expect(await page.evaluate(() => Reflect.get(window, 'draft'))).toEqual({ hasDraft: true, frozen: false });
    await events('+');
    if (kind === 'setupFunctional') {
      await page.evaluate(async () => {
        const tk = window.__tk!;
        tk.setError({ code: 'ACCESS_DENIED' });
        await tk.instance!.controller.refresh();
      });
      await events('+-');
      await expect(input).toBeHidden();
      expect(await page.evaluate(() => Reflect.get(window, 'draft'))).toEqual({ hasDraft: false, frozen: false });
      await page.evaluate(() => window.__tk!.destroy());
      await events('+-');
      return;
    }
    await host.evaluate(node => {
      const element = node as TimelineKitElement;
      element.density = 'standard';
      element.controls = {};
      element.theme = 'light';
    });
    await expect(host.locator('.refresh')).toBeVisible();
    await expect(host.locator('.details').first()).toBeVisible();
    await events('+');
    await host.evaluate(node => node.setAttribute('readonly', ''));
    await events('+-');
    expect(await page.evaluate(() => Reflect.get(window, 'draft'))).toEqual({ hasDraft: false, frozen: false });
    await host.evaluate(node => {
      const replacement = document.createElement('div');
      replacement.slot = 'composer';
      node.append(replacement);
      node.removeAttribute('readonly');
    });
    await events('+-');
    await host.evaluate(node => node.replaceChildren());
    await events('+-+');
    await host.evaluate(node => { node.remove(); document.body.append(node); });
    await events('+-+-+');
    await host.evaluate(node => {
      (node as TimelineKitElement).onComposerMount = ({ signal }) => {
        document.body.dataset.events += 'X';
        signal.addEventListener('abort', () => { document.body.dataset.events += 'x'; });
        throw Error('extension failed');
      };
    });
    await events('+-+-+-Xx');
    await input.fill('still usable');
    await expect(host.locator('[part=submit-button]')).toBeEnabled();
    await host.evaluate(node => (node as TimelineKitElement).destroy());
    await events('+-+-+-Xx');
  });
}

test('uncommitted IME input counts as unsaved without committing it', async ({ page }) => {
  await openFixture(page);
  await page.evaluate(async () => {
    const url = '/test/browser/support/page-harness.ts';
    const h = await (await import(/* @vite-ignore */ url)).setupFunctional({ commenting: true });
    Object.defineProperty(window, 'draft', { get: () => h.instance.getDraftState() });
  });
  await waitForLoadedEntries(page, '#host-0');
  const states = await page.locator('textarea').first().evaluate((field: HTMLTextAreaElement) => {
    const state = () => Reflect.get(window, 'draft').hasDraft;
    field.dispatchEvent(new CompositionEvent('compositionstart'));
    const empty = state();
    field.value = '未確定';
    field.dispatchEvent(new InputEvent('input', { isComposing: true }));
    const active = state();
    field.value = '';
    field.dispatchEvent(new CompositionEvent('compositionend'));
    return [empty, active, state()];
  });
  expect(states).toEqual([false, true, false]);
});
