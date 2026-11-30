/**
 * Review 3 — independent era / day-key checks (owner: c-independent).
 *
 * The fixture family and assertions are derived from the approved C2 contract
 * (`docs/review3-approved-followup.md`) and the review-two C2 observations:
 *
 *  - a BCE date must not share a day key with the CE date that carries the
 *    same displayed year, in both `en` and `ja`;
 *  - a UTC year-0001 instant that a negative-offset zone moves into 1 BC must
 *    group as BCE, not as CE year 1;
 *  - BCE display text must carry an era marker so it differs from CE year 1;
 *  - ordinary CE keys and display text must stay byte-for-byte compatible with
 *    the pre-change output, including the upper year boundary.
 *
 * This test is intentionally source-relative: when it is copied into the fixed
 * 697b66f snapshot it resolves the snapshot's `packages/element/src/format.ts`,
 * not the working tree. The identity log makes that observable in the RED /
 * control evidence without depending on an alias for a non-exported helper.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  dayKey,
  formatDayLabel,
  formatExactDateTime,
  groupByDay,
} from '../packages/element/src/format.js';

const UTC = 'UTC';
const NEW_YORK = 'America/New_York';
const KIRITIMATI = 'Pacific/Kiritimati';

const BCE_UTC_0000 = '0000-01-01T00:00:00.000Z';
const BCE_UTC_0000_END = '0000-12-31T23:59:59.000Z';
const CE_UTC_0001 = '0001-01-01T00:00:00.000Z';
const CE_UTC_0001_END = '0001-12-31T23:59:59.000Z';
const CE_UTC_9999_END = '9999-12-31T23:59:59.000Z';

type Row = { readonly id: string; readonly recordedAt: string };

const row = (id: string, recordedAt: string): Row => ({ id, recordedAt });

const SOURCE_IDENTITY = (() => {
  const url = new URL('../packages/element/src/format.ts', import.meta.url);
  const digest = createHash('sha256').update(readFileSync(url)).digest('hex');
  return `${url.pathname} ${digest}`;
})();

if (process.env.REVIEW3_IDENTITY === '1') {
  // eslint-disable-next-line no-console
  console.log(`[review3-era-identity] ${SOURCE_IDENTITY} cwd=${process.cwd()}`);
}

/**
 * The pre-change formatter options. These assertions intentionally reproduce
 * the old output through the platform formatter instead of calling the
 * implementation under test, so an AD-era suffix (or a locale/position change)
 * is visible as a regression.
 */
function expectedExact(iso: string, locale: string, timeZone: string): string {
  return new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
    timeZone,
  }).format(new Date(iso));
}

function expectedDay(iso: string, locale: string, timeZone: string): string {
  return new Intl.DateTimeFormat(locale, {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone,
  }).format(new Date(iso));
}

describe('C2 era-aware day keys', () => {
  it('gives BCE year 0000 its own key instead of reusing the CE year-0001 key', () => {
    expect(dayKey(BCE_UTC_0000, UTC)).toBe('0000-01-01');
    expect(dayKey(BCE_UTC_0000_END, UTC)).toBe('0000-12-31');

    // CE year 1 may keep its historical (non-padded) key, but it must never
    // collide with the BCE key for the same displayed year.
    expect(dayKey(CE_UTC_0001, UTC)).not.toBe(dayKey(BCE_UTC_0000, UTC));
    expect(dayKey(CE_UTC_0001_END, UTC)).not.toBe(dayKey(BCE_UTC_0000_END, UTC));
  });

  it('keys a UTC year-0001 instant as BCE after a negative-offset zone moves it', () => {
    // 0001-01-01T00:00Z is 0000-12-31 local in New York (1 BC, astronomical 0).
    expect(dayKey(CE_UTC_0001, NEW_YORK)).toBe('0000-12-31');
    expect(dayKey(CE_UTC_0001_END, NEW_YORK)).not.toBe(
      dayKey(CE_UTC_0001, NEW_YORK),
    );
  });

  it('keeps ordinary CE keys unchanged, including the upper year boundary', () => {
    expect(dayKey('2026-12-01T00:00:00.000Z', UTC)).toBe('2026-12-01');
    expect(dayKey('2026-12-01T00:00:00.000Z', NEW_YORK)).toBe('2026-11-30');
    expect(dayKey('2026-12-01T00:00:00.000Z', 'Asia/Tokyo')).toBe('2026-12-01');
    expect(dayKey(CE_UTC_9999_END, UTC)).toBe('9999-12-31');
    // A +14 zone moves the valid 4-digit input into local year 10000. The key
    // must remain the local calendar date and must not be mistaken for BCE.
    expect(dayKey(CE_UTC_9999_END, KIRITIMATI)).toBe('10000-01-01');
  });

  it('keeps same-day runs together inside one era', () => {
    const bceRows = [
      row('bce-a', '0000-02-29T01:00:00.000Z'),
      row('bce-b', '0000-02-29T23:00:00.000Z'),
    ];
    const ceRows = [
      row('ce-a', '2026-11-30T01:00:00.000Z'),
      row('ce-b', '2026-11-30T23:00:00.000Z'),
    ];

    const bceGroups = groupByDay(bceRows, (item) => item.recordedAt, 'en', UTC);
    expect(bceGroups).toHaveLength(1);
    expect(bceGroups[0]?.items.map((item) => item.id)).toEqual([
      'bce-a',
      'bce-b',
    ]);

    const ceGroups = groupByDay(ceRows, (item) => item.recordedAt, 'en', UTC);
    expect(ceGroups).toHaveLength(1);
    expect(ceGroups[0]?.items.map((item) => item.id)).toEqual(['ce-a', 'ce-b']);
  });
});

