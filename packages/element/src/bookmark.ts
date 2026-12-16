import type { ReadonlyTimelineEntry } from '@timelinekit/core';
import type { TimelineEntryAction } from './contract.js';

/** Compose with the host's existing entryActions. Only call this for viewers
 * allowed to save a position. The host must reauthorize the write. */
export function bookmarkAction(
  entry: ReadonlyTimelineEntry,
  label: string,
  onSelect: TimelineEntryAction['onSelect'],
): TimelineEntryAction | null {
  return entry.family === 'comment' && entry.contentState === 'visible' && entry.audience === 'participants'
    ? { id: 'bookmark', label, onSelect }
    : null;
}
