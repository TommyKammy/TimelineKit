/**
 * Bundle fixture C: standard element + plain composer.
 *
 * Statically imports the explicit `/define` entry (so the custom element class
 * is measured), the functional API, and the optional Japanese dictionary. It
 * configures a commenting provider so the standard plain composer is part of
 * the measured runtime. No Nobita/Draflow code, no demo, no type-only shortcut.
 */

import '@timelinekit/element/define';
import { TIMELINE_ELEMENT_TAG, createTimeline } from '@timelinekit/element';
import { ja } from '@timelinekit/element/locales/ja';
import type {
  Capabilities,
  Scope,
  SubmissionStatus,
  TimelineEntry,
  TimelinePage,
} from '@timelinekit/core';
import type { TimelineProvider } from '@timelinekit/core/controller';
import type { TimelineKitElement } from '@timelinekit/element';

const scope: Scope = {
  tenantId: 'tenant_bundle',
  subject: { type: 'incident', id: 'INC-BUNDLE-3' },
};

const capabilities: Capabilities = {
  commentAudiences: ['participants', 'internal'],
  maxCommentBytes: 16 * 1024,
};

const entry: TimelineEntry = {
  schemaVersion: 1,
  id: 'evt_bundle_element_1',
  scope,
  projectionVersion: 1,
  family: 'comment',
  eventType: 'comment.created',
  recordedAt: '2026-11-30T02:00:00.000Z',
  audience: 'participants',
  actor: { kind: 'user', label: 'Bundle User' },
  summary: 'Bundle element comment',
  source: { name: 'bundle-fixture' },
  contentState: 'visible',
  content: {
    kind: 'comment',
    body: { format: 'plain', text: 'Element fixture comment.' },
  },
};

const provider: TimelineProvider = {
  async list(request): Promise<TimelinePage> {
    return {
      scope: request.scope,
      viewId: 'view-bundle-element',
      accessVersion: 'access-bundle-element',
      entries: [entry],
      nextCursor: null,
      capabilities,
    };
  },
  async submitComment(request) {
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
  async getSubmissionStatus(request): Promise<SubmissionStatus> {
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

const mount = document.createElement('div');
document.body.append(mount);
const functional = createTimeline(mount, {
  provider,
  context: { scope, viewerKey: 'viewer-bundle-functional' },
  createSubmissionId: () => 'submission-bundle-functional-1',
  dictionary: ja,
  locale: 'ja-JP',
  timeZone: 'Asia/Tokyo',
});

const element = document.createElement(
  TIMELINE_ELEMENT_TAG,
) as TimelineKitElement;
element.provider = provider;
element.context = { scope, viewerKey: 'viewer-bundle-element' };
element.createSubmissionId = () => 'submission-bundle-element-1';
element.dictionary = ja;
element.locale = 'ja-JP';
element.timeZone = 'Asia/Tokyo';
document.body.append(element);

(globalThis as Record<string, unknown>)['__TK_BUNDLE_ELEMENT__'] = {
  functional,
  element,
};
