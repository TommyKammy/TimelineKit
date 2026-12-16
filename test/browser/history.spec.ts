import { expect, test } from '@playwright/test';

test('history sample loads the period selector only on demand and supports keyboard navigation', async ({ page }) => {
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

declare const demo: {
  provider: import('@timelinekit/core/controller/history').HistoryProvider;
  view: import('@timelinekit/element').TimelineInstance;
  calls: (number|string)[];
  release(): void;
  pending: AbortSignal;
};

test('failed, empty and invalidated summaries remain distinct in a narrow layout', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce', forcedColors: 'active' });
  await page.goto('/fixtures/consumers/history/index.html');
  await expect(page.getByText('Comment 50', { exact: true })).toBeVisible();
  await page.evaluate(() => {
    const get = demo.provider.getActivitySummary!;
    let attempt = 0;
    demo.provider.getActivitySummary = async request => {
      if (!attempt++) throw Error('offline');
      const result = await get(request);
      if (attempt === 2) return { ...result, buckets: [{ family: 'comment', count: 0, first: null }] };
      return result;
    };
  });
  const trigger = page.getByRole('button', { name: '最近の変更' });
  await trigger.press('Enter');
  const output = page.locator('output');
  await expect(output).toContainText('集計できません');
  const refresh = output.getByRole('button', { name: '再集計' });
  await refresh.click();
  await expect(output.getByText('コメント 0')).toBeDisabled();
  await expect(output).toContainText('Asia/Tokyo');
  await expect(output).toContainText('21:00:00');
  await refresh.click();
  await expect(output.getByText('コメント 3')).toBeEnabled();
  expect(await output.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.evaluate(() => demo.view.controller.invalidate({ reason: 'data' }));
  await expect(output).toContainText('履歴が変わりました');
  await expect(output).not.toContainText('コメント');
  await refresh.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(output).toBeEmpty();
});

for (const reason of ['access', 'viewer', 'destroy'] as const) {
  test('a late summary cannot survive ' + reason, async ({ page }) => {
    await page.goto('/fixtures/consumers/history/index.html');
    await expect(page.getByText('Comment 50', { exact: true })).toBeVisible();
    await page.evaluate(() => {
      const get = demo.provider.getActivitySummary!;
      demo.provider.getActivitySummary = request => request.periodHours === 168
        ? new Promise(resolve => {
            demo.pending = request.signal;
            demo.release = () => resolve(get(request));
          })
        : get(request);
    });
    await page.getByRole('button', { name: '最近の変更' }).click();
    await expect(page.locator('output')).toContainText('コメント 3');
    await page.getByRole('button', { name: '7日間' }).click();
    const state = await page.evaluate(async reason => {
      const { controller } = demo.view;
      if (reason === 'access') controller.invalidate({ reason });
      if (reason === 'destroy') demo.view.destroy();
      if (reason === 'viewer') await controller.setContext({ scope: controller.getState().context.scope, viewerKey: 'other' });
      const before = document.querySelector('output')!.textContent;
      demo.release();
      return { before, aborted: demo.pending.aborted };
    }, reason);
    expect(state).toEqual({ before: '', aborted: true });
    await expect(page.locator('output')).toBeEmpty();
    expect(page.url()).not.toContain('row-');
  });
}

test('an access change during lazy import cannot initiate a summary request', async ({ page }) => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/element/src/history.ts*', async route => {
    await held;
    await route.continue();
  });
  await page.goto('/fixtures/consumers/history/index.html');
  await expect(page.getByText('Comment 50', { exact: true })).toBeVisible();
  const trigger = page.getByRole('button', { name: '最近の変更' });
  const request = page.waitForRequest('**/element/src/history.ts*');
  await trigger.click();
  await request;
  await page.evaluate(() => demo.view.controller.invalidate({ reason: 'access' }));
  release();
  await expect(trigger).toBeEnabled();
  await expect(page.locator('output')).toBeEmpty();
  expect(await page.evaluate(() => demo.calls)).toEqual(['list', 'around']);
});

