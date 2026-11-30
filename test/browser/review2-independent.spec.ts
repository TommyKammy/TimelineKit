/**
 * Review 2 — independent UI boundary checks (owner: flash-r2-independent).
 *
 * A separate browser fixture family (own scopes, entries, provider and copy
 * data) for UI-01 at access/viewer boundaries, plus the SDK-01 draft case
 * observed through the standard UI:
 *
 *  - ready + unresolved submission → access invalidation must not leave old
 *    rows, visible status, polite live-region copy, or a pending composer
 *    result from the old generation.
 *  - ready + unresolved submission → viewer switch must not lose the new
 *    context and must not replay old-generation announcements, while the new
 *    first fetch is pending or after it completes.
 *  - ready + local draft → filter that confirms a new accessVersion must
 *    discard the old-generation draft (SDK-01 draft A → filter B).
 *
 * The spec only uses the public embedding API plus public `part` names and
 * ARIA roles; it never imports internal DOM classes from the view.
 */
import { expect, test, type Page } from '@playwright/test';

import type { Scope } from '@timelinekit/core';
import type { TimelineInstance } from '@timelinekit/element';

type Review2Window = {
  __review2?: {
    instance: TimelineInstance;
    scopeB: Scope;
    resolveB: () => void;
    switchStarted: Promise<void> | null;
  };
};

declare global {
  interface Window {
    __review2?: Review2Window['__review2'];
  }
}

const MOUNT_SELECTOR = '[data-timelinekit-mount]';
const STATUS = '[part="status"]';
const ANNOUNCER = 'p[role="status"]';
const LIST_ROWS = '[part="list"] li';
const COMPOSER = '[part="composer"]';
const COMPOSER_TEXTAREA = '[part="composer"] textarea';
const SUBMIT_BUTTON = '[part="submit-button"]';
const PENDING_COPY = 'The host is still processing this comment.';

async function shadowText(page: Page): Promise<string> {
  return page.evaluate((selector) => {
    const mount = document.querySelector(selector);
    return mount?.shadowRoot?.textContent ?? '';
  }, MOUNT_SELECTOR);
}

async function mountTimeline(page: Page): Promise<void> {
  await page.goto('/test/browser/fixture.html');
  await page.evaluate(async () => {
    // Served by the test Vite server; a variable specifier keeps this browser
    // URL out of Node's module resolution during typecheck.
    const elementEntry = '/packages/element/src/index.ts';
    const mod = await import(/* @vite-ignore */ elementEntry);
    const scopeA = {
      tenantId: 'tenant-independent-ui',
      subject: { type: 'record', id: 'record-alpha' },
    };
    const scopeB = {
      tenantId: 'tenant-independent-ui',
      subject: { type: 'record', id: 'record-beta' },
    };
    const capabilities = {
      commentAudiences: ['participants'],
      maxCommentBytes: 16384,
    };
    const entry = (
      id: string,
      scope: typeof scopeA,
      summary: string,
      bodyText: string,
      recordedAt: string,
    ) => ({
      schemaVersion: 1 as const,
      id,
      scope,
      projectionVersion: 1,
      family: 'comment' as const,
      eventType: 'comment.created',
      recordedAt,
      audience: 'participants' as const,
      actor: { kind: 'user' as const, label: 'Independent UI Reviewer' },
      summary,
      source: { name: 'review2-independent-ui-fixture' },
      contentState: 'visible' as const,
      content: {
        kind: 'comment' as const,
        body: { format: 'plain' as const, text: bodyText },
      },
    });
    const pageA = {
      scope: scopeA,
      viewId: 'browser-view-alpha',
      accessVersion: 'browser-access-alpha',
      // Host registration order is newest first; timestamps are explicit and
      // descending so the fixture never relies on ID ordering.
      entries: [
        entry(
          'browser-entry-alpha',
          scopeA,
          'Alpha entry summary',
          'Alpha body text',
          '2026-02-04T09:10:11.000Z',
        ),
        entry(
          'browser-entry-gamma',
          scopeA,
          'Gamma entry summary',
          'Gamma body text',
          '2026-02-04T09:10:10.000Z',
        ),
      ],
      nextCursor: null,
      capabilities,
    };
    const pageB = {
      scope: scopeA,
      viewId: 'browser-view-beta',
      accessVersion: 'browser-access-beta',
      entries: [
        entry(
          'browser-entry-beta',
          scopeA,
          'Beta entry summary',
          'Beta body text',
          '2026-02-05T09:10:11.000Z',
        ),
      ],
      nextCursor: null,
      capabilities,
    };
    const pageBScope = {
      scope: scopeB,
      viewId: 'browser-view-beta',
      accessVersion: 'browser-access-beta',
      entries: [
        entry(
          'browser-entry-beta',
          scopeB,
          'Beta entry summary',
          'Beta body text',
          '2026-02-05T09:10:11.000Z',
        ),
      ],
      nextCursor: null,
      capabilities,
    };

    let resolveB: (() => void) | null = null;
    const deferredB = new Promise<void>((resolve) => {
      resolveB = resolve;
    });

    const provider = {
      list: (request: { scope: typeof scopeA; filter: { eventTypes?: readonly string[] } }) => {
        if ((request.filter.eventTypes ?? []).length > 0) {
          return Promise.resolve(pageB);
        }
        if (request.scope.subject.id === scopeB.subject.id) {
          return deferredB.then(() => pageBScope);
        }
        return Promise.resolve(pageA);
      },
      submitComment: async () => ({ status: 'pending' as const }),
      getSubmissionStatus: async () => ({ status: 'pending' as const }),
    };

    const host = document.createElement('div');
    document.body.append(host);
    const instance = mod.createTimeline(host, {
      provider,
      context: { scope: scopeA, viewerKey: 'browser-viewer-alpha' },
      createSubmissionId: () => 'browser-submission-independent-1',
      // Deterministic scheduler: pending stays pending, no ambient polling.
      submissionScheduler: {
        now: () => 0,
        setTimeout: () => 0,
        clearTimeout: () => undefined,
      },
    });
    window.__review2 = {
      instance,
      scopeB,
      resolveB: () => {
        resolveB?.();
      },
      switchStarted: null,
    };
  });

  await expect(page.locator(STATUS)).toContainText(
    'Showing 2 entries, newest first.',
  );
}

