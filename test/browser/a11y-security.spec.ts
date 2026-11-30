import { expect, test, type Page } from '@playwright/test';
import type { TimelineEntry } from '@timelinekit/core';
import { openFixture, setupHarness, waitForLoadedEntries } from './support/setup.js';

const HOST = '#host-0';
const ELEMENT = '#timeline-0';

const maliciousScope = {
  tenantId: 'tenant_t2',
  subject: { type: 'incident', id: 'INC-T2-001' },
};

const maliciousEntries: TimelineEntry[] = [
  {
    schemaVersion: 1,
    id: 'xss_comment',
    scope: maliciousScope,
    projectionVersion: 1,
    family: 'comment',
    eventType: 'comment.created',
    recordedAt: '2026-11-30T05:00:00.000Z',
    audience: 'participants',
    actor: { kind: 'user', label: '<b>actor</b>' },
    summary: '<svg onload="window.__xss_summary=1"></svg>',
    source: { name: 'host' },
    contentState: 'visible',
    content: {
      kind: 'comment',
      body: {
        format: 'plain',
        text: '<img src=x onerror="window.__xss_body=1"><script>window.__xss_script=1</script>',
      },
    },
  },
  {
    schemaVersion: 1,
    id: 'xss_change',
    scope: maliciousScope,
    projectionVersion: 1,
    family: 'change',
    eventType: 'record.fieldsChanged',
    recordedAt: '2026-11-30T04:00:00.000Z',
    audience: 'internal',
    actor: { kind: 'user', label: '担当者A' },
    summary: '<a href="javascript:window.__xss=1">open</a>',
    source: { name: 'host' },
    contentState: 'visible',
    content: {
      kind: 'change',
      changes: [
        {
          fieldId: 'label',
          label: '<img src=x onerror="window.__xss_label=1">',
          before: { state: 'value', value: '<style>body{display:none}</style>' },
          after: { state: 'value', value: 'javascript:alert(1)' },
        },
      ],
    },
  },
  {
    schemaVersion: 1,
    id: 'xss_unknown',
    scope: maliciousScope,
    projectionVersion: 1,
    family: 'activity',
    eventType: '../../evil.js',
    recordedAt: '2026-11-30T03:00:00.000Z',
    audience: 'participants',
    actor: { kind: 'system', label: 'system' },
    summary: '<img src="/x" onerror="window.__xss_unknown=1">',
    source: { name: 'host' },
    contentState: 'visible',
    content: { kind: 'activity' },
  },
];

async function shadowHtml(page: Page, host = HOST): Promise<string> {
  return page.evaluate((selector) => {
    const root = document.querySelector(
      `${selector} [data-timelinekit-mount], ${selector}`,
    );
    const shadow = (root as Element | null)?.shadowRoot;
    return shadow?.innerHTML ?? '';
  }, host);
}

