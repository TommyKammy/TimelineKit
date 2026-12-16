import { expect, test } from '@playwright/test';
import type { TimelineKitElement } from '@timelinekit/element';

const fixture = '/fixtures/consumers/bookmark/index.html';
declare const bookmarkDemo: {
  timeline: TimelineKitElement;
  store: { update(change: unknown): Promise<void> };
  release(): void;
  revoke(): void;
};

test('opening the optional controls does not steal focus while their module loads', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/element/src/navigation.ts*', async route => {
    await gate;
    await route.continue();
  });
  await page.goto(fixture);
  await expect(page.locator('[part~=comment]').first()).toBeVisible();
  const open = page.getByRole('button', { name: 'しおり', exact: true });
  const filter = page.locator('timeline-kit select').first();
  try {
    await open.press('Enter');
    await expect(open).toHaveAttribute('aria-busy', 'true');
    await filter.focus();
  } finally { release(); }
  await expect(page.getByRole('button', { name: 'しおりから再開' })).toBeVisible();
  await expect(filter).toBeFocused();
});

test('a return point lasts one connection, a host bookmark survives reload', async ({ page }) => {
  await page.goto(fixture);
  const open = page.getByRole('button', { name: 'しおり', exact: true });
  const rows = page.locator('[part~=comment]');
  await expect(rows.first()).toContainText('コメント 3');
  await open.press('Enter');
  await rows.nth(1).getByRole('button', { name: /ここにしおり/ }).press('Enter');
  await expect(page.locator('output')).toHaveText('保存しました');
  const resume = page.getByRole('button', { name: 'しおりから再開' });
  await resume.press('Enter');
  await expect(rows.first()).toBeFocused();
  await expect(rows.first()).toContainText('コメント 2');
  await page.reload();
  await expect(rows.first()).toContainText('コメント 3');
  expect(await page.evaluate(async () => (await bookmarkDemo.timeline.restorePosition()).status))
    .toBe('unavailable');
  await open.press('Enter');
  await resume.press('Enter');
  await expect(rows.first()).toContainText('コメント 2');
  await expect(rows.first()).toBeFocused();
  await page.getByRole('button', { name: '元の表示に戻る' }).press('Enter');
  await expect(rows.first()).toContainText('コメント 3');
});

test('a delayed redraw does not steal focus or resume after cancellation or viewer change', async ({ page }) => {
  await page.goto(fixture);
  await expect(page.locator('[part~=comment]').first()).toBeVisible();
  const attempts = await page.evaluate(async () => {
    const url = '/packages/element/src/navigation.ts';
    const { captureEntryFocus }: typeof import('@timelinekit/element/navigation') =
      await import(/* @vite-ignore */ url);
    const el = bookmarkDemo.timeline;
    const button = document.querySelector('nav button') as HTMLButtonElement;
    const attempts = [];
    for (const kind of ['focus', 'cancel', 'replace', 'viewer']) {
      const old = el.findVisibleEntry('comment-3')!;
      old.tabIndex = -1;
      old.focus();
      const abort = new AbortController();
      const restore = captureEntryFocus(el, 'comment-3', abort.signal);
      el.dictionary = { 'timeline.filterAll': kind };
      if (old.isConnected) throw Error('missing redraw');
      if (kind === 'focus') button.focus();
      if (kind === 'cancel') abort.abort();
      if (kind === 'viewer') el.setContext({ ...el.context!, viewerKey: 'another' });
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      attempts.push([restore(), restore(), button.matches(':focus')]);
    }
    return attempts;
  });
  expect(attempts).toEqual([[false, false, true], [false, false, false],
    [true, false, false], [false, false, false]]);
});

test('an old save acknowledgement cannot repopulate the toolbar after access loss', async ({ page }) => {
  await page.goto(fixture);
  const row = page.locator('[part~=comment]').first();
  await expect(row).toBeVisible();
  await page.getByRole('button', { name: 'しおり', exact: true }).click();
  await page.evaluate(() => {
    const update = bookmarkDemo.store.update;
    bookmarkDemo.store.update = async change => {
      await update(change);
      await new Promise<void>(resolve => { bookmarkDemo.release = resolve; });
    };
  });
  await row.getByRole('button', { name: /ここにしおり/ }).click();
  await page.waitForFunction(() => !!bookmarkDemo.release);
  await page.evaluate(() => bookmarkDemo.revoke());
  await expect(row).toHaveCount(0);
  await expect(page.locator('nav button')).toHaveCount(0);
  await page.evaluate(() => bookmarkDemo.release());
  await expect(page.locator('output')).toBeEmpty();
});