async function submitPendingComment(page: Page): Promise<void> {
  await page.locator(COMPOSER_TEXTAREA).fill('Independent browser pending comment');
  await page.locator(SUBMIT_BUTTON).click();
  await expect(page.locator(COMPOSER)).toContainText(PENDING_COPY);
  await expect(page.locator(ANNOUNCER)).toContainText(PENDING_COPY);
}

test.describe('UI-01 access/viewer boundary with a pending composer result', () => {
  test('direct access invalidation clears old-generation rows, status, live region and composer result', async ({
    page,
  }) => {
    await mountTimeline(page);
    await submitPendingComment(page);

    await page.evaluate(() => {
      window.__review2?.instance.controller.invalidate({ reason: 'access' });
    });

    await expect(page.locator(LIST_ROWS)).toHaveCount(0);
    await expect(page.locator(STATUS)).toHaveText('');
    // The single polite live region must not keep the old pending announcement.
    await expect(page.locator(ANNOUNCER)).toHaveText('');
    await expect(page.locator(COMPOSER)).not.toContainText(PENDING_COPY);
    await expect(page.getByRole('button', { name: 'Check status' })).toBeHidden();

    // The posting form may be removed with the discarded capability surface;
    // either way no old pending copy may remain inside the composer region.
    const text = await shadowText(page);
    expect(text).not.toContain('Alpha body text');
    expect(text).not.toContain('Gamma body text');
    expect(text).not.toContain('Independent browser pending comment');
    expect(text).not.toContain(PENDING_COPY);
  });

  test('viewer switch keeps the new context and never replays old-generation announcements', async ({
    page,
  }) => {
    await mountTimeline(page);
    await submitPendingComment(page);

    await page.evaluate(() => {
      const api = window.__review2;
      if (!api) {
        throw new Error('fixture missing');
      }
      api.switchStarted = api.instance.controller.setContext({
        scope: api.scopeB,
        viewerKey: 'browser-viewer-beta',
      });
    });

    // The new first fetch is still pending: no old row, status, live copy, or
    // pending composer result may survive the boundary.
    await expect(page.locator(STATUS)).toContainText('Loading activity.');
    await expect(page.locator(LIST_ROWS)).toHaveCount(0);
    await expect(page.locator(ANNOUNCER)).toHaveText('');
    await expect(page.locator(COMPOSER)).not.toContainText(PENDING_COPY);
    await expect(page.getByRole('button', { name: 'Check status' })).toBeHidden();

    await page.evaluate(() => {
      window.__review2?.resolveB();
    });
    await page.evaluate(async () => {
      await window.__review2?.switchStarted;
    });

    await expect(page.locator(STATUS)).toContainText(
      'Showing 1 entry, newest first.',
    );
    await expect(page.locator(LIST_ROWS)).toHaveCount(1);
    await expect(page.locator(LIST_ROWS)).toContainText('Beta body text');
    // The new generation announces its own status, not the old pending copy.
    await expect(page.locator(ANNOUNCER)).toContainText('Showing 1 entry');
    await expect(page.locator(ANNOUNCER)).not.toContainText(PENDING_COPY);
    await expect(page.getByRole('button', { name: 'Check status' })).toBeHidden();

    const text = await shadowText(page);
    expect(text).not.toContain('Alpha body text');
    expect(text).not.toContain('Gamma body text');
    expect(text).not.toContain(PENDING_COPY);
  });
});

test.describe('SDK-01 draft across a filter that changes the accessVersion', () => {
  test('discards the old-generation draft only after the filtered page confirms new access', async ({
    page,
  }) => {
    await mountTimeline(page);

    await page.locator(COMPOSER_TEXTAREA).fill('Draft typed under access alpha');
    await expect(page.locator(COMPOSER_TEXTAREA)).toHaveValue(
      'Draft typed under access alpha',
    );

    // The filtered first page reports accessVersion beta; the controller must
    // discard the old display/body and re-fetch under the new access context.
    await page.locator('select').selectOption('comment.created');

    await expect(page.locator(LIST_ROWS)).toHaveCount(1);
    await expect(page.locator(LIST_ROWS)).toContainText('Beta body text');
    await expect(page.locator(STATUS)).toContainText(
      'Showing 1 entry, newest first.',
    );
    // The draft belonged to the discarded access generation.
    await expect(page.locator(COMPOSER_TEXTAREA)).toHaveValue('');
    await expect(page.locator(COMPOSER)).not.toContainText(
      'Draft typed under access alpha',
    );

    const text = await shadowText(page);
    expect(text).not.toContain('Alpha body text');
    expect(text).not.toContain('Gamma body text');
  });
});
