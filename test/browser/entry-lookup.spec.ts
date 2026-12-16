import { expect, test } from '@playwright/test';
import type { TimelineInstance, TimelineKitElement } from '../../packages/element/src/index.js';
import { openFixture, setupHarness, waitForLoadedEntries } from './support/setup.js';

test('functional lookup drops rows immediately on access invalidation', async ({ page }) => {
  await openFixture(page);
  await setupHarness(page, 'setupFunctional');
  await waitForLoadedEntries(page);
  expect(await page.evaluate(() => {
    const { instance } = (window as unknown as { __tk: { instance: TimelineInstance } }).__tk;
    const id = 'evt_t2_comment_1';
    const row = instance.findVisibleEntry(id);
    const mounted = row?.isConnected;
    instance.controller.invalidate({ reason: 'access' });
    return [mounted, row?.isConnected, instance.findVisibleEntry(id) === null];
  })).toEqual([true, false, true]);
});

test('lookup distinguishes identical comments without exposing ids or restricted rows', async ({ page }) => {
  await openFixture(page);
  const base = {
    schemaVersion: 1, projectionVersion: 1, family: 'comment', eventType: 'comment.created',
    scope: { tenantId: 'tenant_t2', subject: { type: 'incident', id: 'INC-T2-001' } },
    audience: 'participants', recordedAt: '2026-11-30T05:30:00.000Z',
    actor: { kind: 'user', id: 'a', label: 'Alice' }, summary: 'Comment', source: { name: 'host' },
  };
  const content = { kind: 'comment', body: { format: 'plain', text: '確認しました' } };
  await setupHarness(page, 'setupElement', {
    readonly: true,
    entries: [
      { ...base, id: 'first-id', contentState: 'visible', content },
      { ...base, id: 'second-id', actor: { kind: 'user', id: 'b', label: 'Bob' }, contentState: 'visible', content },
      { ...base, id: 'deleted-id', contentState: 'deleted' },
    ],
  });
  const host = page.locator('#timeline-0');
  await expect(host.locator('[part~="comment"]')).toHaveCount(3);
  expect(await host.evaluate((node) => {
    const el = node as TimelineKitElement;
    const bob = el.findVisibleEntry('second-id');
    const result = {
      correct: bob?.textContent?.includes('Bob'),
      distinct: bob !== el.findVisibleEntry('first-id'),
      exposed: el.shadowRoot!.innerHTML.includes('second-id'),
      deleted: el.findVisibleEntry('deleted-id') === null,
      missing: el.findVisibleEntry('unknown') === null,
    };
    el.destroy();
    return { ...result, destroyed: el.findVisibleEntry('second-id') === null };
  })).toEqual({ correct: true, distinct: true, exposed: false, deleted: true, missing: true, destroyed: true });
});
