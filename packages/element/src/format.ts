/**
 * Date and time formatting for the standard timeline UI.
 *
 * Formatting is intentionally explicit: the host supplies `locale` and
 * `timeZone`, and the view never falls back to the device time zone. Invalid
 * values degrade to `en` / `UTC` instead of throwing inside a render.
 *
 * These helpers are pure (no DOM, no clock); the timeline only formats
 * timestamps that the validated entries already carry.
 *
 * Common-era output keeps its historical shape. Local Gregorian dates before
 * the common era (possible for year 0000/0001, and for common-era timestamps
 * moved backwards by a negative offset) get an explicit era marker in display
 * text and ISO 8601 astronomical years in day keys.
 */

export const DEFAULT_LOCALE = 'en';
export const DEFAULT_TIME_ZONE = 'UTC';

type FormatterKind =
  | 'exact'
  | 'exact-era'
  | 'day'
  | 'day-era'
  | 'day-key';

const formatterCache = new Map<string, Intl.DateTimeFormat>();

/**
 * A midday instant that falls in the common era in every IANA zone. The era
 * text is locale data, so BCE detection compares against this reference instead
 * of matching strings such as `BC`.
 */
const REFERENCE_COMMON_ERA_INSTANT = Date.UTC(2000, 0, 1, 12);

const referenceEraCache = new Map<string, string | null>();

/**
 * Any instant at or after this point is common-era in every IANA zone (zone
 * offsets stay well inside a day), so the common render path skips the era
 * probe entirely.
 */
const COMMON_ERA_FLOOR = (() => {
  const date = new Date(0);
  date.setUTCFullYear(1, 0, 3);
  date.setUTCHours(0, 0, 0, 0);
  return date.getTime();
})();

export function resolveLocale(locale: unknown): string {
  if (typeof locale !== 'string' || locale.trim() === '') {
    return DEFAULT_LOCALE;
  }
  try {
    const canonical = Intl.getCanonicalLocales(locale);
    return canonical[0] ?? DEFAULT_LOCALE;
  } catch {
    return DEFAULT_LOCALE;
  }
}

