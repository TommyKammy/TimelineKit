import { expect, test, type Page } from '@playwright/test';
import type { TimelineKitElement } from '../../packages/element/src/index.js';
import { deepActiveText, openFixture, waitForLoadedEntries } from './support/setup.js';

/**
 * Issue #5: host entry actions (for example Edit / Delete on own comments)
 * rendered by TimelineKit inside its shadow root, next to the standard body.
 *
 * Issue #6: the optional --timeline-surface / --timeline-on-accent /
 * --timeline-control-border custom properties.
 */

type ActionLog = {
  resolved: string[];
  selected: { entryId: string; actionId: string; projectionVersion: number; tenantId: string }[];
  rendererReadonly: boolean[];
};

declare global {
  interface Window {
    __actionLog?: ActionLog;
  }
}

type SetupKind = 'setupFunctional' | 'setupElement';

/**
 * Mounts a timeline whose resolver offers Edit / Delete on visible comments.
 * `variant` selects deliberately broken resolver behavior for isolation tests.
 */
async function setupWithActions(
  page: Page,
  kind: SetupKind,
  options: {
    readonly?: boolean;
    theme?: 'light' | 'dark';
    variant?: 'normal' | 'faulty';
    renderer?: boolean;
    /** The renderer's destroy() synchronously refreshes the element (re-entrancy). */
    refreshOnDestroy?: boolean;
  } = {},
): Promise<void> {
  await page.evaluate(
    async ({ kind, readonly, theme, variant, renderer, refreshOnDestroy }) => {
      const url = '/test/browser/support/page-harness.ts';
      const harness = (await import(/* @vite-ignore */ url)) as Record<
        string,
        (options: unknown) => unknown
      >;
      const log: ActionLog = { resolved: [], selected: [], rendererReadonly: [] };
      window.__actionLog = log;
      const record = (input: {
        entryId: string;
        actionId: string;
        projectionVersion: number;
        scope: { tenantId: string };
      }) => {
        log.selected.push({
          entryId: input.entryId,
          actionId: input.actionId,
          projectionVersion: input.projectionVersion,
          tenantId: input.scope.tenantId,
        });
      };
      const entryActions = (entry: { id: string; family: string }) => {
        log.resolved.push(entry.id);
        if (entry.family !== 'comment') {
          return [];
        }
        if (variant === 'faulty') {
          if (entry.id === 'evt_t2_comment_1') {
            throw new Error('resolver boom');
          }
          if (entry.id === 'evt_t2_comment_2') {
            return [
              {
                id: 'delete',
                label: 'Delete',
                async onSelect() {
                  throw new Error('async action boom');
                },
              },
            ];
          }
          if (entry.id === 'evt_t2_internal_1') {
            return [
              { id: 'no-callback', label: 'Broken' },
              { id: '', label: 'No id', onSelect: record },
              { id: 'blank', label: '   ', onSelect: record },
              {
                id: 'edit',
                label: 'Edit',
                onSelect() {
                  throw new Error('action boom');
                },
              },
              { id: 'edit', label: 'Duplicate', onSelect: record },
              { id: 'delete', label: 'Delete', onSelect: record },
            ];
          }
        }
        return [
          { id: 'edit', label: 'Edit', onSelect: record },
          { id: 'delete', label: 'Delete', accessibleLabel: `Delete comment ${entry.id}`, onSelect: record },
        ];
      };
      const renderers = renderer
        ? {
            'comment.created': {
              mount(target: HTMLElement, entry: { id: string }, context: { readonly: boolean }) {
                log.rendererReadonly.push(context.readonly);
                const text = document.createElement('p');
                text.className = 'custom-renderer';
                text.textContent = `custom:${entry.id}`;
                target.append(text);
                return {
                  destroy() {
                    if (refreshOnDestroy) {
                      (document.querySelector('#timeline-0') as HTMLElement & {
                        refresh(): void;
                      }).refresh();
                    }
                  },
                };
              },
            },
          }
        : undefined;
      await harness[kind]?.({
        commenting: true,
        theme: theme ?? 'light',
        readonly: readonly === true,
        entryActions,
        ...(renderers ? { renderers } : {}),
      });
    },
    {
      kind,
      readonly: options.readonly ?? false,
      theme: options.theme ?? 'light',
      variant: options.variant ?? 'normal',
      renderer: options.renderer ?? false,
      refreshOnDestroy: options.refreshOnDestroy ?? false,
    },
  );
}

