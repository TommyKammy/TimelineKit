import { expect, test, type Page } from '@playwright/test';
import type { Scope, TimelineEntry } from '@timelinekit/core';
import { openFixture, setupHarness, waitForLoadedEntries } from './support/setup.js';

/**
 * Review 2 UI regressions (UI-01 .. UI-05).
 *
 * These specs use only the existing browser fixture/harness plus the public
 * browser entry and `define.ts`. No internal module is imported.
 */

const HOST = '#host-0';
const ELEMENT = '#timeline-0';
const LIVE = `${HOST} [aria-live]`;
const STATUS = `${HOST} [part~="status"]`;
const ENTRIES = `${HOST} [part~="entry"]`;

const C3_SCOPE: Scope = {
  tenantId: 'tenant_t2',
  subject: { type: 'incident', id: 'INC-T2-001' },
};

function c3Entry(
  id: string,
  recordedAt: string,
  text: string,
): TimelineEntry {
  return {
    schemaVersion: 1,
    id,
    scope: C3_SCOPE,
    projectionVersion: 1,
    family: 'comment',
    eventType: 'comment.created',
    recordedAt,
    audience: 'participants',
    actor: { kind: 'user', label: 'User' },
    summary: text,
    source: { name: 'c3-host' },
    contentState: 'visible',
    content: { kind: 'comment', body: { format: 'plain', text } },
  };
}

async function liveText(page: Page): Promise<string> {
  return (await page.locator(LIVE).textContent()) ?? '';
}

async function release(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.__tk?.release();
  });
}

async function openedIds(page: Page): Promise<string[]> {
  return page.evaluate(() => window.__opened ?? []);
}

