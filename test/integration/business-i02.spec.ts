import { test, expect, refreshTimeline } from './support/fixtures.js';

const FILTER = '#timeline-mount select.filter-select';
const SUMMARIES = [
  '承認者Dが申請を承認しました。',
  '業務システムで申請の確定処理が完了しました。',
  '外部購買処理の完了を確認しました。',
];

test.describe('I02 approval, business commit, and external completion stay distinct', () => {
  test('three correlated events are displayed once and never re-executed by rendering', async ({
    env,
    page,
  }) => {
    await test.step('sign in and capture baseline', async () => {
      await env.signIn(page, 'agent');
    });
    const base = await env.refreshInfo();
    expect(base.business.externalEffects).toBe(0);

    const ingested = (await env.action('ingest-business-trio')) as {
      entryIds: string[];
      deduped: boolean[];
      externalEffects: number;
      correlationId: string;
    };
    expect(new Set(ingested.entryIds).size).toBe(3);
    expect(ingested.deduped).toEqual([false, false, false]);
    expect(ingested.externalEffects).toBe(1);
    expect(ingested.correlationId).toBe('CORR-PR-2001');

    const afterIngest = await env.refreshInfo();
    expect(afterIngest.counts.entries).toBe((base.counts.entries ?? 0) + 3);
    expect(afterIngest.business.ingestCalls).toBe(3);
    expect(afterIngest.business.sourceEventIds).toEqual([
      'business-approval-1',
      'business-commit-1',
      'business-fulfillment-1',
    ]);

    await test.step('refresh after trusted ingestion', async () => {
      await refreshTimeline(page);
      for (const summary of SUMMARIES) {
        await expect(page.getByText(summary, { exact: true })).toBeVisible();
      }
    });

    // The three meanings are distinguishable as separate event types. Each
    // filter returns exactly its own row.
    const filter = page.locator(FILTER);
    await expect(filter.locator('option')).toContainText([
      'すべての種別',
      '承認',
      'コメント',
      '外部完了',
      '業務確定',
      'レコード登録',
      '項目変更',
    ]);

    await test.step('filter each business event type', async () => {
    const filterCases = [
      ['approval.decided', SUMMARIES[0]!],
      ['operation.committed', SUMMARIES[1]!],
      ['fulfillment.completed', SUMMARIES[2]!],
    ] as const;
    for (const [eventType, summary] of filterCases) {
      // The element rebuilds filter options from the current retained range and
      // the selected filter, so return to "all" before choosing another type.
      await filter.selectOption('');
      await expect(page.getByText(SUMMARIES[0]!, { exact: true })).toBeVisible();
      await filter.selectOption(eventType);
      await expect(page.getByText(summary, { exact: true })).toBeVisible();
      for (const other of SUMMARIES) {
        if (other !== summary) {
          await expect(page.getByText(other, { exact: true })).toHaveCount(0);
        }
      }
    }
    await filter.selectOption('');
    for (const summary of SUMMARIES) {
      await expect(page.getByText(summary, { exact: true })).toBeVisible();
    }
    });

    // Opening a row's details delegates to the host; it does not execute a
    // business command.
    const approvalRow = page
      .locator('#timeline-mount [part~="entry"]')
      .filter({ hasText: SUMMARIES[0]! });
    await approvalRow.locator('button.details').click();
    await expect(page.locator('#entry-details')).toBeVisible();
    await expect(page.locator('#entry-details-id')).toContainText('項目ID:');

    await test.step('re-deliver the same source events', async () => {
    // Re-delivering the same source events is deduplicated, not re-executed.
    const redelivered = (await env.action('ingest-business-trio')) as {
      deduped: boolean[];
      externalEffects: number;
    };
    expect(redelivered.deduped).toEqual([true, true, true]);
    expect(redelivered.externalEffects).toBe(1);
    const afterRedelivery = await env.refreshInfo();
    expect(afterRedelivery.counts.entries).toBe(afterIngest.counts.entries);
    expect(afterRedelivery.business.externalEffects).toBe(1);
    expect(afterRedelivery.business.ingestCalls).toBe(6);

    await filter.selectOption('');
    await refreshTimeline(page);
    for (const summary of SUMMARIES) {
      await expect(page.getByText(summary, { exact: true })).toHaveCount(1);
    }

    const byType = env.dbQuery<{ event_type: string; n: number }>(
      `SELECT event_type, COUNT(*) AS n FROM timeline_entry
        WHERE event_type IN ('approval.decided', 'operation.committed', 'fulfillment.completed')
        GROUP BY event_type ORDER BY event_type`,
    );
    expect(byType).toEqual([
      { event_type: 'approval.decided', n: 1 },
      { event_type: 'fulfillment.completed', n: 1 },
      { event_type: 'operation.committed', n: 1 },
    ]);
    });

    // Restart the reference host on the same file. Rendering and refresh must
    // not recreate the three events or rerun the external effect.
    const beforeRestart = await env.refreshInfo();
    await test.step('restart the host and reload', async () => {
    await env.action('restart');
    await env.signIn(page, 'agent');
    for (const summary of SUMMARIES) {
      await expect(page.getByText(summary, { exact: true })).toHaveCount(1);
    }
    const afterRestart = await env.refreshInfo();
    expect(afterRestart.counts.entries).toBe(beforeRestart.counts.entries);
    expect(afterRestart.business.externalEffects).toBe(1);
    expect(afterRestart.business.ingestCalls).toBe(6);
    expect(afterRestart.business.sourceEventIds).toHaveLength(3);
    });
  });
});
