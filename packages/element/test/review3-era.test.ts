import { describe, expect, it } from 'vitest';
import {
  dayKey,
  formatDayLabel,
  formatExactDateTime,
  groupByDay,
} from '../src/format.js';

/**
 * Review 3, C2: the schema and validator accept years 0000/0001, and a
 * positive/negative time-zone offset can move a legal UTC timestamp into the
 * BCE era. These tests lock the display contract:
 *
 * - AD day keys and AD display strings keep their pre-review behavior.
 * - BCE local dates get an ISO 8601 astronomical-year key (1 BC = 0000,
 *   2 BC = -0001) so the same key never names two eras.
 * - Gregorian BCE display strings name the era; AD strings do not.
 */
const BCE_START = '0000-01-01T00:00:00.000Z';
const BCE_LEAP_DAY = '0000-02-29T00:00:00.000Z';
const BCE_END = '0000-12-31T23:59:59.000Z';
const AD_START = '0001-01-01T00:00:00.000Z';
const AD_END = '0001-12-31T23:59:59.000Z';
const AD_LAST_DAY = '9999-12-31T23:59:59.000Z';

function exactOptions(timeZone: string): Intl.DateTimeFormatOptions {
  return {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
    timeZone,
  };
}

function dayOptions(timeZone: string): Intl.DateTimeFormatOptions {
  return {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone,
  };
}

function expectedExact(
  iso: string,
  locale: string,
  timeZone: string,
  era = false,
): string {
  const options = exactOptions(timeZone);
  return new Intl.DateTimeFormat(
    locale,
    era ? { ...options, era: 'short' } : options,
  ).format(new Date(iso));
}

function expectedDayLabel(
  iso: string,
  locale: string,
  timeZone: string,
  era = false,
): string {
  const options = dayOptions(timeZone);
  return new Intl.DateTimeFormat(
    locale,
    era ? { ...options, era: 'short' } : options,
  ).format(new Date(iso));
}