export function resolveTimeZone(timeZone: unknown): string {
  if (typeof timeZone !== 'string' || timeZone.trim() === '') {
    return DEFAULT_TIME_ZONE;
  }
  try {
    // Constructing a formatter is the portable validation across engines.
    new Intl.DateTimeFormat(DEFAULT_LOCALE, { timeZone }).format(0);
    return timeZone;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

function formatter(
  kind: FormatterKind,
  locale: string,
  timeZone: string,
): Intl.DateTimeFormat {
  const key = `${kind}\u0000${locale}\u0000${timeZone}`;
  const cached = formatterCache.get(key);
  if (cached) {
    return cached;
  }
  const baseOptions: Intl.DateTimeFormatOptions =
    kind === 'exact' || kind === 'exact-era'
      ? {
          year: 'numeric',
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          timeZoneName: 'short',
          timeZone,
        }
      : kind === 'day' || kind === 'day-era'
        ? {
            weekday: 'long',
            year: 'numeric',
            month: 'long',
            day: 'numeric',
            timeZone,
          }
        : {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            era: 'short',
            // The key must not depend on the host locale: force the proleptic
            // Gregorian calendar with ASCII digits so every engine and locale
            // produces one stable `YYYY-MM-DD` shape.
            calendar: 'gregory',
            numberingSystem: 'latn',
            timeZone,
          };
  const options: Intl.DateTimeFormatOptions =
    kind === 'exact-era' || kind === 'day-era'
      ? { ...baseOptions, era: 'short' }
      : baseOptions;
  const created = new Intl.DateTimeFormat(locale, options);
  formatterCache.set(key, created);
  return created;
}

/**
 * Parses a validated UTC timestamp. Falls back to `Date.parse`, which accepts
 * the exact wire format (`YYYY-MM-DDTHH:mm:ss[.SSS]Z`).
 */
function timestamp(iso: string): number | null {
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : null;
}

type LocalGregorianDate = {
  readonly year: string;
  readonly month: string;
  readonly day: string;
  readonly era: string | null;
};

function eraOf(parts: readonly Intl.DateTimeFormatPart[]): string | null {
  const value = parts.find((part) => part.type === 'era')?.value;
  return value ? value : null;
}

/**
 * Local proleptic Gregorian date parts in the display zone. This deliberately
 * ignores the host locale and its calendar: BCE detection must not depend on
 * localized era names, numbering systems, or non-Gregorian year numbering.
 */
function localGregorianDate(
  value: number,
  timeZone: string,
): LocalGregorianDate | null {
  try {
    const parts = formatter('day-key', DEFAULT_LOCALE, timeZone).formatToParts(
      value,
    );
    const year = parts.find((part) => part.type === 'year')?.value ?? '';
    const month = parts.find((part) => part.type === 'month')?.value ?? '';
    const day = parts.find((part) => part.type === 'day')?.value ?? '';
    if (!year || !month || !day) {
      return null;
    }
    return { year, month, day, era: eraOf(parts) };
  } catch {
    return null;
  }
}

function referenceEra(timeZone: string): string | null {
  const cached = referenceEraCache.get(timeZone);
  if (cached !== undefined) {
    return cached;
  }
  const era = localGregorianDate(REFERENCE_COMMON_ERA_INSTANT, timeZone)?.era;
  const resolved = era ?? null;
  referenceEraCache.set(timeZone, resolved);
  return resolved;
}

/** True when the instant's local Gregorian date falls before the common era. */
function isBeforeCommonEra(value: number, timeZone: string): boolean {
  if (value >= COMMON_ERA_FLOOR) {
    return false;
  }
  const local = localGregorianDate(value, timeZone);
  if (local?.era == null) {
    return false;
  }
  const anchor = referenceEra(timeZone);
  return anchor !== null && local.era !== anchor;
}

/**
 * ISO 8601 astronomical year for a BCE display year (`1 BC` is `0000`,
 * `2 BC` is `-0001`). Returns null for malformed input.
 */
function astronomicalYear(displayedYear: string): string | null {
  const year = Number(displayedYear);
  if (!Number.isSafeInteger(year) || year <= 0) {
    return null;
  }
  const astronomical = 1 - year;
  if (astronomical === 0) {
    return '0000';
  }
  return `-${String(-astronomical).padStart(4, '0')}`;
}

function isGregorianCalendar(calendar: string): boolean {
  return calendar === 'gregory' || calendar === 'iso8601';
}

/**
 * Chooses an era-enabled formatter only for Gregorian-shaped calendars at a
 * BCE instant. Other calendars either already render their own era (Japanese,
 * Buddhist) or have no ambiguous zero year (Hebrew), so their output stays
 * exactly as before.
 */
function displayKind(
  base: 'exact' | 'day',
  locale: string,
  timeZone: string,
  value: number,
): FormatterKind {
  if (!isBeforeCommonEra(value, timeZone)) {
    return base;
  }
  try {
    const calendar = formatter(
      base,
      locale,
      timeZone,
    ).resolvedOptions().calendar;
    if (isGregorianCalendar(calendar)) {
      return base === 'exact' ? 'exact-era' : 'day-era';
    }
  } catch {
    // fall through to the unchanged display
  }
  return base;
}

/**
 * Exact date and time in the host-selected zone, including seconds and zone.
 * Gregorian BCE dates add the locale's short era marker so year `1` is never
 * mistaken for the common era; common-era strings are unchanged.
 */
export function formatExactDateTime(
  iso: string,
  locale: string,
  timeZone: string,
): string {
  const value = timestamp(iso);
  if (value === null) {
    // Validated entries always parse; keep the raw text visible if a future
    // caller passes something else rather than rendering an empty row.
    return iso;
  }
  try {
    return formatter(
      displayKind('exact', locale, timeZone, value),
      locale,
      timeZone,
    ).format(value);
  } catch {
    return iso;
  }
}

/**
 * Local calendar day label used as a date-group heading. BCE dates on
 * Gregorian-shaped calendars include the era for the same reason as
 * `formatExactDateTime`.
 */
export function formatDayLabel(
  iso: string,
  locale: string,
  timeZone: string,
): string {
  const value = timestamp(iso);
  if (value === null) {
    return iso;
  }
  try {
    return formatter(
      displayKind('day', locale, timeZone, value),
      locale,
      timeZone,
    ).format(value);
  } catch {
    return iso;
  }
}

/**
 * Stable day key in the host-selected zone. Common-era keys keep their
 * historical shape (`2026-11-30`, and the unpadded `1-01-01` for early years).
 * BCE dates use ISO 8601 astronomical years (`0000` for 1 BC, `-0001` for
 * 2 BC), so a key never names two days or two eras. Keys are always built from
 * a fixed `en`/Gregorian/ASCII formatter, independent of the host locale.
 */
export function dayKey(iso: string, timeZone: string): string {
  const value = timestamp(iso);
  if (value === null) {
    return iso;
  }
  try {
    const local = localGregorianDate(value, timeZone);
    if (local) {
      const anchor = referenceEra(timeZone);
      if (local.era !== null && anchor !== null && local.era !== anchor) {
        const bceYear = astronomicalYear(local.year);
        if (bceYear !== null) {
          return `${bceYear}-${local.month}-${local.day}`;
        }
      }
      return `${local.year}-${local.month}-${local.day}`;
    }
  } catch {
    // fall through to the UTC prefix below
  }
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(iso);
  return match?.[1] ?? iso;
}

export type DayGroup<T> = {
  /** Stable day key in the display time zone (BCE keys use astronomical years). */
  readonly key: string;
  /** Localized date heading for this consecutive run. */
  readonly label: string;
  readonly items: readonly T[];
};

/**
 * Splits an already ordered list into consecutive same-day runs. A day that
 * appears again after another day produces a new group, so the heading always
 * describes the rows directly below it.
 */
export function groupByDay<T>(
  items: readonly T[],
  getRecordedAt: (item: T) => string,
  locale: string,
  timeZone: string,
): DayGroup<T>[] {
  const groups: { key: string; label: string; items: T[] }[] = [];
  for (const item of items) {
    const recordedAt = getRecordedAt(item);
    const key = dayKey(recordedAt, timeZone);
    const last = groups[groups.length - 1];
    if (last && last.key === key) {
      last.items.push(item);
      continue;
    }
    groups.push({
      key,
      label: formatDayLabel(recordedAt, locale, timeZone),
      items: [item],
    });
  }
  return groups;
}
