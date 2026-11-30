import { expect, test, type Page } from '@playwright/test';
import {
  deepActiveText,
  openFixture,
  setupHarness,
  waitForLoadedEntries,
} from './support/setup.js';

const HOST = '#host-0';

async function state(page: Page): Promise<{
  phase: string;
  entries: number;
  nextCursor: string | null;
  displayWindow: string;
  retentionReached: boolean;
  stale: boolean;
  errorCode: string | null;
}> {
  return page.evaluate(() => {
    const value = window.__tk?.controller?.getState();
    if (!value) {
      return {
        phase: 'missing',
        entries: -1,
        nextCursor: null,
        displayWindow: 'latest',
        retentionReached: false,
        stale: false,
        errorCode: null,
      };
    }
    return {
      phase: value.phase,
      entries: value.entries.length,
      nextCursor: value.nextCursor,
      displayWindow: value.pagination.displayWindow,
      retentionReached: value.pagination.retentionReached,
      stale: value.stale,
      errorCode: value.error?.code ?? null,
    };
  });
}

test.describe('T2 paging, status, and failure states', () => {
  test('loads older pages and reports the real end of the loaded series', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', { pageSize: 3 });
    await waitForLoadedEntries(page);
    await expect(page.locator(`${HOST} [part~="entry"]`)).toHaveCount(3);
    const loadOlder = page.getByRole('button', { name: 'Load older activity' });
    await expect(loadOlder).toBeVisible();

    await loadOlder.click();
    await expect(page.locator(`${HOST} [part~="entry"]`)).toHaveCount(6);
    await loadOlder.click();
    await expect(page.locator(`${HOST} [part~="entry"]`)).toHaveCount(8);
    await expect(loadOlder).toBeHidden();
    await expect(page.locator(`${HOST} [part~="status"]`)).toContainText(
      'No older activity in this view.',
    );
    expect((await state(page)).nextCursor).toBeNull();
  });

  test('retention replaces the window and offers a return-to-latest action', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      pageSize: 3,
      retentionLimit: 3,
    });
    await waitForLoadedEntries(page);
    const loadOlder = page.getByRole('button', { name: 'Load older activity' });
    const latest = page.getByRole('button', { name: 'Return to latest' });
    await expect(latest).toBeHidden();

    await loadOlder.click();
    await expect
      .poll(async () => (await state(page)).displayWindow)
      .toBe('older');
    await expect(page.locator(`${HOST} [part~="entry"]`)).toHaveCount(3);
    await expect(latest).toBeVisible();
    await expect(page.locator(`${HOST} [part~="status"]`)).toContainText(
      'This range reached the display limit; older activity continues.',
    );
    expect((await state(page)).retentionReached).toBe(true);

    await latest.click();
    await expect.poll(async () => (await state(page)).displayWindow).toBe('latest');
    await expect(latest).toBeHidden();
    await expect(page.locator(`${HOST} [part~="entry"]`)).toHaveCount(3);
  });

  test('a failed refresh keeps the previous range and marks it stale', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional');
    await waitForLoadedEntries(page);
    await page.evaluate(() => {
      window.__tk?.setError({ code: 'UNAVAILABLE', message: 'network down' });
    });
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(page.locator(`${HOST} [part~="status"]`)).toContainText(
      'Could not refresh. Showing previously loaded activity.',
    );
    await expect(page.locator(`${HOST} [part~="entry"]`)).toHaveCount(8);
    expect(await state(page)).toMatchObject({
      phase: 'error',
      stale: true,
      errorCode: 'UNAVAILABLE',
    });

    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect.poll(async () => (await state(page)).phase).toBe('ready');
    expect((await state(page)).stale).toBe(false);
  });

  test('an expired cursor stops continuation and offers a latest reload', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', { pageSize: 3 });
    await waitForLoadedEntries(page);
    await page.evaluate(() => {
      window.__tk?.setError({
        code: 'CURSOR_EXPIRED',
        message: 'cursor expired',
      });
    });
    await page.getByRole('button', { name: 'Load older activity' }).click();
    await expect(page.locator(`${HOST} [part~="status"]`)).toContainText(
      'The older-history link expired. Reload the latest activity.',
    );
    const latest = page.getByRole('button', { name: 'Return to latest' });
    await expect(latest).toBeVisible();
    expect((await state(page)).errorCode).toBe('CURSOR_EXPIRED');

    await latest.click();
    await expect.poll(async () => (await state(page)).phase).toBe('ready');
    await expect(page.locator(`${HOST} [part~="entry"]`)).toHaveCount(3);
    await expect(latest).toBeHidden();
  });

  test('empty and filtered-empty states are distinguished', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', { entries: [] });
    await expect(page.locator(`${HOST} [part~="status"]`)).toContainText(
      'No activity to show.',
    );
    await expect(page.getByText('No activity yet')).toBeVisible();
    await expect(page.locator(`${HOST} [part~="entry"]`)).toHaveCount(0);

    await openFixture(page);
    await setupHarness(page, 'setupFunctional');
    await waitForLoadedEntries(page);
    await page.evaluate(async () => {
      await window.__tk?.controller?.setFilter({ eventTypes: ['no.such.type'] });
    });
    await expect(page.locator(`${HOST} [part~="status"]`)).toContainText(
      'No activity matches the selected type.',
    );
    await expect(page.locator(`${HOST} [part~="entry"]`)).toHaveCount(0);
  });

  test('error messages stay text and never become markup', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await openFixture(page);
    await setupHarness(page, 'setupFunctional');
    await waitForLoadedEntries(page);
    const payload = '<img src=x onerror="window.__xss=1"> raw response';
    await page.evaluate((message) => {
      window.__tk?.setError({ code: 'UNAVAILABLE', message });
    }, payload);
    await page.getByRole('button', { name: 'Refresh' }).click();
    const status = page.locator(`${HOST} [part~="status"]`);
    await expect(status).toContainText(payload);
    await expect(status.locator('img')).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBeUndefined();
    expect(errors).toEqual([]);
  });

  test('loading is exposed through aria-busy without stealing focus or scroll', async ({ page }) => {
    await openFixture(page);
    await page.evaluate(async () => {
      const url = '/test/browser/support/page-harness.ts';
      const harness = await import(/* @vite-ignore */ url);
      (harness as unknown as {
        setupFunctional: (options: unknown) => unknown;
      }).setupFunctional({ manual: true, ignoreAbort: true });
    });
    const list = page.locator(`${HOST} [part~="list"]`);
    await expect(list).toHaveAttribute('aria-busy', 'true');
    await page.evaluate(() => window.__tk?.release());
    await waitForLoadedEntries(page);
    await expect(list).toHaveAttribute('aria-busy', 'false');

    // A fresh page with the normal provider for the focus/scroll check; the
    // manual provider deliberately blocks every request.
    await openFixture(page);
    await setupHarness(page, 'setupFunctional');
    await waitForLoadedEntries(page);

    await page.evaluate(() => {
      const button = document
        .querySelector('#host-0 [data-timelinekit-mount]')
        ?.shadowRoot?.querySelector<HTMLButtonElement>('button.details');
      button?.focus();
      (button as HTMLButtonElement & { __marker?: string }).__marker = 'kept';
      window.scrollTo(0, Math.min(300, document.body.scrollHeight - window.innerHeight));
      const root = document.querySelector('#host-0 [data-timelinekit-mount]');
      const li = button?.closest('li');
      (li as HTMLElement & { __rowMarker?: string }).__rowMarker = 'same-row';
      void root;
    });
    const before = await page.evaluate(() => ({
      scrollY: window.scrollY,
      marker:
        (
          document
            .querySelector('#host-0 [data-timelinekit-mount]')
            ?.shadowRoot?.querySelector<HTMLButtonElement>('button.details') as
            | (HTMLButtonElement & { __marker?: string })
            | undefined
        )?.__marker ?? null,
    }));
    expect(before.marker).toBe('kept');
    await page.evaluate(async () => {
      await window.__tk?.controller?.refresh();
    });
    await expect
      .poll(async () => deepActiveText(page))
      .toBe('View details');
    const after = await page.evaluate(() => {
      const button = document
        .querySelector('#host-0 [data-timelinekit-mount]')
        ?.shadowRoot?.querySelector<HTMLButtonElement>('button.details');
      return {
        scrollY: window.scrollY,
        marker: (button as (HTMLButtonElement & { __marker?: string }) | undefined)
          ?.__marker,
        rowMarker:
          (button?.closest('li') as
            | (HTMLElement & { __rowMarker?: string })
            | null)?.__rowMarker ?? null,
      };
    });
    expect(after.marker).toBe('kept');
    expect(after.rowMarker).toBe('same-row');
    expect(after.scrollY).toBe(before.scrollY);
  });
});
