/**
 * `@timelinekit/core/controller` — headless public entry point.
 *
 * T1 implements the read-only viewer. Submission methods are present but reject
 * with `TimelineSubmissionUnavailableError` until T3.
 */

export * from './types.js';
export { createTimelineController } from './controller.js';
