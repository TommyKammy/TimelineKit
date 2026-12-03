import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';

const SCREENSHOT_DIR = process.env.TIMELINEKIT_CAPTURE_DIR
  ? join(process.env.TIMELINEKIT_CAPTURE_DIR, 'browser')
  : 'test/browser/screenshots';

test.describe('T2 demo and visual evidence', () => {
  test.beforeAll(() => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
  });

  test('demo renders both APIs and does not pretend posting exists', async ({ page }) => {
    await page.goto('/apps/demo/index.html');
    await expect(page.locator('#incident-timeline [part~="entry"]').first()).toBeVisible();
    await expect(page.locator('#function-mount [part~="entry"]').first()).toBeVisible();
    await expect(page.getByRole('heading', { name: '履歴', level: 2 }).first()).toBeVisible();
    await expect(page.getByText('このプレビューは閲覧専用です。')).toBeVisible();
    await expect(page.locator('textarea, input, [contenteditable="true"]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /送信|投稿|Post|Send/ })).toHaveCount(0);
    await expect(page.getByText('T3', { exact: false })).toBeVisible();
  });

  test('captures light, dark, and 320px screenshots', async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', 'visual screenshots are captured on Chromium');
    await page.goto('/apps/demo/index.html');
    await expect(page.locator('#incident-timeline [part~="entry"]').first()).toBeVisible();
    await expect(page.locator('#function-mount [part~="entry"]').first()).toBeVisible();
    await page.waitForTimeout(300);

    await page.screenshot({
      path: `${SCREENSHOT_DIR}/demo-light.png`,
      fullPage: true,
      animations: 'disabled',
    });

    await page.selectOption('#theme-select', 'dark');
    await page.waitForTimeout(300);
    await page.screenshot({
      path: `${SCREENSHOT_DIR}/demo-dark.png`,
      fullPage: true,
      animations: 'disabled',
    });

    await page.selectOption('#theme-select', 'light');
    await page.setViewportSize({ width: 320, height: 900 });
    await page.waitForTimeout(300);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    await page.screenshot({
      path: `${SCREENSHOT_DIR}/demo-narrow-320.png`,
      fullPage: true,
      animations: 'disabled',
    });

    // Locale switch keeps the custom element mounted; the function API keeps
    // its own English/UTC context.
    await page.selectOption('#locale-select', 'en');
    await page.waitForTimeout(300);
    await expect(page.locator('#incident-timeline h2')).toHaveText('Activity');
    await expect(page.locator('#function-mount h2')).toHaveText('Activity');
  });
});
