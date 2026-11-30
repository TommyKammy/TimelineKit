import { expect, test, type Page } from '@playwright/test';
import { openFixture } from './support/setup.js';

/**
 * Review 3, C2 browser evidence: valid years 0000/0001, and legal timestamps
 * that a time-zone offset moves into BCE, must render an explicit era and must
 * never share a day key with a common-era date.
 *
 * Expectations are computed with the page engine's own `Intl` so this spec
 * asserts the contract instead of one engine's ICU wording. The existing
 * three-project Playwright configuration runs it in Chromium, Firefox and
 * WebKit.
 */
const BCE_START = '0000-01-01T00:00:00.000Z';
const BCE_END = '0000-12-31T23:59:59.000Z';
const AD_START = '0001-01-01T00:00:00.000Z';
const AD_END = '0001-12-31T23:59:59.000Z';
const AD_LAST_DAY = '9999-12-31T23:59:59.000Z';

type DisplayCase = {
  readonly key: string;
  readonly exact: string;
  readonly exactEra: string;
  readonly exactPlain: string;
  readonly day: string;
  readonly dayEra: string;
  readonly dayPlain: string;
};

async function displayCase(
  page: Page,
  locale: string,
  timeZone: string,
  iso: string,
): Promise<DisplayCase> {
  return page.evaluate(
    async ({ locale, timeZone, iso }) => {
      const url = '/packages/element/src/format.ts';
      const format = (await import(/* @vite-ignore */ url)) as {
        dayKey(iso: string, timeZone: string): string;
        formatExactDateTime(
          iso: string,
          locale: string,
          timeZone: string,
        ): string;
        formatDayLabel(iso: string, locale: string, timeZone: string): string;
      };
      const exactOptions: Intl.DateTimeFormatOptions = {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        timeZoneName: 'short',
        timeZone,
      };
      const dayOptions: Intl.DateTimeFormatOptions = {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        timeZone,
      };
      const date = new Date(iso);
      return {
        key: format.dayKey(iso, timeZone),
        exact: format.formatExactDateTime(iso, locale, timeZone),
        exactEra: new Intl.DateTimeFormat(locale, {
          ...exactOptions,
          era: 'short',
        }).format(date),
        exactPlain: new Intl.DateTimeFormat(locale, exactOptions).format(date),
        day: format.formatDayLabel(iso, locale, timeZone),
        dayEra: new Intl.DateTimeFormat(locale, {
          ...dayOptions,
          era: 'short',
        }).format(date),
        dayPlain: new Intl.DateTimeFormat(locale, dayOptions).format(date),
      };
    },
    { locale, timeZone, iso },
  );
}

