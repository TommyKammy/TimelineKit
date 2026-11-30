import { test, expect } from './support/fixtures.js';

const PURCHASE_INTERNAL = 'BUDGET-SECRET-2001';
const PURCHASE_PARTICIPANT = 'PR-PARTICIPANT-VISIBLE-2001';
const INCIDENT_INTERNAL = 'IT-INTERNAL-SECRET-1001';

test.describe('I03 second subject.type on the same core and element', () => {
  test('purchase record reuses the same mount, composer, and authorization model', async ({
    env,
    page,
  }) => {
    const navigations: string[] = [];
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) {
        navigations.push(frame.url());
      }
    });
    await env.signIn(page, 'requester');

    // Record switching is controller.setContext on the same instance: the host
    // page does not reload and the standard mount stays a single node.
    await env.switchRecord(page, 'purchase');
    await expect(page.locator('#app-panel')).toHaveAttribute(
      'data-record-type',
      'purchase',
    );
    await expect(page.getByText(PURCHASE_PARTICIPANT, { exact: false })).toBeVisible();
    await expect(page.getByText('見積書を確認してください。', { exact: false })).toBeVisible();
    await expect(page.getByText(PURCHASE_INTERNAL, { exact: false })).toHaveCount(0);
    await expect(page.getByText(INCIDENT_INTERNAL, { exact: false })).toHaveCount(0);
    await expect(page.locator('#timeline-mount > [data-timelinekit-mount]')).toHaveCount(1);
    expect(navigations).toHaveLength(1);

    const before = await env.refreshInfo();
    const text = `I03 購買申請への追記 ${PURCHASE_PARTICIPANT}`;
    await page.locator('textarea.composer-text').fill(text);
    await page.locator('button.composer-submit').click();
    await expect(page.locator('p.submission-notice')).toContainText(
      'コメントを保存しました',
    );
    await expect(page.getByText(text, { exact: false })).toBeVisible();

    const after = await env.refreshInfo();
    expect(after.counts.entries).toBe((before.counts.entries ?? 0) + 1);
    const inserted = env.dbQuery<{
      audience: string;
      actor_json: string;
      scope: string;
    }>(
      'SELECT audience, actor_json, scope_key AS scope FROM timeline_entry WHERE content_json LIKE ?',
      '%I03 購買申請への追記%',
    );
    expect(inserted).toHaveLength(1);
    expect(inserted[0]?.audience).toBe('participants');
    expect(inserted[0]?.actor_json).toContain('利用者B');

    // Switching back to the incident does not leak purchase content and keeps
    // the same standard instance.
    await env.switchRecord(page, 'incident');
    await expect(page.getByText('見積書を確認してください。', { exact: false })).toHaveCount(0);
    await expect(page.getByText('調査を開始しました。', { exact: false })).toBeVisible();
    await expect(page.locator('#timeline-mount > [data-timelinekit-mount]')).toHaveCount(1);

    // The agent role on the purchase sees the internal note that the requester
    // did not receive. Nothing in core changes: the subject type is data.
    await env.switchRole(page, 'agent');
    await env.switchRecord(page, 'purchase');
    await expect(page.getByText(PURCHASE_INTERNAL, { exact: false })).toBeVisible();
    await expect(page.getByText(INCIDENT_INTERNAL, { exact: false })).toHaveCount(0);
    await expect(
      page.locator('input[type="radio"][value="internal"]'),
    ).toBeVisible();
  });
});
