import { expect, test, type Page } from '@playwright/test';
import { openFixture, setupHarness, waitForLoadedEntries } from './support/setup.js';

const HOST = '#host-0';
const TEXTAREA = `${HOST} textarea.composer-text`;
const SUBMIT = `${HOST} button.composer-submit`;
const NOTICE = `${HOST} p.submission-notice`;

async function waitForComposer(page: Page): Promise<void> {
  await waitForLoadedEntries(page);
  await expect(page.locator(`${HOST} [part~="composer"]`)).toBeVisible();
  await expect(page.locator(TEXTAREA)).toBeVisible();
}

function receipt(id: string) {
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
      projection: 'ready' as const,
    },
  };
}

test.describe('T3 plain composer', () => {
  test('readonly clears a previously announced draft exactly once', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupElement', { commenting: true, commentAudiences: ['participants'] });
    const input = page.locator('#timeline-0 textarea.composer-text');
    await input.fill('unsaved');
    const changes = await page.evaluate(() => {
      const el = document.querySelector('#timeline-0')!;
      const values: boolean[] = [];
      el.addEventListener('timeline-draft-state', (event) => {
        values.push((event as CustomEvent).detail.hasDraft);
      });
      el.setAttribute('readonly', '');
      el.setAttribute('theme', 'dark');
      return values;
    });
    expect(changes).toEqual([false]);
    await page.locator('#timeline-0').evaluate(el => el.removeAttribute('readonly'));
    await expect(input).toHaveValue('');
  });

  test('shows a labelled internal-note composer and posts only from the button', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
      dictionary: 'ja',
    });
    await waitForComposer(page);

    await expect(page.locator(`${HOST} [part~="composer"]`)).toBeVisible();
    await expect(page.locator(TEXTAREA)).toHaveAttribute('aria-describedby', /composer/);
    await expect(page.locator(`${HOST} input[type="radio"][value="internal"]`)).toBeChecked();
    await expect(page.locator(SUBMIT)).toBeDisabled();

    await page.locator(TEXTAREA).fill('一行目');
    await page.locator(TEXTAREA).press('Enter');
    await page.locator(TEXTAREA).pressSequentially('二行目');
    await expect(page.locator(TEXTAREA)).toHaveValue('一行目\n二行目');
    await page.locator(TEXTAREA).press('Control+Enter');
    await page.locator(TEXTAREA).press('Meta+Enter');

    const calls = await page.evaluate(
      () => (window as unknown as { __tk: { submission: { submitCalls: unknown[] } } }).__tk.submission.submitCalls.length,
    );
    expect(calls).toBe(0);
    await expect(page.locator(SUBMIT)).toBeEnabled();
  });

  test('keeps audience drafts separate and never copies text between them', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);

    await page.locator(TEXTAREA).fill('internal only draft');
    await page.locator(`${HOST} input[type="radio"][value="participants"]`).check();
    await expect(page.locator(TEXTAREA)).toHaveValue('');
    await page.locator(TEXTAREA).fill('participants draft');
    await page.locator(`${HOST} input[type="radio"][value="internal"]`).check();
    await expect(page.locator(TEXTAREA)).toHaveValue('internal only draft');
    await page.locator(`${HOST} input[type="radio"][value="participants"]`).check();
    await expect(page.locator(TEXTAREA)).toHaveValue('participants draft');

    const draftEvents = await page.evaluate(() =>
      (window as unknown as { __events: { type: string; detail: unknown }[] })
        .__events.filter((event) => event.type === 'timeline-draft-state'),
    );
    expect(draftEvents.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(draftEvents);
    expect(serialized).not.toContain('internal only draft');
    expect(serialized).not.toContain('participants draft');
    const detail = draftEvents.at(-1)?.detail as Record<string, unknown>;
    expect(Object.keys(detail).sort()).toEqual([
      'audience',
      'frozen',
      'hasDraft',
      'phase',
      'scope',
    ]);
  });

  test('makes the only available audience explicit without a radio group', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      commentAudiences: ['participants'],
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    await expect(page.locator(`${HOST} input[type="radio"]`)).toHaveCount(0);
    await expect(page.locator(`${HOST} .audience-static`)).toBeVisible();
    await expect(page.locator(`${HOST} .audience-static`)).toHaveText('Audience: Participants comment');
    await expect(page.locator(SUBMIT)).toHaveText('Post to participants');
    await page.locator(TEXTAREA).fill('participants only');
    await page.evaluate(() => {
      (window as unknown as { __tk: { submission: { submitCalls: unknown[] } } }).__tk.submission.submitCalls.length;
    });
    await page.locator(SUBMIT).click();
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __tk: { submission: { submitCalls: { audience: string }[] } } }).__tk.submission.submitCalls[0]?.audience,
        ),
      )
      .toBe('participants');
  });

  test('switches to that audience\'s own draft when capabilities remove the active one', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    await page.locator(TEXTAREA).fill('internal draft');
    await page.evaluate(async () => {
      const tk = (window as unknown as {
        __tk: {
          setCapabilities(next: unknown): void;
          controller: { refresh(): Promise<void> };
        };
      }).__tk;
      tk.setCapabilities({ commentAudiences: ['participants'], maxCommentBytes: 16384 });
      await tk.controller.refresh();
    });
    await expect(page.locator(`${HOST} .audience-static`)).toHaveText('Audience: Participants comment');
    await expect(page.locator(TEXTAREA)).toHaveValue('');
    await expect(page.locator(SUBMIT)).toHaveText('Post to participants');

    await page.locator(TEXTAREA).fill('participants draft');
    await page.evaluate(async () => {
      const tk = (window as unknown as {
        __tk: {
          setCapabilities(next: unknown): void;
          controller: { refresh(): Promise<void> };
        };
      }).__tk;
      tk.setCapabilities({ commentAudiences: ['internal'], maxCommentBytes: 16384 });
      await tk.controller.refresh();
    });
    await expect(page.locator(`${HOST} .audience-static`)).toHaveText('Audience: Internal note');
    // The internal draft is restored; the participants text is never copied.
    await expect(page.locator(TEXTAREA)).toHaveValue('internal draft');
    await expect(page.locator(SUBMIT)).toHaveText('Add internal note');
  });

  test('does not submit from IME composition or an Enter key', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);

    // Keep submit enabled with a committed prefix. An empty draft would
    // suppress submission even if the composition guard were removed.
    await page.locator(TEXTAREA).fill('本文');
    await expect(page.locator(SUBMIT)).toBeEnabled();
    await page.evaluate(() => {
      const host = document.querySelector('#host-0 [data-timelinekit-mount]');
      const textarea = host?.shadowRoot?.querySelector('textarea');
      if (!(textarea instanceof HTMLTextAreaElement)) {
        throw new Error('textarea missing');
      }
      textarea.focus();
      textarea.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
      textarea.value += '変換中';
      textarea.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          data: '変換中',
          inputType: 'insertCompositionText',
          isComposing: true,
        }),
      );
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          code: 'Enter',
          bubbles: true,
          isComposing: true,
        }),
      );
      textarea.form!.requestSubmit();
      textarea.dispatchEvent(new CompositionEvent('compositionend', { data: '変換中' }));
      textarea.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          data: '変換中',
          inputType: 'insertCompositionText',
        }),
      );
    });
    await expect(page.locator(TEXTAREA)).toHaveValue('本文変換中');
    expect(
      await page.evaluate(
        () => (window as unknown as { __tk: { submission: { submitCalls: unknown[] } } }).__tk.submission.submitCalls.length,
      ),
    ).toBe(0);

    await page.locator(SUBMIT).click();
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __tk: { submission: { submitCalls: { text: string }[] } } }).__tk.submission.submitCalls.length,
        ),
      )
      .toBe(1);
    expect(
      await page.evaluate(
        () => (window as unknown as { __tk: { submission: { submitCalls: { text: string }[] } } }).__tk.submission.submitCalls[0]?.text,
      ),
    ).toBe('本文変換中');
  });

  test('keeps composer focus, value, and selection through a list refresh', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    await page.locator(TEXTAREA).fill('abcdef');
    await page.evaluate(() => {
      const host = document.querySelector('#host-0 [data-timelinekit-mount]');
      const textarea = host?.shadowRoot?.querySelector('textarea');
      if (!(textarea instanceof HTMLTextAreaElement)) {
        throw new Error('textarea missing');
      }
      textarea.focus();
      textarea.setSelectionRange(2, 4);
    });

    const before = await page.evaluate(() => (window as unknown as { __tk: { calls: unknown[] } }).__tk.calls.length);
    await page.evaluate(async () => {
      await (window as unknown as { __tk: { controller: { refresh(): Promise<void> } } }).__tk.controller.refresh();
    });
    await expect
      .poll(() =>
        page.evaluate(() => (window as unknown as { __tk: { calls: unknown[] } }).__tk.calls.length),
      )
      .toBe(before + 1);

    const after = await page.evaluate(() => {
      const host = document.querySelector('#host-0 [data-timelinekit-mount]');
      const textarea = host?.shadowRoot?.querySelector('textarea');
      let active: Element | null = document.activeElement;
      for (;;) {
        const shadow = active?.shadowRoot;
        if (shadow?.activeElement) {
          active = shadow.activeElement;
          continue;
        }
        break;
      }
      return {
        value: textarea instanceof HTMLTextAreaElement ? textarea.value : null,
        selectionStart: textarea instanceof HTMLTextAreaElement ? textarea.selectionStart : null,
        selectionEnd: textarea instanceof HTMLTextAreaElement ? textarea.selectionEnd : null,
        focused: active === textarea,
      };
    });
    expect(after).toEqual({
      value: 'abcdef',
      selectionStart: 2,
      selectionEnd: 4,
      focused: true,
    });
  });

  test('keeps an in-memory draft through a filter change', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    await page.locator(TEXTAREA).fill('survives filter changes');
    await page.evaluate(() => {
      const host = document.querySelector('#host-0 [data-timelinekit-mount]');
      const textarea = host?.shadowRoot?.querySelector('textarea');
      if (textarea instanceof HTMLTextAreaElement) {
        textarea.focus();
        textarea.setSelectionRange(3, 5);
      }
    });
    await page.evaluate(async () => {
      await (window as unknown as {
        __tk: { controller: { setFilter(filter: unknown): Promise<void> } };
      }).__tk.controller.setFilter({ eventTypes: ['comment.created'] });
    });
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __tk: { controller: { getState(): { phase: string } } } }).__tk.controller.getState().phase,
        ),
      )
      .toBe('ready');
    await expect(page.locator(TEXTAREA)).toHaveValue('survives filter changes');
    const after = await page.evaluate(() => {
      const host = document.querySelector('#host-0 [data-timelinekit-mount]');
      const textarea = host?.shadowRoot?.querySelector('textarea');
      let active: Element | null = document.activeElement;
      for (;;) {
        const shadow = active?.shadowRoot;
        if (shadow?.activeElement) {
          active = shadow.activeElement;
          continue;
        }
        break;
      }
      return {
        focused: active === textarea,
        selectionStart: textarea instanceof HTMLTextAreaElement ? textarea.selectionStart : null,
        selectionEnd: textarea instanceof HTMLTextAreaElement ? textarea.selectionEnd : null,
      };
    });
    expect(after).toEqual({ focused: true, selectionStart: 3, selectionEnd: 5 });
    await expect(page.locator(SUBMIT)).toBeEnabled();
  });

  test('blocks over-limit text and verifies the limit as text', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      maxCommentBytes: 10,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    const input = page.locator(TEXTAREA);
    await expect(input).not.toHaveAccessibleDescription(/longer than/);
    await input.fill('12345678901');
    await expect(input).toHaveAccessibleDescription(/longer than/);
    await expect(page.locator(SUBMIT)).toBeDisabled();
    await expect(page.locator(`${HOST} .composer-limit-error`)).toBeVisible();
    await expect(page.locator(`${HOST} .composer-limit-error`)).toContainText('longer than');
    await input.fill('1234567890');
    await expect(input).not.toHaveAccessibleDescription(/longer than/);
    await expect(input).toHaveAttribute('aria-invalid', 'false');
    await expect(page.locator(SUBMIT)).toBeEnabled();
    expect(
      await page.evaluate(
        () => (window as unknown as { __tk: { submission: { submitCalls: unknown[] } } }).__tk.submission.submitCalls.length,
      ),
    ).toBe(0);
  });

  test('hides the standard form for a host composer but keeps the standard result', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    await page.evaluate(() => {
      const host = document.querySelector('#host-0 [data-timelinekit-mount]');
      if (!host) {
        throw new Error('host missing');
      }
      const custom = document.createElement('div');
      custom.setAttribute('slot', 'composer');
      custom.textContent = 'Host owned composer';
      host.append(custom);
      void (window as unknown as {
        __tk: {
          controller: {
            submit(input: { audience: 'internal'; body: { format: 'plain'; text: string } }): Promise<void>;
          };
        };
      }).__tk.controller.submit({
        audience: 'internal',
        body: { format: 'plain', text: 'from host composer' },
      });
    });
    await expect(page.getByText('Host owned composer')).toBeVisible();
    await expect(page.locator(TEXTAREA)).toBeHidden();
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __tk: { submission: { submitCalls: unknown[] } } }).__tk.submission.submitCalls.length,
        ),
      )
      .toBe(1);
    await page.evaluate(() => {
      (window as unknown as { __tk: { submission: { resolveSubmit(index: number, status: unknown): void } } }).__tk.submission.resolveSubmit(0, {
        status: 'unknown',
      });
    });
    await expect(page.locator(NOTICE)).toBeVisible();
    await expect(page.locator(NOTICE)).toContainText('may or may not be saved');
    await expect(page.getByText('Host owned composer')).toBeVisible();
  });

  test('discards drafts on access invalidation and hides posting while readonly', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    await page.locator(TEXTAREA).fill('secret draft');
    await page.evaluate(() => {
      (window as unknown as { __tk: { controller: { invalidate(input: { reason: string }): void } } }).__tk.controller.invalidate({ reason: 'access' });
    });
    await expect(page.locator(`${HOST} [part~="composer"]`)).toBeHidden();
    await page.evaluate(async () => {
      await (window as unknown as { __tk: { controller: { refresh(): Promise<void> } } }).__tk.controller.refresh();
    });
    await waitForComposer(page);
    await expect(page.locator(TEXTAREA)).toHaveValue('');

    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      readonly: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForLoadedEntries(page);
    await expect(page.locator(`${HOST} [part~="composer"]`)).toBeHidden();
  });
});

