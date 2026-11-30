import { readFileSync } from 'node:fs';

import { test, expect } from './support/fixtures.js';

const INTERNAL = 'IT-INTERNAL-SECRET-1001';
const PARTICIPANT_MARKER = 'INC-PARTICIPANT-VISIBLE-1001';

type ListCapture = { raw: string; internalAudiences: number };

test.describe('I01 ITSM vertical slice without Nobita or Draflow', () => {
  test('participants plain post, internal non-disclosure, server actor, no external runtime', async ({
    env,
    page,
  }) => {
    const requests: string[] = [];
    page.on('request', (request) => requests.push(request.url()));

    const captures: ListCapture[] = [];
    page.on('response', (response) => {
      if (
        response.request().method() === 'GET' &&
        response.url().includes('/api/timeline?') &&
        response.status() === 200
      ) {
        void response
          .json()
          .then((value: unknown) => {
            const record = value as { entries?: { audience?: unknown }[] };
            const entries = Array.isArray(record.entries) ? record.entries : [];
            captures.push({
              raw: JSON.stringify(value),
              internalAudiences: entries.filter(
                (entry) => entry.audience === 'internal',
              ).length,
            });
          })
          .catch(() => {
            // Aborted responses are ignored; visible DOM and DB are the oracle.
          });
      }
    });

    await env.signIn(page, 'requester');
    await expect(page.getByText('メールや外部通知は送信しません')).toBeVisible();
    await expect(page.getByText(PARTICIPANT_MARKER, { exact: false })).toBeVisible();
    await expect(page.getByText(INTERNAL, { exact: false })).toHaveCount(0);

    await expect.poll(() => captures.length).toBeGreaterThan(0);
    for (const captured of captures) {
      expect(captured.internalAudiences).toBe(0);
      expect(captured.raw).not.toContain(INTERNAL);
    }

    const before = await env.refreshInfo();
    const text = `I01 利用者の追記\n二行目 <b>タグは文字</b> ${PARTICIPANT_MARKER}`;
    await page.locator('textarea.composer-text').fill(text);
    await expect(page.locator('input[type="radio"]')).toHaveCount(0);
    await expect(page.locator('.audience-static')).toContainText(
      '関係者向けコメント',
    );
    await page.locator('button.composer-submit').click();
    await expect(page.locator('p.submission-notice')).toContainText(
      'コメントを保存しました',
    );
    await expect(page.getByText('I01 利用者の追記', { exact: false })).toBeVisible();
    await expect(page.locator('#timeline-mount img')).toHaveCount(0);
    await expect(page.locator('#timeline-mount b')).toHaveCount(0);

    const afterPost = await env.refreshInfo();
    expect(afterPost.counts.entries).toBe((before.counts.entries ?? 0) + 1);
    const inserted = env.dbQuery<{
      audience: string;
      actor_json: string;
      content_json: string;
      recorded_at: string;
    }>(
      'SELECT audience, actor_json, content_json, recorded_at FROM timeline_entry WHERE content_json LIKE ?',
      '%I01 利用者の追記%',
    );
    expect(inserted).toHaveLength(1);
    expect(inserted[0]?.audience).toBe('participants');
    expect(inserted[0]?.actor_json).toContain('利用者B');
    expect(inserted[0]?.content_json).toContain('I01 利用者の追記');
    expect(inserted[0]?.content_json).toContain('二行目');
    expect(inserted[0]?.recorded_at).toMatch(/Z$/);

    // Agent sees the new participants comment and can add an internal note.
    await env.switchRole(page, 'agent');
    await expect(page.getByText(INTERNAL, { exact: false })).toBeVisible();
    await expect(page.getByText('I01 利用者の追記', { exact: false })).toBeVisible();

    const internalText = 'I01 内部追記 関係者には非開示の調査メモ';
    await page.locator('textarea.composer-text').fill(internalText);
    await expect(
      page.locator('input[type="radio"][value="internal"]'),
    ).toBeChecked();
    await page.locator('button.composer-submit').click();
    await expect(page.locator('p.submission-notice')).toContainText(
      'コメントを保存しました',
    );
    await expect(page.getByText(internalText, { exact: false })).toBeVisible();

    // Switching back to the requester re-fetches under the requester cookie.
    // The internal note is not in the DOM and not in the API response.
    const requesterCaptures: ListCapture[] = [];
    page.on('response', (response) => {
      if (
        response.request().method() === 'GET' &&
        response.url().includes('/api/timeline?') &&
        response.status() === 200
      ) {
        void response
          .json()
          .then((value: unknown) => {
            requesterCaptures.push({
              raw: JSON.stringify(value),
              internalAudiences: 0,
            });
          })
          .catch(() => {
            // Ignore aborted bodies.
          });
      }
    });
    await env.switchRole(page, 'requester');
    await expect(page.getByText(internalText, { exact: false })).toHaveCount(0);
    await expect(page.getByText(INTERNAL, { exact: false })).toHaveCount(0);
    await expect
      .poll(() => requesterCaptures.length)
      .toBeGreaterThan(0);
    for (const captured of requesterCaptures) {
      expect(captured.raw).not.toContain(internalText);
      expect(captured.raw).not.toContain('"audience":"internal"');
    }

    // No external asset/runtime: every request stays on the test-owned origin.
    const allowed = new Set([page.url().split('/apps/')[0]]);
    for (const url of requests) {
      if (url.startsWith('data:') || url.startsWith('blob:')) {
        continue;
      }
      const parsed = new URL(url, page.url());
      expect(allowed.has(parsed.origin)).toBe(true);
    }
    const resourceOrigins = await page.evaluate(() =>
      performance
        .getEntriesByType('resource')
        .map((entry) => new URL(entry.name).origin),
    );
    for (const origin of resourceOrigins) {
      expect(allowed.has(origin)).toBe(true);
    }

    // Static boundary: the workspace has no Nobita/Draflow dependency.
    const rootPackage = readFileSync('package.json', 'utf8');
    const lock = readFileSync('pnpm-lock.yaml', 'utf8');
    expect(rootPackage).not.toMatch(/nobita|draflow/i);
    expect(lock).not.toMatch(/nobita|draflow/i);
  });
});
