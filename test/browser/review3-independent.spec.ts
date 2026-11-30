/**
 * Review 3 — independent long-timer browser probe (owner: c-independent).
 *
 * C5 keeps the logical `retryAfterMs` deadline while splitting the native
 * `setTimeout` call into platform-safe chunks. This finite probe does not wait
 * 24.8 days and does not measure heap or timer internals:
 *
 *  - the standard composer's native cooldown for `retryAfterMs = 2**31` must
 *    still be disabled tens of milliseconds later (baseline released it in
 *    about 0-2 ms);
 *  - the standard browser scheduler must not issue an automatic status lookup
 *    in that same window;
 *  - terminal/context/destroy paths must release or abandon the long cooldown
 *    without stale callbacks or page errors.
 *
 * The spec mounts the real functional entry from the Vite-served workspace. It
 * is run by the administrator on all engines; the author did not execute a
 * browser here.
 */
import { expect, test, type Page } from '@playwright/test';

const HOST = '[data-timelinekit-mount]';
const TEXTAREA = `${HOST} textarea.composer-text`;
const SUBMIT = `${HOST} button.composer-submit`;
const RESOLVE = `${HOST} button.composer-resolve`;
const NOTICE = `${HOST} p.submission-notice`;
const ENTRY = `${HOST} [part~="entry"]`;

type ProbeMode = 'noop-scheduler' | 'standard-scheduler';

type ProbeState = {
  readonly instance: {
    controller: {
      getState(): {
        phase: string;
        context: { scope: { subject: { id: string } } };
        submission: { phase: string; checking: boolean; retryAfterMs: number | null };
      };
      resolveSubmission(): Promise<void>;
      setContext(context: {
        scope: { tenantId: string; subject: { type: string; id: string } };
        viewerKey: string;
      }): Promise<void>;
    };
    destroy(): void;
  };
  readonly scopeB: { tenantId: string; subject: { type: string; id: string } };
  readonly submitCalls: unknown[];
  readonly statusCalls: unknown[];
  readonly resolveSubmit: (value: unknown) => void;
  readonly resolveStatus: (value: unknown) => void;
};

declare global {
  interface Window {
    __review3?: ProbeState;
  }
}

type MountOptions = {
  readonly mode: ProbeMode;
  readonly scopeSubjectId?: string;
};

async function mountProbe(page: Page, options: MountOptions): Promise<void> {
  await page.goto('/test/browser/fixture.html');
  await page.evaluate(async ({ mode, scopeSubjectId }) => {
    // Served by the test Vite server. A variable specifier keeps this browser
    // URL out of Node's module resolution during typecheck.
    const elementEntry = '/packages/element/src/index.ts';
    const mod = await import(/* @vite-ignore */ elementEntry);
    const scopeA = {
      tenantId: 'tenant-review3-independent',
      subject: { type: 'record', id: scopeSubjectId ?? 'record-alpha' },
    };
    const scopeB = {
      tenantId: 'tenant-review3-independent',
      subject: { type: 'record', id: 'record-beta' },
    };
    const capabilities = {
      commentAudiences: ['participants'],
      maxCommentBytes: 16384,
    };
    const entry = (id: string, scope: typeof scopeA) => ({
      schemaVersion: 1 as const,
      id,
      scope,
      projectionVersion: 1,
      family: 'comment' as const,
      eventType: 'comment.created',
      recordedAt: '2026-11-30T12:00:00.000Z',
      audience: 'participants' as const,
      actor: { kind: 'user' as const, label: 'Independent Review 3' },
      summary: `summary ${id}`,
      source: { name: 'review3-independent-browser-fixture' },
      contentState: 'visible' as const,
      content: {
        kind: 'comment' as const,
        body: { format: 'plain' as const, text: `body ${id}` },
      },
    });

    let resolveSubmit: ((value: unknown) => void) | null = null;
    let resolveStatus: ((value: unknown) => void) | null = null;
    const submitCalls: unknown[] = [];
    const statusCalls: unknown[] = [];

    const provider = {
      list: async (request: { scope: typeof scopeA }) => {
        const resultScope =
          request.scope.subject.id === scopeB.subject.id ? scopeB : request.scope;
        return {
          scope: resultScope,
          viewId: resultScope === scopeB ? 'view-review3-b' : 'view-review3-a',
          accessVersion: 'access-review3-browser',
          entries: [
            entry(resultScope === scopeB ? 'entry-beta' : 'entry-alpha', resultScope),
          ],
          nextCursor: null,
          capabilities,
        };
      },
      submitComment: () => {
        submitCalls.push(true);
        return new Promise<unknown>((resolve) => {
          resolveSubmit = resolve;
        });
      },
      getSubmissionStatus: () => {
        statusCalls.push(true);
        return new Promise<unknown>((resolve) => {
          resolveStatus = resolve;
        });
      },
    };

    const host = document.createElement('div');
    document.body.append(host);
    const instance = mod.createTimeline(host, {
      provider,
      context: { scope: scopeA, viewerKey: 'viewer-review3-independent' },
      createSubmissionId: () => 'submission-review3-browser-1',
      locale: 'en',
      timeZone: 'UTC',
      ...(mode === 'noop-scheduler'
        ? {
            submissionScheduler: {
              now: () => 0,
              setTimeout: () => 0,
              clearTimeout: () => undefined,
            },
          }
        : { submissionPollIntervalMs: 60_000 }),
    });

    window.__review3 = {
      instance,
      scopeB,
      submitCalls,
      statusCalls,
      resolveSubmit: (value) => resolveSubmit?.(value),
      resolveStatus: (value) => resolveStatus?.(value),
    };
  }, options);

  await expect(page.locator(ENTRY).first()).toBeVisible();
  await expect(page.locator(TEXTAREA)).toBeVisible();
}

