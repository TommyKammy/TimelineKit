import { expect, test, type Page } from '@playwright/test';
import { openFixture, setupHarness, waitForLoadedEntries } from './support/setup.js';

const HOST = '#host-0';
const TEXTAREA = `${HOST} textarea.composer-text`;
const SUBMIT = `${HOST} button.composer-submit`;
const NOTICE = `${HOST} p.submission-notice`;

async function waitForComposer(page: Page): Promise<void> {
  await waitForLoadedEntries(page);
  await expect(page.locator(`${HOST} [part~="composer"]`)).toBeVisible();
}

function receipt(id: string, projection: 'ready' | 'pending' = 'ready') {
  return {
    status: 'committed' as const,
    receipt: {
      submissionId: id,
      scope: {
        tenantId: 'tenant_t2',
        subject: { type: 'incident', id: 'INC-T2-001' },
      },
      entryId: 'evt_new_comment',
      committedAt: '2026-11-30T10:00:00.000Z',
      projection,
    },
  };
}

async function generatedId(page: Page, index = 0): Promise<string> {
  return page.evaluate(
    (position) =>
      (window as unknown as { __tk: { submission: { generatedIds: string[] } } })
        .__tk.submission.generatedIds[position]!,
    index,
  );
}

test.describe('T3 submission lifecycle', () => {
  test('posts normalized LF text once with a single generated ID', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);

    await page.evaluate(() => {
      const host = document.querySelector('#host-0 [data-timelinekit-mount]');
      const textarea = host?.shadowRoot?.querySelector('textarea');
      if (!(textarea instanceof HTMLTextAreaElement)) {
        throw new Error('textarea missing');
      }
      textarea.value = 'line1\r\nline2\r  trailing  ';
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.locator(SUBMIT).click();
    // A second activation while unresolved must not create another submission.
    await page.evaluate(() => {
      const host = document.querySelector('#host-0 [data-timelinekit-mount]');
      host?.shadowRoot?.querySelector<HTMLButtonElement>('button.composer-submit')?.click();
    });
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __tk: { submission: { submitCalls: unknown[] } } }).__tk.submission.submitCalls.length,
        ),
      )
      .toBe(1);
    const result = await page.evaluate(() => {
      const tk = (window as unknown as {
        __tk: {
          submission: {
            submitCalls: { submissionId: string; audience: string; text: string }[];
            generatedIds: string[];
          };
        };
      }).__tk;
      return {
        call: tk.submission.submitCalls[0]!,
        ids: tk.submission.generatedIds,
      };
    });
    expect(result.call.text).toBe('line1\nline2\n  trailing  ');
    expect(result.call.audience).toBe('internal');
    expect(result.ids).toHaveLength(1);
    expect(result.call.submissionId).toBe(result.ids[0]);
  });

  test('recovers a commit from status after a lost submit response', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    await page.locator(TEXTAREA).fill('recover me');
    await page.locator(SUBMIT).click();
    const id = await generatedId(page);
    await page.evaluate(() => {
      (window as unknown as { __tk: { submission: { rejectSubmit(index: number, error: unknown): void } } }).__tk.submission.rejectSubmit(0, {
        name: 'TimelineProviderError',
        code: 'UNAVAILABLE',
        message: 'timeout',
      });
    });
    await expect(page.locator(NOTICE)).toContainText('may or may not be saved');
    await expect(page.locator(TEXTAREA)).toHaveAttribute('readonly', '');
    await page.locator(`${HOST} button.composer-resolve`).click();
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __tk: { submission: { statusCalls: { submissionId: string }[] } } }).__tk.submission.statusCalls,
        ),
      )
      .toEqual([expect.objectContaining({ submissionId: id })]);
    await page.evaluate((status) => {
      (window as unknown as { __tk: { submission: { resolveStatus(index: number, value: unknown): void } } }).__tk.submission.resolveStatus(0, status);
    }, receipt(id));
    await expect(page.locator(NOTICE)).toContainText('Comment saved');
    await expect(page.locator(TEXTAREA)).toHaveValue('');
    expect(
      await page.evaluate(
        () => (window as unknown as { __tk: { submission: { generatedIds: string[] } } }).__tk.submission.generatedIds.length,
      ),
    ).toBe(1);
  });

  test('shows a pending projection as saved with a separate explanation', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    await page.locator(TEXTAREA).fill('async projection');
    await page.locator(SUBMIT).click();
    const id = await generatedId(page);
    await page.evaluate((status) => {
      (window as unknown as { __tk: { submission: { resolveSubmit(index: number, value: unknown): void } } }).__tk.submission.resolveSubmit(0, status);
    }, receipt(id, 'pending'));
    await expect(page.locator(NOTICE)).toContainText('after processing finishes');
    await expect(page.locator(TEXTAREA)).toHaveValue('');
  });

  test('keeps the saved result when the list refresh fails', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    await page.locator(TEXTAREA).fill('saved despite refresh failure');
    await page.locator(SUBMIT).click();
    const id = await generatedId(page);
    await page.evaluate(() => {
      (window as unknown as { __tk: { setError(error: unknown): void } }).__tk.setError({
        code: 'UNAVAILABLE',
        message: 'list down',
      });
    });
    await page.evaluate((status) => {
      (window as unknown as { __tk: { submission: { resolveSubmit(index: number, value: unknown): void } } }).__tk.submission.resolveSubmit(0, status);
    }, receipt(id));
    await expect(page.locator(NOTICE)).toContainText('could not be refreshed');
    await expect(page.locator(NOTICE)).not.toContainText('rejected');
    expect(
      await page.evaluate(
        () => (window as unknown as { __tk: { submission: { submitCalls: unknown[] } } }).__tk.submission.submitCalls.length,
      ),
    ).toBe(1);
  });

  test('keeps two instances and their drafts independent', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForLoadedEntries(page);
    await page.locator('#host-0 textarea.composer-text').fill('instance one');
    await expect(page.locator('#host-1 textarea.composer-text')).toHaveValue('');
    await page.locator('#host-0 button.composer-submit').click();
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __all: { submission: { submitCalls: unknown[] } }[] }).__all[0]!.submission.submitCalls.length,
        ),
      )
      .toBe(1);
    await expect(page.locator('#host-1 textarea.composer-text')).not.toHaveAttribute('readonly', '');
    await page.locator('#host-1 textarea.composer-text').fill('instance two');
    await page.locator('#host-1 button.composer-submit').click();
    const ids = await page.evaluate(() => {
      const all = (window as unknown as {
        __all: { submission: { generatedIds: string[]; submitCalls: { submissionId: string }[] } }[];
      }).__all;
      return all.map((harness) => ({
        ids: harness.submission.generatedIds,
        submits: harness.submission.submitCalls.map((call) => call.submissionId),
      }));
    });
    expect(ids[0]!.ids).toHaveLength(1);
    expect(ids[1]!.ids).toHaveLength(1);
    expect(ids[0]!.ids[0]).not.toBe(ids[1]!.ids[0]);
  });

  test('keeps the first terminal result and shows the conflict notice', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    await page.locator(TEXTAREA).fill('conflicting terminal');
    await page.locator(SUBMIT).click();
    const id = await generatedId(page);
    await page.evaluate(() => {
      void (window as unknown as {
        __tk: { controller: { resolveSubmission(): Promise<void> } };
      }).__tk.controller.resolveSubmission();
    });
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __tk: { submission: { statusCalls: unknown[] } } }).__tk.submission.statusCalls.length,
        ),
      )
      .toBe(1);
    await page.evaluate((status) => {
      (window as unknown as { __tk: { submission: { resolveStatus(index: number, value: unknown): void } } }).__tk.submission.resolveStatus(0, status);
    }, receipt(id));
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __tk: { controller: { getState(): { submission: { phase: string } } } } }).__tk.controller.getState().submission.phase,
        ),
      )
      .toBe('committed');
    await page.evaluate(() => {
      (window as unknown as { __tk: { submission: { resolveSubmit(index: number, value: unknown): void } } }).__tk.submission.resolveSubmit(0, {
        status: 'rejected',
        code: 'LATE',
        message: 'late terminal',
      });
    });
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __tk: { controller: { getState(): { contractViolation: string | null } } } }).__tk.controller.getState().contractViolation,
        ),
      )
      .toBe('SUBMISSION_TERMINAL_CONFLICT');
    await expect(page.locator(NOTICE)).toContainText('Comment saved');
    await expect(page.locator(NOTICE)).toContainText('Conflicting results');
    await expect(page.locator(TEXTAREA)).toHaveValue('');
  });

  test('does not offer retry while the host is processing', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    await page.locator(TEXTAREA).fill('host processing');
    await page.locator(SUBMIT).click();
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __tk: { submission: { submitCalls: unknown[] } } }).__tk.submission.submitCalls.length,
        ),
      )
      .toBe(1);
    await page.evaluate(() => {
      (window as unknown as { __tk: { submission: { resolveSubmit(index: number, value: unknown): void } } }).__tk.submission.resolveSubmit(0, {
        status: 'pending',
        retryAfterMs: 30_000,
      });
    });
    await expect(page.locator(NOTICE)).toContainText('still processing');
    await expect(page.locator(`${HOST} button.composer-retry`)).toBeHidden();
    await expect(page.locator(`${HOST} button.composer-resolve`)).toBeVisible();
    await expect(page.locator(TEXTAREA)).toHaveAttribute('readonly', '');
  });
});
