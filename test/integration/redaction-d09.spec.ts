import { test, expect, refreshTimeline, trackTimelinePages } from './support/fixtures.js';

const INTERNAL = 'IT-INTERNAL-SECRET-1001';

type EntryRow = {
  entry_id: string;
  content_state: string;
  content_json: string | null;
  summary: string;
  projection_version: number;
  actor_json: string;
};

test.describe('D09 refresh after redaction and access revocation', () => {
  test('replaces the latest projection, then hides an exists-not-disclosed row', async ({
    env,
    page,
  }) => {
    await env.signIn(page, 'agent');
    await expect(page.getByText(INTERNAL, { exact: false })).toBeVisible();

    const internalEntryId = env.info.seedEntryIds.incidentAgentInternal;
    if (typeof internalEntryId !== 'string') {
      throw new Error('seed internal entry id is missing');
    }
    const before = await env.refreshInfo();
    expect(before.counts.restricted).toBe(0);

    // 1. Host redacts the current projection. The row itself stays disclosed.
    const redacted = (await env.action('redact-entry', {
      record: 'incident',
      entryId: internalEntryId,
      mode: 'redacted',
    })) as { updated: boolean; projectionVersion: number };
    expect(redacted.updated).toBe(true);
    expect(redacted.projectionVersion).toBe(2);

    await refreshTimeline(page);
    await expect(page.getByText(INTERNAL, { exact: false })).toHaveCount(0);
    await expect(page.getByText('内容は非表示です')).toBeVisible();

    const afterRedact = await env.refreshInfo();
    expect(afterRedact.counts.entries).toBe(before.counts.entries);
    expect(afterRedact.counts.restricted).toBe(1);

    // Direct DB evidence: the disclosure projection no longer contains the old
    // body or a secret in summary/actor; the row is soft-deleted, not physically
    // removed.
    const rows = env.dbQuery<EntryRow>(
      'SELECT entry_id, content_state, content_json, summary, projection_version, actor_json FROM timeline_entry WHERE entry_id = ?',
      internalEntryId,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.content_state).toBe('redacted');
    expect(rows[0]?.content_json).toBeNull();
    expect(rows[0]?.projection_version).toBe(2);
    expect(rows[0]?.summary).not.toContain(INTERNAL);
    expect(rows[0]?.actor_json).not.toContain(INTERNAL);

    // 2. The audience grant is revoked. The row disappears from the SQL result
    // entirely (no placeholder, no count hint) on the next refresh.
    const tracked = trackTimelinePages(page);
    await env.action('set-access', {
      role: 'agent',
      record: 'incident',
      read: ['participants'],
      comment: ['participants', 'internal'],
      viewResults: true,
      notify: false,
    });
    await refreshTimeline(page);
    await expect
      .poll(() => tracked.pages.length, { timeout: 10_000 })
      .toBeGreaterThan(0);

    await expect(page.getByText('内容は非表示です')).toHaveCount(0);
    await expect(page.getByText(INTERNAL, { exact: false })).toHaveCount(0);
    const incidentPages = tracked.pages.filter((captured) =>
      captured.raw.includes('"type":"incident"'),
    );
    expect(incidentPages.length).toBeGreaterThan(0);
    for (const captured of incidentPages) {
      expect(captured.raw).not.toContain(internalEntryId);
      expect(captured.raw).not.toContain(INTERNAL);
    }
    const incidentEntries = (
      incidentPages.at(-1)?.entries as { scope?: { subject?: { type?: string } } }[]
    ).filter((entry) => entry.scope?.subject?.type === 'incident');
    expect(incidentEntries.length).toBe(4);

    // The internal row still exists for the host (dedup/audit is not deleted);
    // it is simply not part of this viewer's authorized SQL result.
    const still = env.dbQuery<EntryRow>(
      'SELECT entry_id, content_state FROM timeline_entry WHERE entry_id = ?',
      internalEntryId,
    );
    expect(still).toHaveLength(1);
    expect(still[0]?.content_state).toBe('redacted');

    // Another refresh must not restore the old content or execute business work.
    const countersBefore = (await env.refreshInfo()).business;
    await refreshTimeline(page);
    await page.waitForTimeout(500);
    await expect(page.getByText('内容は非表示です')).toHaveCount(0);
    const countersAfter = (await env.refreshInfo()).business;
    expect(countersAfter.externalEffects).toBe(countersBefore.externalEffects);
    expect(countersAfter.ingestCalls).toBe(countersBefore.ingestCalls);
  });
});