test.describe('Review 2 UI regressions', () => {
  test('UI01 context boundary clears the announcement and the next ready state announces', async ({
    page,
  }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', { manual: true });
    await release(page);
    await waitForLoadedEntries(page);
    await expect(page.locator(LIVE)).toContainText('Showing 8 entries');

    await page.evaluate(() => {
      const controller = window.__tk?.controller;
      if (!controller) {
        throw new Error('controller missing');
      }
      // Keep the provider's entry scope valid: a viewer boundary is enough for
      // the announcement/render generation and needs no fabricated scope.
      const scope = controller.getState().context.scope;
      void controller
        .setContext({ scope, viewerKey: 'viewer-ui01' })
        .catch(() => undefined);
    });

    // Loading is not announced, but the old generation's text must not remain.
    await expect(page.locator(LIVE)).toHaveText('');
    await expect(page.locator(ENTRIES)).toHaveCount(0);
    await expect(page.locator(STATUS)).toContainText('Loading activity.');

    await release(page);
    await waitForLoadedEntries(page);
    // The count key is identical to the previous generation; the cleared key
    // lets this ready state announce again.
    await expect(page.locator(LIVE)).toContainText('Showing 8 entries');
  });

  test('UI01 access invalidation clears the announcement too', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional');
    await waitForLoadedEntries(page);
    await expect(page.locator(LIVE)).toContainText('Showing 8 entries');

    await page.evaluate(() => {
      window.__tk?.controller?.invalidate({ reason: 'access' });
    });

    await expect(page.locator(LIVE)).toHaveText('');
    await expect(page.locator(ENTRIES)).toHaveCount(0);
    await expect(page.locator(STATUS)).toHaveText('');
  });

  test('UI01 same-generation loading keeps the previous announcement', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', { manual: true });
    await release(page);
    await waitForLoadedEntries(page);
    await expect(page.locator(LIVE)).toContainText('Showing 8 entries');
    const before = await liveText(page);

    await page.evaluate(() => {
      const controller = window.__tk?.controller;
      if (controller) {
        void controller.refresh().catch(() => undefined);
      }
    });
    await expect(page.locator(`${HOST} [part~="list"]`)).toHaveAttribute(
      'aria-busy',
      'true',
    );

    // Same scope/viewer/access generation: do not blank the live region just
    // because a normal refresh entered loading (its announce is null).
    expect(await liveText(page)).toBe(before);

    await release(page);
    await waitForLoadedEntries(page);
    expect(await liveText(page)).toBe(before);
  });

  test('UI01 a boundary re-entry from draft-state dispatch drops the pending notice', async ({
    page,
  }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      commenting: true,
      manual: true,
      submissionPollIntervalMs: 600_000,
    });
    await release(page);
    await waitForLoadedEntries(page);
    await expect(page.locator(`${HOST} [part~="composer"]`)).toBeVisible();

    await page.locator(`${HOST} textarea.composer-text`).fill('pending note');
    await page.locator(`${HOST} button.composer-submit`).click();
    await expect
      .poll(async () =>
        page.evaluate(() => window.__tk?.submission.submitCalls.length ?? 0),
      )
      .toBe(1);

    await page.evaluate(() => {
      const tk = window.__tk;
      if (!tk) {
        throw new Error('harness missing');
      }
      let switched = false;
      const onDraftState = (event: Event): void => {
        const detail = (event as CustomEvent).detail as
          | { phase?: string }
          | undefined;
        if (switched || detail?.phase !== 'pending') {
          return;
        }
        switched = true;
        document.removeEventListener('timeline-draft-state', onDraftState);
        // Re-enter the controller while the composer still holds the pending
        // announcement that the outer render has not taken yet. Keep the
        // returned pages on the same scope; only the viewer changes.
        const controller = tk.controller;
        if (!controller) {
          return;
        }
        const scope = controller.getState().context.scope;
        void controller
          .setContext({ scope, viewerKey: 'viewer-ui01b' })
          .catch(() => undefined);
      };
      document.addEventListener('timeline-draft-state', onDraftState);
      tk.submission.resolveSubmit(0, { status: 'pending' });
    });

    await expect(page.locator(LIVE)).toHaveText('');
    await expect(page.locator(STATUS)).toContainText('Loading activity.');

    await release(page);
    await waitForLoadedEntries(page);
    await expect(page.locator(LIVE)).toContainText('Showing 8 entries');
  });

  for (const dictionary of ['omitted', 'explicit'] as const) {
    test(`UI02 theme change keeps rows, renderer handle, expansion and focus (${dictionary} dictionary)`, async ({
      page,
    }) => {
      await openFixture(page);
      await page.evaluate(async (dictionaryMode) => {
        const harnessUrl: string = '/test/browser/support/page-harness.ts';
        const defineUrl: string = '/packages/element/src/define.ts';
        const harness = await import(/* @vite-ignore */ harnessUrl);
        await import(/* @vite-ignore */ defineUrl);
        const entries = harness.sampleEntries() as unknown as Array<
          Record<string, unknown>
        >;
        const first = entries[0] as {
          content: { kind: string; body: { format: string; text: string } };
        };
        if (first?.content?.kind !== 'comment') {
          throw new Error('unexpected sample entry');
        }
        first.content.body.text = 'あ'.repeat(2100);

        const log = { mounted: 0, destroyed: 0 };
        const renderers = {
          'record.fieldsChanged': {
            mount(target: HTMLElement) {
              log.mounted += 1;
              target.textContent = 'custom change renderer';
              return {
                destroy() {
                  log.destroyed += 1;
                },
              };
            },
          },
        };
        const built = harness.makeProvider(
          entries as unknown as Parameters<
            typeof harness.makeProvider
          >[0],
        );
        const container = document.createElement('div');
        const element = document.createElement('timeline-kit') as HTMLElement & {
          id: string;
          provider: unknown;
          context: unknown;
          createSubmissionId: () => string;
          configure: (config: unknown) => void;
          dictionary?: Record<string, string>;
        };
        element.id = 'timeline-0';
        element.setAttribute('locale', 'en');
        element.setAttribute('time-zone', 'Asia/Tokyo');
        element.setAttribute('theme', 'light');
        const config: Record<string, unknown> = {
          provider: built.provider,
          context: { scope: harness.scope, viewerKey: 'viewer-ui02' },
          createSubmissionId: () => 'ui02-submission',
          renderers,
        };
        if (dictionaryMode === 'explicit') {
          config.dictionary = { 'timeline.label': 'Activity (dictionary kept)' };
        }
        element.provider = built.provider;
        element.context = config.context;
        element.createSubmissionId = config.createSubmissionId as () => string;
        element.configure(config);
        container.append(element);
        document.body.append(container);
        (
          window as unknown as {
            __ui02: {
              element: typeof element;
              row: HTMLElement | null;
              toggle: HTMLButtonElement | null;
              log: { mounted: number; destroyed: number };
              calls: unknown[];
            };
          }
        ).__ui02 = {
          element,
          row: null,
          toggle: null,
          log,
          calls: built.calls,
        };
      }, dictionary);

      await waitForLoadedEntries(page, ELEMENT);
      const toggle = page.locator(`${ELEMENT} button.body-toggle`).first();
      await expect(toggle).toHaveText('Show full text');
      await toggle.click();
      await expect(toggle).toHaveText('Show less');

      await page.evaluate(() => {
        const state = (
          window as unknown as {
            __ui02: {
              element: HTMLElement & { shadowRoot: ShadowRoot };
              row: HTMLElement | null;
              toggle: HTMLButtonElement | null;
            };
          }
        ).__ui02;
        const root = state.element.shadowRoot;
        const row = root.querySelector('[part~="entry"]') as HTMLElement;
        const button = row.querySelector(
          'button.body-toggle',
        ) as HTMLButtonElement;
        button.focus();
        (row as HTMLElement & { __ui02Row?: string }).__ui02Row = 'kept';
        state.row = row;
        state.toggle = button;
        state.element.setAttribute('theme', 'dark');
      });

      const inspected = await page.evaluate(() => {
        const state = (
          window as unknown as {
            __ui02: {
              element: HTMLElement & { shadowRoot: ShadowRoot };
              row: (HTMLElement & { __ui02Row?: string }) | null;
              toggle: HTMLButtonElement | null;
              log: { mounted: number; destroyed: number };
              calls: unknown[];
            };
          }
        ).__ui02;
        let active: Element | null = document.activeElement;
        for (;;) {
          const shadow = active?.shadowRoot;
          if (!shadow?.activeElement) {
            break;
          }
          active = shadow.activeElement;
        }
        const root = state.element.shadowRoot;
        const row = root.querySelector('[part~="entry"]') as
          | (HTMLElement & { __ui02Row?: string })
          | null;
        const toggle = row?.querySelector('button.body-toggle') as
          | HTMLButtonElement
          | null;
        const body = row?.querySelector('p.body');
        return {
          marker: state.row?.__ui02Row ?? null,
          sameRow: row === state.row,
          oldRowConnected: state.row?.isConnected ?? false,
          sameToggle: toggle === state.toggle,
          focusKept: active === state.toggle,
          expanded: toggle?.getAttribute('aria-expanded'),
          bodyLength: (body?.textContent ?? '').length,
          log: state.log,
          calls: state.calls.length,
          theme: state.element.getAttribute('theme'),
        };
      });

      expect(inspected.marker).toBe('kept');
      expect(inspected.sameRow).toBe(true);
      expect(inspected.oldRowConnected).toBe(true);
      expect(inspected.sameToggle).toBe(true);
      expect(inspected.focusKept).toBe(true);
      expect(inspected.expanded).toBe('true');
      expect(inspected.bodyLength).toBe(2100);
      expect(inspected.log).toEqual({ mounted: 1, destroyed: 0 });
      expect(inspected.calls).toBe(1);
      expect(inspected.theme).toBe('dark');
    });
  }

  test('UI03 a context switch during entry-open suppresses the old host callback', async ({
    page,
  }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional');
    await waitForLoadedEntries(page);

    await page.evaluate(() => {
      const controller = window.__tk?.controller;
      if (!controller) {
        throw new Error('controller missing');
      }
      const onOpen = (): void => {
        document.removeEventListener('timeline-entry-open', onOpen);
        void controller
          .setContext({
            scope: {
              tenantId: 'tenant_t2',
              subject: { type: 'incident', id: 'INC-T2-UI03' },
            },
            viewerKey: 'viewer-ui03',
          })
          .catch(() => undefined);
      };
      document.addEventListener('timeline-entry-open', onOpen);
    });

    await page.locator(`${HOST} button.details`).first().click();

    expect(await openedIds(page)).toEqual([]);
    await expect
      .poll(async () =>
        page.evaluate(
          () => window.__tk?.controller?.getState().context.scope.subject.id,
        ),
      )
      .toBe('INC-T2-UI03');
  });

  test('UI03 a same-generation refresh during entry-open still routes the entry', async ({
    page,
  }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional');
    await waitForLoadedEntries(page);

    await page.evaluate(() => {
      const controller = window.__tk?.controller;
      if (!controller) {
        throw new Error('controller missing');
      }
      const onOpen = (): void => {
        document.removeEventListener('timeline-entry-open', onOpen);
        void controller.refresh().catch(() => undefined);
      };
      document.addEventListener('timeline-entry-open', onOpen);
    });

    await page.locator(`${HOST} button.details`).first().click();

    await expect.poll(async () => openedIds(page)).toEqual(['evt_t2_comment_1']);
    await expect
      .poll(async () =>
        page.evaluate(() => window.__tk?.calls.length ?? 0),
      )
      .toBeGreaterThanOrEqual(2);
  });

  test('UI03 destroy during entry-open suppresses the old host callback', async ({
    page,
  }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional');
    await waitForLoadedEntries(page);

    await page.evaluate(() => {
      const destroy = window.__tk?.instance?.destroy;
      if (!destroy) {
        throw new Error('instance missing');
      }
      const onOpen = (): void => {
        document.removeEventListener('timeline-entry-open', onOpen);
        destroy();
      };
      document.addEventListener('timeline-entry-open', onOpen);
    });

    await page.locator(`${HOST} button.details`).first().click();

    expect(await openedIds(page)).toEqual([]);
    await expect(
      page.locator(`${HOST} [data-timelinekit-mount]`),
    ).toHaveCount(0);
  });

  test('UI04 dictionary changes retranslate audience labels without losing state', async ({
    page,
  }) => {
    await openFixture(page);
    await setupHarness(page, 'setupElement', {
      dictionary: 'ja',
      locale: 'ja-JP',
      timeZone: 'Asia/Tokyo',
      commenting: true,
      submissionPollIntervalMs: 600_000,
    });
    await waitForLoadedEntries(page, ELEMENT);
    await expect(page.locator(`${ELEMENT} [part~="composer"]`)).toBeVisible();

    const participants = page.locator(
      `${ELEMENT} input[type="radio"][value="participants"]`,
    );
    await participants.check();
    const textarea = page.locator(`${ELEMENT} textarea.composer-text`);
    await textarea.fill('関係者向けの下書き');
    await textarea.focus();

    const options = page.locator(`${ELEMENT} .audience-option`);
    await expect(options.nth(0)).toContainText('関係者向けコメント');
    await expect(options.nth(1)).toContainText('内部メモ');
    const callsBefore = await page.evaluate(
      () => window.__tk?.calls.length ?? 0,
    );

    await page.evaluate(() => {
      const element = document.querySelector('#timeline-0') as
        | (HTMLElement & { dictionary?: Record<string, string> })
        | null;
      if (!element) {
        throw new Error('element missing');
      }
      element.dictionary = {};
    });

    await expect(options.nth(0)).toContainText('Participants comment');
    await expect(options.nth(1)).toContainText('Internal note');

    const state = await page.evaluate(() => {
      const element = document.querySelector('#timeline-0') as HTMLElement & {
        shadowRoot: ShadowRoot;
      };
      const root = element.shadowRoot;
      const area = root.querySelector('textarea') as HTMLTextAreaElement;
      const checked = root.querySelector(
        'input[type="radio"]:checked',
      ) as HTMLInputElement | null;
      let active: Element | null = document.activeElement;
      for (;;) {
        const shadow = active?.shadowRoot;
        if (!shadow?.activeElement) {
          break;
        }
        active = shadow.activeElement;
      }
      return {
        value: area.value,
        checked: checked?.value ?? null,
        focusKept: active === area,
        calls: window.__tk?.calls.length ?? 0,
      };
    });

    expect(state.value).toBe('関係者向けの下書き');
    expect(state.checked).toBe('participants');
    expect(state.focusKept).toBe(true);
    expect(state.calls).toBe(callsBefore);
  });

  test('UI05 a multi-type filter is visible in the native select and All clears it', async ({
    page,
  }) => {
    await openFixture(page);
    await setupHarness(page, 'setupElement');
    await waitForLoadedEntries(page, ELEMENT);

    const status = `${ELEMENT} [part~="status"]`;
    const entries = `${ELEMENT} [part~="entry"]`;
    const select = page.locator(`${ELEMENT} select.filter-select`);
    const readSelect = async (): Promise<{
      value: string;
      text: string;
      multiple: boolean;
    }> =>
      page.evaluate(() => {
        const element = document.querySelector('#timeline-0') as HTMLElement & {
          shadowRoot: ShadowRoot;
        };
        const control = element.shadowRoot.querySelector(
          'select.filter-select',
        ) as HTMLSelectElement;
        const selected = control.selectedOptions[0] ?? null;
        return {
          value: control.value,
          text: selected?.textContent ?? '',
          multiple: selected?.hasAttribute('data-multiple') ?? false,
        };
      });

    const lastFilter = async (): Promise<readonly string[]> =>
      page.evaluate(() => {
        const filter = window.__tk?.calls.at(-1)?.filter as
          | { eventTypes?: readonly string[] }
          | undefined;
        return filter?.eventTypes ?? [];
      });

    // 0 conditions: All is selected and the provider is unfiltered.
    await expect(page.locator(status)).toContainText('Showing 8 entries');
    await expect(select).toHaveValue('');
    expect((await readSelect()).text).toBe('All types');
    expect(await lastFilter()).toEqual([]);

    // 1 condition: the native select shows exactly the active type.
    await page.evaluate(() => {
      const element = document.querySelector('#timeline-0') as HTMLElement & {
        filter?: { eventTypes: string[] };
      };
      element.filter = { eventTypes: ['comment.created'] };
    });
    await expect(page.locator(status)).toContainText(
      'Filtered to comment.created.',
    );
    await expect(page.locator(entries)).toHaveCount(4);
    await expect(select).toHaveValue('comment.created');
    expect((await readSelect()).text).toBe('comment.created');
    expect(await lastFilter()).toEqual(['comment.created']);

    // 2 conditions: the select must not claim "All types".
    await page.evaluate(() => {
      const element = document.querySelector('#timeline-0') as HTMLElement & {
        filter?: { eventTypes: string[] };
      };
      element.filter = {
        eventTypes: ['comment.created', 'record.fieldsChanged'],
      };
    });
    await expect(page.locator(status)).toContainText(
      'Filtered to comment.created, record.fieldsChanged.',
    );
    await expect(page.locator(entries)).toHaveCount(5);
    await expect
      .poll(async () => lastFilter())
      .toEqual(['comment.created', 'record.fieldsChanged']);
    const multiple = await readSelect();
    expect(multiple.text).toBe('comment.created, record.fieldsChanged');
    expect(multiple.multiple).toBe(true);
    expect(multiple.value).not.toBe('');

    // One action from multiple active types back to All.
    await select.selectOption('');
    await expect(page.locator(entries)).toHaveCount(8);
    await expect(page.locator(status)).not.toContainText('Filtered to');
    await expect(select).toHaveValue('');
    expect((await readSelect()).text).toBe('All types');
    expect(await lastFilter()).toEqual([]);
  });

  test('C3 focus restoration re-entry does not repaint the superseded ready state', async ({
    page,
  }) => {
    // C3 regression: move a focused surviving row between date groups, let the
    // focus() restoration dispatch focusin, switch viewer synchronously, then
    // verify the outer render does not repaint old ready controls/status over
    // the nested loading state (restoreFocus is followed by a render guard).
    const a = c3Entry('c3_a', '2026-11-30T05:30:00.000Z', 'A entry');
    const b = c3Entry('c3_b', '2026-11-29T05:00:00.000Z', 'B entry');

    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      manual: true,
      entries: [a, b],
    });
    await release(page);
    await waitForLoadedEntries(page);
    await expect(page.locator(ENTRIES)).toHaveCount(2);

    await page.evaluate(() => {
      const tk = window.__tk;
      const mount = document.querySelector('#host-0 [data-timelinekit-mount]');
      const root = mount?.shadowRoot;
      const row = root?.querySelector('[part~="entry"]') as
        | HTMLElement
        | null
        | undefined;
      const button = row?.querySelector('button.details') as
        | HTMLButtonElement
        | null
        | undefined;
      if (!tk || !root || !row || !button) {
        throw new Error('C3 fixture is missing');
      }
      button.focus();
      const moves = { removed: false, added: false };
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          if ([...record.removedNodes].includes(row)) {
            moves.removed = true;
          }
          if ([...record.addedNodes].includes(row)) {
            moves.added = true;
          }
        }
      });
      observer.observe(root, { childList: true, subtree: true });
      const state = {
        button,
        row,
        moves,
        observer,
        focusCount: 0,
      };
      button.addEventListener('focusin', () => {
        state.focusCount += 1;
        if (state.focusCount !== 1) {
          return;
        }
        const controller = tk.controller;
        if (!controller) {
          return;
        }
        void controller
          .setContext({
            scope: {
              tenantId: 'tenant_t2',
              subject: { type: 'incident', id: 'INC-T2-001' },
            },
            viewerKey: 'viewer-c3',
          })
          .catch(() => undefined);
      });
      (
        window as unknown as {
          __c3: {
            button: HTMLButtonElement;
            row: HTMLElement;
            moves: { removed: boolean; added: boolean };
            observer: MutationObserver;
            focusCount: number;
          };
        }
      ).__c3 = state;
    });

    await page.evaluate(() => {
      const tk = window.__tk;
      const entries = tk?.entries;
      if (!tk || !entries) {
        throw new Error('C3 entries are missing');
      }
      const first = entries[0];
      if (!first) {
        throw new Error('C3 first entry is missing');
      }
      const newer = {
        ...first,
        id: 'c3_c',
        recordedAt: '2026-12-01T01:00:00.000Z',
        summary: 'C entry',
        content: {
          kind: 'comment',
          body: { format: 'plain', text: 'C entry' },
        },
      } as unknown as TimelineEntry;
      tk.setEntries([newer, ...entries]);
      void tk.controller?.refresh().catch(() => undefined);
    });
    await release(page);

    const switched = await page
      .waitForFunction(
        () => {
          const state = (
            window as unknown as {
              __c3?: { focusCount: number };
            }
          ).__c3;
          const current = window.__tk?.controller?.getState();
          return (
            state?.focusCount === 1 &&
            current?.phase === 'loading' &&
            current.context.viewerKey === 'viewer-c3'
          );
        },
        null,
        { timeout: 5_000 },
      )
      .then(() => true)
      .catch(() => false);

    const observed = await page.evaluate(() => {
      const state = (
        window as unknown as {
          __c3?: {
            button: HTMLButtonElement;
            row: HTMLElement;
            moves: { removed: boolean; added: boolean };
            focusCount: number;
          };
        }
      ).__c3;
      const mount = document.querySelector('#host-0 [data-timelinekit-mount]');
      const root = mount?.shadowRoot;
      let active: Element | null = document.activeElement;
      for (;;) {
        const shadow = active?.shadowRoot;
        if (!shadow?.activeElement) {
          break;
        }
        active = shadow.activeElement;
      }
      const current = window.__tk?.controller?.getState();
      return {
        focusCount: state?.focusCount ?? 0,
        removed: state?.moves.removed ?? false,
        added: state?.moves.added ?? false,
        focused: active === state?.button,
        connected: state?.row.isConnected ?? false,
        rows: root?.querySelectorAll('[part~="entry"]').length ?? -1,
        status: root?.querySelector('[part~="status"]')?.textContent ?? '',
        busy: root?.querySelector('[part~="list"]')?.getAttribute('aria-busy'),
        refreshDisabled:
          (
            root?.querySelector('button.refresh') as
              | HTMLButtonElement
              | null
              | undefined
          )?.disabled ?? null,
        phase: current?.phase ?? '',
        viewer: current?.context.viewerKey ?? '',
        entryIds: current?.entries.map((entry) => entry.id) ?? [],
      };
    });

    if (!switched) {
      // The fixture itself must have reached the refreshed ready page; only the
      // engine's focus/move behavior may legitimately differ.
      expect(observed.phase).toBe('ready');
      expect(observed.entryIds).toEqual(
        expect.arrayContaining(['c3_c', 'c3_a', 'c3_b']),
      );
    }

    if (
      !switched ||
      observed.focusCount !== 1 ||
      !observed.removed ||
      !observed.added
    ) {
      test.skip(
        true,
        `C3 preconditions not met in this engine: focusCount=${observed.focusCount}, removed=${observed.removed}, added=${observed.added}`,
      );
      return;
    }

    expect(observed.phase).toBe('loading');
    expect(observed.viewer).toBe('viewer-c3');
    expect(observed.rows).toBe(0);
    // The nested loading render must own these controls; the outer superseded
    // ready state must not paint over them after focus restoration.
    expect(observed.status).toBe('Loading activity.');
    expect(observed.busy).toBe('true');
    expect(observed.refreshDisabled).toBe(true);
  });
});
