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
import type { bindHostNavigation, captureEntryFocus } from '@timelinekit/element/navigation';
import type { bookmarkAction } from '@timelinekit/element/bookmark';
import type { TimelineEntryAction } from '@timelinekit/element';
import type {
  Capabilities,
  ReadonlyTimelineEntry,
  ReadonlyTimelinePage,
  Scope,
  SubmissionStatus,
  TimelineEntry,
  TimelinePage,
} from '@timelinekit/core';
import type {
  CreateTimelineOptions,
  EntryRenderer,
  TimelineInstance,
  TimelineKitElement,
  TimelineSubmissionHandle,
} from '@timelinekit/element';
import type {
  SubmissionDetachedInfo,
  TimelineController,
  TimelineProvider,
} from '@timelinekit/core/controller';

// ---------------------------------------------------------------------------
// Compile-time contract for the posting surface. These declarations have no
// runtime cost; `--noEmit` fails if the published types drift.
// ---------------------------------------------------------------------------

type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;
type HasKey<T, K extends PropertyKey> = K extends keyof T ? true : false;
type KeysOfUnion<T> = T extends unknown ? keyof T : never;

export type OptionalNavigation = Expect<Equal<
  Pick<ReturnType<typeof bindHostNavigation>, 'revealEntry' | 'restorePosition' | 'showNewer'>,
  Pick<TimelineInstance, 'revealEntry' | 'restorePosition' | 'showNewer'>
>>;
export type OptionalFocusTarget = Expect<Equal<
  Parameters<typeof captureEntryFocus>[0], TimelineKitElement | TimelineInstance
>>;
export type OptionalBookmarkAction = Expect<Equal<
  ReturnType<typeof bookmarkAction>, TimelineEntryAction | null
>>;

/** The packed declaration keeps the same entry/page key surface. */
export type ConsumerReadonlyEntryKeys = Expect<
  Equal<KeysOfUnion<ReadonlyTimelineEntry>, KeysOfUnion<TimelineEntry>>
>;
export type ConsumerReadonlyPageKeys = Expect<
  Equal<KeysOfUnion<ReadonlyTimelinePage>, KeysOfUnion<TimelinePage>>
>;
/** The published readonly output remains assignable to the wire input. */
export type ConsumerReadonlyEntryAssignable = Expect<
  Equal<ReadonlyTimelineEntry extends TimelineEntry ? true : false, true>
>;
type ApprovedHandleOperation =
  | 'getState'
  | 'subscribe'
  | 'submit'
  | 'resolveSubmission'
  | 'retrySubmission';

/** The posting surface is exactly the approved five operations. */
export type ConsumerHandleHasExactlyFiveOperations = Expect<
  Equal<keyof TimelineSubmissionHandle, ApprovedHandleOperation>
>;

/** Teardown, paging, scope, filter, and invalidation stay with the element. */
export type ConsumerHandleHasNoDestroy = Expect<
  Equal<HasKey<TimelineSubmissionHandle, 'destroy'>, false>
>;
export type ConsumerHandleHasNoRefresh = Expect<
  Equal<HasKey<TimelineSubmissionHandle, 'refresh'>, false>
>;
export type ConsumerHandleHasNoLoadMore = Expect<
  Equal<HasKey<TimelineSubmissionHandle, 'loadMore'>, false>
>;
export type ConsumerHandleHasNoSetContext = Expect<
  Equal<HasKey<TimelineSubmissionHandle, 'setContext'>, false>
>;
export type ConsumerHandleHasNoSetFilter = Expect<
  Equal<HasKey<TimelineSubmissionHandle, 'setFilter'>, false>
>;
export type ConsumerHandleHasNoInvalidate = Expect<
  Equal<HasKey<TimelineSubmissionHandle, 'invalidate'>, false>
>;
export type ConsumerHandleHasNoControllerProperty = Expect<
  Equal<HasKey<TimelineSubmissionHandle, 'controller'>, false>
>;

/** Each operation keeps the controller's own type. */
export type ConsumerHandleKeepsControllerOperationTypes = Expect<
  [
    Equal<TimelineSubmissionHandle['getState'], TimelineController['getState']>,
    Equal<
      TimelineSubmissionHandle['subscribe'],
      TimelineController['subscribe']
    >,
    Equal<TimelineSubmissionHandle['submit'], TimelineController['submit']>,
    Equal<
      TimelineSubmissionHandle['resolveSubmission'],
      TimelineController['resolveSubmission']
    >,
    Equal<
      TimelineSubmissionHandle['retrySubmission'],
      TimelineController['retrySubmission']
    >,
  ] extends [true, true, true, true, true]
    ? true
    : false
>;

/** The element getter is nullable; the functional API keeps the full controller. */
export type ConsumerElementHandleIsNullable = Expect<
  Equal<
    TimelineKitElement['submissionController'],
    TimelineSubmissionHandle | null
  >
>;
export type ConsumerFunctionalControllerIsComplete = Expect<
  Equal<TimelineInstance['controller'], TimelineController>
>;

/**
 * Compile-only proof that the published handle is read-only and cannot be
 * widened. The function is exported so `--noEmit` checks it; it is never called.
 */
export function consumerRejectsPostingHandleMutations(
  handle: TimelineSubmissionHandle,
): void {
  // @ts-expect-error the posting handle is read-only.
  handle.submit = async () => undefined;
  // @ts-expect-error the posting handle is read-only.
  handle.getState = () => {
    throw new Error('unreachable');
  };
  // @ts-expect-error teardown is not part of the posting surface.
  handle.destroy();
  // @ts-expect-error refresh is not part of the posting surface.
  handle.refresh();
  // @ts-expect-error paging is not part of the posting surface.
  handle.loadMore();
  // @ts-expect-error scope changes are not part of the posting surface.
  handle.setContext({
    scope: { tenantId: 't', subject: { type: 'x', id: 'y' } },
    viewerKey: 'v',
  });
  // @ts-expect-error filter changes are not part of the posting surface.
  handle.setFilter({});
  // @ts-expect-error access invalidation is not part of the posting surface.
  handle.invalidate({ reason: 'access' });
}

