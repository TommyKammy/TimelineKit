import { expect, test, type Page } from '@playwright/test';
import type { TimelineEntry } from '@timelinekit/core';
import { openFixture, setupHarness, waitForLoadedEntries } from './support/setup.js';

const HOST = '#host-0';

const scope = {
  tenantId: 'tenant_t2',
  subject: { type: 'incident', id: 'INC-T2-001' },
};

const longText = `LONG-BODY-START ${'長文の本文です。'.repeat(900)} LONG-BODY-END`;

const longEntry: TimelineEntry = {
  schemaVersion: 1,
  id: 'evt_long_disclosure',
  scope,
  projectionVersion: 1,
  family: 'comment',
  eventType: 'comment.created',
  recordedAt: '2026-11-30T05:30:00.000Z',
  audience: 'participants',
  actor: { kind: 'user', id: 'user_b', label: '利用者B' },
  summary: '長文コメント',
  source: { name: 'itsm-host' },
  contentState: 'visible',
  content: {
    kind: 'comment',
    body: { format: 'plain', text: longText },
  },
};

async function deepActiveIs(page: Page, selector: string): Promise<boolean> {
  return page.evaluate((target) => {
    let active: Element | null = document.activeElement;
    for (;;) {
      const shadow = active?.shadowRoot;
      if (shadow?.activeElement) {
        active = shadow.activeElement;
        continue;
      }
      break;
    }
    const host = document.querySelector('#host-0 [data-timelinekit-mount]');
    const expected = host?.shadowRoot?.querySelector(target) ?? null;
    return active !== null && active === expected;
  }, selector);
}

test.describe('T4 long-body disclosure position', () => {
  test('expanding and collapsing keeps the focused toggle in place and in the viewport', async ({
    page,
  }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', { entries: [longEntry] });
    await waitForLoadedEntries(page);

    const toggle = page.locator(`${HOST} button.body-toggle`);
    const body = page.locator(`${HOST} p.body`);
    await expect(toggle).toHaveText('Show full text');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(body).not.toHaveText(longText);

    const collapsed = await page.evaluate(() => {
      const host = document.querySelector('#host-0 [data-timelinekit-mount]');
      const root = host?.shadowRoot;
      const button = root?.querySelector('button.body-toggle');
      const paragraph = root?.querySelector('p.body');
      const controls = button?.getAttribute('aria-controls') ?? '';
      return {
        toggleTop: button?.getBoundingClientRect().top ?? null,
        bodyTop: paragraph?.getBoundingClientRect().top ?? null,
        controls,
        bodyId: paragraph?.id ?? '',
        previewChars: Array.from(paragraph?.textContent ?? '').length,
      };
    });
    expect(collapsed.toggleTop).not.toBeNull();
    expect(collapsed.bodyTop).not.toBeNull();
    expect(collapsed.toggleTop!).toBeLessThan(collapsed.bodyTop!);
    expect(collapsed.controls).toBe(collapsed.bodyId);
    expect(collapsed.previewChars).toBeLessThanOrEqual(2000);

    // Activate through the keyboard so WebKit's macOS click-on-button focus
    // policy does not decide whether this regression is observable.
    await toggle.focus();
    await page.keyboard.press('Enter');
    await expect(body).toHaveText(longText);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(toggle).toHaveText('Show less');
    expect(await deepActiveIs(page, 'button.body-toggle')).toBe(true);

    const expanded = await page.evaluate(() => {
      const host = document.querySelector('#host-0 [data-timelinekit-mount]');
      const root = host?.shadowRoot;
      const button = root?.querySelector('button.body-toggle');
      const paragraph = root?.querySelector('p.body');
      const box = button?.getBoundingClientRect();
      return {
        toggleTop: box?.top ?? null,
        toggleBottom: box?.bottom ?? null,
        bodyHeight: paragraph?.getBoundingClientRect().height ?? null,
        scrollY: window.scrollY,
        innerHeight: window.innerHeight,
      };
    });
    // The full text is taller than the viewport; in the old order the focused
    // toggle moved below the text and left the viewport.
    expect(expanded.bodyHeight!).toBeGreaterThan(expanded.innerHeight);
    expect(expanded.toggleTop).not.toBeNull();
    expect(expanded.toggleTop!).toBeGreaterThanOrEqual(0);
    expect(expanded.toggleBottom!).toBeLessThanOrEqual(expanded.innerHeight);
    expect(expanded.scrollY).toBe(0);
    const expandedBox = await toggle.boundingBox();
    expect(expandedBox).not.toBeNull();
    expect(Math.abs(expandedBox!.y - collapsed.toggleTop!)).toBeLessThanOrEqual(1);

    await page.keyboard.press('Enter');
    await expect(body).not.toHaveText(longText);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toHaveText('Show full text');
    expect(await deepActiveIs(page, 'button.body-toggle')).toBe(true);
    const collapsedAgain = await page.evaluate(() => {
      const host = document.querySelector('#host-0 [data-timelinekit-mount]');
      const button = host?.shadowRoot?.querySelector('button.body-toggle');
      const box = button?.getBoundingClientRect();
      return {
        top: box?.top ?? null,
        bottom: box?.bottom ?? null,
        scrollY: window.scrollY,
        innerHeight: window.innerHeight,
      };
    });
    expect(collapsedAgain.top!).toBeGreaterThanOrEqual(0);
    expect(collapsedAgain.bottom!).toBeLessThanOrEqual(collapsedAgain.innerHeight);
    expect(collapsedAgain.scrollY).toBe(0);
  });
});
