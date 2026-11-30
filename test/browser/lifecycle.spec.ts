import { expect, test } from '@playwright/test';
import { openFixture, setupHarness, waitForLoadedEntries } from './support/setup.js';

const ELEMENT = '#timeline-0';

test.describe('T2 element lifecycle and registration', () => {
  test('define.ts registers once; the plain entry still does not', async ({ page }) => {
    await openFixture(page);
    const result = await page.evaluate(async () => {
      const indexUrl = '/packages/element/src/index.ts';
      await import(/* @vite-ignore */ indexUrl);
      const before = customElements.get('timeline-kit') ?? null;
      const defineUrl = '/packages/element/src/define.ts';
      await import(/* @vite-ignore */ defineUrl);
      const first = customElements.get('timeline-kit')?.name ?? null;
      await import(/* @vite-ignore */ defineUrl);
      const second = customElements.get('timeline-kit')?.name ?? null;
      return { before, first, second };
    });
    expect(result.before).toBeNull();
    expect(result.first).toBeTruthy();
    expect(result.second).toBe(result.first);
  });

  test('properties set before the upgrade are adopted and start one fetch', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupPreUpgradeElement', {
      dictionary: 'ja',
      locale: 'ja-JP',
      timeZone: 'Asia/Tokyo',
      theme: 'light',
    });
    await waitForLoadedEntries(page, '#pre-upgrade-timeline-0');
    const result = await page.evaluate(() => {
      const element = document.querySelector('#pre-upgrade-timeline-0') as HTMLElement & {
        configure?: unknown;
        provider?: unknown;
        context?: unknown;
      };
      return {
        upgraded: typeof element.configure === 'function',
        calls: window.__tk?.calls.length ?? 0,
        providerInherited: typeof element.provider === 'object',
        contextInherited: element.context !== undefined,
      };
    });
    expect(result.upgraded).toBe(true);
    expect(result.calls).toBe(1);
    expect(result.providerInherited).toBe(true);
    expect(result.contextInherited).toBe(true);
    await expect(page.getByRole('button', { name: '更新' })).toBeVisible();
    await expect(page.locator('#pre-upgrade-timeline-0 [part~="entry"]')).toHaveCount(8);
  });

  test('configure after connect starts one fetch and cannot reconfigure', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupElement', { startMode: 'after-connect' });
    await waitForLoadedEntries(page, ELEMENT);
    const result = await page.evaluate(() => {
      const element = document.querySelector('#timeline-0') as HTMLElement & {
        configure: (config: unknown) => void;
      };
      let threw = false;
      try {
        element.configure({});
      } catch {
        threw = true;
      }
      return { threw, calls: window.__tk?.calls.length ?? 0 };
    });
    expect(result.calls).toBe(1);
    expect(result.threw).toBe(true);
  });

  test('disconnect tears down and reconnect starts a new connection generation', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupElement');
    await waitForLoadedEntries(page, ELEMENT);
    const first = await page.evaluate(() => ({
      calls: window.__tk?.calls.length ?? 0,
      rows: document
        .querySelector('#timeline-0')
        ?.shadowRoot?.querySelectorAll('[part~="entry"]').length ?? 0,
      ready: (window.__events ?? []).filter((event) => event.type === 'timeline-ready').length,
    }));
    expect(first.calls).toBe(1);
    expect(first.rows).toBe(8);

    await page.evaluate(async () => {
      const element = document.querySelector('#timeline-0');
      const parent = element?.parentElement;
      element?.remove();
      await new Promise((resolve) => setTimeout(resolve, 30));
      if (element && parent) {
        parent.append(element);
      }
    });
    await expect
      .poll(async () => page.evaluate(() => window.__tk?.calls.length ?? 0))
      .toBeGreaterThanOrEqual(2);
    const second = await page.evaluate(() => ({
      calls: window.__tk?.calls.length ?? 0,
      rows: document
        .querySelector('#timeline-0')
        ?.shadowRoot?.querySelectorAll('[part~="entry"]').length ?? 0,
      ready: (window.__events ?? []).filter((event) => event.type === 'timeline-ready').length,
    }));
    expect(second.calls).toBeGreaterThanOrEqual(2);
    expect(second.rows).toBe(8);
    expect(second.ready).toBeGreaterThanOrEqual(2);
  });

  test('destroy is idempotent and a late provider response cannot render or emit', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await openFixture(page);
    await page.evaluate(async () => {
      const url = '/test/browser/support/page-harness.ts';
      const harness = await import(/* @vite-ignore */ url);
      (harness as unknown as Record<string, unknown>).setupFunctional;
      const setup = (harness as unknown as {
        setupFunctional: (options: unknown) => unknown;
      }).setupFunctional;
      setup({ manual: true, ignoreAbort: true });
    });
    await expect
      .poll(async () => page.evaluate(() => window.__tk?.calls.length ?? 0))
      .toBe(1);
    const before = await page.evaluate(() => ({
      events: window.__events?.length ?? 0,
      rows: document
        .querySelector('#host-0 [data-timelinekit-mount]')
        ?.shadowRoot?.querySelectorAll('[part~="entry"]').length ?? 0,
    }));
    expect(before.rows).toBe(0);

    await page.evaluate(() => {
      window.__tk?.destroy();
      window.__tk?.destroy();
      window.__tk?.release();
    });
    await page.waitForTimeout(120);
    const after = await page.evaluate(() => ({
      mountPresent:
        document.querySelector('#host-0 [data-timelinekit-mount]') !== null,
      events: window.__events?.length ?? 0,
      rows: document
        .querySelector('#host-0 [data-timelinekit-mount]')
        ?.shadowRoot?.querySelectorAll('[part~="entry"]').length ?? 0,
    }));
    expect(after.mountPresent).toBe(false);
    expect(after.events).toBe(before.events);
    expect(after.rows).toBe(0);
    expect(errors).toEqual([]);
  });

  test('multiple instances keep scope, locale, time zone, cursor, and dictionary separate', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      viewerKey: 'viewer-one',
      locale: 'ja-JP',
      dictionary: 'ja',
      timeZone: 'Asia/Tokyo',
    });
    await setupHarness(page, 'setupFunctional', {
      viewerKey: 'viewer-two',
      locale: 'en',
      dictionary: 'en',
      timeZone: 'UTC',
    });
    await waitForLoadedEntries(page, '#host-0');
    await waitForLoadedEntries(page, '#host-1');

    await expect(page.locator('#host-0 [part~="entry"]')).toHaveCount(8);
    await expect(page.locator('#host-1 [part~="entry"]')).toHaveCount(8);
    await expect(page.getByRole('button', { name: '更新' }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Refresh' }).first()).toBeVisible();
    // Asia/Tokyo groups the near-midnight UTC entries into Nov 30; UTC keeps
    // them as two separate days.
    await expect(page.locator('#host-0 h3')).toHaveCount(2);
    await expect(page.locator('#host-1 h3')).toHaveCount(3);

    const viewers = await page.evaluate(() =>
      (window.__all ?? []).map(
        (instance) => instance.controller?.getState().context.viewerKey ?? null,
      ),
    );
    expect(viewers).toEqual(['viewer-one', 'viewer-two']);

    // Filtering one instance must not touch the other.
    await page.locator('#host-0 select').selectOption('automation.failed');
    await expect(page.locator('#host-0 [part~="entry"]')).toHaveCount(1);
    await expect(page.locator('#host-1 [part~="entry"]')).toHaveCount(8);
    const filters = await page.evaluate(() =>
      (window.__all ?? []).map(
        (instance) => instance.controller?.getState().filter.eventTypes ?? [],
      ),
    );
    expect(filters).toEqual([['automation.failed'], []]);
  });

  test('a renderer that invalidates access during mount cannot resurrect rows', async ({ page }) => {
    await openFixture(page);
    await page.evaluate(async () => {
      const url = '/test/browser/support/page-harness.ts';
      const harness = await import(/* @vite-ignore */ url);
      const setup = (harness as unknown as {
        setupFunctional: (options: unknown) => unknown;
      }).setupFunctional;
      setup({
        renderers: {
          'comment.created': {
            mount(target: HTMLElement) {
              target.textContent = 'reentrant renderer';
              window.__tk?.controller?.invalidate({ reason: 'access' });
              return { destroy() {} };
            },
          },
        },
      });
    });
    await expect
      .poll(async () => page.evaluate(() => window.__tk?.controller?.getState().phase))
      .toBe('idle');
    await page.waitForTimeout(100);
    const result = await page.evaluate(() => ({
      rows: document
        .querySelector('#host-0 [data-timelinekit-mount]')
        ?.shadowRoot?.querySelectorAll('[part~="entry"]').length ?? 0,
      entries: window.__tk?.controller?.getState().entries.length ?? -1,
      accessGeneration:
        window.__tk?.controller?.getState().generations.access ?? -1,
      text:
        document.querySelector('#host-0 [data-timelinekit-mount]')?.shadowRoot
          ?.textContent ?? '',
    }));
    expect(result.rows).toBe(0);
    expect(result.entries).toBe(0);
    expect(result.accessGeneration).toBe(1);
    expect(result.text).not.toContain('reentrant renderer');
  });
});
