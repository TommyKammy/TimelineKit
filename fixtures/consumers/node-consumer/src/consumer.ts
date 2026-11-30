/**
 * P01 / P03 Node consumer fixture.
 *
 * This file is copied into an empty, workspace-independent consumer directory
 * and imports only the public package entries installed from tarballs. It uses
 * the pure validators / display projection and the headless controller without
 * any DOM globals. The verification script compiles it with the root
 * TypeScript devtool and runs the emitted JavaScript with Node.
 */

import {
  createTextPreview,
  toEntryDisplayView,
  validateTimelineEntry,
} from '@timelinekit/core';
import type {
  Capabilities,
  PlainBody,
  Scope,
  SubmissionStatus,
  TimelineEntry,
  TimelinePage,
} from '@timelinekit/core';
import {
  TERMINAL_SUBMISSION_PHASES,
  createTimelineController,
} from '@timelinekit/core/controller';
import type { TimelineProvider } from '@timelinekit/core/controller';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`consumer assertion failed: ${message}`);
  }
}

const scope: Scope = {
  tenantId: 'tenant_consumer',
  subject: { type: 'incident', id: 'INC-CONSUMER-001' },
};

const comment: TimelineEntry = {
  schemaVersion: 1,
  id: 'evt_consumer_comment_1',
  scope,
  projectionVersion: 1,
  family: 'comment',
  eventType: 'comment.created',
  recordedAt: '2026-11-30T02:00:00.000Z',
  audience: 'participants',
  actor: { kind: 'user', id: 'user_consumer', label: 'Consumer User' },
  summary: 'A participant comment was recorded',
  source: { name: 'consumer-fixture' },
  contentState: 'visible',
  content: {
    kind: 'comment',
    body: { format: 'plain', text: 'tarball consumer comment' },
  },
};

const committedComment: TimelineEntry = {
  ...comment,
  id: 'evt_consumer_committed_1',
  source: { name: 'consumer-fixture', eventId: 'src_consumer_committed_1' },
  content: {
    kind: 'comment',
    body: { format: 'plain', text: 'posted from the empty consumer' },
  },
};

const capabilities: Capabilities = {
  commentAudiences: ['participants', 'internal'],
  maxCommentBytes: 16 * 1024,
};

const validatedEntry = validateTimelineEntry(comment);
assert(validatedEntry.ok, 'validateTimelineEntry accepted the public entry');
const display = toEntryDisplayView(validatedEntry.value);
assert(display.id === comment.id, 'display view keeps the entry ID');
assert(display.text === 'tarball consumer comment', 'display view exposes text');
const preview = createTextPreview(display.text ?? '', 12);
assert(preview.text.endsWith('\u2026'), 'preview is bounded');

let committed = false;
let submitCalls = 0;
let statusCalls = 0;
let pendingId: string | null = null;
let sentBody: PlainBody | null = null;

const page = (entries: readonly TimelineEntry[]): TimelinePage => ({
  scope,
  viewId: 'view-consumer-1',
  accessVersion: 'access-consumer-1',
  entries,
  nextCursor: null,
  capabilities,
});

const provider: TimelineProvider = {
  async list(request) {
    assert(
      request.scope.tenantId === scope.tenantId,
      'list receives the requested scope',
    );
    return page(committed ? [committedComment, comment] : [comment]);
  },
  async submitComment(request) {
    submitCalls += 1;
    pendingId = request.submissionId;
    sentBody = request.body;
    return { status: 'pending' };
  },
  async getSubmissionStatus(request): Promise<SubmissionStatus> {
    statusCalls += 1;
    assert(
      request.submissionId === pendingId,
      'status lookup uses the same submission ID',
    );
    committed = true;
    return {
      status: 'committed',
      receipt: {
        submissionId: request.submissionId,
        scope: request.scope,
        entryId: committedComment.id,
        committedAt: '2026-11-30T03:00:00.000Z',
        projection: 'ready',
      },
    };
  },
};

const controller = createTimelineController({
  provider,
  context: { scope, viewerKey: 'viewer-consumer' },
  createSubmissionId: () => 'submission-consumer-1',
});

assert(controller.getState().phase === 'idle', 'construction performs no I/O');
await controller.refresh();
assert(controller.getState().phase === 'ready', 'initial refresh becomes ready');
assert(controller.getState().entries.length === 1, 'page entries are retained');

await controller.submit({
  audience: 'participants',
  body: { format: 'plain', text: 'posted from the empty consumer' },
});
assert(submitCalls === 1, 'submit reaches the provider once');
assert(sentBody !== null, 'submit sends a plain body');
assert(controller.getState().submission.phase === 'pending', 'pending is retained');

await controller.resolveSubmission();
const submission = controller.getState().submission;
assert(controller.getState().phase === 'ready', 'list state stays ready');
assert(submission.phase === 'committed', 'lookup reaches a terminal result');
assert(
  (TERMINAL_SUBMISSION_PHASES as readonly string[]).includes(submission.phase),
  'committed is a terminal phase',
);
assert(submission.receipt?.entryId === committedComment.id, 'receipt is exposed');
assert(submission.body === null, 'frozen body is discarded after commit');
assert(statusCalls === 1, 'lookup is performed once');

const entryCount = controller.getState().entries.length;
controller.destroy();
assert(controller.getState().phase === 'destroyed', 'destroy is effective');

const globals = globalThis as Record<string, unknown>;
assert(globals['window'] === undefined, 'no window global is required');
assert(globals['document'] === undefined, 'no document global is required');

console.log(
  JSON.stringify({
    ok: true,
    validated: validatedEntry.ok,
    displayId: display.id,
    preview: preview.text,
    submitCalls,
    statusCalls,
    terminal: submission.phase,
    entryCount,
    domGlobals: {
      window: globals['window'] === undefined ? 'absent' : 'present',
      document: globals['document'] === undefined ? 'absent' : 'present',
    },
  }),
);
