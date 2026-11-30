import { expect, test, type Page } from '@playwright/test';
import {
  expectedDayLabelInPage,
  openFixture,
  setupHarness,
  waitForLoadedEntries,
} from './support/setup.js';

const HOST = '#host-0';
const ELEMENT = '#timeline-0';

async function openedEntryIds(page: Page): Promise<string[]> {
  return page.evaluate(() => window.__opened ?? []);
}

test.describe('T2 standard display', () => {
  test('the plain entry renders without registering timeline-kit', async ({ page }) => {
    await openFixture(page);
    const before = await page.evaluate(async () => {
      const url = '/packages/element/src/index.ts';
      const mod = await import(url);
      return {
        tag: customElements.get('timeline-kit') ?? null,
        hasCreateTimeline: typeof (mod as { createTimeline?: unknown }).createTimeline,
      };
    });
    expect(before.tag).toBeNull();
    expect(before.hasCreateTimeline).toBe('function');

    await setupHarness(page, 'setupFunctional');
    await waitForLoadedEntries(page);
    const after = await page.evaluate(() => customElements.get('timeline-kit') ?? null);
    expect(after).toBeNull();
    await expect(page.locator(`${HOST} h2`)).toHaveText('Activity');
  });

  test('renders consecutive date groups, exact times, and each entry family', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional');
    await waitForLoadedEntries(page);

    await expect(page.locator(`${HOST} [part~="entry"]`)).toHaveCount(8);
    await expect(page.locator(`${HOST} h3`)).toHaveText([
      await expectedDayLabelInPage(
        page,
        '2026-11-30T05:30:00.000Z',
        'en',
        'Asia/Tokyo',
      ),
      await expectedDayLabelInPage(
        page,
        '2026-11-28T14:00:00.000Z',
        'en',
        'Asia/Tokyo',
      ),
    ]);

    // Exact, machine-readable times are always present, not hidden behind hover.
    const recorded = page.locator(
      `${HOST} time[datetime="2026-11-30T05:30:00.000Z"]`,
    );
    await expect(recorded).toBeVisible();
    await expect(recorded).not.toHaveText('');
    await expect(
      page.locator(`${HOST} time[datetime="2026-11-30T03:09:58.000Z"]`),
    ).toBeVisible();

    // Internal notes carry a text label, not only a color or a line.
    await expect(page.locator(`${HOST} [part~="entry"]`).filter({ hasText: '内部メモ: 再現環境で確認中です' })).toContainText('Internal note');
    // Participants scope is also textual.
    await expect(page.locator(`${HOST} [part~="entry"]`).first()).toContainText('Participants');

    // Null, empty, absent, and redacted values are distinct text states.
    const change = page
      .locator(`${HOST} [part~="entry"]`)
      .filter({ hasText: '状態・期限・メモ・担当が変更されました' });
    await expect(change).toContainText('Not set');
    await expect(change).toContainText('null value');
    await expect(change).toContainText('empty text');
    await expect(change).toContainText('Redacted');

    // Unknown event types render the authorized summary only.
    await expect(
      page.locator(`${HOST} [part~="entry"]`).filter({ hasText: 'ホスト固有の活動が記録されました' }),
    ).toBeVisible();

    // Restricted rows keep existence but not actor or summary.
    await expect(page.locator(`${HOST} [part~="entry"]`).filter({ hasText: 'Content hidden' })).toHaveCount(1);
    await expect(page.locator(`${HOST} [part~="entry"]`).filter({ hasText: 'Entry removed' })).toHaveCount(1);
    await expect(page.locator(`${HOST} [part~="entry"]`).filter({ hasText: '非公開' })).toHaveCount(0);

    // The list is ordered and grouped with list semantics, and only the polite
    // announcer is a live region.
    await expect(page.locator(`${HOST} [role="list"]`)).toHaveCount(2);
    await expect(page.locator(`${HOST} [aria-live]`)).toHaveCount(1);
    await expect(page.locator(`${HOST} [aria-live]`)).toHaveAttribute('role', 'status');
    await expect(page.locator(`${HOST} [part~="list"]`)).toHaveAttribute('aria-busy', 'false');
  });

  test('filter sends the server eventType filter and updates the list', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional');
    await waitForLoadedEntries(page);

    const select = page.getByLabel('Activity type');
    await expect(select).toBeVisible();
    await select.selectOption('automation.failed');
    await expect(page.locator(`${HOST} [part~="entry"]`)).toHaveCount(1);
    await expect(page.locator(`${HOST} [part~="entry"]`)).toContainText(
      '自動処理に失敗し、担当者確認が必要です',
    );
    await expect(page.locator(`${HOST} [part~="status"]`)).toContainText(
      'Filtered to automation.failed.',
    );

    const lastFilter = await page.evaluate(
      () => window.__tk?.calls.at(-1)?.filter,
    );
    expect(lastFilter).toEqual({ eventTypes: ['automation.failed'] });

    await select.selectOption('');
    await expect(page.locator(`${HOST} [part~="entry"]`)).toHaveCount(8);
  });

  test('the open action emits identity only and calls the host handler', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional');
    await waitForLoadedEntries(page);

    const details = page.getByRole('button', { name: /View details:/ }).first();
    await details.click();
    await expect.poll(async () => openedEntryIds(page)).toEqual(['evt_t2_comment_1']);

    const event = await page.evaluate(() => {
      const entryOpen = (window.__events ?? []).filter(
        (item) => item.type === 'timeline-entry-open',
      );
      return entryOpen.at(-1) ?? null;
    });
    expect(event).not.toBeNull();
    expect(Object.keys((event?.detail ?? {}) as object).sort()).toEqual([
      'entryId',
      'scope',
    ]);
    expect(JSON.stringify(event?.detail)).not.toContain('画面が固まります');
  });

  test('display attributes and dictionary changes re-render without refetching', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupElement', {
      dictionary: 'ja',
      locale: 'ja-JP',
      timeZone: 'Asia/Tokyo',
      theme: 'light',
    });
    await waitForLoadedEntries(page, ELEMENT);

    await expect(page.getByRole('button', { name: '更新' })).toBeVisible();
    await expect(page.locator(`${ELEMENT} h3`).first()).toHaveText(
      await expectedDayLabelInPage(
        page,
        '2026-11-30T05:30:00.000Z',
        'ja-JP',
        'Asia/Tokyo',
      ),
    );
    const callsBefore = await page.evaluate(() => window.__tk?.calls.length ?? 0);
    expect(callsBefore).toBe(1);

    await page.evaluate(() => {
      const element = document.querySelector('#timeline-0');
      element?.setAttribute('locale', 'en');
      element?.setAttribute('theme', 'dark');
    });
    await expect(page.locator(`${ELEMENT} h3`).first()).toHaveText(
      await expectedDayLabelInPage(
        page,
        '2026-11-30T05:30:00.000Z',
        'en',
        'Asia/Tokyo',
      ),
    );
    await expect(page.locator('#timeline-0')).toHaveAttribute('theme', 'dark');

    await page.evaluate(() => {
      const element = document.querySelector('#timeline-0') as HTMLElement & {
        dictionary?: Record<string, string>;
      };
      element.dictionary = {};
    });
    await expect(page.getByRole('button', { name: 'Refresh' })).toBeVisible();

    const callsAfter = await page.evaluate(() => window.__tk?.calls.length ?? 0);
    expect(callsAfter).toBe(1);
  });
});
