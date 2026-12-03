import { expect, test, type Page } from '@playwright/test';

/**
 * Issue #3: the standard element must render fully styled on a page served
 * with a strict CSP that has no `'unsafe-inline'` for scripts or styles.
 */

const STRICT_CSP = "default-src 'self'; frame-ancestors 'none'";
const PAGE_URL = 'http://127.0.0.1:4173/test/browser/__strict-csp.html';
const PAGE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>TimelineKit strict CSP fixture</title>
    <script type="module" src="/test/browser/support/csp-entry.ts"></script>
  </head>
  <body></body>
</html>
`;

type Problems = { console: string[]; page: string[] };

async function openStrictCspPage(page: Page): Promise<Problems> {
  const problems: Problems = { console: [], page: [] };
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') {
      problems.console.push(message.text());
    }
  });
  page.on('pageerror', (error) => problems.page.push(error.message));
  // The page is served by the test itself so no dev-server HTML transform
  // (which would add Vite's client script) runs before the policy applies.
  await page.route(PAGE_URL, (route) =>
    route.fulfill({
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': STRICT_CSP,
      },
      body: PAGE_HTML,
    }),
  );
  await page.goto(PAGE_URL);
  await page.waitForFunction(() => window.__csp?.ready === true);
  for (const host of ['#csp-functional [data-timelinekit-mount]', '#csp-element-a', '#csp-element-b']) {
    await expect(page.locator(`${host} [part~="comment"]`)).toBeVisible();
  }
  return problems;
}

async function styleProbe(page: Page, selector: string) {
  return page.evaluate((hostSelector) => {
    const host = document.querySelector(hostSelector);
    const shadow = host?.shadowRoot;
    if (!shadow) {
      return null;
    }
    const style = (query: string) => {
      const node = shadow.querySelector(query);
      return node ? getComputedStyle(node) : null;
    };
    const root = style('.root');
    const card = style('[part~="comment"]');
    const header = style('.header');
    const submit = style('.composer-submit');
    return {
      styleElements: shadow.querySelectorAll('style').length,
      adopted: shadow.adoptedStyleSheets.length,
      rootDisplay: root?.display ?? null,
      cardRadius: card?.borderTopLeftRadius ?? null,
      cardBorderStyle: card?.borderTopStyle ?? null,
      headerBorder: header?.borderBottomStyle ?? null,
      submitWeight: submit?.fontWeight ?? null,
      hostDisplay: getComputedStyle(host).display,
    };
  }, selector);
}

test.describe('strict CSP styling (issue #3)', () => {
  test('createTimeline and <timeline-kit> are fully styled with zero CSP violations', async ({ page }) => {
    const problems = await openStrictCspPage(page);

    for (const selector of [
      '#csp-functional [data-timelinekit-mount]',
      '#csp-element-a',
      '#csp-element-b',
    ]) {
      const probe = await styleProbe(page, selector);
      expect(probe, selector).toEqual({
        styleElements: 0,
        adopted: 1,
        rootDisplay: 'flex',
        cardRadius: '8px',
        cardBorderStyle: 'solid',
        headerBorder: 'solid',
        submitWeight: '650',
        hostDisplay: 'block',
      });
    }

    const violations = await page.evaluate(() => window.__csp?.violations ?? ['missing']);
    expect(violations).toEqual([]);
    expect(problems.page).toEqual([]);
    expect(problems.console.filter((text) => /content security policy|csp|refused/i.test(text))).toEqual([]);
    expect(problems.console).toEqual([]);
  });

  test('instances share one constructed sheet; reconnect and destroy keep host sheets', async ({ page }) => {
    const problems = await openStrictCspPage(page);
    const shared = await page.evaluate(() => {
      const roots = [
        document.querySelector('#csp-functional [data-timelinekit-mount]')?.shadowRoot,
        document.querySelector('#csp-element-a')?.shadowRoot,
        document.querySelector('#csp-element-b')?.shadowRoot,
      ];
      const sheets = roots.map((root) => root?.adoptedStyleSheets[0] ?? null);
      return sheets.every((sheet) => sheet !== null && sheet === sheets[0]);
    });
    expect(shared).toBe(true);

    // A host-adopted sheet survives reconnects and destroy; only TimelineKit's
    // own sheet is added and removed.
    const lifecycle = await page.evaluate(() => {
      const element = document.querySelector('#csp-element-a') as HTMLElement & {
        destroy(): void;
      };
      const shadow = element.shadowRoot as ShadowRoot;
      const timelineSheet = shadow.adoptedStyleSheets[0] as CSSStyleSheet;
      const hostSheet = new CSSStyleSheet();
      hostSheet.replaceSync(':host { font-size: 20px; }');
      shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, hostSheet];
      const snapshot = () =>
        shadow.adoptedStyleSheets.map((sheet) =>
          sheet === timelineSheet ? 'timeline' : sheet === hostSheet ? 'host' : 'other',
        );
      window.__csp?.remount();
      const afterRemount = snapshot();
      window.__csp?.remount();
      const afterSecondRemount = snapshot();
      const hostOverride = getComputedStyle(element).fontSize;
      return { afterRemount, afterSecondRemount, hostOverride };
    });
    // The standard sheet stays first so host overrides keep precedence.
    expect(lifecycle.afterRemount).toEqual(['timeline', 'host']);
    expect(lifecycle.afterSecondRemount).toEqual(['timeline', 'host']);
    expect(lifecycle.hostOverride).toBe('20px');
    await expect(page.locator('#csp-element-a [part~="comment"]')).toBeVisible();
    expect(await styleProbe(page, '#csp-element-a')).toMatchObject({
      styleElements: 0,
      rootDisplay: 'flex',
      cardRadius: '8px',
    });

    const afterDestroy = await page.evaluate(() => {
      const element = document.querySelector('#csp-element-a') as HTMLElement & {
        destroy(): void;
      };
      element.destroy();
      const other = document.querySelector('#csp-element-b')?.shadowRoot;
      return {
        destroyed: element.shadowRoot?.adoptedStyleSheets.length ?? -1,
        otherStillAdopted: other?.adoptedStyleSheets.length ?? -1,
      };
    });
    // Only the host sheet is left on the destroyed element.
    expect(afterDestroy).toEqual({ destroyed: 1, otherStillAdopted: 1 });
    expect(await styleProbe(page, '#csp-element-b')).toMatchObject({
      rootDisplay: 'flex',
      cardRadius: '8px',
    });

    const violations = await page.evaluate(() => window.__csp?.violations ?? ['missing']);
    expect(violations).toEqual([]);
    expect(problems.page).toEqual([]);
  });
});
