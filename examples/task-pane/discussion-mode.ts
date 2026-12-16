import type { TimelineDictionary, TimelineKitElement } from '@timelinekit/element';

/** The host has already configured the initial mode and data-comments-only.
 * The SDK owns the filter during navigation. Only update the host presentation. */
function applyDiscussionMode(
  timeline: TimelineKitElement,
  commentsOnly: boolean,
  dictionaryFor: (commentsOnly: boolean) => TimelineDictionary,
) {
  if (timeline.hasAttribute('data-comments-only') === commentsOnly) return;

  // Switching dictionaries can replace rows. Never transfer focus from a
  // descendant action, the composer or an external toolbar to the row.
  const active = timeline.shadowRoot?.activeElement;
  const focused = active?.matches('[part~="entry"]')
    ? timeline.submissionController?.getState().entries.find(
        entry => timeline.findVisibleEntry(entry.id) === active,
      )
    : undefined;

  timeline.controls = { filter: !commentsOnly, refresh: false, details: false };
  timeline.dictionary = dictionaryFor(commentsOnly);
  timeline.toggleAttribute('data-comments-only', commentsOnly);

  if (!focused || active?.isConnected) return;
  const row = timeline.findVisibleEntry(focused.id);
  if (row && timeline.ownerDocument.activeElement === timeline.ownerDocument.body) {
    row.tabIndex = -1;
    row.focus({ preventScroll: true });
  }
}

/** Create once per navigation sequence, not once per panel opening.
 * Abort the sequence and call resetNavigation() before a manual tab switch. */
export function discussionNavigation(
  timeline: TimelineKitElement,
  signal: AbortSignal,
  dictionaryFor: (commentsOnly: boolean) => TimelineDictionary,
) {
  let origin: boolean | undefined;
  const revealEntry: TimelineKitElement['revealEntry'] = async (target, options) => {
    if (signal.aborted) return { status: 'cancelled' };
    const commentsOnly = timeline.hasAttribute('data-comments-only');
    const result = await timeline.revealEntry(target, options);
    if (result.status === 'shown' && !signal.aborted && !options?.signal?.aborted) {
      origin ??= commentsOnly;
      applyDiscussionMode(timeline, false, dictionaryFor);
    }
    return result;
  };
  async function restorePosition() {
    const result = await timeline.restorePosition({ signal });
    if (result.status === 'shown' && !signal.aborted && origin !== undefined) {
      applyDiscussionMode(timeline, origin, dictionaryFor);
      origin = undefined;
    }
    return result;
  }
  return { revealEntry, restorePosition };
}
