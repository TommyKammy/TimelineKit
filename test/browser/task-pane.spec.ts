import { expect, test, type Page } from '@playwright/test';
import type { HistoryProvider } from '@timelinekit/core/controller/history';
import type { TimelineKitElement } from '@timelinekit/element';
import { openFixture, waitForLoadedEntries } from './support/setup.js';

async function openPane(page: Page, commentsOnly: boolean) {
  await page.setViewportSize({ width: 390, height: 844 });
  await openFixture(page);
  await page.evaluate(async comments => {
    const harnessUrl = '/test/browser/support/page-harness.ts';
    const exampleUrl = '/examples/task-pane/discussion-mode.ts';
    const { setupElement, sampleEntries }: typeof import('./support/page-harness.js') =
      await import(/* @vite-ignore */ harnessUrl);
    const { discussionNavigation }: typeof import('../../examples/task-pane/discussion-mode.js') =
      await import(/* @vite-ignore */ exampleUrl);
    const entries = sampleEntries().filter(e => e.eventType === 'automation.failed' ||
      (e.family === 'comment' && e.audience === 'participants'));
    const activity = entries.find(e => e.family === 'activity')!;
    const h = await setupElement({
      entries, commenting: true, density: 'compact', dictionary: 'ja', locale: 'ja',
      controls: { filter: !comments, refresh: false, details: false },
    });
    const timeline = h.element as TimelineKitElement;
    timeline.toggleAttribute('data-comments-only', comments);
    if (comments) timeline.filter = { eventTypes: ['comment.created'] };
    const provider: HistoryProvider = h.provider;
    provider.listAround = async request => {
      const result = await provider.list(request);
      const index = result.entries.findIndex(e => e.id === request.entryId);
      if (index < 0) throw Error('missing target');
      return { ...result, viewId: 'at-' + request.entryId, entries: result.entries.slice(index) };
    };
    provider.getActivitySummary = async ({ scope }) => ({
      scope, accessVersion: 'access-t2',
      from: '2026-11-30T00:00:00.000Z', until: '2026-12-01T00:00:00.000Z',
      buckets: [{ family: 'activity', count: 1, first: { entryId: activity.id } }],
    });

    const connection = new AbortController();
    const { signal } = connection;
    const navigation = discussionNavigation(timeline, signal, only => ({
      ...timeline.dictionary, 'timeline.filterAll': only ? 'コメント' : 'すべての種別',
    }), () => recent);
    const recent = document.createElement('button');
    recent.textContent = '最近の変更';
    const panel = document.createElement('div');
    const restore = document.createElement('button');
    restore.textContent = '元の表示に戻る';
    document.body.prepend(recent, restore, panel);
    recent.onclick = async () => {
      const controller = timeline.submissionController;
      if (!controller || signal.aborted) return;
      const generation = controller.getState().generations.access;
      const url = '/packages/element/src/history.ts';
      const { mountActivitySummary }: typeof import('@timelinekit/element/history') =
        await import(/* @vite-ignore */ url);
      if (signal.aborted || timeline.submissionController !== controller ||
          controller.getState().generations.access !== generation) return;
      mountActivitySummary(recent, panel, {
        provider, locale: 'ja',
        view: {
          signal, revealEntry: navigation.revealEntry,
          controller: {
            getState: controller.getState, subscribe: controller.subscribe,
            invalidate() { connection.abort(); timeline.destroy(); },
          },
        },
      });
    };
    restore.onclick = async () => {
      restore.dataset.result = (await navigation.restorePosition()).status;
    };
  }, commentsOnly);
  await waitForLoadedEntries(page, '#timeline-0');
  return page.locator('#timeline-0');
}