function shadowLocator(kind: SetupKind): string {
  return kind === 'setupFunctional' ? '#host-0 [data-timelinekit-mount]' : '#timeline-0';
}

async function actionLog(page: Page): Promise<ActionLog> {
  return page.evaluate(() => window.__actionLog ?? { resolved: [], selected: [], rendererReadonly: [] });
}

test.describe('host entry actions (issue #5)', () => {
  test('visible comments get styled host actions next to the standard body', async ({ page }) => {
    await openFixture(page);
    await setupWithActions(page, 'setupFunctional');
    await waitForLoadedEntries(page);
    const host = shadowLocator('setupFunctional');

    // Three visible comments, two actions each. Deleted/redacted rows never
    // reach the resolver.
    await expect(page.locator(`${host} [part~="entry-actions"]`)).toHaveCount(3);
    await expect(page.locator(`${host} [part~="entry-action"]`)).toHaveCount(6);
    const log = await actionLog(page);
    expect(log.resolved).not.toContain('evt_t2_redacted_1');
    expect(log.resolved).not.toContain('evt_t2_deleted_1');
    expect(log.resolved).toContain('evt_t2_change_1');

    // The standard body, metadata and details action stay intact.
    const firstRow = page.locator(`${host} [part~="comment"]`).first();
    await expect(firstRow.locator('.body')).toContainText('画面が固まります');
    await expect(firstRow.getByRole('button', { name: /View details/ })).toBeVisible();
    const group = firstRow.getByRole('group', { name: 'Entry actions' });
    await expect(group).toBeVisible();
    const edit = group.getByRole('button', { name: /^Edit: 利用者B, / });
    await expect(edit).toBeVisible();
    await expect(edit).toHaveText('Edit');
    await expect(
      group.getByRole('button', { name: 'Delete comment evt_t2_comment_1' }),
    ).toBeVisible();

    await edit.click();
    expect((await actionLog(page)).selected).toEqual([
      {
        entryId: 'evt_t2_comment_1',
        actionId: 'edit',
        projectionVersion: 1,
        tenantId: 'tenant_t2',
      },
    ]);

    // Refresh with the same projection keeps the row and does not re-resolve.
    const resolvedBefore = (await actionLog(page)).resolved.length;
    await page.evaluate(async () => {
      await window.__tk?.controller?.refresh();
    });
    await expect(page.locator(`${host} [part~="entry-action"]`)).toHaveCount(6);
    expect((await actionLog(page)).resolved.length).toBe(resolvedBefore);
  });

  test('keyboard users reach and activate actions with a visible focus ring', async ({ page, browserName }) => {
    await openFixture(page);
    await setupWithActions(page, 'setupElement');
    await waitForLoadedEntries(page, '#timeline-0');
    const row = page.locator('#timeline-0 [part~="comment"]').first();
    // Playwright's WebKit follows the macOS default Tab order (form controls
    // only; buttons need Full Keyboard Access), so focus the button directly
    // there and still drive activation from the keyboard.
    const tabTo = async (label: string): Promise<void> => {
      if (browserName === 'webkit') {
        await row.getByRole('button', { name: new RegExp(`^${label}`) }).focus();
      } else {
        await page.keyboard.press('Tab');
      }
      expect(await deepActiveText(page)).toBe(label);
    };
    await row.getByRole('button', { name: /View details/ }).focus();
    await tabTo('Edit');
    const ring = await page.evaluate(() => {
      const active = document.querySelector('#timeline-0')?.shadowRoot?.activeElement;
      if (!active) {
        return null;
      }
      const style = getComputedStyle(active);
      return { outline: style.outlineStyle, width: style.outlineWidth, height: active.getBoundingClientRect().height };
    });
    expect(ring?.outline).toBe('solid');
    expect(ring?.width).toBe('2px');
    expect(ring?.height ?? 0).toBeGreaterThanOrEqual(24);
    await page.keyboard.press('Enter');
    await tabTo('Delete');
    await page.keyboard.press('Space');
    expect((await actionLog(page)).selected.map((item) => item.actionId)).toEqual([
      'edit',
      'delete',
    ]);
  });

  test('readonly hides actions, toggling needs no fetch, and renderers see readonly', async ({ page }) => {
    await openFixture(page);
    await setupWithActions(page, 'setupElement', { readonly: true, renderer: true });
    await waitForLoadedEntries(page, '#timeline-0');
    const host = '#timeline-0';
    await expect(page.locator(`${host} .custom-renderer`)).toHaveCount(3);
    await expect(page.locator(`${host} [part~="entry-action"]`)).toHaveCount(0);
    let log = await actionLog(page);
    expect(log.resolved).toEqual([]);
    expect(log.rendererReadonly).toEqual([true, true, true]);
    const callsBefore = await page.evaluate(() => window.__tk?.calls.length ?? -1);

    await page.evaluate(() => {
      document.querySelector('#timeline-0')?.removeAttribute('readonly');
    });
    await expect(page.locator(`${host} [part~="entry-action"]`)).toHaveCount(6);
    log = await actionLog(page);
    // Host-rendered rows are re-mounted with the new readonly value.
    expect(log.rendererReadonly).toEqual([true, true, true, false, false, false]);
    await expect(page.locator(`${host} .custom-renderer`)).toHaveCount(3);

    // A button captured before readonly is set never reaches the host.
    await page.evaluate(() => {
      const element = document.querySelector('#timeline-0') as HTMLElement & {
        __staleAction?: HTMLButtonElement;
      };
      const button = element.shadowRoot?.querySelector<HTMLButtonElement>('.entry-action');
      if (button) {
        element.__staleAction = button;
      }
      element.setAttribute('readonly', '');
    });
    await expect(page.locator(`${host} [part~="entry-action"]`)).toHaveCount(0);
    await page.evaluate(() => {
      const element = document.querySelector('#timeline-0') as HTMLElement & {
        __staleAction?: HTMLButtonElement;
      };
      element.__staleAction?.click();
    });
    expect((await actionLog(page)).selected).toEqual([]);
    expect(await page.evaluate(() => window.__tk?.calls.length ?? -1)).toBe(callsBefore);
  });

  test('a read-only viewer cannot reuse the previous viewer’s Edit action on a shared comment', async ({ page }) => {
    await openFixture(page);
    await setupWithActions(page, 'setupElement');
    const pane = page.locator('#timeline-0');
    const edit = pane.getByRole('button', { name: /^Edit/ }).first();
    await expect(edit).toBeVisible();
    const oldEdit = await edit.elementHandle();
    await page.evaluate(() => {
      const timeline = document.querySelector('timeline-kit')!;
      const h = window.__tk!;
      h.setEntries(h.entries.filter(e => e.id === 'evt_t2_comment_1'));
      timeline.readonly = true;
      timeline.setContext({ scope: timeline.context!.scope, viewerKey: 'reader' });
    });
    await expect(pane.locator('[part~="entry"]')).toHaveCount(1);
    await expect(pane.locator('[part~="comment"]')).toContainText('画面が固まります');
    await expect(pane.locator('[part~="entry-action"]')).toHaveCount(0);
    await oldEdit.evaluate(node => (node as HTMLButtonElement).click());
    expect((await actionLog(page)).selected).toEqual([]);
  });

  test('a resolver that sets readonly cannot leave an edit button behind', async ({ page }) => {
    await openFixture(page);
    await setupWithActions(page, 'setupElement');
    const timeline = page.locator('#timeline-0');
    const actions = timeline.locator('[part~="entry-action"]');
    await expect(actions).toHaveCount(6);

    await timeline.evaluate((host: TimelineKitElement) => {
      host.entryActions = () => {
        host.readonly = true;
        return [{ id: 'edit', label: 'Edit', onSelect() {} }];
      };
    });

    await expect(timeline).toHaveAttribute('readonly', '');
    expect(await actions.count()).toBe(0);
  });

  test('a renderer teardown that refreshes still remounts every row with the new readonly', async ({ page }) => {
    await openFixture(page);
    await setupWithActions(page, 'setupElement', {
      readonly: true,
      renderer: true,
      refreshOnDestroy: true,
    });
    await waitForLoadedEntries(page, '#timeline-0');
    await expect(page.locator('#timeline-0 .custom-renderer')).toHaveCount(3);
    await page.evaluate(() => {
      document.querySelector('#timeline-0')?.removeAttribute('readonly');
    });
    await expect
      .poll(async () => (await actionLog(page)).rendererReadonly)
      .toEqual([true, true, true, false, false, false]);
    await expect(page.locator('#timeline-0 .custom-renderer')).toHaveCount(3);
    await expect(page.locator('#timeline-0 [part~="entry-action"]')).toHaveCount(6);
  });

  test('a throwing resolver, malformed actions, and a throwing action stay isolated', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await openFixture(page);
    await setupWithActions(page, 'setupFunctional', { variant: 'faulty' });
    await waitForLoadedEntries(page);
    const host = shadowLocator('setupFunctional');
    const rows = page.locator(`${host} [part~="comment"]`);
    await expect(rows).toHaveCount(4);
    // Throwing resolver: that row has no actions but keeps its body.
    await expect(rows.nth(0).locator('[part~="entry-action"]')).toHaveCount(0);
    await expect(rows.nth(0).locator('.body')).toContainText('画面が固まります');
    // Malformed and duplicate actions are dropped.
    await expect(rows.nth(1).locator('[part~="entry-action"]')).toHaveText(['Edit', 'Delete']);
    await rows.nth(1).getByRole('button', { name: /^Edit:/ }).click();
    await rows.nth(1).getByRole('button', { name: /^Delete:/ }).click();
    expect((await actionLog(page)).selected.map((item) => item.actionId)).toEqual(['delete']);
    // A rejected async callback is not an unhandled rejection.
    await rows.nth(3).getByRole('button', { name: /^Delete:/ }).click();
    await page.waitForTimeout(100);
    // The composer and the list keep working.
    await expect(page.locator(`${host} textarea.composer-text`)).toBeEditable();
    expect(errors).toEqual([]);
  });

  test('action controls meet contrast and use the theme in light and dark', async ({ page }) => {
    await openFixture(page);
    await setupWithActions(page, 'setupElement', { theme: 'light' });
    await waitForLoadedEntries(page, '#timeline-0');
    const measure = () =>
      page.evaluate(() => {
        const root = document.querySelector('#timeline-0')?.shadowRoot;
        const button = root?.querySelector('.entry-action');
        if (!root || !button) {
          return null;
        }
        const canvasElement = document.createElement('canvas');
        canvasElement.width = 1;
        canvasElement.height = 1;
        const canvas = canvasElement.getContext('2d', { willReadFrequently: true });
        const luminance = (color: string): number => {
          if (!canvas) {
            return 0;
          }
          canvas.clearRect(0, 0, 1, 1);
          canvas.fillStyle = '#000';
          canvas.fillStyle = color;
          canvas.fillRect(0, 0, 1, 1);
          const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data]
            .slice(0, 3)
            .map((channel) => {
              const value = channel / 255;
              return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
            }) as [number, number, number];
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const style = getComputedStyle(button);
        const fg = luminance(style.color);
        const bg = luminance(style.backgroundColor);
        const ratio = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
        const heading = root.querySelector('.heading');
        return {
          ratio: Math.round(ratio * 100) / 100,
          color: style.color,
          textToken: heading ? getComputedStyle(heading).color : null,
        };
      });
    const light = await measure();
    expect(light?.ratio ?? 0).toBeGreaterThanOrEqual(4.5);
    expect(light?.color).toBe(light?.textToken);

    await page.evaluate(() => {
      document.querySelector('#timeline-0')?.setAttribute('theme', 'dark');
    });
    await page.waitForTimeout(250);
    const dark = await measure();
    expect(dark?.ratio ?? 0).toBeGreaterThanOrEqual(4.5);
    expect(dark?.color).toBe(dark?.textToken);
    expect(dark?.color).not.toBe(light?.color);
  });
});

