import { mkdirSync } from 'node:fs';

import { test, expect, SCREENSHOT_DIR, refreshTimeline } from './support/fixtures.js';

test.describe('integration screenshots for host review', () => {
  test.beforeAll(() => {
    mkdirSync(SCREENSHOT_DIR, { recursive: true });
  });

  test('captures agent, requester, purchase, dark, and 320px evidence', async ({
    env,
    page,
    browserName,
  }) => {
    test.skip(
      browserName !== 'chromium',
      'screenshots are captured on Chromium only',
    );
    test.setTimeout(60_000);

    await env.signIn(page, 'agent');
    await expect(
      page.getByText('IT-INTERNAL-SECRET-1001', { exact: false }),
    ).toBeVisible();
    await page.screenshot({
      path: `${SCREENSHOT_DIR}/integration-agent-incident-light.png`,
      fullPage: true,
      animations: 'disabled',
    });

    await page.emulateMedia({ colorScheme: 'dark' });
    await page.screenshot({
      path: `${SCREENSHOT_DIR}/integration-agent-incident-dark.png`,
      fullPage: true,
      animations: 'disabled',
    });
    await page.emulateMedia({ colorScheme: 'light' });

    await env.switchRole(page, 'requester');
    await expect(
      page.getByText('INC-PARTICIPANT-VISIBLE-1001', { exact: false }),
    ).toBeVisible();
    await expect(
      page.getByText('IT-INTERNAL-SECRET-1001', { exact: false }),
    ).toHaveCount(0);
    await page.screenshot({
      path: `${SCREENSHOT_DIR}/integration-requester-incident-light.png`,
      fullPage: true,
      animations: 'disabled',
    });

    await env.switchRecord(page, 'purchase');
    await expect(
      page.getByText('PR-PARTICIPANT-VISIBLE-2001', { exact: false }),
    ).toBeVisible();
    await page.screenshot({
      path: `${SCREENSHOT_DIR}/integration-requester-purchase-light.png`,
      fullPage: true,
      animations: 'disabled',
    });

    // A second subject type with the internal-note role, for comparison.
    await env.switchRole(page, 'agent');
    await expect(
      page.getByText('BUDGET-SECRET-2001', { exact: false }),
    ).toBeVisible();
    await refreshTimeline(page);
    await page.screenshot({
      path: `${SCREENSHOT_DIR}/integration-agent-purchase-light.png`,
      fullPage: true,
      animations: 'disabled',
    });

    await page.setViewportSize({ width: 320, height: 900 });
    await env.switchRecord(page, 'incident');
    await env.switchRole(page, 'requester');
    await expect(
      page.getByText('INC-PARTICIPANT-VISIBLE-1001', { exact: false }),
    ).toBeVisible();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    await page.screenshot({
      path: `${SCREENSHOT_DIR}/integration-requester-incident-320.png`,
      fullPage: true,
      animations: 'disabled',
    });
  });
});
