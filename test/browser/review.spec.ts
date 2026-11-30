import { expect, test } from '@playwright/test';
import type { Scope } from '@timelinekit/core';
import type { TimelineKitElement } from '@timelinekit/element';
import type { TimelineProvider } from '@timelinekit/core/controller';
import { openFixture, setupHarness, waitForLoadedEntries } from './support/setup.js';

const HOST = '#host-0';
const ELEMENT = '#timeline-0';

test.describe('T2 review regressions', () => {
  test('long bodies start as a bounded preview and expand/collapse in place', async ({ page }) => {
    const longText = `${'あ'.repeat(2005)}${'😀'.repeat(5)}終`;
    const entries = [
      {
        schemaVersion: 1,
        id: 'long_comment',
        scope: { tenantId: 'tenant_t2', subject: { type: 'incident', id: 'INC-T2-001' } },
        projectionVersion: 1,
        family: 'comment',
        eventType: 'comment.created',
        recordedAt: '2026-11-30T05:30:00.000Z',
        audience: 'participants',
        actor: { kind: 'user', label: '利用者B' },
        summary: '長文コメント',
        source: { name: 'host' },
        contentState: 'visible',
        content: { kind: 'comment', body: { format: 'plain', text: longText } },
      },
    ];
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', { entries });
    await waitForLoadedEntries(page);
    const body = page.locator(`${HOST} [part~="entry"] p`).first();
    const collapsed = (await body.textContent()) ?? '';
    expect(collapsed.endsWith('…')).toBe(true);
    expect(Array.from(collapsed).length).toBeLessThanOrEqual(2000);
    expect(collapsed.length).toBeLessThan(longText.length);

    const toggle = page.locator(`${HOST} button.body-toggle`);
    await expect(toggle).toHaveText('Show full text');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(body).toHaveText(longText);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(toggle).toHaveText('Show less');
    await expect(page.locator(`${HOST} [part~="entry"]`).first()).toBeVisible();

    // Same id + projectionVersion on refresh: the row (and expanded state) is
    // retained rather than re-created.
    await page.evaluate(async () => {
      await window.__tk?.controller?.refresh();
    });
    await expect(body).toHaveText(longText);
    await expect(toggle).toHaveText('Show less');

    await toggle.click();
    await expect(toggle).toHaveText('Show full text');
    expect((await body.textContent())?.endsWith('…')).toBe(true);
  });

  test('theme changes keep row focus and renderer handles', async ({ page }) => {
    await openFixture(page);
    await page.evaluate(async () => {
      const url = '/test/browser/support/page-harness.ts';
      const harness = await import(/* @vite-ignore */ url);
      const log = { mounted: 0, destroyed: 0 };
      window.__rendererLog = log;
      await (
        harness as unknown as { setupElement: (options: unknown) => Promise<unknown> }
      ).setupElement({
        locale: 'ja-JP',
        dictionary: 'ja',
        renderers: {
          'comment.created': {
            mount(target: HTMLElement) {
              log.mounted += 1;
              target.textContent = 'custom comment';
              return {
                destroy() {
                  log.destroyed += 1;
                },
              };
            },
          },
        },
      });
    });
    await waitForLoadedEntries(page, ELEMENT);
    await page.evaluate(() => {
      const button = document
        .querySelector('#timeline-0')
        ?.shadowRoot?.querySelector<HTMLButtonElement>('button.details');
      button?.focus();
      (button as HTMLButtonElement & { __marker?: string }).__marker = 'kept';
      document.querySelector('#timeline-0')?.setAttribute('theme', 'dark');
    });
    await page.waitForTimeout(250);
    const after = await page.evaluate(() => {
      const root = document.querySelector('#timeline-0')?.shadowRoot;
      const button = root?.querySelector<HTMLButtonElement>('button.details');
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
        marker: (button as (HTMLButtonElement & { __marker?: string }) | undefined)
          ?.__marker,
        focusedText: (active?.textContent ?? '').trim(),
        calls: window.__tk?.calls.length ?? 0,
        log: window.__rendererLog,
      };
    });
    expect(after.marker).toBe('kept');
    expect(after.focusedText).toBe('詳細を表示');
    expect(after.calls).toBe(1);
    expect(after.log).toEqual({ mounted: 3, destroyed: 0 });
  });

  test('focus follows a retained row when a new date group appears first', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional');
    await waitForLoadedEntries(page);
    await page.evaluate(() => {
      const button = document
        .querySelector('#host-0 [data-timelinekit-mount]')
        ?.shadowRoot?.querySelector<HTMLButtonElement>('button.details');
      button?.focus();
      (button as HTMLButtonElement & { __marker?: string }).__marker = 'kept';
      (
        window as unknown as { __focusedButton: HTMLButtonElement | undefined }
      ).__focusedButton = button ?? undefined;
    });
    await page.evaluate(async () => {
      const entries = window.__tk?.entries ?? [];
      const first = entries[0];
      if (!first) {
        return;
      }
      const leading = {
        ...first,
        id: 'evt_new_leading_day',
        recordedAt: '2026-12-01T00:30:00.000Z',
        projectionVersion: 1,
        summary: '新しい日の先頭項目',
      };
      window.__tk?.setEntries([leading, ...entries]);
      await window.__tk?.controller?.refresh();
    });
    await expect(page.locator(`${HOST} [part~="entry"]`)).toHaveCount(9);
    await expect(page.locator(`${HOST} h3`)).toHaveCount(3);
    const result = await page.evaluate(() => {
      const button = (
        window as unknown as { __focusedButton?: HTMLButtonElement | undefined }
      ).__focusedButton;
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
        marker: (button as (HTMLButtonElement & { __marker?: string }) | undefined)
          ?.__marker,
        focusedText: (active?.textContent ?? '').trim(),
        sameElement: active === button,
        connected: button?.isConnected ?? false,
        scrollY: window.scrollY,
      };
    });
    expect(result.marker).toBe('kept');
    expect(result.connected).toBe(true);
    expect(result.sameElement).toBe(true);
    expect(result.focusedText).toBe('View details');
  });

  test('readonly property, attribute, and configure input stay consistent', async ({ page }) => {
    await openFixture(page);
    const result = await page.evaluate(async () => {
      const url = '/test/browser/support/page-harness.ts';
      const harness = await import(/* @vite-ignore */ url);
      const defineUrl = '/packages/element/src/define.ts';
      await import(/* @vite-ignore */ defineUrl);
      const api = harness as unknown as {
        scope: Scope;
        sampleEntries: () => unknown[];
        makeProvider: (entries: unknown[]) => {
          provider: TimelineProvider;
          calls: unknown[];
        };
      };
      const { provider } = api.makeProvider(api.sampleEntries());
      const element = document.createElement('timeline-kit');
      element.provider = provider;
      element.context = { scope: api.scope, viewerKey: 'readonly-viewer' };
      element.createSubmissionId = () => 'submission';
      element.configure({
        provider,
        context: { scope: api.scope, viewerKey: 'readonly-viewer' },
        createSubmissionId: () => 'submission',
        readonly: true,
        dictionary: {},
      });
      document.body.append(element);
      const states: unknown[] = [];
      states.push({
        property: element.readonly,
        attribute: element.hasAttribute('readonly'),
      });
      element.readonly = false;
      states.push({
        property: element.readonly,
        attribute: element.hasAttribute('readonly'),
      });
      element.readonly = true;
      states.push({
        property: element.readonly,
        attribute: element.hasAttribute('readonly'),
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      return states;
    });
    expect(result).toEqual([
      { property: true, attribute: true },
      { property: false, attribute: false },
      { property: true, attribute: true },
    ]);
  });

  test('construction properties are immutable after start while context/filter update', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupElement');
    await waitForLoadedEntries(page, ELEMENT);
    const result = await page.evaluate(async () => {
      const element = document.querySelector(
        '#timeline-0',
      ) as TimelineKitElement | null;
      if (!element) {
        return null;
      }
      const attempts: Record<string, boolean> = {};
      const trySet = (name: string, apply: () => void): void => {
        try {
          apply();
          attempts[name] = false;
        } catch {
          attempts[name] = true;
        }
      };
      const provider = window.__tk?.provider;
      trySet('provider', () => {
        element.provider = provider;
      });
      trySet('pageSize', () => {
        element.pageSize = 5;
      });
      trySet('onSubmissionDetached', () => {
        element.onSubmissionDetached = () => undefined;
      });
      return attempts;
    });
    expect(result).toEqual({
      provider: true,
      pageSize: true,
      onSubmissionDetached: true,
    });

    await page.evaluate(() => {
      const element = document.querySelector(
        '#timeline-0',
      ) as TimelineKitElement | null;
      if (!element) {
        return;
      }
      element.context = {
        scope: element.context?.scope ?? {
          tenantId: 'tenant_t2',
          subject: { type: 'incident', id: 'INC-T2-001' },
        },
        viewerKey: 'next-viewer',
      };
    });
    await expect
      .poll(async () => page.evaluate(() => window.__tk?.calls.length ?? 0))
      .toBe(2);
    await page.evaluate(() => {
      const element = document.querySelector(
        '#timeline-0',
      ) as TimelineKitElement | null;
      if (element) {
        element.filter = { eventTypes: ['comment.created'] };
      }
    });
    await expect
      .poll(async () => page.evaluate(() => window.__tk?.calls.length ?? 0))
      .toBe(3);
    await expect(page.locator(`${ELEMENT} [part~="entry"]`)).toHaveCount(4);
  });

  test('a ready listener owns the first request', async ({ page }) => {
    await openFixture(page);
    const summary = await page.evaluate(async () => {
      const url = '/test/browser/support/page-harness.ts';
      const harness = await import(/* @vite-ignore */ url);
      const defineUrl = '/packages/element/src/define.ts';
      await import(/* @vite-ignore */ defineUrl);
      const api = harness as unknown as {
        scope: Scope;
        sampleEntries: () => unknown[];
        makeProvider: (entries: unknown[]) => {
          provider: TimelineProvider;
          calls: unknown[];
        };
      };
      const build = (
        mode: 'destroy' | 'refresh' | 'setContext',
      ): { element: HTMLElement; calls: unknown[] } => {
        const { provider, calls } = api.makeProvider(api.sampleEntries());
        const element = document.createElement('timeline-kit') as HTMLElement & {
          provider?: unknown;
          context?: unknown;
          createSubmissionId?: () => string;
          configure: (config: unknown) => void;
          refresh: () => void;
          setContext: (context: unknown) => void;
          destroy: () => void;
        };
        element.provider = provider;
        element.context = { scope: api.scope, viewerKey: 'ready-viewer' };
        element.createSubmissionId = () => 'submission';
        element.configure({
          provider,
          context: { scope: api.scope, viewerKey: 'ready-viewer' },
          createSubmissionId: () => 'submission',
          dictionary: {},
        });
        element.addEventListener('timeline-ready', () => {
          if (mode === 'destroy') {
            element.destroy();
          } else if (mode === 'refresh') {
            element.refresh();
          } else {
            element.setContext({ scope: api.scope, viewerKey: 'ready-next' });
          }
        });
        document.body.append(element);
        return { element, calls };
      };
      const scenarios = {
        destroy: build('destroy'),
        refresh: build('refresh'),
        setContext: build('setContext'),
      };
      await new Promise((resolve) => setTimeout(resolve, 200));
      return {
        destroy: scenarios.destroy.calls.length,
        destroyRows:
          scenarios.destroy.element.shadowRoot?.querySelectorAll('[part~="entry"]')
            .length ?? -1,
        refresh: scenarios.refresh.calls.length,
        refreshRows:
          scenarios.refresh.element.shadowRoot?.querySelectorAll('[part~="entry"]')
            .length ?? -1,
        setContext: scenarios.setContext.calls.length,
        setContextRows:
          scenarios.setContext.element.shadowRoot?.querySelectorAll('[part~="entry"]')
            .length ?? -1,
      };
    });
    expect(summary.destroy).toBe(0);
    expect(summary.destroyRows).toBe(0);
    expect(summary.refresh).toBe(1);
    expect(summary.refreshRows).toBe(8);
    expect(summary.setContext).toBe(1);
    expect(summary.setContextRows).toBe(8);
  });

  test('a state-change listener that invalidates access suppresses the stale error event', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional');
    await waitForLoadedEntries(page);
    await page.evaluate(() => {
      let handled = false;
      document.addEventListener('timeline-state-change', (event) => {
        const detail = (event as CustomEvent).detail as { phase: string };
        if (detail.phase === 'error' && !handled) {
          handled = true;
          window.__tk?.controller?.invalidate({ reason: 'access' });
        }
      });
      window.__tk?.setError({ code: 'UNAVAILABLE', message: 'boom' });
    });
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect
      .poll(async () => page.evaluate(() => window.__tk?.controller?.getState().phase))
      .toBe('idle');
    await page.waitForTimeout(100);
    const result = await page.evaluate(() => ({
      errors: (window.__events ?? []).filter(
        (event) => event.type === 'timeline-error',
      ).length,
      entries: window.__tk?.controller?.getState().entries.length ?? -1,
      rows:
        document
          .querySelector('#host-0 [data-timelinekit-mount]')
          ?.shadowRoot?.querySelectorAll('[part~="entry"]').length ?? -1,
    }));
    expect(result.errors).toBe(0);
    expect(result.entries).toBe(0);
    expect(result.rows).toBe(0);
  });

  test('filter options are rebuilt from the current scope and never grow unbounded', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional');
    await waitForLoadedEntries(page);
    await expect(page.locator(`${HOST} select option`)).toContainText([
      'All types',
      'automation.failed',
      'comment.created',
      'host.custom.event',
      'record.created',
      'record.fieldsChanged',
    ]);

    await page.evaluate(async () => {
      const entries = (window.__tk?.entries ?? []).filter(
        (entry) => entry.eventType === 'comment.created',
      );
      window.__tk?.setEntries(entries);
      const current = window.__tk?.controller?.getState();
      if (current) {
        await window.__tk?.controller?.setContext({
          scope: current.context.scope,
          viewerKey: 'viewer-next',
        });
      }
    });
    await expect(page.locator(`${HOST} [part~="entry"]`)).toHaveCount(4);
    const options = await page.evaluate(() =>
      [...(document
        .querySelector('#host-0 [data-timelinekit-mount]')
        ?.shadowRoot?.querySelectorAll('option') ?? [])].map(
        (option) => option.value,
      ),
    );
    expect(options).toEqual(['', 'comment.created']);

    await page.evaluate(() => {
      window.__tk?.controller?.invalidate({ reason: 'access' });
    });
    await expect(page.locator(`${HOST} [part~="entry"]`)).toHaveCount(0);
    const emptyOptions = await page.evaluate(() =>
      [...(document
        .querySelector('#host-0 [data-timelinekit-mount]')
        ?.shadowRoot?.querySelectorAll('option') ?? [])].map(
        (option) => option.value,
      ),
    );
    expect(emptyOptions).toEqual(['']);
  });
});
