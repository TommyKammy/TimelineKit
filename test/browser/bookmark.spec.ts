import { expect, test } from '@playwright/test';
import type { TimelineKitElement } from '@timelinekit/element';

const fixture = '/fixtures/consumers/bookmark/index.html';
declare const bookmarkDemo: {
  timeline: TimelineKitElement;
  store: { read(): Promise<unknown>; update(change: unknown): Promise<unknown> };
  calls: string[];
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
  await expect(page.locator('nav output')).toHaveText('保存しました');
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

test('read-only resume revalidates, reports edits, and does not redirect on a lost target', async ({ page }) => {
  await page.goto(fixture);
  const observations = await page.evaluate(async () => {
    const url = '/packages/element/src/bookmark.ts';
    const { mountBookmarkControls }: typeof import('@timelinekit/element/bookmark') =
      await import(/* @vite-ignore */ url);
    const scope = { tenantId: 't', subject: { type: 'issue', id: '1' } };
    const target = { entryId: 'comment', projectionVersion: 2 };
    const bar = document.createElement('div');
    document.body.append(bar);
    const calls: unknown[] = [];
    const connection = new AbortController();
    const controls = mountBookmarkControls(bar, {
      scope, signal: connection.signal, accessVersion: 'v',
      store: {
        async read() { return { scope, target, accessVersion: 'v', revision: 1 }; },
        async update() { calls.push('unexpected write'); throw Error(); },
      },
      navigation: { async revealEntry(position, options) {
        calls.push([position, options?.revalidate, options?.clearFilter]);
        return calls.length === 1 ? { status: 'shown', changed: true } : { status: 'unavailable' };
      } },
      onAccessLost() { calls.push('revoked'); },
    });
    await controls.save(target);
    const labels = [...bar.querySelectorAll('button:not([hidden])')].map(b => b.textContent);
    const results = [];
    for (let i = 0; i < 2; i++) {
      controls.resume.click();
      await new Promise(requestAnimationFrame);
      results.push(bar.querySelector('output')?.textContent);
    }
    connection.abort();
    return { calls, labels, results, residual: bar.childElementCount };
  });
  expect(observations).toEqual({
    calls: Array(2).fill([{ entryId: 'comment', projectionVersion: 2 }, true, true]),
    labels: ['Resume bookmark'], results: ['Edited since bookmarking', 'Not available'], residual: 0,
  });
});

test('a stale conflict read cannot revoke the next connection', async ({ page }) => {
  await page.goto(fixture);
  expect(await page.evaluate(async () => {
    const url = '/packages/element/src/bookmark.ts';
    const { mountBookmarkControls }: typeof import('@timelinekit/element/bookmark') =
      await import(/* @vite-ignore */ url);
    const scope = { tenantId: 't', subject: { type: 'issue', id: '1' } };
    const connection = new AbortController();
    let reads = 0, revoked = 0;
    const controls = mountBookmarkControls(document.createElement('div'), {
      scope, signal: connection.signal, accessVersion: 'v', allowChanges: true,
      store: {
        async read() {
          if (++reads === 1) return { scope, accessVersion: 'v', target: null, revision: 0 };
          connection.abort();
          throw { code: 'ACCESS_DENIED' };
        },
        async update() { throw { code: 'IDEMPOTENCY_CONFLICT' }; },
      },
      navigation: { async revealEntry() { throw Error('unexpected'); } },
      onAccessLost() { revoked++; },
    });
    await controls.save({ entryId: 'a', projectionVersion: 3 });
    return { reads, revoked };
  })).toEqual({ reads: 2, revoked: 0 });
});

test('reveal and restore preserve focus moved to another input during fetch', async ({ page }) => {
  await page.goto(fixture);
  await expect(page.locator('[part~=comment]').first()).toBeVisible();
  expect(await page.evaluate(async () => {
    const el = bookmarkDemo.timeline;
    const input = document.createElement('textarea');
    const trigger = document.querySelector('nav button') as HTMLButtonElement;
    document.body.append(input);
    const results = [];
    for (const back of [false, true]) {
      trigger.focus();
      const pending = back ? el.restorePosition() : el.revealEntry({ entryId: 'comment-1' }, { revalidate: true });
      input.focus();
      input.value = '入力中';
      input.setSelectionRange(1, 2);
      results.push([(await pending).status, document.activeElement === input, input.selectionStart, input.selectionEnd]);
    }
    return results;
  })).toEqual(Array(2).fill(['shown', true, 1, 2]));
});

test('moving focus during a bookmark read cancels the jump before fetching history', async ({ page }) => {
  await page.goto(fixture);
  const row = page.locator('[part~=comment]').first();
  await expect(row).toBeVisible();
  await page.getByRole('button', { name: 'しおり', exact: true }).click();
  await row.getByRole('button', { name: /ここにしおり/ }).click();
  await expect(page.locator('nav output')).toHaveText('保存しました');
  await page.evaluate(() => {
    const read = bookmarkDemo.store.read;
    bookmarkDemo.store.read = async () => {
      await new Promise<void>(resolve => { bookmarkDemo.release = resolve; });
      return read();
    };
  });
  await page.getByRole('button', { name: 'しおりから再開' }).press('Enter');
  const filter = page.locator('timeline-kit select').first();
  await filter.focus();
  await page.evaluate(() => bookmarkDemo.release());
  await expect(page.locator('nav output')).toBeEmpty();
  await expect(filter).toBeFocused();
  expect(await page.evaluate(() => bookmarkDemo.calls)).not.toContain('around');
});

test('retry hands keyboard focus back before hiding itself after a confirmed write', async ({ page }) => {
  await page.goto(fixture);
  const row = page.locator('[part~=comment]').first();
  await expect(row).toBeVisible();
  await page.getByRole('button', { name: 'しおり', exact: true }).click();
  await page.evaluate(() => {
    const update = bookmarkDemo.store.update;
    bookmarkDemo.store.update = async () => {
      bookmarkDemo.store.update = update;
      throw Error();
    };
  });
  await row.getByRole('button', { name: /ここにしおり/ }).click();
  await page.getByRole('button', { name: '保存結果を確認' }).press('Enter');
  await expect(page.locator('nav output')).toHaveText('保存しました');
  await expect(page.getByRole('button', { name: 'しおりから再開' })).toBeFocused();
});

test('bookmark controls retain keyboard focus and fit at 200% with forced colors', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 640, height: 900 });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce', forcedColors: 'active' });
  await page.goto(fixture);
  await page.addStyleTag({ content: 'body { zoom: 2 }' });
  const row = page.locator('[part~=comment]').first();
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const resume = button('しおりから再開');
  const remove = button('しおりを外す');
  const toolbar = page.locator('nav');
  await expect(row).toBeVisible();
  await button('しおり').press('Enter');
  await expect(resume).toBeFocused();
  await expect(resume).toHaveAccessibleDescription('絞り込みを解除して移動します');
  await row.getByRole('button', { name: /ここにしおり/ }).press('Space');
  await expect(toolbar.getByRole('status')).toHaveText('保存しました');
  await resume.press('Enter');
  await expect(row).toBeFocused();
  await expect(toolbar.getByRole('status')).toHaveText('再開しました');
  await button('元の表示に戻る').press('Enter');
  await expect(resume).toBeFocused();
  await expect(resume).not.toHaveCSS('outline-style', 'none');
  // macOS WebKit includes buttons in traversal with Option+Tab.
  if (browserName === 'webkit' && process.platform !== 'darwin') await remove.focus();
  else await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
  await expect(remove).toBeFocused();
  await page.keyboard.press('Space');
  await expect(toolbar.getByRole('status')).toHaveText('解除しました');
  await expect(remove).toBeFocused();
  expect(await toolbar.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
