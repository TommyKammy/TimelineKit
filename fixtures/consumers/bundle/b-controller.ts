/**
 * Bundle fixture B: core + headless controller.
 *
 * Adds the controller runtime and exercises list, submit, and same-ID status
 * lookup through a provider that commits after one pending response. The
 * controller code is retained by the actual calls, not by a type-only import.
 */

import {
  toEntryDisplayView,
  validateTimelineEntry,
} from '@timelinekit/core';
import type {
  Capabilities,
  Scope,
  SubmissionStatus,
  TimelineEntry,
  TimelinePage,
} from '@timelinekit/core';
import { createTimelineController } from '@timelinekit/core/controller';
import type { TimelineProvider } from '@timelinekit/core/controller';

const scope: Scope = {
  tenantId: 'tenant_bundle',
  subject: { type: 'incident', id: 'INC-BUNDLE-2' },
};

const capabilities: Capabilities = {
  commentAudiences: ['participants', 'internal'],
  maxCommentBytes: 16 * 1024,
};

const entry: TimelineEntry = {
  schemaVersion: 1,
  id: 'evt_bundle_controller_1',
  scope,
  projectionVersion: 1,
  family: 'comment',
  eventType: 'comment.created',
  recordedAt: '2026-11-30T02:00:00.000Z',
  audience: 'participants',
  actor: { kind: 'user', label: 'Bundle User' },
  summary: 'Bundle controller comment',
  source: { name: 'bundle-fixture' },
  contentState: 'visible',
  content: {
    kind: 'comment',
    body: { format: 'plain', text: 'Controller fixture comment.' },
  },
};

let pendingId: string | null = null;
let committed = false;

const provider: TimelineProvider = {
  async list(request): Promise<TimelinePage> {
    return {
      scope: request.scope,
      viewId: 'view-bundle-controller',
      accessVersion: 'access-bundle-controller',
      entries: committed ? [entry] : [],
      nextCursor: null,
      capabilities,
    };
  },
  async submitComment(request) {
    pendingId = request.submissionId;
    return { status: 'pending' };
  },
  async getSubmissionStatus(request): Promise<SubmissionStatus> {
    if (request.submissionId !== pendingId) {
      throw new Error('bundle fixture status ID mismatch');
    }
    committed = true;
    return {
      status: 'committed',
      receipt: {
        submissionId: request.submissionId,
        scope: request.scope,
        entryId: entry.id,
        committedAt: '2026-11-30T03:00:00.000Z',
        projection: 'ready',
      },
    };
  },
};

async function runControllerFixture(): Promise<unknown> {
  const controller = createTimelineController({
    provider,
    context: { scope, viewerKey: 'viewer-bundle' },
    createSubmissionId: () => 'submission-bundle-1',
  });
  await controller.refresh();
  await controller.submit({
    audience: 'participants',
    body: { format: 'plain', text: 'Bundle controller submission.' },
  });
  await controller.resolveSubmission();
  const state = controller.getState();
  const validated = validateTimelineEntry(entry);
  const display = validated.ok ? toEntryDisplayView(validated.value) : null;
  controller.destroy();
  return {
    entries: state.entries.length,
    terminal: state.submission.phase,
    receipt: state.submission.receipt?.entryId ?? null,
    displayId: display?.id ?? null,
  };
}

(globalThis as Record<string, unknown>)['__TK_BUNDLE_CONTROLLER__'] =
  runControllerFixture();