describe('review3 era-aware day keys', () => {
  it('keeps existing AD keys and the local extended year unchanged', () => {
    expect(dayKey('2026-11-30T05:30:00.000Z', 'Asia/Tokyo')).toBe('2026-11-30');
    expect(dayKey(AD_START, 'UTC')).toBe('1-01-01');
    expect(dayKey(AD_END, 'UTC')).toBe('1-12-31');
    expect(dayKey(AD_LAST_DAY, 'UTC')).toBe('9999-12-31');
    expect(dayKey(AD_LAST_DAY, 'Asia/Tokyo')).toBe('10000-01-01');
  });

  it('keys BCE local dates in astronomical ISO years', () => {
    expect(dayKey(BCE_START, 'UTC')).toBe('0000-01-01');
    expect(dayKey(BCE_LEAP_DAY, 'UTC')).toBe('0000-02-29');
    expect(dayKey(BCE_END, 'UTC')).toBe('0000-12-31');
    expect(dayKey(BCE_START, 'UTC')).not.toBe(dayKey(AD_START, 'UTC'));
    expect(dayKey(BCE_END, 'UTC')).not.toBe(dayKey(AD_END, 'UTC'));
  });

  it('does not collide when a time zone moves a legal year into BCE', () => {
    expect(dayKey(BCE_START, 'America/New_York')).toBe('-0001-12-31');
    expect(dayKey(AD_START, 'America/New_York')).toBe('0000-12-31');
    expect(dayKey(AD_END, 'America/New_York')).toBe('1-12-31');
    expect(
      new Set([
        dayKey(BCE_START, 'America/New_York'),
        dayKey(AD_START, 'America/New_York'),
        dayKey(AD_END, 'America/New_York'),
      ]).size,
    ).toBe(3);

    expect(dayKey(BCE_START, 'Asia/Tokyo')).toBe('0000-01-01');
    expect(dayKey(BCE_END, 'Asia/Tokyo')).toBe('1-01-01');
    expect(dayKey(BCE_START, 'Asia/Tokyo')).not.toBe(
      dayKey(AD_START, 'Asia/Tokyo'),
    );
  });

  it('keeps every legal boundary year on a stable, unique ASCII key', () => {
    const keys = [
      dayKey(BCE_START, 'UTC'),
      dayKey(BCE_LEAP_DAY, 'UTC'),
      dayKey(BCE_END, 'UTC'),
      dayKey(AD_START, 'UTC'),
      dayKey(AD_END, 'UTC'),
      dayKey(AD_LAST_DAY, 'Asia/Tokyo'),
    ];
    for (const key of keys) {
      expect(key).toMatch(/^-?\d+-\d{2}-\d{2}$/);
      expect(key).not.toContain('BC');
      expect(key).not.toContain('AD');
    }
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('groups BCE and AD runs separately and keeps one AD day merged', () => {
    const rows = [
      { id: 'ad-end', recordedAt: AD_END },
      { id: 'bce-end', recordedAt: BCE_END },
    ];
    const groups = groupByDay(rows, (row) => row.recordedAt, 'en', 'UTC');
    expect(groups.map((group) => group.key)).toEqual(['1-12-31', '0000-12-31']);
    expect(groups.map((group) => group.items.map((item) => item.id))).toEqual([
      ['ad-end'],
      ['bce-end'],
    ]);
    expect(groups[1]?.label).toBe(expectedDayLabel(BCE_END, 'en', 'UTC', true));

    const sameAdDay = groupByDay(
      [
        { id: 'a', recordedAt: AD_START },
        { id: 'b', recordedAt: '0001-01-01T12:00:00.000Z' },
      ],
      (row) => row.recordedAt,
      'en',
      'UTC',
    );
    expect(sameAdDay.map((group) => group.items.length)).toEqual([2]);
  });
});

describe('review3 era display', () => {
  it('keeps AD display unchanged for year 1 and a local year 10000', () => {
    expect(formatExactDateTime(AD_START, 'en', 'UTC')).toBe(
      expectedExact(AD_START, 'en', 'UTC'),
    );
    expect(formatExactDateTime(AD_START, 'en', 'UTC')).not.toContain('AD');
    expect(formatDayLabel(AD_START, 'ja', 'UTC')).toBe(
      expectedDayLabel(AD_START, 'ja', 'UTC'),
    );
    expect(formatExactDateTime(AD_LAST_DAY, 'en', 'Asia/Tokyo')).toBe(
      expectedExact(AD_LAST_DAY, 'en', 'Asia/Tokyo'),
    );
    expect(formatDayLabel(AD_LAST_DAY, 'ja', 'Asia/Tokyo')).toBe(
      expectedDayLabel(AD_LAST_DAY, 'ja', 'Asia/Tokyo'),
    );
  });

  it('names the era for Gregorian BCE dates in en and ja', () => {
    expect(formatExactDateTime(BCE_START, 'en', 'UTC')).toBe(
      expectedExact(BCE_START, 'en', 'UTC', true),
    );
    expect(formatExactDateTime(BCE_START, 'en', 'UTC')).toContain('BC');
    expect(formatExactDateTime(BCE_LEAP_DAY, 'en', 'UTC')).toContain('BC');
    expect(formatExactDateTime(BCE_START, 'ja', 'UTC')).toBe(
      expectedExact(BCE_START, 'ja', 'UTC', true),
    );
    expect(formatExactDateTime(BCE_START, 'ja', 'UTC')).toContain('紀元前');
    expect(formatDayLabel(BCE_END, 'en', 'UTC')).toBe(
      expectedDayLabel(BCE_END, 'en', 'UTC', true),
    );
    expect(formatDayLabel(BCE_END, 'ja', 'UTC')).toBe(
      expectedDayLabel(BCE_END, 'ja', 'UTC', true),
    );
    expect(formatDayLabel(BCE_START, 'en', 'UTC')).not.toBe(
      formatDayLabel(AD_START, 'en', 'UTC'),
    );
  });

  it('names the era when a time zone moves the display date into BCE', () => {
    const shifted = formatExactDateTime(AD_START, 'en', 'America/New_York');
    expect(shifted).toBe(
      expectedExact(AD_START, 'en', 'America/New_York', true),
    );
    expect(shifted).toContain('BC');

    const adYearEnd = formatExactDateTime(AD_END, 'en', 'America/New_York');
    expect(adYearEnd).toBe(expectedExact(AD_END, 'en', 'America/New_York'));
    expect(adYearEnd).not.toContain('AD');
    expect(shifted).not.toBe(adYearEnd);

    expect(formatDayLabel(AD_START, 'en', 'America/New_York')).toBe(
      expectedDayLabel(AD_START, 'en', 'America/New_York', true),
    );
  });

  it('honors numbering systems and leaves non-Gregorian calendars alone', () => {
    const arBce = formatExactDateTime(BCE_START, 'ar-EG', 'UTC');
    expect(arBce).toBe(expectedExact(BCE_START, 'ar-EG', 'UTC', true));
    expect(arBce).not.toBe(expectedExact(BCE_START, 'ar-EG', 'UTC'));
    expect(formatExactDateTime('2026-11-30T05:30:00.000Z', 'ar-EG', 'UTC')).toBe(
      expectedExact('2026-11-30T05:30:00.000Z', 'ar-EG', 'UTC'),
    );

    // Hebrew already names its own year and has no zero year; the local
    // Gregorian BCE flag must not inject a spurious era into its display.
    const hebrewBce = formatExactDateTime(BCE_START, 'en-u-ca-hebrew', 'UTC');
    expect(hebrewBce).toBe(expectedExact(BCE_START, 'en-u-ca-hebrew', 'UTC'));
    expect(hebrewBce).not.toBe(
      expectedExact(BCE_START, 'en-u-ca-hebrew', 'UTC', true),
    );

    // ICU renders the ancient Japanese era itself, so the base output stays.
    expect(formatExactDateTime(BCE_START, 'en-u-ca-japanese', 'UTC')).toBe(
      expectedExact(BCE_START, 'en-u-ca-japanese', 'UTC'),
    );

    // ISO 8601 is Gregorian-shaped and omits the era by default, so it gets
    // the same explicit BCE marker as the Gregorian calendar.
    expect(formatExactDateTime(BCE_START, 'en-u-ca-iso8601', 'UTC')).toBe(
      expectedExact(BCE_START, 'en-u-ca-iso8601', 'UTC', true),
    );
  });
});
