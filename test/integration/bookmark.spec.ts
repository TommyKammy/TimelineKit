import { test, expect, waitForTimeline } from './support/fixtures.js';
import type { Page, Route } from '@playwright/test';

const save = (page: Page) => page.getByRole('button', { name: /ここにしおり/ });
const status = (page: Page) => page.locator('#bookmarks output');
const control = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const path = '**/api/timeline/bookmark*';

async function open(page: Page, appUrl: string, viewer = 'agent') {
  const url = new URL(appUrl);
  url.searchParams.set('bookmarks', '1');
  await page.goto(url.href);
  await page.locator('#role-buttons button[data-role=' + viewer + ']').click();
  await waitForTimeline(page);
}

test('save a personal position, restart SQLite, reauthorize, advance and return', async ({ env, page }) => {
  const calls: string[] = [];
  page.on('request', r => { if (r.url().includes('/timeline/bookmark')) calls.push(r.method()); });
  await open(page, env.appUrl);
  await expect(save(page)).toHaveCount(2);
  expect(calls).toEqual([]);
  const otherAuthor = page.locator('[part~=comment]').filter({ hasText: '画面が固まって' });
  const button = otherAuthor.getByRole('button', { name: /ここにしおり/ });
  await button.press('Enter');
  await expect(status(page)).toHaveText('保存しました');
  await expect(button).toBeFocused();
  expect(calls).toEqual(['GET', 'POST']);
  await env.switchRecord(page, 'purchase');
  await control(page, 'しおり').press('Enter');
  await control(page, 'しおりから再開').press('Enter');
  await expect(status(page)).toContainText('しおりはありません');
  await env.action('restart');
  await open(page, env.appUrl);
  await control(page, 'しおり').press('Enter');
  const resume = control(page, 'しおりから再開');
  const around = page.waitForRequest(r => new URL(r.url()).searchParams.has('entryId'));
  await resume.press('Enter');
  await expect(status(page)).toHaveText('再開しました');
  await around;
  await expect(otherAuthor).toBeFocused();
  const newer = control(page, 'この後の履歴');
  await newer.press('Enter');
  await expect(page.getByText('調査を開始しました。再現手順を確認しています。')).toBeVisible();
  await control(page, '元の表示に戻る').press('Enter');
  await expect(resume).toBeFocused();
  await control(page, 'しおりを外す').click();
  await expect(status(page)).toHaveText('解除しました');
  await open(page, env.appUrl);
  await control(page, 'しおり').click();
  await resume.click();
  await expect(status(page)).toContainText('しおりはありません');
  expect(calls.filter(c => c === 'POST')).toHaveLength(2);
});

test('a stale tab cannot overwrite a confirmed replacement or another user’s bookmark', async ({ env, page, browser }) => {
  await open(page, env.appUrl);
  await save(page).first().click();
  await expect(status(page)).toHaveText('保存しました');
  const second = await browser.newPage();
  await open(second, env.appUrl);
  second.once('dialog', dialog => dialog.dismiss());
  await save(second).last().click();
  await expect(status(second)).toBeEmpty();
  second.once('dialog', dialog => dialog.accept());
  await save(second).last().click();
  await expect(status(second)).toHaveText('保存しました');
  await second.close();
  await control(page, 'しおりを外す').click();
  await expect(status(page)).toContainText('しおりが変更されました');
  await control(page, 'しおりから再開').click();
  await expect(page.locator('[part~=comment]:focus')).toContainText('画面が固まって');
  await env.switchRole(page, 'requester');
  await expect(save(page)).toHaveCount(0);
  await control(page, 'しおり').click();
  await expect(control(page, 'しおりを外す')).toHaveCount(0);
  await control(page, 'しおりから再開').click();
  await expect(status(page)).toHaveText('しおりはありません');
});

