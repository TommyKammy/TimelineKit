/**
 * UI copy for the standard timeline.
 *
 * `locale` decides date formatting only. `dictionary` decides UI copy and is
 * always explicit: a Japanese locale with no Japanese dictionary still renders
 * English copy. Missing keys fall back to the built-in English dictionary.
 * Lookup uses own properties only, so prototype pollution or a dictionary
 * built with `Object.create` cannot inject copy. Values are always inserted
 * with `textContent`.
 */

import type { TimelineDictionary } from './contract.js';

export const en = Object.freeze({
  'timeline.label': 'Activity',
  'timeline.refresh': 'Refresh',
  'timeline.filterLabel': 'Activity type',
  'timeline.filterAll': 'All types',
  'timeline.filterHint': 'Types found in the loaded activity.',
  'timeline.loadOlder': 'Load older activity',
  'timeline.latest': 'Return to latest',
  'timeline.endOfHistory': 'No older activity in this view.',
  'timeline.status.unconfigured': 'Set a provider and context to load activity.',
  'timeline.status.loading': 'Loading activity.',
  'timeline.status.loadingMore': 'Loading older activity.',
  'timeline.status.refreshing': 'Refreshing activity.',
  'timeline.status.count': 'Showing {count} entries, newest first.',
  'timeline.status.countOne': 'Showing 1 entry, newest first.',
  'timeline.status.filtered': 'Filtered to {filter}.',
  'timeline.status.olderRange': 'Showing an older range.',
  'timeline.status.retention': 'This range reached the display limit; older activity continues.',
  'timeline.status.stale': 'Could not refresh. Showing previously loaded activity.',
  'timeline.status.autoFollowStopped': 'Older activity may continue.',
  'timeline.status.empty': 'No activity to show.',
  'timeline.status.emptyFiltered': 'No activity matches the selected type.',
  'timeline.status.error': 'Activity could not be loaded. {message}',
  'timeline.status.contractViolation': 'The activity response did not satisfy the contract ({code}).',
  'timeline.status.cursorExpired': 'The older-history link expired. Reload the latest activity.',
  'timeline.entry.recorded': 'Recorded',
  'timeline.entry.occurredLabel': 'Occurred',
  'timeline.entry.details': 'View details',
  'timeline.body.showMore': 'Show full text',
  'timeline.body.showLess': 'Show less',
  'timeline.entry.initiatedBy': 'via {name}',
  'timeline.entry.audience.participants': 'Participants',
  'timeline.entry.audience.internal': 'Internal note',
  'timeline.entry.restricted.redacted': 'Content hidden',
  'timeline.entry.restricted.deleted': 'Entry removed',
  'timeline.change.before': 'Before',
  'timeline.change.after': 'After',
  'timeline.value.null': 'null value',
  'timeline.value.empty': 'empty text',
  'timeline.value.absent': 'Not set',
  'timeline.value.redacted': 'Redacted',
  'timeline.empty.title': 'No activity yet',
} satisfies TimelineDictionary);

export type MessageKey = keyof typeof en;

const enRecord: TimelineDictionary = en;

function ownString(
  source: TimelineDictionary | undefined,
  key: string,
): string | null {
  if (!source || typeof source !== 'object') {
    return null;
  }
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  if (!descriptor || !('value' in descriptor)) {
    return null;
  }
  return typeof descriptor.value === 'string' ? descriptor.value : null;
}

/** Resolves one message with own-property dictionary lookup and English fallback. */
export function lookupMessage(
  dictionary: TimelineDictionary | undefined,
  key: string,
): string {
  const own = ownString(dictionary, key);
  if (own !== null) {
    return own;
  }
  const fallback = ownString(enRecord, key);
  return fallback ?? key;
}

export type Translate = (
  key: string,
  values?: Readonly<Record<string, string | number>>,
) => string;

/**
 * Creates a translator. Template replacement is a literal `{name}` substitution
 * (no HTML, no expressions) and unknown placeholders stay untouched.
 */
export function createTranslator(
  dictionary: TimelineDictionary | undefined,
): Translate {
  return (key, values) => {
    const template = lookupMessage(dictionary, key);
    if (!values) {
      return template;
    }
    return template.replace(/\{([a-z][a-z0-9]*)\}/gi, (match, name: string) => {
      const value = values[name];
      return value === undefined ? match : String(value);
    });
  };
}