test.describe('T3 composer submission states', () => {
  test('freezes the composer while pending and clears the sent draft on commit', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    await page.locator(TEXTAREA).fill('pending comment');
    await page.locator(SUBMIT).click();
    const snapshot = () => page.evaluate(() => window.__tk!.instance!.getDraftState());
    expect(await snapshot()).toEqual({ hasDraft: true, frozen: true });

    await expect(page.locator(TEXTAREA)).toHaveAttribute('readonly', '');
    await expect(page.locator(`${HOST} input[type="radio"][value="internal"]`)).toBeDisabled();
    await expect(page.locator(SUBMIT)).toBeDisabled();
    const id = await page.evaluate(
      () => (window as unknown as { __tk: { submission: { generatedIds: string[] } } }).__tk.submission.generatedIds[0]!,
    );
    const callsBefore = await page.evaluate(
      () => (window as unknown as { __tk: { calls: unknown[] } }).__tk.calls.length,
    );
    const entriesBefore = await page.locator(`${HOST} [part~="entry"]`).count();

    await page.evaluate((status) => {
      (window as unknown as { __tk: { submission: { resolveSubmit(index: number, value: unknown): void } } }).__tk.submission.resolveSubmit(0, status);
    }, receipt(id));
    await expect(page.locator(NOTICE)).toContainText('Comment saved');
    await expect
      .poll(() =>
        page.evaluate(() => (window as unknown as { __tk: { calls: unknown[] } }).__tk.calls.length),
      )
      .toBe(callsBefore + 1);
    await expect(page.locator(TEXTAREA)).toHaveValue('');
    await expect(page.locator(TEXTAREA)).not.toHaveAttribute('readonly', '');
    expect(await snapshot()).toEqual({ hasDraft: false, frozen: false });
    // The SDK never inserted a row itself; the only extra row source is the
    // provider list response.
    await expect(page.locator(`${HOST} [part~="entry"]`)).toHaveCount(entriesBefore);
  });

  test('shows a saved result even when the current filter excludes comments', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    await page.evaluate(async () => {
      await (window as unknown as { __tk: { controller: { setFilter(filter: unknown): Promise<void> } } }).__tk.controller.setFilter({
        eventTypes: ['record.created'],
      });
    });
    await page.locator(TEXTAREA).fill('hidden by filter');
    await page.locator(SUBMIT).click();
    const id = await page.evaluate(
      () => (window as unknown as { __tk: { submission: { generatedIds: string[] } } }).__tk.submission.generatedIds[0]!,
    );
    const callsBefore = await page.evaluate(
      () => (window as unknown as { __tk: { calls: unknown[] } }).__tk.calls.length,
    );
    await page.evaluate((status) => {
      (window as unknown as { __tk: { submission: { resolveSubmit(index: number, value: unknown): void } } }).__tk.submission.resolveSubmit(0, status);
    }, receipt(id));
    await expect(page.locator(NOTICE)).toContainText('does not show it');
    // No pointless refresh for a filter that cannot include the comment.
    expect(
      await page.evaluate(() => (window as unknown as { __tk: { calls: unknown[] } }).__tk.calls.length),
    ).toBe(callsBefore);
    await expect(page.locator(TEXTAREA)).toHaveValue('');
  });

  test('unlocks a rejected draft for correction under a new submission ID', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    await page.locator(TEXTAREA).fill('needs correction');
    await page.locator(SUBMIT).click();
    await page.evaluate(() => {
      (window as unknown as { __tk: { submission: { resolveSubmit(index: number, value: unknown): void } } }).__tk.submission.resolveSubmit(0, {
        status: 'rejected',
        code: 'INVALID_TEXT',
        message: 'The text was rejected.',
      });
    });
    await expect(page.locator(NOTICE)).toContainText('rejected');
    await expect(page.locator(TEXTAREA)).toHaveValue('needs correction');
    await expect(page.locator(TEXTAREA)).not.toHaveAttribute('readonly', '');

    await page.locator(TEXTAREA).fill('corrected text');
    await page.locator(SUBMIT).click();
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __tk: { submission: { submitCalls: { submissionId: string }[] } } }).__tk.submission.submitCalls.length,
        ),
      )
      .toBe(2);
    const calls = await page.evaluate(
      () => (window as unknown as { __tk: { submission: { submitCalls: { submissionId: string; text: string }[] } } }).__tk.submission.submitCalls,
    );
    expect(calls[1]!.submissionId).not.toBe(calls[0]!.submissionId);
    expect(calls[1]!.text).toBe('corrected text');
  });

  test('keeps result lookup available when readonly is enabled during an unknown result', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupElement', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    const host = '#timeline-0';
    const textarea = `${host} textarea.composer-text`;
    const submit = `${host} button.composer-submit`;
    const resolve = `${host} button.composer-resolve`;
    const retry = `${host} button.composer-retry`;
    const notice = `${host} p.submission-notice`;
    await expect(page.locator(`${host} [part~="entry"]`).first()).toBeVisible();
    await expect(page.locator(textarea)).toBeVisible();
    await page.locator(textarea).fill('readonly after send');
    await page.locator(submit).click();
    const id = await page.evaluate(
      () => (window as unknown as { __tk: { submission: { generatedIds: string[] } } }).__tk.submission.generatedIds[0]!,
    );
    await page.evaluate(() => {
      (window as unknown as { __tk: { submission: { rejectSubmit(index: number, error: unknown): void } } }).__tk.submission.rejectSubmit(0, {
        name: 'TimelineProviderError',
        code: 'UNAVAILABLE',
        message: 'response lost',
      });
    });
    await expect(page.locator(notice)).toContainText('may or may not be saved');
    await expect(page.locator(resolve)).toBeVisible();
    await expect(page.locator(retry)).toBeVisible();

    await page.evaluate(() => {
      document.querySelector('#timeline-0')?.setAttribute('readonly', '');
    });
    await expect(page.locator(textarea)).toBeHidden();
    await expect(page.locator(notice)).toBeVisible();
    await expect(page.locator(resolve)).toBeVisible();
    await expect(page.locator(retry)).toBeHidden();

    await page.locator(resolve).click();
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __tk: { submission: { statusCalls: { submissionId: string }[] } } }).__tk.submission.statusCalls.length,
        ),
      )
      .toBe(1);
    const statusId = await page.evaluate(
      () => (window as unknown as { __tk: { submission: { statusCalls: { submissionId: string }[] } } }).__tk.submission.statusCalls[0]?.submissionId,
    );
    expect(statusId).toBe(id);
    await page.evaluate((status) => {
      (window as unknown as { __tk: { submission: { resolveStatus(index: number, value: unknown): void } } }).__tk.submission.resolveStatus(0, status);
    }, receipt(id));
    await expect(page.locator(notice)).toContainText('Comment saved');
    await expect(page.locator(resolve)).toBeHidden();

    await page.evaluate(() => {
      document.querySelector('#timeline-0')?.removeAttribute('readonly');
    });
    await expect(page.locator(textarea)).toBeVisible();
    await expect(page.locator(textarea)).toHaveValue('');
  });

  test('waits out retryAfter before enabling a manual status action', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    await page.locator(TEXTAREA).fill('retry after');
    await page.locator(SUBMIT).click();
    await page.evaluate(() => {
      (window as unknown as { __tk: { submission: { resolveSubmit(index: number, value: unknown): void } } }).__tk.submission.resolveSubmit(0, {
        status: 'pending',
        retryAfterMs: 400,
      });
    });
    const resolve = page.locator(`${HOST} button.composer-resolve`);
    await expect(resolve).toBeVisible();
    await expect(resolve).toBeDisabled();
    await expect(page.locator(NOTICE)).toContainText('Check again in');
    await expect(resolve).toBeEnabled({ timeout: 3_000 });
    await resolve.click();
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __tk: { submission: { statusCalls: unknown[] } } }).__tk.submission.statusCalls.length,
        ),
      )
      .toBe(1);
  });

  test('checks and retries the same ID only after an unknown result', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60_000,
    });
    await waitForComposer(page);
    await page.locator(TEXTAREA).fill('lost response');
    await page.locator(SUBMIT).click();
    await page.evaluate(() => {
      (window as unknown as { __tk: { submission: { rejectSubmit(index: number, error: unknown): void } } }).__tk.submission.rejectSubmit(0, {
        name: 'TimelineProviderError',
        code: 'UNAVAILABLE',
        message: 'response lost',
      });
    });
    await expect(page.locator(NOTICE)).toContainText('may or may not be saved');
    await expect(page.locator(`${HOST} button.composer-retry`)).toBeVisible();
    await expect(page.locator(`${HOST} button.composer-resolve`)).toBeVisible();

    await page.locator(`${HOST} button.composer-retry`).click();
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __tk: { submission: { statusCalls: unknown[] } } }).__tk.submission.statusCalls.length,
        ),
      )
      .toBe(1);
    await page.evaluate(() => {
      (window as unknown as { __tk: { submission: { resolveStatus(index: number, value: unknown): void } } }).__tk.submission.resolveStatus(0, {
        status: 'unknown',
      });
    });
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __tk: { submission: { submitCalls: { submissionId: string }[] } } }).__tk.submission.submitCalls.length,
        ),
      )
      .toBe(2);
    const state = await page.evaluate(() => {
      const tk = (window as unknown as {
        __tk: {
          submission: { submitCalls: { submissionId: string; text: string }[] };
          controller: { getState(): { submission: { submissionId: string } } };
        };
      }).__tk;
      return {
        ids: tk.submission.submitCalls.map((call) => call.submissionId),
        text: tk.submission.submitCalls[1]!.text,
        current: tk.controller.getState().submission.submissionId,
      };
    });
    expect(state.ids[0]).toBe(state.ids[1]);
    expect(state.text).toBe('lost response');
    expect(state.current).toBe(state.ids[0]);
  });

  test('automatically polls a pending result at most three times, then leaves manual checks', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      submissionPollIntervalMs: 60,
    });
    await waitForComposer(page);
    await page.locator(TEXTAREA).fill('slow host');
    await page.locator(SUBMIT).click();
    await page.evaluate(() => {
      (window as unknown as { __tk: { submission: { resolveSubmit(index: number, value: unknown): void } } }).__tk.submission.resolveSubmit(0, {
        status: 'pending',
      });
    });
    for (let index = 0; index < 3; index += 1) {
      await expect
        .poll(() =>
          page.evaluate(
            () => (window as unknown as { __tk: { submission: { statusCalls: unknown[] } } }).__tk.submission.statusCalls.length,
          ),
        )
        .toBe(index + 1);
      await page.evaluate((callIndex) => {
        (window as unknown as { __tk: { submission: { resolveStatus(index: number, value: unknown): void } } }).__tk.submission.resolveStatus(callIndex, {
          status: 'pending',
        });
      }, index);
    }
    await expect
      .poll(() =>
        page.evaluate(() => {
          const submission = (window as unknown as {
            __tk: {
              controller: {
                getState(): {
                  submission: {
                    phase: string;
                    autoFollowCount: number;
                    autoFollowStopped: boolean;
                    checking: boolean;
                  };
                };
              };
            };
          }).__tk.controller.getState().submission;
          return {
            phase: submission.phase,
            autoFollowCount: submission.autoFollowCount,
            autoFollowStopped: submission.autoFollowStopped,
            checking: submission.checking,
          };
        }),
      )
      .toEqual({
        phase: 'pending',
        autoFollowCount: 3,
        autoFollowStopped: true,
        checking: false,
      });
    await page.waitForTimeout(250);
    expect(
      await page.evaluate(
        () => (window as unknown as { __tk: { submission: { statusCalls: unknown[] } } }).__tk.submission.statusCalls.length,
      ),
    ).toBe(3);
    await page.locator(`${HOST} button.composer-resolve`).click();
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { __tk: { submission: { statusCalls: unknown[] } } }).__tk.submission.statusCalls.length,
        ),
      )
      .toBe(4);
  });
});