test('after response loss only an explicit retry repeats the original change', async ({ env, page }) => {
  await open(page, env.appUrl);
  const writes: string[] = [];
  await page.route(path, async route => {
    if (route.request().method() === 'POST') {
      writes.push(route.request().postData()!);
      if (writes.length === 1) {
        expect((await route.fetch()).status()).toBe(200);
        await route.abort();
        return;
      }
    }
    await route.continue();
  });
  await save(page).first().click();
  await expect(status(page)).toHaveText('保存結果を確認できません');
  await save(page).last().click();
  expect(writes).toHaveLength(1);
  await control(page, '保存結果を確認').click();
  await expect(status(page)).toHaveText('保存しました');
  expect(writes).toEqual([writes[0], writes[0]]);
});

test('an offline read can retry, a denial clears the view, draft and private controls', async ({ env, page }) => {
  await open(page, env.appUrl);
  await control(page, 'しおり').click();
  const resume = control(page, 'しおりから再開');
  await page.route(path, route => route.abort(), { times: 1 });
  await resume.click();
  await expect(status(page)).toContainText('通信に失敗');
  await resume.click();
  await expect(status(page)).toContainText('しおりはありません');
  await page.locator('#timeline-mount textarea').fill('下書き');
  await page.route(path, route => route.fulfill({ status: 403 }));
  await resume.click();
  await expect(resume).toHaveCount(0);
  await expect(page.locator('[part~=entry]')).toHaveCount(0);
  await expect(page.locator('#timeline-mount textarea')).toHaveCount(0);
});

async function holdResume(page: Page) {
  let capture!: (route: Route) => void;
  const pending = new Promise<Route>(resolve => { capture = resolve; });
  await page.route(path, route => capture(route), { times: 1 });
  await control(page, 'しおりから再開').press('Enter');
  const route = await pending;
  expect(route.request().method()).toBe('GET');
  const response = await route.fetch();
  expect(response.status()).toBe(200);
  return () => route.fulfill({ response });
}

test('typing while resume is pending keeps the composition or selection and cancels the jump', async ({
  env, page, browserName,
}) => {
  await open(page, env.appUrl);
  await save(page).last().click();
  await expect(status(page)).toHaveText('保存しました');
  const draft = page.locator('#timeline-mount textarea');
  const unexpected: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (request.method() === 'POST' || url.searchParams.has('entryId')) unexpected.push(url.pathname);
  });
  const cdp = browserName === 'chromium' ? await page.context().newCDPSession(page) : undefined;
  try {
    const deliver = await holdResume(page);
    await draft.focus();
    if (cdp) {
      await cdp.send('Input.imeSetComposition', { text: 'にほんご', selectionStart: 4, selectionEnd: 4 });
    } else {
      await page.keyboard.insertText('にほんご');
      await draft.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 3));
    }
    await deliver();
    await expect(status(page)).toBeEmpty();
    await expect(draft).toBeFocused();
    await expect(draft).toHaveValue('にほんご');
    if (cdp) {
      await cdp.send('Input.insertText', { text: '日本語' });
      await expect(draft).toHaveValue('日本語');
    } else {
      expect(await draft.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([1, 3]);
    }
    expect(unexpected).toEqual([]);
  } finally {
    await cdp?.detach();
  }
});