for (const commentsOnly of [true, false]) {
  test('keyboard summary jump and return from ' + (commentsOnly ? 'comments' : 'all activity'), async ({ page }) => {
    const pane = await openPane(page, commentsOnly);
    const activity = pane.locator('[part~="activity"]');
    await expect(activity).toHaveCount(commentsOnly ? 0 : 1);
    const input = pane.locator('textarea');
    const draft = '確認 @利用者 追記';
    await input.fill(draft);
    await input.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(3, 7));
    await page.getByRole('button', { name: '最近の変更' }).press('Enter');
    const target = page.getByRole('button', { name: '活動 1' });
    await expect(target).toBeVisible();
    expect(await page.locator('section[aria-label="最近の変更"]').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await target.press('Enter');
    await expect(pane).not.toHaveAttribute('data-comments-only');
    await expect(activity).toBeFocused();
    await expect(pane.locator('select').first()).toBeVisible();
    const display = await pane.evaluateHandle(el => {
      const { dictionary, controls } = el as TimelineKitElement;
      return { dictionary, controls };
    });
    const restore = page.getByRole('button', { name: '元の表示に戻る' });
    await restore.press('Enter');
    await expect(restore).toHaveAttribute('data-result', 'shown');
    await expect(activity).toHaveCount(commentsOnly ? 0 : 1);
    await expect(pane.locator('select').first()).toHaveValue(commentsOnly ? 'comment.created' : '');
    // A return fetch is expected. Reapplying either display setting is not.
    expect(await pane.evaluate((el, before) => {
      const { dictionary, controls } = el as TimelineKitElement;
      return [dictionary === before.dictionary, controls === before.controls];
    }, display)).toEqual([!commentsOnly, !commentsOnly]);
    await display.dispose();
    await expect(input).toHaveValue(draft);
    expect(await input.evaluate((field: HTMLTextAreaElement) => [field.selectionStart, field.selectionEnd]))
      .toEqual([3, 7]);
    await expect(target).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: '最近の変更' })).toBeFocused();
  });
}

test('switching viewers on the same record clears both drafts, old rows and the open summary', async ({ page }) => {
  const pane = await openPane(page, false);
  const input = pane.locator('textarea');
  await input.fill('internal draft');
  await pane.locator('input[value=participants]').check();
  await input.fill('public draft');
  await page.getByRole('button', { name: '最近の変更' }).click();
  await expect(page.getByRole('button', { name: '活動 1' })).toBeVisible();
  await pane.evaluate(el => {
    const timeline = el as TimelineKitElement;
    const h = window.__tk!;
    h.setEntries(h.entries.filter(e => e.id === 'evt_t2_comment_2'));
    timeline.setContext({ scope: timeline.context!.scope, viewerKey: 'second-viewer' });
  });
  await expect(page.locator('section[aria-label="最近の変更"]')).toHaveCount(0);
  await expect(pane.locator('[part~="entry"]')).toHaveCount(1);
  await expect(pane.locator('[part~="entry"]')).toContainText('前の日のコメント');
  await expect(input).toHaveValue('');
  expect(await pane.evaluate(el => (el as TimelineKitElement).getDraftState())).toEqual({ hasDraft: false, frozen: false });
});

test('a different summary access version discards the panel, rows and draft', async ({ page }) => {
  const pane = await openPane(page, false);
  await pane.locator('textarea').fill('private draft');
  await page.getByRole('button', { name: '最近の変更' }).click();
  await expect(page.getByRole('button', { name: '活動 1' })).toBeVisible();
  await page.evaluate(() => {
    const provider: HistoryProvider = window.__tk!.provider;
    const read = provider.getActivitySummary!;
    provider.getActivitySummary = async request => ({ ...await read(request), accessVersion: 'changed' });
  });
  await page.getByRole('button', { name: '再集計' }).click();
  await expect(page.locator('section[aria-label="最近の変更"]')).toHaveCount(0);
  await expect(pane.locator('[part~="entry"], textarea')).toHaveCount(0);
  expect(await pane.evaluate(el => (el as TimelineKitElement).getDraftState())).toEqual({ hasDraft: false, frozen: false });
});

test('a dismissed summary returns to its stable trigger at 200% zoom in forced colours', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' });
  const pane = await openPane(page, true);
  await page.evaluate(() => { document.documentElement.style.zoom = '2'; });
  const recent = page.getByRole('button', { name: '最近の変更' });
  await recent.press('Enter');
  const hit = page.getByRole('button', { name: '活動 1' });
  await hit.press('Enter');
  await expect(pane.locator('[part~="activity"]')).toBeFocused();
  await hit.press('Escape');
  await expect(hit).toHaveCount(0);
  await page.getByRole('button', { name: '元の表示に戻る' }).press('Enter');
  await expect(pane).toHaveAttribute('data-comments-only');
  await expect(recent).toBeFocused();
});