test('revalidation of a retained target rejects a deletion and a new access version discards the view', async ({ page }) => {
  await page.goto('/fixtures/consumers/history/index.html');
  await expect(page.getByText('Comment 50', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '最近の変更' }).click();
  const panel = page.locator('output');
  await panel.getByText('7日間').click();
  await page.evaluate(() => {
    const around = demo.provider.listAround!;
    demo.provider.listAround = async request => ({ ...await around(request), entries: [] });
  });
  await panel.getByText('コメント 7').click();
  await expect(panel).toContainText('履歴が変わりました');
  await expect(panel).not.toContainText('コメント 7');
  await page.evaluate(() => {
    const get = demo.provider.getActivitySummary!;
    demo.provider.getActivitySummary = async request => ({ ...await get(request), accessVersion: 'changed' });
  });
  await panel.getByRole('button', { name: '再集計' }).click();
  await expect(panel).toBeEmpty();
  expect(await page.evaluate(() => demo.view.controller.getState().entries)).toEqual([]);
});

test('retries a failed lazy request and releases panel subscriptions across 100 open/close cycles', async ({ page }) => {
  await page.route('**/element/src/history.ts*', route => route.abort(), { times: 1 });
  await page.goto('/fixtures/consumers/history/index.html');
  await expect(page.getByText('Comment 50', { exact: true })).toBeVisible();
  const trigger = page.getByRole('button', { name: '最近の変更' });
  await trigger.click();
  await expect(page.locator('output')).toContainText('読み込めません');
  expect(await page.evaluate(() => demo.calls)).toEqual(['list', 'around']);
  await trigger.click();
  await expect(page.locator('output')).toContainText('コメント 3');
  await trigger.click();
  const counts = await page.evaluate(async () => {
    const trigger = document.querySelector<HTMLButtonElement>('nav button')!;
    const output = document.querySelector('output')!;
    const controller = demo.view.controller;
    const subscribe = controller.subscribe.bind(controller);
    let listeners = 0;
    controller.subscribe = listener => {
      const off = subscribe(listener);
      listeners++;
      return () => { listeners--; off(); };
    };
    for (let i = 0; i < 100; i++) {
      trigger.click();
      await new Promise<void>(resolve => {
        const observer = new MutationObserver(() => {
          if (!output.querySelector('[role=status] button')) return;
          observer.disconnect();
          resolve();
        });
        observer.observe(output, { subtree: true, childList: true });
      });
      trigger.click();
      if (output.childElementCount || listeners) throw Error('panel was retained');
    }
    return demo.calls.filter(call => call === 24).length;
  });
  expect(counts).toBe(101);
});

for (const code of ['UNAUTHENTICATED', 'FORBIDDEN', 'SESSION_EXPIRED', 'ACCESS_DENIED', 'VIEW_CHANGED']) {
  test('summary clears sensitive content on ' + code, async ({ page }) => {
    await page.goto('/fixtures/consumers/history/index.html');
    await expect(page.getByText('Comment 50', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '最近の変更' }).click();
    await expect(page.getByText('コメント 3', { exact: true })).toBeVisible();
    await page.evaluate(value => {
      demo.provider.getActivitySummary = async () => { throw { code: value }; };
    }, code);
    await page.getByRole('button', { name: '再集計' }).click();
    await expect(page.locator('output section')).toHaveCount(0);
    await expect(page.locator('main li.entry')).toHaveCount(0);
  });
}

