import { test, expect } from './support/fixtures.js';

type StatusBody = {
  status?: string;
  receipt?: {
    submissionId?: string;
    entryId?: string;
    projection?: string;
  };
};

function submissionStatuses(page: import('@playwright/test').Page): {
  bodies: StatusBody[];
} {
  const bodies: StatusBody[] = [];
  page.on('response', (response) => {
    if (
      response.request().method() !== 'GET' ||
      !response.url().includes('/api/timeline/submissions/') ||
      response.status() !== 200
    ) {
      return;
    }
    void response
      .json()
      .then((value: unknown) => {
        bodies.push(value as StatusBody);
      })
      .catch(() => {
        // A failed body read is reported by the notice assertions instead.
      });
  });
  return { bodies };
}

async function submitPlain(
  page: import('@playwright/test').Page,
  text: string,
): Promise<void> {
  await page.locator('textarea.composer-text').fill(text);
  await expect(page.locator('button.composer-submit')).toBeEnabled();
  await page.locator('button.composer-submit').click();
}

test.describe('C04 / C06 commit with a lost HTTP response', () => {
  test('C04: unknown after commit, same submission lookup returns the original receipt', async ({
    env,
    page,
  }) => {
    await env.signIn(page, 'requester');
    const text = 'C04 応答喪失後も1件だけ保存されるコメント';
    const before = await env.refreshInfo();
    const statuses = submissionStatuses(page);
    const postUrls: string[] = [];
    page.on('request', (request) => {
      if (
        request.method() === 'POST' &&
        request.url().endsWith('/api/timeline/comments')
      ) {
        postUrls.push(request.url());
      }
    });
    let statusUrl = '';
    page.on('request', (request) => {
      if (request.url().includes('/api/timeline/submissions/')) {
        statusUrl = request.url();
      }
    });

    await env.action('arm-drop-response', { armed: true });
    const submitStarted = page.waitForRequest(
      (request) =>
        request.method() === 'POST' &&
        request.url().endsWith('/api/timeline/comments'),
      { timeout: 5_000 },
    );
    await submitPlain(page, text);
    await submitStarted;

    // The reference host committed, then the socket lost the response.
    await expect(page.locator('p.submission-notice')).toContainText(
      '確認できません',
    );
    await expect(page.locator('button.composer-resolve')).toBeVisible();
    await expect(page.locator('button.composer-retry')).toBeVisible();

    const afterDrop = await env.refreshInfo();
    expect(afterDrop.counts.entries).toBe((before.counts.entries ?? 0) + 1);
    expect(afterDrop.counts.submissions).toBe(
      (before.counts.submissions ?? 0) + 1,
    );
    expect(afterDrop.counters.submit).toBe(1);
    expect(afterDrop.counters.status).toBe(0);

    const dbEntries = env.dbQuery<{ n: number; entry_id: string }>(
      'SELECT COUNT(*) AS n, MIN(entry_id) AS entry_id FROM timeline_entry WHERE content_json LIKE ?',
      `%${text}%`,
    );
    expect(dbEntries[0]?.n).toBe(1);
    const originalEntryId = dbEntries[0]!.entry_id;

    // Lookup with the same in-memory submission ID. The browser never sends a
    // new ID automatically; one POST was made in total.
    await page.locator('button.composer-resolve').click();
    await expect(page.locator('p.submission-notice')).toContainText(
      'コメントを保存しました',
    );
    await expect(page.getByText(text, { exact: false })).toBeVisible();

    const afterResolve = await env.refreshInfo();
    expect(afterResolve.counts.entries).toBe(afterDrop.counts.entries);
    expect(afterResolve.counts.submissions).toBe(afterDrop.counts.submissions);
    expect(afterResolve.counters.submit).toBe(1);
    expect(afterResolve.counters.status).toBe(1);

    await expect.poll(() => statuses.bodies.length).toBeGreaterThan(0);
    const committed = statuses.bodies.at(-1);
    expect(committed?.status).toBe('committed');
    expect(committed?.receipt?.entryId).toBe(originalEntryId);
    expect(committed?.receipt?.projection).toBe('ready');

    // Exactly one POST was attempted; the lookup used the original ID that the
    // database bound to the committed entry. A successful refresh must keep the
    // committed terminal visible (host accessVersion fix).
    expect(postUrls).toHaveLength(1);
    const submissionRows = env.dbQuery<{ submission_id: string }>(
      'SELECT submission_id FROM timeline_submission WHERE entry_id = ?',
      originalEntryId,
    );
    expect(submissionRows).toHaveLength(1);
    expect(statusUrl).toContain(
      encodeURIComponent(submissionRows[0]!.submission_id),
    );
    await expect(page.locator('#app-panel')).toHaveAttribute(
      'data-submission-phase',
      'committed',
    );
    await page.waitForTimeout(400);
    await expect(page.locator('p.submission-notice')).toContainText(
      'コメントを保存しました',
    );
  });

  test('C06: result lookup survives losing only the posting permission', async ({
    env,
    page,
  }) => {
    await env.signIn(page, 'requester');
    const text = 'C06 投稿権限だけを失った後の照会コメント';
    const before = await env.refreshInfo();
    const statuses = submissionStatuses(page);
    let postCount = 0;
    page.on('request', (request) => {
      if (
        request.method() === 'POST' &&
        request.url().endsWith('/api/timeline/comments')
      ) {
        postCount += 1;
      }
    });

    await env.action('arm-drop-response', { armed: true });
    await submitPlain(page, text);
    await expect(page.locator('p.submission-notice')).toContainText(
      '確認できません',
    );
    await expect(page.locator('button.composer-resolve')).toBeVisible();

    // Posting is revoked without a pushed access notification, so the client
    // still holds the unresolved submission. Result viewing stays allowed.
    await env.action('set-access', {
      role: 'requester',
      record: 'incident',
      read: ['participants'],
      comment: [],
      viewResults: true,
      notify: false,
    });

    await page.locator('button.composer-resolve').click();
    await expect.poll(() => statuses.bodies.length).toBeGreaterThan(0);
    expect(statuses.bodies.at(-1)?.status).toBe('committed');
    expect(postCount).toBe(1);

    // The ACL change legitimately advances the disclosure context and the
    // element discards the old composer surface. The acceptance is that the
    // result receipt was recoverable after losing only the posting permission;
    // the refreshed capabilities no longer offer posting, so the form is gone
    // and no retry/repost path is presented.
    await expect(page.locator('textarea.composer-text')).toBeHidden();
    await expect(page.locator('button.composer-submit')).toBeHidden();

    const after = await env.refreshInfo();
    expect(after.counts.entries).toBe((before.counts.entries ?? 0) + 1);
    expect(after.counts.submissions).toBe(
      (before.counts.submissions ?? 0) + 1,
    );
    expect(after.counters.submit).toBe(1);
    expect(after.counters.status).toBe(1);
    const requesterGrant = after.grants.requester.find(
      (grant) => grant.record === 'incident',
    );
    expect(requesterGrant?.comment).toEqual([]);
    expect(requesterGrant?.viewResults).toBe(true);
  });
});