test.describe('optional surface / on-accent / control-border variables (issue #6)', () => {
  for (const theme of ['light', 'dark'] as const) {
    test(`defaults are unchanged and host overrides apply (${theme})`, async ({ page }) => {
      await openFixture(page);
      await setupWithActions(page, 'setupElement', { theme });
      await waitForLoadedEntries(page, '#timeline-0');
      // The participants audience uses the plain surface (internal notes keep
      // their own tinted surface).
      await page.locator('#timeline-0 input[type="radio"][value="participants"]').check();
      await page.locator('#timeline-0 textarea.composer-text').fill('enable submit');
      await page.waitForTimeout(250);
      const read = () =>
        page.evaluate(() => {
          const host = document.querySelector('#timeline-0') as HTMLElement;
          const root = host.shadowRoot as ShadowRoot;
          const style = (selector: string) =>
            getComputedStyle(root.querySelector(selector) as Element);
          const resolve = (value: string): string => {
            const probe = document.createElement('span');
            probe.style.color = value;
            document.body.append(probe);
            const color = getComputedStyle(probe).color;
            probe.remove();
            return color;
          };
          const tokens = getComputedStyle(host);
          return {
            submitColor: style('.composer-submit').color,
            textBackground: style('.composer-text').backgroundColor,
            textBorder: style('.composer-text').borderTopColor,
            actionBackground: style('.entry-action').backgroundColor,
            actionBorder: style('.entry-action').borderTopColor,
            surfaceToken: resolve(tokens.getPropertyValue('--tk-surface').trim()),
            onAccentToken: resolve(tokens.getPropertyValue('--tk-on-accent').trim()),
            controlBorderToken: resolve(tokens.getPropertyValue('--tk-control-border').trim()),
          };
        });
      const defaults = await read();
      expect(defaults.textBackground).toBe(defaults.surfaceToken);
      expect(defaults.actionBackground).toBe(defaults.surfaceToken);
      expect(defaults.submitColor).toBe(defaults.onAccentToken);
      expect(defaults.textBorder).toBe(defaults.controlBorderToken);
      expect(defaults.actionBorder).toBe(defaults.controlBorderToken);

      // Set on an ancestor: inherited custom properties reach the shadow tree.
      await page.evaluate(() => {
        const container = document.querySelector('#timeline-0')?.parentElement;
        container?.style.setProperty('--timeline-surface', 'rgb(1, 2, 3)');
        container?.style.setProperty('--timeline-on-accent', 'rgb(4, 5, 6)');
        container?.style.setProperty('--timeline-control-border', 'rgb(7, 8, 9)');
      });
      await page.waitForTimeout(250);
      const overridden = await read();
      expect(overridden).toMatchObject({
        submitColor: 'rgb(4, 5, 6)',
        textBackground: 'rgb(1, 2, 3)',
        textBorder: 'rgb(7, 8, 9)',
        actionBackground: 'rgb(1, 2, 3)',
        actionBorder: 'rgb(7, 8, 9)',
      });
    });
  }
});