/**
 * Compile-only proof that the packed output aliases are deeply read-only.
 * These functions are exported so `--noEmit` checks them; never called.
 */
export function consumerRejectsReadonlyOutputMutations(
  entry: ReadonlyTimelineEntry,
  page: ReadonlyTimelinePage,
): void {
  // @ts-expect-error validated entries are deeply read-only.
  entry.summary = 'mutated';
  // @ts-expect-error nested scope is read-only.
  entry.scope.tenantId = 'mutated';
  // @ts-expect-error nested actor is read-only.
  entry.actor.label = 'mutated';
  // @ts-expect-error the page entries array is read-only.
  page.entries.push(entry);
  // @ts-expect-error the page capabilities are read-only.
  page.capabilities.maxCommentBytes = 1;
}

/** The detached callback DTO has a read-only scope. */
export function consumerRejectsDetachedInfoMutation(
  info: SubmissionDetachedInfo,
): void {
  // @ts-expect-error the detached callback scope is read-only.
  info.scope.tenantId = 'mutated';
  // @ts-expect-error the detached callback subject is read-only.
  info.scope.subject.id = 'mutated';
}

/**
 * Compile-only proof that the published `CreateTimelineOptions` callback infers
 * a read-only scope for `onSubmissionDetached`. Never called.
 */
export function consumerOnSubmissionDetachedReadsScope(
  options: CreateTimelineOptions,
): CreateTimelineOptions {
  return {
    ...options,
    onSubmissionDetached(info) {
      // @ts-expect-error the callback scope is read-only.
      info.scope.tenantId = 'mutated';
      // @ts-expect-error the callback subject is read-only.
      info.scope.subject.id = 'mutated';
    },
  };
}

/**
 * Compile-only proof that the package `EntryRenderer` receives a read-only
 * entry through its contextual mount parameter. Never called.
 */
export function consumerRendererReceivesReadonlyEntry(): EntryRenderer {
  return {
    mount(_target, entry, _context) {
      // @ts-expect-error the renderer entry is read-only.
      entry.summary = 'mutated';
      return { destroy() {} };
    },
  };
}

/** Mutable wire input is still accepted by the published types. */
export function consumerAcceptsMutableWireEntry(entry: TimelineEntry): void {
  entry.summary = 'edited before validation';
  entry.scope.tenantId = 'edited';
}

/** Published family/content branches are correlated. */
export function consumerRejectsFamilyContentMismatch(
  seed: TimelineEntry,
): void {
  const mismatch: TimelineEntry = {
    ...seed,
    family: 'comment',
    contentState: 'visible',
    content: {
      // @ts-expect-error comment family cannot carry change content.
      kind: 'change',
      changes: [],
    },
  };
  void mismatch;
}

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
  const disconnectedHandle: TimelineSubmissionHandle | null =
    element.submissionController;
  assert(
    disconnectedHandle === null,
    'the posting handle is null while the element is disconnected',
  );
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

  // The public posting surface: one frozen, five-operation wrapper over the
  // connection's real controller.
  const handle = element.submissionController;
  assert(handle !== null, 'the posting handle exists after the initial fetch');
  assert(Object.isFrozen(handle), 'the posting handle is frozen');
  assert(
    Object.keys(handle).sort().join(',') ===
      ['getState', 'resolveSubmission', 'retrySubmission', 'submit', 'subscribe']
        .sort()
        .join(','),
    'the posting handle exposes exactly the five approved operations',
  );
  assert(
    element.submissionController === handle,
    'the posting handle identity is stable for the connection',
  );

  // A detached method call must still reach the real controller.
  const detachedGetState = handle.getState;
  const handleState = detachedGetState();
  assert(
    handleState.phase === 'ready' &&
      handleState.context.viewerKey === 'viewer-browser-element',
    'a detached getState reads the connected controller state',
  );

  // Record only; the assertion below runs outside the callback. Reset after
  // subscribing so only notifications caused by the explicit refresh count.
  const handlePhases: string[] = [];
  const unsubscribeHandle = handle.subscribe((next) => {
    handlePhases.push(next.phase);
  });
  handlePhases.length = 0;
  element.refresh();
  await waitFor(
    () => {
      const loadingIndex = handlePhases.indexOf('loading');
      return (
        loadingIndex >= 0 &&
        handlePhases.indexOf('ready', loadingIndex + 1) > loadingIndex
      );
    },
    'the posting handle subscription to forward the refresh loading and ready states',
  );
  unsubscribeHandle();
  const loadingIndex = handlePhases.indexOf('loading');
  assert(
    loadingIndex >= 0 &&
      handlePhases.indexOf('ready', loadingIndex + 1) > loadingIndex,
    'handle.subscribe forwards the refresh loading state and the following ready state',
  );

  element.remove();
  await waitFor(
    () => element.submissionController === null,
    'the posting handle to be null after disconnect',
  );
  assert(
    element.submissionController === null,
    'the posting handle is null after disconnect',
  );
  assert(
    handle.getState().phase === 'destroyed',
    'the captured posting handle reports the destroyed controller',
  );

  result.ok = true;
}

main().catch((error: unknown) => {
  result.error = error instanceof Error ? error.message : String(error);
  result.stack = error instanceof Error ? error.stack : undefined;
});