test('offline resume preserves the draft and a late read cannot jump after revocation', async ({ env, page }) => {
  await open(page, env.appUrl);
  const draft = page.locator('#timeline-mount textarea');
  const resume = control(page, 'しおりから再開');
  await save(page).last().click();
  await expect(status(page)).toHaveText('保存しました');
  await draft.fill('再開しても残す下書き');
  const requests: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/timeline/bookmark')) requests.push(request.method());
    if (url.pathname.endsWith('/timeline') && url.searchParams.has('entryId')) requests.push('anchor');
  });
  await page.context().setOffline(true);
  try {
    await resume.press('Enter');
    await expect(status(page)).toContainText('通信に失敗');
    await expect(draft).toHaveValue('再開しても残す下書き');
  } finally {
    await page.context().setOffline(false);
  }
  expect(requests).not.toContain('POST');
  expect(requests).not.toContain('anchor');
  requests.length = 0;
  await resume.press('Enter');
  await expect(status(page)).toHaveText('再開しました');
  await control(page, '元の表示に戻る').press('Enter');
  await expect(resume).toBeFocused();
  await expect(draft).toHaveValue('再開しても残す下書き');
  expect(requests).toEqual(['GET', 'anchor', 'anchor']);

  // Hold a real authorized snapshot until the server has revoked the viewer.
  requests.length = 0;
  const deliver = await holdResume(page);
  try {
    await env.action('set-access', { role: 'agent', record: 'incident', read: [], comment: [] });
    await expect(resume).toHaveCount(0);
    await expect(page.locator('[part~=entry]')).toHaveCount(0);
    await expect(draft).toHaveCount(0);
  } finally {
    await deliver();
  }
  await expect(status(page)).toHaveCount(0);
  await expect(page.locator('[part~=entry]')).toHaveCount(0);
  await env.action('set-access', {
    role: 'agent', record: 'incident', read: ['participants', 'internal'], comment: ['participants', 'internal'],
  });
  await expect(draft).toHaveValue('');
  await expect(save(page)).toHaveCount(2);
  await expect(resume).toHaveCount(0);
  expect(requests).toEqual(['GET']);
});

if (process.env.TIMELINEKIT_BOOKMARK_SOAK === '1') {
  test('100 explicit save, resume, advance, return and remove cycles', async ({ env, page }) => {
    test.setTimeout(180_000);
    const timings: number[] = [];
    const sizes = new Set<number>();
    let reads = 0, writes = 0, around = 0, newer = 0;
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.pathname.endsWith('/timeline/bookmark')) {
        if (request.method() === 'POST') writes++;
        else reads++;
      }
      if (url.pathname.endsWith('/timeline') && url.searchParams.has('entryId')) around++;
      if (url.pathname.endsWith('/timeline/newer')) newer++;
    });
    await open(page, env.appUrl);
    const row = page.locator('[part~=comment]').filter({ hasText: '画面が固まって' });
    const resume = control(page, 'しおりから再開');
    for (let i = 0; i < 100; i++) {
      if (i === 50) {
        await env.action('set-access', { role: 'agent', record: 'incident', read: [], comment: [] });
        await expect(resume).toHaveCount(0);
        await expect(page.locator('[part~=entry]')).toHaveCount(0);
        await env.action('set-access', {
          role: 'agent', record: 'incident', read: ['participants', 'internal'], comment: ['participants', 'internal'],
        });
        await open(page, env.appUrl);
      }
      await row.getByRole('button', { name: /ここにしおり/ }).press('Enter');
      await expect(status(page)).toHaveText('保存しました');
      const before = { reads, around };
      const start = Date.now();
      await resume.press('Enter');
      await expect(status(page)).toHaveText('再開しました');
      await expect(row).toBeFocused();
      timings.push(Date.now() - start);
      expect(reads - before.reads).toBe(1);
      expect(around - before.around).toBe(1);
      await control(page, 'この後の履歴').press('Enter');
      await expect(page.getByText('調査を開始しました。再現手順を確認しています。')).toBeVisible();
      await control(page, '元の表示に戻る').press('Enter');
      await expect(resume).toBeFocused();
      await control(page, 'しおりを外す').press('Enter');
      await expect(status(page)).toHaveText('解除しました');
      await expect(save(page)).toHaveCount(2);
      sizes.add(await page.locator('#bookmarks *, #timeline-mount *').count());
    }
    expect(sizes.size).toBe(1);
    expect(writes).toBe(200);
    // Both resume and return re-fetch a window. Count the two separately from newer.
    expect(around).toBe(200);
    expect(reads).toBe(102);
    expect(newer).toBe(100);
    console.log({ browser: test.info().project.name, nodes: [...sizes], resumeWithDriverP95ms: timings.sort((a, b) => a - b)[94], reads, writes, around, newer });
  });
}