test.describe('Review 3 era boundaries', () => {
  test('day keys and display distinguish 1 BC from 1 AD', async ({ page }) => {
    await openFixture(page);

    const bce = await displayCase(page, 'en', 'UTC', BCE_START);
    const ad = await displayCase(page, 'en', 'UTC', AD_START);

    expect(bce.key).toBe('0000-01-01');
    expect(ad.key).toBe('1-01-01');
    expect(bce.key).not.toBe(ad.key);
    expect(bce.exact).toBe(bce.exactEra);
    expect(bce.exact).not.toBe(bce.exactPlain);
    expect(ad.exact).toBe(ad.exactPlain);

    const jaBce = await displayCase(page, 'ja', 'UTC', BCE_START);
    expect(jaBce.day).toBe(jaBce.dayEra);
    expect(jaBce.day).toContain('紀元前');
  });

  test('time-zone era crossings keep distinct keys and explicit eras', async ({
    page,
  }) => {
    await openFixture(page);

    const twoBce = await displayCase(
      page,
      'en',
      'America/New_York',
      BCE_START,
    );
    const oneBce = await displayCase(page, 'en', 'America/New_York', AD_START);
    const oneAd = await displayCase(page, 'en', 'America/New_York', AD_END);

    expect(twoBce.key).toBe('-0001-12-31');
    expect(oneBce.key).toBe('0000-12-31');
    expect(oneAd.key).toBe('1-12-31');
    expect(new Set([twoBce.key, oneBce.key, oneAd.key]).size).toBe(3);

    expect(oneBce.exact).toBe(oneBce.exactEra);
    expect(oneBce.exact).toContain('BC');
    expect(oneAd.exact).toBe(oneAd.exactPlain);
    expect(oneBce.exact).not.toBe(oneAd.exact);
  });

  test('extended local years and non-Gregorian calendars stay stable', async ({
    page,
  }) => {
    await openFixture(page);

    const far = await displayCase(page, 'en', 'Asia/Tokyo', AD_LAST_DAY);
    expect(far.key).toBe('10000-01-01');
    expect(far.exact).toBe(far.exactPlain);

    // Non-Gregorian calendars keep their pre-review output: Hebrew has no
    // ambiguous zero year, while Japanese already renders its own ancient era.
    const hebrew = await displayCase(page, 'en-u-ca-hebrew', 'UTC', BCE_START);
    expect(hebrew.exact).toBe(hebrew.exactPlain);
    const japanese = await displayCase(
      page,
      'en-u-ca-japanese',
      'UTC',
      BCE_START,
    );
    expect(japanese.exact).toBe(japanese.exactPlain);

    // Arabic numbering is honored while the Gregorian BCE era is added.
    const arabic = await displayCase(page, 'ar-EG', 'UTC', BCE_START);
    expect(arabic.exact).toBe(arabic.exactEra);
    expect(arabic.exact).not.toBe(arabic.exactPlain);
    expect(arabic.key).toBe('0000-01-01');
  });

  test('groupByDay keeps BCE and AD runs apart', async ({ page }) => {
    await openFixture(page);

    const keys = await page.evaluate(
      async ({ bceEnd, adEnd }) => {
        const url = '/packages/element/src/format.ts';
        const format = (await import(/* @vite-ignore */ url)) as {
          groupByDay<T>(
            items: readonly T[],
            getRecordedAt: (item: T) => string,
            locale: string,
            timeZone: string,
          ): readonly { readonly key: string }[];
        };
        const rows = [
          { id: 'ad-end', recordedAt: adEnd },
          { id: 'bce-end', recordedAt: bceEnd },
        ];
        return format
          .groupByDay(rows, (row) => row.recordedAt, 'en', 'UTC')
          .map((group) => group.key);
      },
      { bceEnd: BCE_END, adEnd: AD_END },
    );

    expect(keys).toEqual(['1-12-31', '0000-12-31']);
  });

  test('the element renders BCE and AD rows under separate era-aware headings', async ({
    page,
  }) => {
    await openFixture(page);

    await page.evaluate(async () => {
      const url = '/test/browser/support/page-harness.ts';
      const harness = (await import(/* @vite-ignore */ url)) as {
        sampleEntries(): Record<string, unknown>[];
        setupFunctional(options: Record<string, unknown>): void;
      };
      const entries = harness
        .sampleEntries()
        .slice(0, 2)
        .map((entry, index) => ({
          ...entry,
          id: `era-entry-${index}`,
          recordedAt:
            index === 0
              ? '0001-12-31T23:59:59.000Z'
              : '0000-12-31T23:59:59.000Z',
        }));
      harness.setupFunctional({ entries, locale: 'en', timeZone: 'UTC' });
    });

    const entries = page.locator('#host-0 [part~="entry"]');
    await expect(entries).toHaveCount(2);

    const headings = await page.locator('#host-0 h3').allTextContents();
    expect(headings).toHaveLength(2);

    const expected = await page.evaluate(() => {
      const options: Intl.DateTimeFormatOptions = {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        timeZone: 'UTC',
      };
      return {
        bce: new Intl.DateTimeFormat('en', {
          ...options,
          era: 'short',
        }).format(new Date('0000-12-31T23:59:59.000Z')),
        ad: new Intl.DateTimeFormat('en', options).format(
          new Date('0001-12-31T23:59:59.000Z'),
        ),
      };
    });

    expect(expected.bce).not.toBe(expected.ad);
    expect([...headings].sort()).toEqual([expected.bce, expected.ad].sort());
    expect(headings.some((heading) => heading.includes('BC'))).toBe(true);
  });
});
