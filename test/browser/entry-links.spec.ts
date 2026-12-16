import { expect, test } from '@playwright/test';
import type { TimelineKitElement } from '@timelinekit/element';
import { openFixture, waitForLoadedEntries } from './support/setup.js';

for (const kind of ['setupFunctional', 'setupElement'] as const) {
  test(`${kind} shares only host-approved visible entries in readonly mode`, async ({ page }) => {
    await openFixture(page);
    await page.evaluate(async kind => {
      const url = '/test/browser/support/page-harness.ts';
      const harness = await import(/* @vite-ignore */ url);
      Object.defineProperty(navigator, 'clipboard', { value: {
        writeText: async (text: string) => { document.body.dataset.copied = text; },
      } });
      await harness[kind]({
        readonly: true,
        entryActions: () => [{ id: 'edit', label: 'Edit', onSelect() {} }],
        createEntryUrl: (target: { entryId: string }) => {
          if (Object.keys(target).join() !== 'entryId') throw Error('unexpected data');
          if (target.entryId === 'evt_t2_comment_1') return location.origin + '/#public';
          if (target.entryId === 'evt_t2_internal_1') return 'https://user:secret@host.test/';
          return 'javascript:void(0)';
        },
      });
    }, kind);
    await waitForLoadedEntries(page, kind === 'setupElement' ? '#timeline-0' : '#host-0');
    await expect(page.locator('[part=entry-actions]')).toHaveCount(0);
    const copy = page.getByRole('button', { name: 'Copy link' });
    await expect(copy).toHaveCount(1);
    await copy.press('Enter');
    await expect(page.getByRole('button', { name: 'Link copied' })).toHaveCount(1);
    expect(await page.evaluate(() => document.body.dataset.copied)).toBe(new URL(page.url()).origin + '/#public');
    if (kind === 'setupElement') {
      await page.evaluate(() => {
        const element = window.__tk!.element as TimelineKitElement;
        element.createEntryUrl = () => { throw Error('unshareable'); };
      });
      await expect(page.locator('.entry-action')).toHaveCount(0);
    }
  });
}
