import { expect, type Page } from '@playwright/test';

export const FIXTURE_URL = '/test/browser/fixture.html';

export async function openFixture(page: Page): Promise<void> {
  await page.goto(FIXTURE_URL);
}

type HarnessFunction =
  | 'setupFunctional'
  | 'setupElement'
  | 'setupPreUpgradeElement';

/** Loads the browser harness and runs one setup function with serializable options. */
export async function setupHarness(
  page: Page,
  functionName: HarnessFunction,
  options: Record<string, unknown> = {},
): Promise<void> {
  await page.evaluate(
    async ({ name, config }) => {
      const url = '/test/browser/support/page-harness.ts';
      const harness = await import(/* @vite-ignore */ url);
      const setup = (harness as unknown as Record<string, unknown>)[name];
      if (typeof setup !== 'function') {
        throw new Error(`harness ${name} is missing`);
      }
      const result = (setup as (value: unknown) => unknown)(config);
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        await result;
      }
    },
    { name: functionName, config: options },
  );
}

export async function waitForLoadedEntries(
  page: Page,
  hostSelector = '#host-0',
): Promise<void> {
  await expect(page.locator(`${hostSelector} [part~="entry"]`).first()).toBeVisible();
}

/** Returns the deepest active element across open shadow roots. */
export async function deepActiveText(page: Page): Promise<string> {
  return page.evaluate(() => {
    let active: Element | null = document.activeElement;
    for (;;) {
      const shadow = active?.shadowRoot;
      if (shadow?.activeElement) {
        active = shadow.activeElement;
        continue;
      }
      return active?.textContent?.trim() ?? '';
    }
  });
}

export function expectedDayLabel(
  iso: string,
  locale: string,
  timeZone: string,
): string {
  return new Intl.DateTimeFormat(locale, {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone,
  }).format(new Date(iso));
}

/**
 * Formats the expected day label in the page engine itself. Date patterns can
 * differ between the Node ICU and a browser engine (for example the space
 * before "月曜日" in WebKit), and the test should assert the contract, not one
 * engine's ICU data.
 */
export async function expectedDayLabelInPage(
  page: Page,
  iso: string,
  locale: string,
  timeZone: string,
): Promise<string> {
  return page.evaluate(
    ({ value, language, zone }) =>
      new Intl.DateTimeFormat(language, {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        timeZone: zone,
      }).format(new Date(value)),
    { value: iso, language: locale, zone: timeZone },
  );
}
