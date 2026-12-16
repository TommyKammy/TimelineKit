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
  validateSubmissionStatus,
  validateTimelineEntry,
  validateTimelinePage,
} from '@timelinekit/core';
import type {
  Capabilities,
  PlainBody,
  ReadonlyTimelineEntry,
  Scope,
  SubmissionStatus,
  TimelineEntry,
  TimelinePage,
} from '@timelinekit/core';
import { validateV2Error } from '@timelinekit/core/v2';
import { bookmarkFeatures, type BookmarkStore } from '@timelinekit/core/controller/bookmark';
import type { V2Error } from '@timelinekit/core/v2';
import { normalizeSearchQuery, matchSearchText } from '@timelinekit/core/v2/search';
import { validateMarkReadCommand } from '@timelinekit/core/v2/conversation';
import {
  TERMINAL_SUBMISSION_PHASES,
  createTimelineController,
} from '@timelinekit/core/controller';
import type {
  TimelineControllerState,
  TimelineListRequest,
  TimelineProvider,
} from '@timelinekit/core/controller';

/** Packed controller state exposes readonly entries and nested DTOs. */
export function consumerRejectsReadonlyControllerState(
  state: TimelineControllerState,
): void {
  // @ts-expect-error controller entries are read-only.
  state.entries[0]!.summary = 'mutated';
  // @ts-expect-error the state context scope is read-only.
  state.context.scope.tenantId = 'mutated';
  // @ts-expect-error submission body is read-only.
  state.submission.body!.text = 'mutated';
}

/** Provider request fields are read-only, but the signal remains live. */
export function consumerRejectsProviderRequestMutation(
  request: TimelineListRequest,
): void {
  // @ts-expect-error provider request scope is read-only.
  request.scope.tenantId = 'mutated';
  // @ts-expect-error provider request filter is read-only.
  request.filter.eventTypes = ['mutated'];
  const signal: AbortSignal = request.signal;
  void signal;
}

/**
 * Compile-only proof that the packed validator function declarations return
 * readonly output. Explicit Readonly alias parameters alone cannot detect an
 * old mutable return declaration, so call the real functions and mutate the
 * success value. This function is exported but never called at runtime.
 */
export function consumerRejectsPackedValidatorOutputMutations(
  entry: unknown,
  page: unknown,
  status: unknown,
): void {
  const entryResult = validateTimelineEntry(entry);
  if (entryResult.ok) {
    // @ts-expect-error the packed validator returns a readonly entry scope.
    entryResult.value.scope.subject.id = 'mutated';
  }

  const pageResult = validateTimelinePage(page);
  if (pageResult.ok) {
    // @ts-expect-error the packed validator returns readonly capabilities.
    pageResult.value.capabilities.maxCommentBytes = 1;
  }

  const statusResult = validateSubmissionStatus(status);
  if (statusResult.ok && statusResult.value.status === 'committed') {
    // @ts-expect-error the packed validator returns a readonly receipt scope.
    statusResult.value.receipt.scope.subject.id = 'mutated';
  }
}

/** Validated output is assignable to the mutable wire input. */
export function consumerReadonlyEntryAssignable(
  entry: ReadonlyTimelineEntry,
): TimelineEntry {
  return entry;
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`consumer assertion failed: ${message}`);
  }
}

const scope: Scope = {
  tenantId: 'tenant_consumer',
  subject: { type: 'incident', id: 'INC-CONSUMER-001' },
};

const cursorExpired: V2Error = { schemaVersion: 2, code: 'CURSOR_EXPIRED' };
const validatedV2Error = validateV2Error(cursorExpired);
assert(validatedV2Error.ok, 'packed v2 cursor-expired error validates');
assert(validatedV2Error.value.code === 'CURSOR_EXPIRED', 'v2 error code is preserved');
const searchQuery = normalizeSearchQuery('承認 APPROVAL');
assert(searchQuery.ok && searchQuery.value.normalized === '承認 approval', 'packed search query normalizes');
const searchMatch = matchSearchText('承認', '😀承認済');
assert(searchMatch.ok && searchMatch.value.matched && searchMatch.value.snippet?.ranges[0]?.start === 1, 'packed search highlights code-point offsets');

const conversationCommand = validateMarkReadCommand({ schemaVersion: 2, scope, surface: { kind: 'main' }, operationId: 'operation_consumer', marker: 'marker_consumer' });
assert(conversationCommand.ok, 'packed conversation read command validates');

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

const bookmarks: BookmarkStore = {
  async read() { throw Error('capability checks must not read the store'); },
};
assert(!bookmarkFeatures(provider, bookmarks).resume, 'legacy provider cannot resume');
const resumeOnly = bookmarkFeatures({ ...provider, listAround: provider.list }, bookmarks, true);
assert(resumeOnly.resume && !resumeOnly.save, 'read-only store supports resume without mutation');

const globals = globalThis as Record<string, unknown>;
assert(globals['window'] === undefined, 'no window global is required');
assert(globals['document'] === undefined, 'no document global is required');

console.log(
  JSON.stringify({
    ok: true,
    validated: validatedEntry.ok,
    validatedV2: validatedV2Error.ok,
    validatedSearch: searchMatch.ok && searchMatch.value.matched,
    validatedConversation: conversationCommand.ok,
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
