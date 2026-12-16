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
  'timeline.newer': 'Show newer activity',
  'timeline.newerEnd': 'No newer activity.',
  'timeline.newerFailed': 'Unable to continue. Refresh the timeline.',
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
  'timeline.entry.actions': 'Entry actions',
  'timeline.entry.copy': 'Copy link',
  'timeline.entry.copied': 'Link copied',
  'timeline.entry.copyFailed': 'Copy failed. Retry',
  'timeline.entry.actionLabel': '{action}: {actor}, {time}',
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
  'timeline.composer.audienceLabel': 'Audience',
  'timeline.composer.audience.participants': 'Participants comment',
  'timeline.composer.audience.internal': 'Internal note',
  'timeline.composer.audienceStatic': 'Audience: {audience}',
  'timeline.composer.audienceHint.participants': 'Visible to people who can view this record.',
  'timeline.composer.audienceHint.internal': 'Visible to internal staff only. Not shared with participants.',
  'timeline.composer.label': 'Comment text',
  'timeline.composer.hint': 'Plain text. Enter adds a line; use the button to post.',
  'timeline.composer.placeholder': 'Write a comment',
  'timeline.composer.byteCount': '{used} / {max} bytes',
  'timeline.composer.tooLong': 'This text is longer than the comment limit.',
  'timeline.composer.invalid': 'The comment could not be sent from this form.',
  'timeline.composer.check': 'Check status',
  'timeline.composer.retry': 'Retry same comment',
  'timeline.composer.posting': 'Posting...',
  'timeline.composer.submit.participants': 'Post to participants',
  'timeline.composer.submit.internal': 'Add internal note',
  'timeline.submission.checking': 'Checking the submission status...',
  'timeline.submission.sending': 'Posting the comment...',
  'timeline.submission.pending': 'The host is still processing this comment.',
  'timeline.submission.retryAfter': 'Check again in about {seconds} seconds.',
  'timeline.submission.pendingManual': 'Automatic checks stopped; check the status manually.',
  'timeline.submission.unknown': 'The comment may or may not be saved. Check the status before trying again.',
  'timeline.submission.unknownManual': 'Automatic checks stopped. Check the status or retry the same comment.',
  'timeline.submission.reconciliation': 'Automatic retry stopped. Confirm this comment in the host record.',
  'timeline.submission.conflict': 'Conflicting results were reported for this comment. Confirm it in the host record.',
  'timeline.submission.committed': 'Comment saved.',
  'timeline.submission.committedProjectionPending': 'Comment saved. The activity list will show it after processing finishes.',
  'timeline.submission.committedFiltered': 'Comment saved. The current activity filter does not show it.',
  'timeline.submission.committedRefreshing': 'Comment saved. Refreshing the activity list...',
  'timeline.submission.committedRefreshFailed': 'Comment saved. The activity list could not be refreshed.',
  'timeline.submission.rejected': 'The comment was rejected: {message} ({code})',
  'timeline.submission.rejectedUnknown': 'The comment was rejected.',
  'timeline.submission.rejectedEdit': 'Edit the text and post it again as a new comment.',
  'timeline.submission.expired': 'The result can no longer be retried automatically. Confirm it in the host record.',
  'timeline.submission.requestFailed': 'The result is not confirmed: {message}',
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