describe('C2 era-aware grouping', () => {
  it('separates a BCE run from a CE run with the same displayed year at UTC', () => {
    const rows = [
      row('ce-end', CE_UTC_0001_END),
      row('bce-end', BCE_UTC_0000_END),
    ];
    const groups = groupByDay(rows, (item) => item.recordedAt, 'en', UTC);

    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.items.map((item) => item.id))).toEqual([
      ['ce-end'],
      ['bce-end'],
    ]);
    expect(groups[0]?.key).not.toBe(groups[1]?.key);
    expect(groups[1]?.key).toBe('0000-12-31');
    expect(groups[0]?.label).not.toBe(groups[1]?.label);
  });

  it('separates a UTC CE instant moved to BCE by a negative-offset zone', () => {
    const rows = [
      row('local-ce', CE_UTC_0001_END),
      row('local-bce', CE_UTC_0001),
    ];
    const groups = groupByDay(rows, (item) => item.recordedAt, 'en', NEW_YORK);

    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.items.map((item) => item.id))).toEqual([
      ['local-ce'],
      ['local-bce'],
    ]);
    expect(groups[0]?.key).not.toBe(groups[1]?.key);
    expect(groups[1]?.key).toBe('0000-12-31');
  });

  it('keeps an ordinary modern day in one group with its historical key', () => {
    const rows = [
      row('modern-a', '2026-12-01T00:10:00.000Z'),
      row('modern-b', '2026-12-01T23:50:00.000Z'),
    ];
    const groups = groupByDay(rows, (item) => item.recordedAt, 'ja', UTC);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.key).toBe('2026-12-01');
  });
});

describe('C2 era-aware display', () => {
  it('marks BCE exact timestamps in en and ja and differs from CE year 1', () => {
    for (const locale of ['en', 'ja']) {
      const bce = formatExactDateTime(BCE_UTC_0000, locale, UTC);
      const ce = formatExactDateTime(CE_UTC_0001, locale, UTC);
      expect(bce, `${locale} BCE exact`).not.toBe(ce);
      if (locale === 'en') {
        expect(bce).toMatch(/\bBCE?\b/);
        expect(ce).not.toMatch(/\b(?:BCE?|AD)\b/);
      } else {
        expect(bce).toContain('紀元前');
        expect(ce).not.toContain('紀元前');
        expect(ce).not.toContain('西暦');
      }
    }
  });

  it('marks BCE day labels in en and ja and differs from CE year 1', () => {
    for (const locale of ['en', 'ja']) {
      const bce = formatDayLabel(BCE_UTC_0000_END, locale, UTC);
      const ce = formatDayLabel(CE_UTC_0001_END, locale, UTC);
      expect(bce, `${locale} BCE day`).not.toBe(ce);
      if (locale === 'en') {
        expect(bce).toMatch(/\bBCE?\b/);
        expect(ce).not.toMatch(/\b(?:BCE?|AD)\b/);
      } else {
        expect(bce).toContain('紀元前');
        expect(ce).not.toContain('紀元前');
        expect(ce).not.toContain('西暦');
      }
    }
  });

  it('preserves ordinary CE exact and day text in en/ja across zones and the year boundary', () => {
    const cases: readonly { iso: string; locale: string; zone: string }[] = [
      { iso: '2026-12-01T00:00:00.000Z', locale: 'en', zone: UTC },
      { iso: '2026-12-01T00:00:00.000Z', locale: 'ja', zone: UTC },
      { iso: '2026-12-01T00:00:00.000Z', locale: 'en', zone: NEW_YORK },
      { iso: '2026-12-01T00:00:00.000Z', locale: 'ja', zone: NEW_YORK },
      { iso: '2026-07-04T12:34:56.000Z', locale: 'en', zone: 'Asia/Tokyo' },
      { iso: '2026-07-04T12:34:56.000Z', locale: 'ja', zone: 'Asia/Tokyo' },
      { iso: CE_UTC_9999_END, locale: 'en', zone: UTC },
      { iso: CE_UTC_9999_END, locale: 'ja', zone: UTC },
      { iso: CE_UTC_9999_END, locale: 'en', zone: KIRITIMATI },
      { iso: CE_UTC_9999_END, locale: 'ja', zone: KIRITIMATI },
    ];

    for (const { iso, locale, zone } of cases) {
      const exact = formatExactDateTime(iso, locale, zone);
      expect(exact, `${locale} ${zone} exact ${iso}`).toBe(
        expectedExact(iso, locale, zone),
      );
      const day = formatDayLabel(iso, locale, zone);
      expect(day, `${locale} ${zone} day ${iso}`).toBe(
        expectedDay(iso, locale, zone),
      );
      // No AD/西暦 marker may leak into ordinary CE text.
      if (locale === 'en') {
        expect(exact).not.toMatch(/\b(?:BCE?|AD)\b/);
        expect(day).not.toMatch(/\b(?:BCE?|AD)\b/);
      } else {
        expect(exact).not.toContain('紀元前');
        expect(exact).not.toContain('西暦');
        expect(day).not.toContain('紀元前');
        expect(day).not.toContain('西暦');
      }
    }
  });

  it('keeps the invalid-input fallback unchanged', () => {
    expect(formatExactDateTime('not-a-date', 'en', UTC)).toBe('not-a-date');
    expect(formatDayLabel('2026-13-99T99:99:99Z', 'en', UTC)).toBe(
      '2026-13-99T99:99:99Z',
    );
  });
});
