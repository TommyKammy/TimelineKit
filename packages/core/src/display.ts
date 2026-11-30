/**
 * Pure display projections for T1.
 *
 * These helpers do not format dates, localize copy, or touch the DOM. They turn
 * a validated entry into a closed, frozen view model that a UI (T2) or a host
 * can render without re-reading arbitrary provider payloads. Text is never
 * interpreted as HTML.
 */

import {
  LIMITS,
  type Audience,
  type ContentState,
  type EntryFamily,
  type ReadonlyChangeView,
  type ReadonlyTimelineEntry,
} from './model.js';
import { deepFreeze, isPlainObject } from './internal/json.js';

/** A bounded text preview. When `truncated` is true the last character is `…`. */
export type TextPreview = {
  readonly text: string;
  readonly truncated: boolean;
};

export type EntryDisplayView = {
  readonly id: string;
  readonly family: EntryFamily;
  readonly contentState: ContentState;
  readonly summary: string;
  readonly actorLabel: string;
  readonly audience: Audience;
  readonly recordedAt: string;
  readonly occurredAt: string | null;
  /** Visible body text (`plainText` for structured bodies); `null` for changes or restricted rows. */
  readonly text: string | null;
  /** Bounded preview of `text`; `null` when there is no text. */
  readonly preview: TextPreview | null;
  /** Change values. Empty for non-change or restricted rows. */
  readonly changes: readonly ReadonlyChangeView[];
};

export type EntryDisplayOptions = {
  /** Preview length in Unicode code points; defaults to `LIMITS.previewCharsMax`. */
  previewChars?: number;
};

function bodyText(entry: ReadonlyTimelineEntry): string | null {
  if (entry.contentState !== 'visible') {
    return null;
  }
  const content = entry.content;
  if (content.kind === 'change') {
    return null;
  }
  if (content.kind === 'comment') {
    return content.body.format === 'plain'
      ? content.body.text
      : content.body.plainText;
  }
  if (!content.body) {
    return null;
  }
  return content.body.format === 'plain'
    ? content.body.text
    : content.body.plainText;
}

/**
 * Truncates text to at most `maxChars` Unicode code points without splitting a
 * surrogate pair. The ellipsis counts toward the limit.
 */
export function createTextPreview(
  text: string,
  maxChars: number = LIMITS.previewCharsMax,
): TextPreview {
  if (
    !Number.isSafeInteger(maxChars) ||
    maxChars < 1 ||
    maxChars > LIMITS.previewCharsMax
  ) {
    throw new TypeError('maxChars must be a positive integer within LIMITS');
  }
  let codePoints = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      index += 1;
    }
    codePoints += 1;
  }
  if (codePoints <= maxChars) {
    return deepFreeze({ text, truncated: false });
  }
  let output = '';
  let written = 0;
  for (let index = 0; index < text.length && written < maxChars - 1; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      output += text.slice(index, index + 2);
      index += 1;
    } else {
      output += text[index];
    }
    written += 1;
  }
  return deepFreeze({ text: `${output}…`, truncated: true });
}

function copyChange(change: ReadonlyChangeView): ReadonlyChangeView {
  const copy = (
    value: ReadonlyChangeView['before'],
  ): ReadonlyChangeView['before'] => {
    if (value.state !== 'value') {
      return { state: value.state };
    }
    return { state: 'value', value: value.value };
  };
  return {
    fieldId: change.fieldId,
    label: change.label,
    before: copy(change.before),
    after: copy(change.after),
  };
}

/**
 * Projects one validated entry into a closed display model. The input is
 * expected to come from `validateTimelineEntry` or a controller snapshot; this
 * helper intentionally does not validate unknown payloads.
 */
export function toEntryDisplayView(
  entry: ReadonlyTimelineEntry,
  options: EntryDisplayOptions = {},
): EntryDisplayView {
  if (entry === null || typeof entry !== 'object') {
    throw new TypeError('entry must be a TimelineEntry');
  }
  const optionRecord: Record<string, unknown> = isPlainObject(options)
    ? options
    : {};
  const previewChars =
    optionRecord.previewChars === undefined
      ? LIMITS.previewCharsMax
      : optionRecord.previewChars;
  if (typeof previewChars !== 'number') {
    throw new TypeError('previewChars must be a number');
  }
  const text = bodyText(entry);
  const changes =
    entry.contentState === 'visible' && entry.content.kind === 'change'
      ? entry.content.changes.map(copyChange)
      : [];
  const display: EntryDisplayView = {
    id: entry.id,
    family: entry.family,
    contentState: entry.contentState,
    summary: entry.summary,
    actorLabel: entry.actor.label,
    audience: entry.audience,
    recordedAt: entry.recordedAt,
    occurredAt: entry.occurredAt ?? null,
    text,
    preview: text === null ? null : createTextPreview(text, previewChars),
    changes,
  };
  return deepFreeze(display);
}