async function contrastReport(page: Page, hostSelector = HOST): Promise<Record<string, number>> {
  return page.evaluate((selector) => {
    const host = document.querySelector(selector);
    const root = host?.shadowRoot ?? host?.querySelector('[data-timelinekit-mount]')?.shadowRoot;
    if (!root) {
      return {};
    }
    const canvasElement = document.createElement('canvas');
    canvasElement.width = 1;
    canvasElement.height = 1;
    const canvas = canvasElement.getContext('2d', { willReadFrequently: true });
    const toRgb = (color: string): [number, number, number] => {
      if (!canvas) {
        return [0, 0, 0];
      }
      // getImageData converts any computed CSS color (including OKLCH) to the
      // canvas sRGB pixel; parsing fillStyle alone leaves oklch() unparsed.
      canvas.clearRect(0, 0, 1, 1);
      canvas.fillStyle = '#000';
      canvas.fillStyle = color;
      canvas.fillRect(0, 0, 1, 1);
      const pixel = canvas.getImageData(0, 0, 1, 1).data;
      return [pixel[0] ?? 0, pixel[1] ?? 0, pixel[2] ?? 0];
    };
    const luminance = (color: string): number => {
      const [r, g, b] = toRgb(color).map((channel) => {
        const value = channel / 255;
        return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      }) as [number, number, number];
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const background = (element: Element): string => {
      let node: Element | null = element;
      while (node) {
        const color = getComputedStyle(node).backgroundColor;
        if (color && color !== 'rgba(0, 0, 0, 0)' && color !== 'transparent') {
          return color;
        }
        const parent: Element | null = node.parentElement;
        node = parent ?? ((node.getRootNode() as ShadowRoot).host ?? null);
      }
      return 'rgb(255, 255, 255)';
    };
    const ratio = (element: Element | null): number => {
      if (!element) {
        return -1;
      }
      const fg = luminance(getComputedStyle(element).color);
      const bg = luminance(background(element));
      const light = Math.max(fg, bg);
      const dark = Math.min(fg, bg);
      return Math.round(((light + 0.05) / (dark + 0.05)) * 100) / 100;
    };
    const findByText = (text: string): Element | null => {
      const nodes = [...root.querySelectorAll('span, p, h3, button, li')];
      return (
        nodes.find((node) => node.textContent?.includes(text)) ?? null
      );
    };
    return {
      status: ratio(root.querySelector('[part~="status"]')),
      actor: ratio(findByText('利用者B')),
      body: ratio(findByText('画面が固まります')),
      groupHeading: ratio(root.querySelector('h3')),
      details: ratio(
        [...root.querySelectorAll('button')].find((button) =>
          (button.textContent ?? '').includes('View details'),
        ) ?? null,
      ),
      internalBody: ratio(findByText('内部メモ: 再現環境')),
      accentFocus: 0,
    };
  }, hostSelector);
}

const BASE = 'http://127.0.0.1:4173';

test.describe('T2 accessibility and untrusted text', () => {
  test('untrusted entry strings are rendered as text and never as markup', async ({ page }) => {
    const requests: string[] = [];
    const errors: string[] = [];
    page.on('request', (request) => requests.push(request.url()));
    page.on('pageerror', (error) => errors.push(error.message));
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', { entries: maliciousEntries });
    await waitForLoadedEntries(page);

    await expect(page.locator(`${HOST} [part~="entry"]`)).toHaveCount(3);
    const html = await shadowHtml(page);
    expect(html).not.toMatch(/<img|<script|<svg|<style|<a\s/i);
    const text = await page.evaluate(
      () =>
        document.querySelector('#host-0 [data-timelinekit-mount]')?.shadowRoot
          ?.textContent ?? '',
    );
    expect(text).toContain('<img src=x onerror="window.__xss_body=1">');
    expect(text).toContain('<b>actor</b>');
    expect(text).toContain('<img src="/x" onerror="window.__xss_unknown=1">');
    expect(text).toContain('javascript:alert(1)');

    const flags = await page.evaluate(() => {
      const record = window as unknown as Record<string, unknown>;
      return [
        record.__xss,
        record.__xss_body,
        record.__xss_script,
        record.__xss_summary,
        record.__xss_label,
        record.__xss_unknown,
      ].filter((value) => value !== undefined);
    });
    expect(flags).toEqual([]);
    const external = requests.filter(
      (url) => !url.startsWith(BASE) && !url.startsWith('data:') && !url.startsWith('about:'),
    );
    expect(external).toEqual([]);
    expect(requests.some((url) => url.endsWith('/x'))).toBe(false);
    expect(errors).toEqual([]);
  });

  test('dictionary values are text, not HTML', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', {
      dictionary: {
        'timeline.label': '<img src=x onerror="window.__xss_dict=1">History',
      },
    });
    await waitForLoadedEntries(page);
    const heading = page.getByRole('heading', { level: 2 });
    await expect(heading).toHaveText('<img src=x onerror="window.__xss_dict=1">History');
    const html = await shadowHtml(page);
    expect(html).not.toMatch(/<img/i);
    expect(
      await page.evaluate(() => (window as unknown as Record<string, unknown>).__xss_dict),
    ).toBeUndefined();
  });

  test('DOM event details never carry bodies or change values', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', { entries: maliciousEntries });
    await waitForLoadedEntries(page);
    await page.getByRole('button', { name: /View details/ }).first().click();
    await page.evaluate(() => {
      window.__tk?.setError({ code: 'UNAVAILABLE', message: 'boom' });
    });
    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect
      .poll(async () => page.evaluate(() => window.__tk?.controller?.getState().phase))
      .toBe('error');

    const events = await page.evaluate(() => window.__events ?? []);
    expect(events.some((event) => event.type === 'timeline-ready')).toBe(true);
    expect(events.some((event) => event.type === 'timeline-state-change')).toBe(true);
    expect(events.some((event) => event.type === 'timeline-error')).toBe(true);
    expect(events.some((event) => event.type === 'timeline-draft-state')).toBe(false);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('window.__xss_body');
    expect(serialized).not.toContain('javascript:alert');
    expect(serialized).not.toContain('画面が固まります');
    const entryOpen = events.find((event) => event.type === 'timeline-entry-open');
    expect(Object.keys((entryOpen?.detail ?? {}) as object).sort()).toEqual([
      'entryId',
      'scope',
    ]);
    const errorEvent = events.find((event) => event.type === 'timeline-error');
    expect(
      Object.keys((errorEvent?.detail ?? {}) as object).every((key) =>
        ['scope', 'code', 'diagnosticId'].includes(key),
      ),
    ).toBe(true);
  });

  test('native controls, one polite live region, and a logical tab order', async ({
    page,
    browserName,
  }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional');
    await waitForLoadedEntries(page);

    const controls = await page.evaluate(() => {
      const mount = document.querySelector('#host-0 [data-timelinekit-mount]');
      const root = mount?.shadowRoot;
      const buttons = [...(root?.querySelectorAll('button') ?? [])];
      return {
        allButtonsHaveType: buttons.every((button) => button.type === 'button'),
        fakeButtons: root?.querySelectorAll('[role="button"]').length ?? -1,
        selects: root?.querySelectorAll('select').length ?? -1,
        positiveTabindex:
          root?.querySelectorAll('[tabindex]').length ?? -1,
        liveRegions: root?.querySelectorAll('[aria-live]').length ?? -1,
        liveRole: root?.querySelector('[aria-live]')?.getAttribute('role'),
        listLive: root?.querySelector('[part~="list"]')?.getAttribute('aria-live'),
        labelledSelect:
          root?.querySelector('select')?.labels?.length ?? 0,
      };
    });
    expect(controls.allButtonsHaveType).toBe(true);
    expect(controls.fakeButtons).toBe(0);
    expect(controls.selects).toBe(1);
    expect(controls.positiveTabindex).toBe(0);
    expect(controls.liveRegions).toBe(1);
    expect(controls.liveRole).toBe('status');
    expect(controls.listLive).toBeNull();
    expect(controls.labelledSelect).toBe(1);

    if (browserName === 'webkit') {
      // Playwright's WebKit follows the macOS default Tab navigation (form
      // controls only; buttons need Full Keyboard Access). Assert that a
      // focused native button still activates from the keyboard.
      await page.evaluate(() => {
        const button = document
          .querySelector('#host-0 [data-timelinekit-mount]')
          ?.shadowRoot?.querySelector<HTMLButtonElement>('button.details');
        button?.focus();
      });
      await page.keyboard.press('Enter');
      await expect
        .poll(async () => page.evaluate(() => window.__opened ?? []))
        .toEqual(['evt_t2_comment_1']);
      return;
    }

    const visited: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      await page.keyboard.press('Tab');
      visited.push(
        await page.evaluate(() => {
          let active: Element | null = document.activeElement;
          for (;;) {
            const shadow = active?.shadowRoot;
            if (shadow?.activeElement) {
              active = shadow.activeElement;
              continue;
            }
            return `${active?.tagName ?? ''}:${(active?.textContent ?? '').trim()}`;
          }
        }),
      );
    }
    expect(visited[0]).toMatch(/^SELECT:/);
    expect(visited[1]).toBe('BUTTON:Refresh');
    expect(visited[2]).toMatch(/^BUTTON:View details/);
  });

  test('slots add host regions but cannot hide the standard status', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupElement');
    await waitForLoadedEntries(page, ELEMENT);
    const before = await page.evaluate(() => ({
      composerHidden:
        document
          .querySelector('#timeline-0')
          ?.shadowRoot?.querySelector('[part~="composer"]')
          ?.hasAttribute('hidden') ?? null,
    }));
    expect(before.composerHidden).toBe(true);

    await page.evaluate(() => {
      const element = document.querySelector('#timeline-0');
      if (!element) {
        return;
      }
      const extra = document.createElement('div');
      extra.setAttribute('slot', 'header-extra');
      extra.textContent = 'Host filters';
      const composer = document.createElement('div');
      composer.setAttribute('slot', 'composer');
      composer.textContent = 'Host composer placeholder';
      element.append(extra, composer);
    });
    await expect(page.locator(`${ELEMENT} [part~="status"]`)).toBeVisible();
    await expect(page.getByText('Host filters')).toBeVisible();
    await expect(page.getByText('Host composer placeholder')).toBeVisible();
    await expect(page.locator(`${ELEMENT} [part~="status"]`)).not.toBeEmpty();
  });

  test('dark, light, auto, forced-colors, and reduced-motion respond without leakage', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupElement', { theme: 'light' });
    await waitForLoadedEntries(page, ELEMENT);

    const lightBackground = await page.evaluate(() => {
      const mount = document.querySelector('#timeline-0');
      return getComputedStyle(mount as Element).backgroundColor;
    });

    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => {
      document.querySelector('#timeline-0')?.setAttribute('theme', 'auto');
    });
    const autoDark = await page.evaluate(() => {
      const mount = document.querySelector('#timeline-0');
      return {
        background: getComputedStyle(mount as Element).backgroundColor,
        scheme: getComputedStyle(mount as Element).colorScheme,
      };
    });
    expect(autoDark.background).not.toBe(lightBackground);
    expect(autoDark.scheme).toContain('dark');

    await page.evaluate(() => {
      document.querySelector('#timeline-0')?.setAttribute('theme', 'light');
    });
    const forcedLight = await page.evaluate(() => {
      const mount = document.querySelector('#timeline-0');
      return getComputedStyle(mount as Element).backgroundColor;
    });
    expect(forcedLight).toBe(lightBackground);

    await page.emulateMedia({ reducedMotion: 'reduce' });
    const transition = await page.evaluate(() => {
      const mount = document.querySelector('#timeline-0');
      const button = mount?.shadowRoot?.querySelector('button');
      return button ? getComputedStyle(button).transitionDuration : 'missing';
    });
    expect(transition).toBe('0s');

    await page.emulateMedia({ forcedColors: 'active' });
    const forced = await page.evaluate(() => {
      const mount = document.querySelector('#timeline-0');
      const card = mount?.shadowRoot?.querySelector('[part~="comment"]');
      return card ? getComputedStyle(card).borderTopColor : 'missing';
    });
    expect(forced).not.toBe('missing');
  });

  test('text and control contrast meets 4.5:1 in light and dark', async ({ page }) => {
    await openFixture(page);
    await setupHarness(page, 'setupFunctional', { theme: 'light' });
    await waitForLoadedEntries(page);
    const light = await contrastReport(page);
    for (const [name, ratio] of Object.entries(light)) {
      if (name === 'accentFocus') {
        continue;
      }
      expect(ratio, `light ${name}`).toBeGreaterThanOrEqual(4.5);
    }

    await page.evaluate(() => {
      const host = document.querySelector('#host-0');
      const mount = host?.querySelector('[data-timelinekit-mount]');
      mount?.setAttribute('theme', 'dark');
    });
    // Let the 120ms theme color transition settle before measuring.
    await page.waitForTimeout(250);
    const dark = await contrastReport(page);
    const colors = await page.evaluate(() => {
      const host = document.querySelector('#host-0');
      const root = host?.querySelector('[data-timelinekit-mount]')?.shadowRoot;
      const details = [...(root?.querySelectorAll('button') ?? [])].find((button) =>
        (button.textContent ?? '').includes('View details'),
      );
      const card = details?.closest('li');
      const mount = host?.querySelector('[data-timelinekit-mount]');
      return {
        detailsColor: details ? getComputedStyle(details).color : null,
        cardBackground: card ? getComputedStyle(card).backgroundColor : null,
        cardBgToken: card
          ? getComputedStyle(card).getPropertyValue('--tk-surface')
          : null,
        accentToken: mount
          ? getComputedStyle(mount).getPropertyValue('--tk-accent')
          : null,
        publicAccent: mount
          ? getComputedStyle(mount).getPropertyValue('--timeline-accent')
          : null,
        themeAttr: mount?.getAttribute('theme') ?? null,
        refreshColor: (() => {
          const refresh = [...(root?.querySelectorAll('button') ?? [])].find(
            (button) => (button.textContent ?? '').trim() === 'Refresh',
          );
          return refresh ? getComputedStyle(refresh).color : null;
        })(),
      };
    });
    for (const [name, ratio] of Object.entries(dark)) {
      if (name === 'accentFocus') {
        continue;
      }
      expect(ratio, `dark ${name} ${JSON.stringify(colors)}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  test('narrow 320px keeps controls inside the viewport and wraps', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 820 });
    await openFixture(page);
    await setupHarness(page, 'setupElement', { dictionary: 'ja', locale: 'ja-JP' });
    await waitForLoadedEntries(page, ELEMENT);
    const layout = await page.evaluate(() => {
      const mount = document.querySelector('#timeline-0');
      const root = mount?.shadowRoot;
      const interactive = [...(root?.querySelectorAll('button, select') ?? [])];
      const outside = interactive.filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.right > window.innerWidth + 1 || rect.left < -1;
      }).length;
      const heading = root?.querySelector('h3')?.getBoundingClientRect();
      return {
        documentOverflow: document.documentElement.scrollWidth - window.innerWidth,
        bodyOverflow: document.body.scrollWidth - window.innerWidth,
        outside,
        groupHeadingFits: (heading?.right ?? 0) <= window.innerWidth + 1,
        rootWidth: root?.querySelector('[part~="root"]')?.getBoundingClientRect().width ?? 0,
      };
    });
    expect(layout.documentOverflow).toBeLessThanOrEqual(0);
    expect(layout.bodyOverflow).toBeLessThanOrEqual(0);
    expect(layout.outside).toBe(0);
    expect(layout.groupHeadingFits).toBe(true);
    expect(layout.rootWidth).toBeLessThanOrEqual(320);
  });
});
