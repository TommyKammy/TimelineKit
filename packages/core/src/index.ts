/**
 * `@timelinekit/core` — pure public entry point.
 *
 * This entry is pure: it must not import the controller subpath, the element
 * package, DOM APIs, fetch, a database driver, the real clock, or a random
 * source. G0 fixed the DTO shapes; T1 adds the non-destructive validators and
 * display projections implemented here.
 */

export * from './model.js';

export {
  validateTimelineEntry,
  validateTimelinePage,
  validateSubmissionStatus,
} from './validate.js';

export { createTextPreview, toEntryDisplayView } from './display.js';
export type {
  EntryDisplayOptions,
  EntryDisplayView,
  TextPreview,
} from './display.js';
