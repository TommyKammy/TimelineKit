import { test, expect, waitForTimeline } from './support/fixtures.js';
import type { Page } from '@playwright/test';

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

if (process.env.TIMELINEKIT_BOOKMARK_SOAK === '1') {
  test('100 explicit save, resume, advance, return and remove cycles', async ({ env, page }) => {
    test.setTimeout(180_000);
    const timings: number[] = [];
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
      if (i === 50) await open(page, env.appUrl);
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
    }
    expect(writes).toBe(200);
    // Both resume and return re-fetch a window. Count the two separately from newer.
    expect(around).toBe(200);
    expect(reads).toBe(102);
    expect(newer).toBe(100);
    console.log({ resumeWithDriverP95ms: timings.sort((a, b) => a - b)[94], reads, writes, around, newer });
  });
}
