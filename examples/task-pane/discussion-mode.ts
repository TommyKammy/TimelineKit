import type { TimelineDictionary, TimelineKitElement } from '@timelinekit/element';
import { bindHostNavigation } from '@timelinekit/element/navigation';

/** Share this binding across summary, search and bookmark panels.
 * Abort the connection before changing tabs or replacing the viewer. */
export function discussionNavigation(
  timeline: TimelineKitElement,
  signal: AbortSignal,
  dictionaryFor: (commentsOnly: boolean) => TimelineDictionary,
  fallbackFocus?: () => HTMLElement | null,
) {
  return bindHostNavigation(timeline, {
    signal,
    getMode: () => timeline.hasAttribute('data-comments-only'),
    modeFor: () => false,
    applyMode(commentsOnly) {
      // The SDK owns the filter. This callback only changes presentation.
      timeline.controls = { filter: !commentsOnly, refresh: false, details: false };
      timeline.dictionary = dictionaryFor(commentsOnly);
      timeline.toggleAttribute('data-comments-only', commentsOnly);
    },
    ...(fallbackFocus && { fallbackFocus }),
  });
}