async function submitAndResolvePending(page: Page): Promise<void> {
  await page.locator(TEXTAREA).fill('independent review 3 long wait');
  await page.locator(SUBMIT).click();
  await expect
    .poll(() => page.evaluate(() => window.__review3?.submitCalls.length ?? -1))
    .toBe(1);
  await page.evaluate(() => {
    window.__review3?.resolveSubmit({
      status: 'pending',
      retryAfterMs: 2 ** 31,
    });
  });
  await expect(page.locator(NOTICE)).toContainText('Check again in');
}

function receipt() {
  return {
    status: 'committed' as const,
    receipt: {
      submissionId: 'submission-review3-browser-1',
      scope: {
        tenantId: 'tenant-review3-independent',
        subject: { type: 'record', id: 'record-alpha' },
      },
      entryId: 'entry-new',
      committedAt: '2026-11-30T12:01:00.000Z',
      projection: 'ready' as const,
    },
  };
}

test.describe('C2 era leap-day control', () => {
  test('keeps the legal UTC 0000-02-29 leap day as February 29 with an era marker', async ({
    page,
  }) => {
    await page.goto('/test/browser/fixture.html');

    const iso = '0000-02-29T00:00:00.000Z';
    const observed = await page.evaluate(async (value) => {
      const url = '/packages/element/src/format.ts';
      const format = (await import(/* @vite-ignore */ url)) as {
        dayKey(iso: string, timeZone: string): string;
        formatExactDateTime(
          iso: string,
          locale: string,
          timeZone: string,
        ): string;
        formatDayLabel(
          iso: string,
          locale: string,
          timeZone: string,
        ): string;
      };
      return {
        utcKey: format.dayKey(value, 'UTC'),
        tokyoKey: format.dayKey(value, 'Asia/Tokyo'),
        enExact: format.formatExactDateTime(value, 'en', 'UTC'),
        jaExact: format.formatExactDateTime(value, 'ja', 'UTC'),
        enDay: format.formatDayLabel(value, 'en', 'UTC'),
        jaDay: format.formatDayLabel(value, 'ja', 'UTC'),
      };
    }, iso);

    // The key must keep the real leap day, not normalize it to March 1 or
    // merge it with CE year 1.
    expect(observed.utcKey).toBe('0000-02-29');
    expect(observed.tokyoKey).toBe('0000-02-29');
    expect(observed.enExact).toContain('Feb 29');
    expect(observed.enExact).toMatch(/\bBCE?\b/);
    expect(observed.jaExact).toContain('2月29日');
    expect(observed.jaExact).toContain('紀元前');
    expect(observed.enDay).toContain('February 29');
    expect(observed.jaDay).toContain('2月29日');
  });
});

