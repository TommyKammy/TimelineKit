/**
 * P03 browser consumer fixture.
 *
 * Copied into an empty consumer and bundled from the tarball-installed public
 * entries only. It proves, in a real browser:
 * - `@timelinekit/element` has no registration side effect;
 * - only the explicit `/define` import registers `<timeline-kit>`;
 * - `createTimeline` + the standard composer work without Nobita/Draflow;
 * - the optional Japanese dictionary export is used as explicit data;
 * - the custom element entry renders after explicit registration.
 */

import { TIMELINE_ELEMENT_TAG, createTimeline } from '@timelinekit/element';
import { ja } from '@timelinekit/element/locales/ja';
import type {
  Capabilities,
  Scope,
  SubmissionStatus,
  TimelineEntry,
  TimelinePage,
} from '@timelinekit/core';
import type { TimelineKitElement } from '@timelinekit/element';
import type { TimelineProvider } from '@timelinekit/core/controller';

type ConsumerResult = {
  ok: boolean;
  tagBeforeDefine: string | null;
  tagAfterDefine: string | null;
  functionalComposerVisible: boolean;
  submittedText: string | null;
  submittedTextVisible: boolean;
  japaneseLabelVisible: boolean;
  customElementRendered: boolean;
  instanceDestroyed: boolean;
  error?: string | undefined;
  stack?: string | undefined;
};

const result: ConsumerResult = {
  ok: false,
  tagBeforeDefine: null,
  tagAfterDefine: null,
  functionalComposerVisible: false,
  submittedText: null,
  submittedTextVisible: false,
  japaneseLabelVisible: false,
  customElementRendered: false,
  instanceDestroyed: false,
};

(window as unknown as { __TK_CONSUMER_RESULT__: ConsumerResult }).__TK_CONSUMER_RESULT__ =
  result;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`browser consumer assertion failed: ${message}`);
  }
}

const scope: Scope = {
  tenantId: 'tenant_consumer_browser',
  subject: { type: 'incident', id: 'INC-CONSUMER-BROWSER-1' },
};

const capabilities: Capabilities = {
  commentAudiences: ['participants', 'internal'],
  maxCommentBytes: 16 * 1024,
};

const existing: TimelineEntry = {
  schemaVersion: 1,
  id: 'evt_browser_existing_1',
  scope,
  projectionVersion: 1,
  family: 'comment',
  eventType: 'comment.created',
  recordedAt: '2026-11-30T02:00:00.000Z',
  audience: 'participants',
  actor: { kind: 'user', id: 'user_browser', label: 'Browser User' },
  summary: 'Existing record comment',
  source: { name: 'consumer-browser-fixture' },
  contentState: 'visible',
  content: {
    kind: 'comment',
    body: { format: 'plain', text: 'existing comment from the consumer fixture' },
  },
};

let committedEntry: TimelineEntry | null = null;
let submittedText: string | null = null;

const provider: TimelineProvider = {
  async list(request): Promise<TimelinePage> {
    return {
      scope: request.scope,
      viewId: 'view-browser-consumer-1',
      accessVersion: 'access-browser-consumer-1',
      entries:
        committedEntry === null ? [existing] : [committedEntry, existing],
      nextCursor: null,
      capabilities,
    };
  },
  async submitComment(request): Promise<SubmissionStatus> {
    submittedText = request.body.text;
    committedEntry = {
      ...existing,
      id: 'evt_browser_submitted_1',
      source: { name: 'consumer-browser-fixture', eventId: 'src_browser_1' },
      content: {
        kind: 'comment',
        body: { format: 'plain', text: request.body.text },
      },
    };
    return {
      status: 'committed',
      receipt: {
        submissionId: request.submissionId,
        scope: request.scope,
        entryId: committedEntry.id,
        committedAt: '2026-11-30T03:00:00.000Z',
        projection: 'ready',
      },
    };
  },
  async getSubmissionStatus(request): Promise<SubmissionStatus> {
    assert(committedEntry !== null, 'status lookup has a committed entry');
    return {
      status: 'committed',
      receipt: {
        submissionId: request.submissionId,
        scope: request.scope,
        entryId: committedEntry.id,
        committedAt: '2026-11-30T03:00:00.000Z',
        projection: 'ready',
      },
    };
  },
};

async function waitFor(
  predicate: () => boolean,
  label: string,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function main(): Promise<void> {
  result.tagBeforeDefine = customElements.get(TIMELINE_ELEMENT_TAG)
    ? TIMELINE_ELEMENT_TAG
    : null;
  assert(result.tagBeforeDefine === null, 'plain import registers no element');

  const mount = document.createElement('div');
  document.body.append(mount);
  const instance = createTimeline(mount, {
    provider,
    context: { scope, viewerKey: 'viewer-browser-consumer' },
    createSubmissionId: () => 'submission-browser-consumer-1',
    dictionary: ja,
    locale: 'ja-JP',
    timeZone: 'Asia/Tokyo',
    theme: 'light',
  });

  const shadow = instance.element.shadowRoot;
  assert(shadow !== null, 'createTimeline mounts an open shadow root');
  await waitFor(
    () => shadow.querySelector('textarea.composer-text') !== null,
    'the functional composer',
  );
  result.functionalComposerVisible = true;
  const textarea = shadow.querySelector<HTMLTextAreaElement>(
    'textarea.composer-text',
  );
  const submit = shadow.querySelector<HTMLButtonElement>(
    'button.composer-submit',
  );
  assert(textarea !== null && submit !== null, 'composer controls exist');
  assert(
    shadow.textContent?.includes('コメント本文') === true,
    'the Japanese dictionary is applied',
  );
  result.japaneseLabelVisible = true;

  const text = '配布consumerから標準composerで投稿';
  textarea.value = text;
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  submit.click();
  await waitFor(
    () => submittedText === text,
    'the standard composer to reach the provider',
  );
  await waitFor(
    () => shadow.textContent?.includes(text) === true,
    'the committed entry to be refreshed into the view',
  );
  result.submittedText = submittedText;
  result.submittedTextVisible = true;

  instance.destroy();
  result.instanceDestroyed = mount.childElementCount === 0;

  assert(
    customElements.get(TIMELINE_ELEMENT_TAG) === undefined,
    'plain import still registers nothing after use',
  );

  await import('@timelinekit/element/define');
  result.tagAfterDefine = customElements.get(TIMELINE_ELEMENT_TAG)
    ? TIMELINE_ELEMENT_TAG
    : null;
  assert(
    customElements.get(TIMELINE_ELEMENT_TAG) ===
      customElements.get('timeline-kit'),
    'explicit define registers the documented tag',
  );

  const element = document.createElement(
    TIMELINE_ELEMENT_TAG,
  ) as TimelineKitElement;
  element.provider = provider;
  element.context = { scope, viewerKey: 'viewer-browser-element' };
  element.createSubmissionId = () => 'submission-browser-element-1';
  element.dictionary = ja;
  element.locale = 'ja-JP';
  element.timeZone = 'Asia/Tokyo';
  document.body.append(element);
  await waitFor(
    () =>
      element.shadowRoot?.textContent?.includes(
        'existing comment from the consumer fixture',
      ) === true,
    'the explicitly defined custom element to render',
  );
  result.customElementRendered = true;

  result.ok = true;
}

main().catch((error: unknown) => {
  result.error = error instanceof Error ? error.message : String(error);
  result.stack = error instanceof Error ? error.stack : undefined;
});
