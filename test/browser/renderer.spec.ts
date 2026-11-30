import { expect, test, type Page } from '@playwright/test';
import { openFixture, waitForLoadedEntries } from './support/setup.js';

const HOST = '#host-0';
const ELEMENT = '#timeline-0';

async function rendererLog(page: Page): Promise<{ mounted: number; destroyed: number }> {
  return page.evaluate(() => window.__rendererLog ?? { mounted: -1, destroyed: -1 });
}

test.describe('T2 host renderers', () => {
  test('custom renderer owns only the content region and is reused on refresh', async ({ page }) => {
    await openFixture(page);
    await page.evaluate(async () => {
      const url = '/test/browser/support/page-harness.ts';
      const harness = await import(/* @vite-ignore */ url);
      const log = { mounted: 0, destroyed: 0 };
      window.__rendererLog = log;
      const renderer = {
        mount(target: HTMLElement, entry: unknown, context: { locale: string; onOpenEntry: () => void }) {
          log.mounted += 1;
          const text = document.createElement('p');
          text.className = 'custom-renderer';
          text.textContent = `custom:${(entry as { eventType: string }).eventType}:${context.locale}`;
          const button = document.createElement('button');
          button.type = 'button';
          button.textContent = 'Custom open';
          button.addEventListener('click', () => context.onOpenEntry());
          target.append(text, button);
          return {
            destroy() {
              log.destroyed += 1;
            },
          };
        },
      };
      (harness as unknown as {
        setupFunctional: (options: unknown) => unknown;
      }).setupFunctional({
        renderers: { 'comment.created': renderer },
        locale: 'ja-JP',
      });
    });
    await waitForLoadedEntries(page);
    await expect(page.locator(`${HOST} .custom-renderer`)).toHaveCount(3);
    await expect(page.locator(`${HOST} .custom-renderer`).first()).toHaveText(
      /custom:comment\.created:ja-JP/,
    );
    // Standard chrome (actor, exact time, audience) is kept around the renderer.
    await expect(page.locator(`${HOST} time[datetime="2026-11-30T05:30:00.000Z"]`)).toBeVisible();
    await expect(page.locator(`${HOST} [part~="entry"]`).first()).toContainText('利用者B');
    expect(await rendererLog(page)).toEqual({ mounted: 3, destroyed: 0 });

    await page.getByRole('button', { name: 'Custom open' }).first().click();
    await expect.poll(async () => page.evaluate(() => window.__opened ?? [])).toEqual([
      'evt_t2_comment_1',
    ]);

    await page.evaluate(async () => {
      await window.__tk?.controller?.refresh();
    });
    await expect(page.locator(`${HOST} .custom-renderer`)).toHaveCount(3);
    expect(await rendererLog(page)).toEqual({ mounted: 3, destroyed: 0 });
  });

  test('a projectionVersion change destroys and re-mounts that row only', async ({ page }) => {
    await openFixture(page);
    await page.evaluate(async () => {
      const url = '/test/browser/support/page-harness.ts';
      const harness = await import(/* @vite-ignore */ url);
      const log = { mounted: 0, destroyed: 0 };
      window.__rendererLog = log;
      (harness as unknown as {
        setupFunctional: (options: unknown) => unknown;
      }).setupFunctional({
        renderers: {
          'comment.created': {
            mount(target: HTMLElement) {
              log.mounted += 1;
              target.textContent = 'custom comment';
              return {
                destroy() {
                  log.destroyed += 1;
                },
              };
            },
          },
        },
      });
    });
    await waitForLoadedEntries(page);
    expect(await rendererLog(page)).toEqual({ mounted: 3, destroyed: 0 });
    await page.evaluate(async () => {
      const entries = (window.__tk?.entries ?? []).map((entry) =>
        entry.id === 'evt_t2_internal_1'
          ? { ...entry, projectionVersion: 2 }
          : entry,
      );
      window.__tk?.setEntries(entries);
      await window.__tk?.controller?.refresh();
    });
    await expect
      .poll(async () => rendererLog(page))
      .toEqual({ mounted: 4, destroyed: 1 });
    await expect(page.locator(`${HOST} [part~="entry"]`)).toHaveCount(8);
  });

  test('renderer mount exceptions fall back per row without breaking the list', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await openFixture(page);
    await page.evaluate(async () => {
      const url = '/test/browser/support/page-harness.ts';
      const harness = await import(/* @vite-ignore */ url);
      (harness as unknown as {
        setupFunctional: (options: unknown) => unknown;
      }).setupFunctional({
        renderers: {
          'record.fieldsChanged': {
            mount() {
              throw new Error('renderer boom');
            },
          },
        },
      });
    });
    await waitForLoadedEntries(page);
    await expect(page.locator(`${HOST} [part~="entry"]`)).toHaveCount(8);
    const change = page
      .locator(`${HOST} [part~="entry"]`)
      .filter({ hasText: '状態・期限・メモ・担当が変更されました' });
    await expect(change).toContainText('Not set');
    await expect(change).toContainText('Redacted');
    await expect(page.getByRole('button', { name: 'Refresh' })).toBeEnabled();
    expect(errors).toEqual([]);
  });

  test('a renderer destroy exception is isolated on remount', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await openFixture(page);
    await page.evaluate(async () => {
      const url = '/test/browser/support/page-harness.ts';
      const harness = await import(/* @vite-ignore */ url);
      (harness as unknown as {
        setupFunctional: (options: unknown) => unknown;
      }).setupFunctional({
        renderers: {
          'comment.created': {
            mount(target: HTMLElement) {
              target.textContent = 'custom comment';
              return {
                destroy() {
                  throw new Error('destroy boom');
                },
              };
            },
          },
        },
      });
    });
    await waitForLoadedEntries(page);
    await page.evaluate(async () => {
      const entries = (window.__tk?.entries ?? []).map((entry) =>
        entry.id === 'evt_t2_comment_1'
          ? { ...entry, projectionVersion: 4 }
          : entry,
      );
      window.__tk?.setEntries(entries);
      await window.__tk?.controller?.refresh();
    });
    await expect
      .poll(async () => page.evaluate(() => window.__tk?.controller?.getState().phase))
      .toBe('ready');
    await expect(page.locator(`${HOST} [part~="entry"]`)).toHaveCount(8);
    await expect(page.getByRole('button', { name: 'Refresh' })).toBeEnabled();
    expect(errors).toEqual([]);
  });

  test('renderer registry and dictionary ignore prototype properties', async ({ page }) => {
    await openFixture(page);
    await page.evaluate(async () => {
      const url = '/test/browser/support/page-harness.ts';
      const harness = await import(/* @vite-ignore */ url);
      const inheritedRenderer = {
        mount(target: HTMLElement) {
          target.textContent = 'PROTO_RENDERER';
          return { destroy() {} };
        },
      };
      const registry = Object.create({
        'comment.created': inheritedRenderer,
      }) as Record<string, unknown>;
      const dictionary = Object.create({
        'timeline.refresh': 'PROTO_DICTIONARY',
      }) as Record<string, string>;
      (harness as unknown as {
        setupFunctional: (options: unknown) => unknown;
      }).setupFunctional({ renderers: registry, dictionary });
    });
    await waitForLoadedEntries(page);
    await expect(page.locator(`${HOST} .custom-renderer`)).toHaveCount(0);
    const shadowText = await page.evaluate(
      () =>
        document.querySelector('#host-0 [data-timelinekit-mount]')?.shadowRoot
          ?.textContent ?? '',
    );
    expect(shadowText).not.toContain('PROTO_RENDERER');
    expect(shadowText).toContain('画面が固まります');
    await expect(page.getByRole('button', { name: 'Refresh' })).toBeVisible();
    await expect(page.getByText('PROTO_DICTIONARY')).toHaveCount(0);
  });

  test('locale re-render remounts renderer rows without refetching', async ({ page }) => {
    await openFixture(page);
    await page.evaluate(async () => {
      const url = '/test/browser/support/page-harness.ts';
      const harness = await import(/* @vite-ignore */ url);
      const log = { mounted: 0, destroyed: 0 };
      window.__rendererLog = log;
      const setup = (harness as unknown as {
        setupElement: (options: unknown) => Promise<unknown>;
      }).setupElement;
      await setup({
        locale: 'ja-JP',
        dictionary: 'ja',
        renderers: {
          'comment.created': {
            mount(target: HTMLElement, _entry: unknown, context: { locale: string }) {
              log.mounted += 1;
              target.textContent = `renderer locale ${context.locale}`;
              return {
                destroy() {
                  log.destroyed += 1;
                },
              };
            },
          },
        },
      });
    });
    await waitForLoadedEntries(page, ELEMENT);
    expect(await rendererLog(page)).toEqual({ mounted: 3, destroyed: 0 });
    await page.evaluate(() => {
      document.querySelector('#timeline-0')?.setAttribute('locale', 'en');
    });
    await expect
      .poll(async () => rendererLog(page))
      .toEqual({ mounted: 6, destroyed: 3 });
    await expect(page.locator(`${ELEMENT} [part~="entry"]`).first()).toContainText(
      'renderer locale en',
    );
    const calls = await page.evaluate(() => window.__tk?.calls.length ?? 0);
    expect(calls).toBe(1);
  });
});