test('100 weekly summaries, jumps, newer pages and returns leave the original window intact', async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto('/fixtures/consumers/history/index.html');
  await expect(page.getByText('Comment 50', { exact: true })).toBeVisible();
  const counts = await page.evaluate(async () => {
    const { view, calls } = demo;
    // Finish the fixture's initial deep link before capturing a new return point.
    if ((await view.restorePosition()).status !== 'shown') throw Error('initial restore');
    const rows = () => view.controller.getState().entries.map(row => row.id).join(',');
    const original = rows();
    const trigger = document.querySelector<HTMLButtonElement>('nav button')!;
    const panel = document.querySelector('output')!;
    const subscribe = view.controller.subscribe.bind(view.controller);
    let listeners = 0;
    view.controller.subscribe = listener => {
      const off = subscribe(listener);
      listeners++;
      return () => { listeners--; off(); };
    };
    const waitFor = (text: string) => new Promise<void>(resolve => {
      const check = () => {
        if (!panel.textContent?.includes(text)) return;
        observer.disconnect();
        resolve();
      };
      const observer = new MutationObserver(check);
      observer.observe(panel, { subtree: true, childList: true, characterData: true });
      check();
    });
    const root = document.querySelector('main [data-timelinekit-mount]')!.shadowRoot!;
    let baseline = 0;
    for (let i = 0; i < 100; i++) {
      trigger.click();
      await waitFor('コメント 3');
      panel.querySelector<HTMLButtonElement>('[aria-pressed=false]')!.click();
      await waitFor('コメント 7');
      panel.querySelector<HTMLButtonElement>('[role=status] button')!.click();
      await waitFor('最初の履歴に移動しました');
      const notices = [...panel.querySelectorAll('[role=status]')].filter(node =>
        node.textContent?.includes('最初の履歴に移動しました'));
      if (notices.length !== 1) throw Error('duplicate navigation announcement ' + i);
      if (rows() !== 'row-48' || !view.findVisibleEntry('row-48')?.matches(':focus'))
        throw Error('wrong weekly target ' + i + ' ' + rows());
      if ((await view.showNewer()).status !== 'shown' || rows() !== 'row-50,row-49,row-48')
        throw Error('newer ' + i + ': ' + rows());
      if ((await view.restorePosition()).status !== 'shown' || rows() !== original)
        throw Error('restore ' + i + ': ' + rows());
      trigger.click();
      const nodes = document.querySelectorAll('body *').length + root.querySelectorAll('*').length;
      if (!i) baseline = nodes;
      if (nodes !== baseline || panel.childElementCount || listeners || document.activeElement !== trigger)
        throw Error('panel cleanup or focus ' + i);
    }
    return [24, 168, 'newer'].map(op => calls.filter(call => call === op).length);
  });
  expect(counts).toEqual([100, 100, 100]);
});

test('Escape during composition keeps the summary open at 200% zoom', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 640, height: 900 });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce', forcedColors: 'active' });
  await page.goto('/fixtures/consumers/history/index.html');
  await page.addStyleTag({ content: 'body { zoom: 2 }' });
  await expect(page.getByText('Comment 50', { exact: true })).toBeVisible();
  const trigger = page.getByRole('button', { name: '最近の変更' });
  await trigger.press('Enter');
  const day = page.getByRole('button', { name: '24時間', pressed: true });
  await expect(day).toBeFocused();
  await day.dispatchEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true });
  await expect(day).toBeFocused();
  // macOS WebKit uses Option+Tab to include buttons in keyboard traversal.
  const advance = async (name: string) => {
    const target = page.getByRole('button', { name });
    if (browserName === 'webkit' && process.platform !== 'darwin') await target.focus();
    else await page.keyboard.press(browserName === 'webkit' ? 'Alt+Tab' : 'Tab');
    await expect(target).toBeFocused();
  };
  await advance('7日間');
  await page.keyboard.press('Enter');
  const week = page.getByRole('button', { name: '7日間', pressed: true });
  await expect(week).toBeFocused();
  if (await page.evaluate(() => matchMedia('(forced-colors: active)').matches)) {
    // A persistent selection indicator must not hide the keyboard focus ring.
    const outline = () => week.evaluate(node => getComputedStyle(node).outlineStyle);
    const focused = await outline();
    expect(focused).not.toBe('none');
    await advance('再集計');
    expect(await outline()).toBe('none');
    await expect(week).toHaveCSS('text-decoration-line', 'underline');
  }
  const panel = page.locator('output');
  await expect(panel.getByRole('status').filter({ hasText: 'コメント 7' })).toHaveCount(1);
  expect(await panel.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(panel).toBeEmpty();
});
