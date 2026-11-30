import { test, expect, refreshTimeline, trackTimelinePages } from './support/fixtures.js';

const INTERNAL = 'IT-INTERNAL-SECRET-1001';

test.describe('A04 access invalidation and viewer switch during a late request', () => {
  test('revoking internal access discards old DOM, draft, and a delayed page response', async ({
    env,
    page,
  }) => {
    await env.signIn(page, 'agent');
    await expect(page.getByText(INTERNAL, { exact: false })).toBeVisible();

    const draft = 'A04 権限失効前の内部下書き';
    await page.locator('textarea.composer-text').fill(draft);
    await expect(
      page.locator('input[type="radio"][value="internal"]'),
    ).toBeChecked();

    const tracked = trackTimelinePages(page);

    // Arm only the next list response. It is computed by the host immediately,
    // then delivered late by the test bridge.
    await env.action('delay-next-list', { delayMs: 1_200 });
    const requestStarted = page.waitForRequest(
      (request) =>
        request.method() === 'GET' && request.url().includes('/api/timeline?'),
      { timeout: 5_000 },
    );
    await refreshTimeline(page);
    await requestStarted;

    // Revoke internal read while the response is still in flight. The trusted
    // control broadcasts a same-origin SSE notification.
    await env.action('set-access', {
      role: 'agent',
      record: 'incident',
      read: ['participants'],
      comment: ['participants', 'internal'],
      viewResults: true,
    });

    // Immediate discard: the old DOM and the internal draft are gone before the
    // delayed response can arrive.
    await expect(page.locator('#timeline-mount .internal')).toHaveCount(0);
    await expect(page.getByText(INTERNAL, { exact: false })).toHaveCount(0);
    await expect(page.locator('textarea.composer-text')).toHaveValue('');
    await expect(page.locator('#app-status')).toContainText('権限が変更された');

    // Wait past the armed delay. The stale response must never revive content.
    await page.waitForTimeout(1_600);
    await expect(page.getByText(INTERNAL, { exact: false })).toHaveCount(0);
    await expect(page.locator('#timeline-mount .internal')).toHaveCount(0);
    await expect(page.locator('textarea.composer-text')).toHaveValue('');

    // The final authorized page excludes internal rows at the SQL level; no
    // response captured after the delay may contain the internal marker.
    await expect
      .poll(() => tracked.pages.length, { timeout: 10_000 })
      .toBeGreaterThan(0);
    for (const captured of tracked.pages) {
      expect(captured.raw).not.toContain(INTERNAL);
      expect(captured.audienceInternals).toBe(0);
    }

    const info = await env.refreshInfo();
    const incidentGrant = info.grants.agent.find(
      (grant) => grant.record === 'incident',
    );
    expect(incidentGrant?.read).toEqual(['participants']);
  });

  test('switching viewer while an old page response is delayed cannot revive it', async ({
    env,
    page,
  }) => {
    await env.signIn(page, 'agent');
    await expect(page.getByText(INTERNAL, { exact: false })).toBeVisible();

    await env.action('delay-next-list', { delayMs: 1_000 });
    const requestStarted = page.waitForRequest(
      (request) =>
        request.method() === 'GET' && request.url().includes('/api/timeline?'),
      { timeout: 5_000 },
    );
    await refreshTimeline(page);
    await requestStarted;

    // This logs in as another viewer and re-creates the standard view. The old
    // request is started under the old cookie; its response arrives later.
    await env.switchRole(page, 'requester');
    await expect(page.locator('#app-panel')).toHaveAttribute(
      'data-viewer-key',
      'viewer_requester_b',
    );
    await expect(page.getByText(INTERNAL, { exact: false })).toHaveCount(0);
    await page.waitForTimeout(1_400);
    await expect(page.getByText(INTERNAL, { exact: false })).toHaveCount(0);
    await expect(page.locator('#timeline-mount .internal')).toHaveCount(0);
    await expect(
      page.getByText('画面が固まって操作できません。', { exact: false }),
    ).toBeVisible();
  });

  test('a delayed login cannot re-authenticate after sign-out', async ({
    env,
    page,
  }) => {
    await env.signIn(page, 'agent');
    await expect(page.getByText(INTERNAL, { exact: false })).toBeVisible();

    // The host role switch discards the old timeline immediately, then waits
    // for the login. Sign-out during that wait invalidates the attempt.
    await env.action('delay-next-login', { delayMs: 900 });
    await page.selectOption('#role-select', 'requester');
    await page.locator('#switch-role-button').click();

    // Old secret DOM is already gone while the login is in flight.
    await expect(page.getByText(INTERNAL, { exact: false })).toHaveCount(0);
    await expect(page.locator('#timeline-mount [part~="entry"]')).toHaveCount(0);
    await page.locator('#signout-button').click();

    await expect(page.locator('#signin-panel')).toBeVisible();
    await expect(page.locator('#app-panel')).toBeHidden();
    await expect(page.locator('#app-status')).toHaveCount(1);

    // After the delayed response resolves, the UI must remain signed out and
    // must not start the requester timeline on its own.
    await page.waitForTimeout(1_400);
    await expect(page.locator('#signin-panel')).toBeVisible();
    await expect(page.locator('#app-panel')).toBeHidden();
    await expect(page.locator('#role-buttons button[data-role="agent"]')).toBeEnabled();
    await expect(page.locator('#timeline-mount [part~="entry"]')).toHaveCount(0);
  });

  test('two rapid sign-in clicks are serialized to the first role', async ({
    env,
    page,
  }) => {
    await page.goto(env.appUrl);
    await env.action('delay-next-login', { delayMs: 600 });

    // Dispatch both clicks synchronously; the second must be ignored while the
    // first login is in flight.
    await page.evaluate(() => {
      const buttons = document.querySelectorAll<HTMLButtonElement>(
        '#role-buttons button[data-role]',
      );
      const agent = [...buttons].find(
        (button) => button.dataset.role === 'agent',
      );
      const requester = [...buttons].find(
        (button) => button.dataset.role === 'requester',
      );
      agent?.click();
      requester?.click();
    });

    await expect(page.locator('#app-panel')).toBeVisible();
    await expect(page.locator('#app-panel')).toHaveAttribute(
      'data-viewer-key',
      'viewer_agent_a',
    );
    await expect(page.locator('#app-panel')).toHaveAttribute('data-role', 'agent');
    await expect(page.getByText('画面が固まって操作できません。', { exact: false })).toBeVisible();
  });
});
