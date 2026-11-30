import { test, expect } from './support/fixtures.js';

test.describe('integration example smoke', () => {
  test('signs in as the agent and renders the seeded incident history', async ({
    env,
    page,
  }) => {
    await env.signIn(page, 'agent');

    await expect(page.locator('#app-panel')).toHaveAttribute(
      'data-viewer-key',
      'viewer_agent_a',
    );
    await expect(page.locator('#app-panel')).toHaveAttribute(
      'data-record-type',
      'incident',
    );
    await expect(page.locator('#signin-panel')).toBeHidden();

    // Participants, internal note, change, and activity are authorized.
    await expect(
      page.getByText('IT-INTERNAL-SECRET-1001', { exact: false }),
    ).toBeVisible();
    await expect(
      page.getByText('画面が固まって操作できません。', { exact: false }),
    ).toBeVisible();
    await expect(
      page.getByText('状態・優先度・担当者を変更しました。'),
    ).toBeVisible();
    await expect(page.locator('textarea.composer-text')).toBeVisible();
    await expect(
      page.locator('input[type="radio"][value="internal"]'),
    ).toBeVisible();
  });

  test('requester never receives internal rows or internal content', async ({
    env,
    page,
  }) => {
    await env.signIn(page, 'requester');

    await expect(page.locator('#app-panel')).toHaveAttribute(
      'data-viewer-key',
      'viewer_requester_b',
    );
    await expect(
      page.getByText('画面が固まって操作できません。', { exact: false }),
    ).toBeVisible();
    await expect(
      page.getByText('IT-INTERNAL-SECRET-1001', { exact: false }),
    ).toHaveCount(0);
    await expect(page.locator('#app-panel [part~="entry"].internal')).toHaveCount(
      0,
    );
    await expect(
      page.locator('input[type="radio"][value="internal"]'),
    ).toHaveCount(0);
    await expect(page.locator('textarea.composer-text')).toBeVisible();
  });
});