test.describe('C5 long native cooldown', () => {
  test('keeps the standard composer cooldown disabled for 2**31 with a no-op controller scheduler', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    await mountProbe(page, { mode: 'noop-scheduler' });
    await submitAndResolvePending(page);

    await expect(page.locator(RESOLVE)).toBeVisible();
    await expect(page.locator(RESOLVE)).toBeDisabled();
    await page.waitForTimeout(150);
    await expect(page.locator(RESOLVE)).toBeDisabled();
    await expect(page.locator(NOTICE)).toContainText('Check again in');

    const statusCalls = await page.evaluate(
      () => window.__review3?.statusCalls.length ?? -1,
    );
    expect(statusCalls).toBe(0);
    await page.evaluate(() => window.__review3?.instance.destroy());
    expect(errors).toEqual([]);
  });

  test('does not early-poll or release the cooldown with the standard browser scheduler', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    await mountProbe(page, { mode: 'standard-scheduler' });
    await submitAndResolvePending(page);

    await expect(page.locator(RESOLVE)).toBeVisible();
    await expect(page.locator(RESOLVE)).toBeDisabled();
    await page.waitForTimeout(150);
    await expect(page.locator(RESOLVE)).toBeDisabled();

    const observed = await page.evaluate(() => {
      const probe = window.__review3;
      if (!probe) {
        return null;
      }
      return {
        statusCalls: probe.statusCalls.length,
        state: probe.instance.controller.getState(),
      };
    });
    expect(observed).not.toBeNull();
    expect(observed?.statusCalls).toBe(0);
    expect(observed?.state.submission.phase).toBe('pending');
    expect(observed?.state.submission.retryAfterMs).toBe(2 ** 31);

    // The standard scheduler's long chunk must also be cancelled (not merely
    // ignored) when the context changes.
    await page.evaluate(async () => {
      const probe = window.__review3;
      if (!probe) {
        throw new Error('probe missing');
      }
      await probe.instance.controller.setContext({
        scope: probe.scopeB,
        viewerKey: 'viewer-review3-independent-context',
      });
    });
    await expect
      .poll(() =>
        page.evaluate(
          () => window.__review3?.instance.controller.getState().context.scope.subject.id,
        ),
      )
      .toBe('record-beta');
    await page.waitForTimeout(150);
    expect(
      await page.evaluate(() => window.__review3?.statusCalls.length ?? -1),
    ).toBe(0);
    await page.evaluate(() => window.__review3?.instance.destroy());
    expect(errors).toEqual([]);
  });

  test('terminal status cancels the standard scheduler long wait without a late poll', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    await mountProbe(page, { mode: 'standard-scheduler' });
    await submitAndResolvePending(page);

    await expect(page.locator(RESOLVE)).toBeVisible();
    await page.evaluate(() => {
      void window.__review3?.instance.controller.resolveSubmission();
    });
    await expect
      .poll(() =>
        page.evaluate(() => window.__review3?.statusCalls.length ?? -1),
      )
      .toBe(1);
    await page.evaluate((value) => window.__review3?.resolveStatus(value), receipt());
    await expect(page.locator(NOTICE)).toContainText('Comment saved');
    await expect(page.locator(RESOLVE)).toBeHidden();
    await page.waitForTimeout(150);
    expect(
      await page.evaluate(() => window.__review3?.statusCalls.length ?? -1),
    ).toBe(1);
    await page.evaluate(() => window.__review3?.instance.destroy());
    expect(errors).toEqual([]);
  });

  test('clears a long cooldown on terminal and context changes without stale callbacks', async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(String(error)));

    // Terminal status: the manual lookup is started programmatically because
    // the UI button is (correctly) disabled by the long cooldown.
    await mountProbe(page, { mode: 'noop-scheduler' });
    await submitAndResolvePending(page);
    await page.evaluate(() => {
      void window.__review3?.instance.controller.resolveSubmission();
    });
    await expect
      .poll(() =>
        page.evaluate(() => window.__review3?.statusCalls.length ?? -1),
      )
      .toBe(1);
    await page.evaluate((value) => window.__review3?.resolveStatus(value), receipt());
    await expect(page.locator(NOTICE)).toContainText('Comment saved');
    await expect(page.locator(RESOLVE)).toBeHidden();
    await page.waitForTimeout(150);
    await expect(page.locator(NOTICE)).toContainText('Comment saved');
    expect(
      await page.evaluate(() => window.__review3?.statusCalls.length ?? -1),
    ).toBe(1);
    await page.evaluate(() => window.__review3?.instance.destroy());

    // Context change: the old scope's long cooldown must not survive into the
    // new series, and no old automatic status lookup may fire.
    await mountProbe(page, { mode: 'noop-scheduler' });
    await submitAndResolvePending(page);
    await page.evaluate(async () => {
      const probe = window.__review3;
      if (!probe) {
        throw new Error('probe missing');
      }
      await probe.instance.controller.setContext({
        scope: probe.scopeB,
        viewerKey: 'viewer-review3-independent-b',
      });
    });
    await expect
      .poll(() =>
        page.evaluate(
          () => window.__review3?.instance.controller.getState().context.scope.subject.id,
        ),
      )
      .toBe('record-beta');
    await expect
      .poll(() =>
        page.evaluate(
          () => window.__review3?.instance.controller.getState().phase,
        ),
      )
      .toBe('ready');
    await expect(page.locator(ENTRY).first()).toBeVisible();
    const contextState = await page.evaluate(() => {
      const probe = window.__review3;
      return probe ? probe.instance.controller.getState() : null;
    });
    expect(contextState?.context.scope.subject.id).toBe('record-beta');
    await expect(page.locator(RESOLVE)).toBeHidden();
    await page.waitForTimeout(150);
    expect(
      await page.evaluate(() => window.__review3?.statusCalls.length ?? -1),
    ).toBe(0);

    // Destroy during the long wait: no callback may re-enable a detached UI or
    // throw after teardown.
    await mountProbe(page, { mode: 'noop-scheduler' });
    await submitAndResolvePending(page);
    await page.evaluate(() => window.__review3?.instance.destroy());
    await page.waitForTimeout(150);
    await expect(page.locator(HOST)).toHaveCount(0);
    expect(
      await page.evaluate(() => window.__review3?.statusCalls.length ?? -1),
    ).toBe(0);
    expect(errors).toEqual([]);
  });
});
