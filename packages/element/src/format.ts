/**
 * Date and time formatting for the standard timeline UI.
 *
 * Formatting is intentionally explicit: the host supplies `locale` and
 * `timeZone`, and the view never falls back to the device time zone. Invalid
 * values degrade to `en` / `UTC` instead of throwing inside a render.
 *
 * These helpers are pure (no DOM, no clock); the timeline only formats
 * timestamps that the validated entries already carry.
 */

export const DEFAULT_LOCALE = 'en';
export const DEFAULT_TIME_ZONE = 'UTC';

type FormatterKind = 'exact' | 'day' | 'day-key';

const formatterCache = new Map<string, Intl.DateTimeFormat>();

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
  const options: Intl.DateTimeFormatOptions =
    kind === 'exact'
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
      : kind === 'day'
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
            timeZone,
          };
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

/** Exact date and time in the host-selected zone, including seconds and zone. */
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
    return formatter('exact', locale, timeZone).format(value);
  } catch {
    return iso;
  }
}

/** Local calendar day label used as a date-group heading. */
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
    return formatter('day', locale, timeZone).format(value);
  } catch {
    return iso;
  }
}

/**
 * Stable day key (`YYYY-MM-DD`) in the host-selected zone. The key is built
 * from `formatToParts` so it never depends on locale-specific separators.
 */
export function dayKey(iso: string, timeZone: string): string {
  const value = timestamp(iso);
  if (value === null) {
    return iso;
  }
  try {
    const parts = formatter('day-key', DEFAULT_LOCALE, timeZone).formatToParts(
      value,
    );
    const year = parts.find((part) => part.type === 'year')?.value ?? '';
    const month = parts.find((part) => part.type === 'month')?.value ?? '';
    const day = parts.find((part) => part.type === 'day')?.value ?? '';
    if (year && month && day) {
      return `${year}-${month}-${day}`;
    }
  } catch {
    // fall through to the UTC prefix below
  }
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(iso);
  return match?.[1] ?? iso;
}

export type DayGroup<T> = {
  /** `YYYY-MM-DD` in the display time zone. */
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
