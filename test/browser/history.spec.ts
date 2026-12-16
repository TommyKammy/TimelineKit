import { expect, test } from '@playwright/test';

test('history mock loads the period selector only on demand and supports keyboard navigation', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', request => {
    if (request.url().includes('/element/src/history.ts')) requests.push(request.url());
  });
  await page.goto('/fixtures/consumers/history/index.html');
  const main = page.locator('main');
  await expect(main.getByText('Comment 50', { exact: true })).toBeVisible();
  const next = page.getByRole('button', { name: 'この後の履歴' });
  await next.press('Enter');
  await expect(main.getByText('Comment 52', { exact: true })).toBeVisible();
  await expect(main.locator('li.entry:focus')).toContainText('Comment 50');
  await page.keyboard.press('ArrowUp');
  await expect(main.locator('li.entry:focus')).toContainText('Comment 51');
  await page.keyboard.press('ArrowDown');
  await expect(main.locator('li.entry:focus')).toContainText('Comment 50');
  expect(requests).toHaveLength(0);
  await page.getByRole('button', { name: '最近の変更' }).press('Enter');
  await page.getByRole('button', { name: '7日間' }).press('Space');
  await page.getByRole('button', { name: 'コメント 7' }).press('Enter');
  await expect(main.getByText('Comment 48', { exact: true })).toBeVisible();
  expect(requests).toHaveLength(1);
  await page.getByRole('link', { name: '旧Provider' }).click();
  await expect(main.getByText('Comment 50', { exact: true })).toBeVisible();
  await expect(page.locator('nav button')).toHaveCount(0);
  expect(requests).toHaveLength(1);
});
