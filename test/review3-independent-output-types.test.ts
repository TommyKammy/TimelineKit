/**
 * Review 3 C4 — independent output-type and runtime-boundary checks.
 *
 * This file is owned by c-independent and is intentionally independent of the
 * owner's `packages/core/test/types-output.test.ts`. It checks the public
 * output aliases, the correlated family/content unions, every output channel
 * claimed by the C4 migration note, mutable wire inputs, and the live provider
 * request signal.
 *
 * Baseline (697b66f) has no Readonly* aliases; this file is a candidate-only
 * suite. The separate `C4-logs/independent/baseline-probe.ts` records the old
 * mutable baseline type errors without importing the missing aliases.
 */
import { describe, expect, it } from 'vitest';

import {
  validateSubmissionStatus,
  validateTimelineEntry,
  validateTimelinePage,
} from '@timelinekit/core';
import type {
  Body,
  Capabilities,
  ChangeView,
  DisplayValue,
  EntryDisplayView,
  EntrySource,
  JsonValue,
  PlainBody,
  ReadonlyActorView,
  ReadonlyBody,
  ReadonlyCapabilities,
  ReadonlyChangeView,
  ReadonlyDisplayValue,
  ReadonlyEntrySource,
  ReadonlyPlainBody,
  ReadonlyScope,
  ReadonlySubmissionReceipt,
  ReadonlySubmissionStatus,
  ReadonlyTimelineFilter,
  ReadonlyTimelineEntry,
  ReadonlyTimelinePage,
  ReadonlyVisibleEntry,
  Scope,
  SubmissionReceipt,
  SubmissionStatus,
  TimelineEntry,
  TimelineFilter,
  TimelinePage,
  VisibleEntry,
} from '@timelinekit/core';
import {
  createTimelineController,
  type ReadonlySubmissionRejection,
  type ReadonlyTimelineContext,
  type ReadonlyTimelineProviderError,
  type SubmissionDetachedInfo,
  type SubmissionRejection,
  type TimelineControllerOptions,
  type TimelineControllerState,
  type TimelineListRequest,
  type TimelineProvider,
  type TimelineProviderError,
  type TimelineSubmitInput,
} from '@timelinekit/core/controller';
import type {
  CreateTimelineOptions,
  EntryRenderer,
  TimelineDomEventDetailMap,
  TimelineOpenEntryHandler,
  TimelineSubmissionHandle,
} from '@timelinekit/element';

type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;
type KeysOfUnion<T> = T extends unknown ? keyof T : never;
type JsonObject = Extract<JsonValue, { readonly [key: string]: JsonValue }>;
type JsonArray = Extract<JsonValue, readonly JsonValue[]>;

/* ------------------------------------------------------------------ */
/* Key parity and output-to-wire assignability                         */
/* ------------------------------------------------------------------ */

export type EntryKeyParity = Expect<
  Equal<KeysOfUnion<ReadonlyTimelineEntry>, KeysOfUnion<TimelineEntry>>
>;
export type VisibleEntryKeyParity = Expect<
  Equal<KeysOfUnion<ReadonlyVisibleEntry>, KeysOfUnion<VisibleEntry>>
>;
export type PageKeyParity = Expect<
  Equal<KeysOfUnion<ReadonlyTimelinePage>, KeysOfUnion<TimelinePage>>
>;
export type ScopeKeyParity = Expect<
  Equal<KeysOfUnion<ReadonlyScope>, KeysOfUnion<Scope>>
>;
export type BodyKeyParity = Expect<
  Equal<KeysOfUnion<ReadonlyPlainBody>, KeysOfUnion<PlainBody>>
>;
export type CapabilitiesKeyParity = Expect<
  Equal<KeysOfUnion<ReadonlyCapabilities>, KeysOfUnion<Capabilities>>
>;
export type StatusKeyParity = Expect<
  Equal<KeysOfUnion<ReadonlySubmissionStatus>, KeysOfUnion<SubmissionStatus>>
>;
export type ContextKeyParity = Expect<
  Equal<KeysOfUnion<ReadonlyTimelineContext>, KeysOfUnion<{ scope: Scope; viewerKey: string }>>
>;
export type ProviderErrorKeyParity = Expect<
  Equal<
    KeysOfUnion<ReadonlyTimelineProviderError>,
    KeysOfUnion<TimelineProviderError>
  >
>;
export type RejectionKeyParity = Expect<
  Equal<
    KeysOfUnion<ReadonlySubmissionRejection>,
    KeysOfUnion<SubmissionRejection>
  >
>;
/** The detach callback keeps exactly its existing three public keys. */
export type DetachedInfoKeyParity = Expect<
  Equal<
    KeysOfUnion<SubmissionDetachedInfo>,
    'scope' | 'submissionId' | 'reason'
  >
>;
export type ActorKeyParity = Expect<
  Equal<KeysOfUnion<ReadonlyActorView>, KeysOfUnion<TimelineEntry['actor']>>
>;
export type ChangeKeyParity = Expect<
  Equal<KeysOfUnion<ReadonlyChangeView>, KeysOfUnion<ChangeView>>
>;
export type DisplayValueKeyParity = Expect<
  Equal<KeysOfUnion<ReadonlyDisplayValue>, KeysOfUnion<DisplayValue>>
>;
export type EntrySourceKeyParity = Expect<
  Equal<KeysOfUnion<ReadonlyEntrySource>, KeysOfUnion<EntrySource>>
>;
export type ReceiptKeyParity = Expect<
  Equal<
    KeysOfUnion<ReadonlySubmissionReceipt>,
    KeysOfUnion<SubmissionReceipt>
  >
>;
export type FilterKeyParity = Expect<
  Equal<
    KeysOfUnion<ReadonlyTimelineFilter>,
    KeysOfUnion<TimelineFilter>
  >
>;
export type BodyUnionKeyParity = Expect<
  Equal<KeysOfUnion<ReadonlyBody>, KeysOfUnion<Body>>
>;

export type EntryAssignableToWire = Expect<
  ReadonlyTimelineEntry extends TimelineEntry ? true : false
>;
export type VisibleEntryAssignableToWire = Expect<
  ReadonlyVisibleEntry extends VisibleEntry ? true : false
>;
export type PageAssignableToWire = Expect<
  ReadonlyTimelinePage extends TimelinePage ? true : false
>;
export type ScopeAssignableToWire = Expect<
  ReadonlyScope extends Scope ? true : false
>;
export type BodyAssignableToWire = Expect<
  ReadonlyPlainBody extends PlainBody ? true : false
>;
export type ActorAssignableToWire = Expect<
  ReadonlyActorView extends TimelineEntry['actor'] ? true : false
>;
export type ChangeAssignableToWire = Expect<
  ReadonlyChangeView extends ChangeView ? true : false
>;
export type StatusAssignableToWire = Expect<
  ReadonlySubmissionStatus extends SubmissionStatus ? true : false
>;

/* ------------------------------------------------------------------ */
/* Union narrowing                                                     */
/* ------------------------------------------------------------------ */

export function narrowReadonlyEntry(entry: ReadonlyTimelineEntry): void {
  if (entry.contentState !== 'visible') {
    return;
  }
  if (entry.family === 'comment') {
    const family: 'comment' = entry.family;
    const body: ReadonlyBody = entry.content.body;
    void family;
    void body;
  } else if (entry.family === 'change') {
    const family: 'change' = entry.family;
    const changes: readonly ReadonlyChangeView[] = entry.content.changes;
    void family;
    void changes;
  } else {
    const family: 'activity' = entry.family;
    const body: ReadonlyBody | undefined = entry.content.body;
    void family;
    void body;
  }
}

export function narrowMutableEntry(entry: TimelineEntry): void {
  if (entry.contentState !== 'visible') {
    return;
  }
  if (entry.family === 'change') {
    const changes: readonly ChangeView[] = entry.content.changes;
    void changes;
  }
}

/* ------------------------------------------------------------------ */
/* Family/content mismatch                                             */
/* ------------------------------------------------------------------ */

const wireBase = {
  schemaVersion: 1 as const,
  id: 'evt_c4_independent_1',
  scope: {
    tenantId: 'tenant_c4_independent',
    subject: { type: 'incident', id: 'INC-C4-INDEPENDENT' },
  },
  projectionVersion: 1,
  eventType: 'comment.created',
  recordedAt: '2026-11-30T00:00:00.000Z',
  audience: 'participants' as const,
  actor: { kind: 'user' as const, label: 'C4 Independent' },
  summary: 'C4 independent fixture',
  source: { name: 'c4-independent-fixture' },
  contentState: 'visible' as const,
};

function validEntry(): TimelineEntry {
  return {
    ...wireBase,
    family: 'comment',
    content: { kind: 'comment', body: { format: 'plain', text: 'body' } },
  };
}

export function rejectInputFamilyContentMismatch(): void {
  const commentWithChange: TimelineEntry = {
    ...wireBase,
    family: 'comment',
    // @ts-expect-error comment family cannot carry change content
    content: { kind: 'change', changes: [] },
  };
  const changeWithComment: TimelineEntry = {
    ...wireBase,
    family: 'change',
    content: {
      // @ts-expect-error change family cannot carry comment content
      kind: 'comment',
      body: { format: 'plain', text: 'body' },
    },
  };
  const activityWithChange: TimelineEntry = {
    ...wireBase,
    family: 'activity',
    // @ts-expect-error activity family cannot carry change content
    content: { kind: 'change', changes: [] },
  };
  void commentWithChange;
  void changeWithComment;
  void activityWithChange;
}

export function rejectOutputFamilyContentMismatch(
  entry: ReadonlyTimelineEntry,
): void {
  const mismatch: ReadonlyTimelineEntry = {
    ...entry,
    family: 'comment',
    contentState: 'visible',
    // @ts-expect-error readonly comment family cannot carry change content
    content: { kind: 'change', changes: [] },
  };
  void mismatch;
}

/* ------------------------------------------------------------------ */
/* Validator / state / display / renderer / DOM output mutations       */
/* ------------------------------------------------------------------ */

export function rejectValidatorOutputMutation(input: unknown): void {
  const entry = validateTimelineEntry(input);
  if (entry.ok) {
    // Typed same-value assignments prove the root readonly modifiers without
    // relying on discriminant narrowing: with readonly removed they compile.
    // @ts-expect-error validation result root is read-only
    entry.ok = entry.ok;
    // @ts-expect-error validated value root is read-only
    entry.value = entry.value;
    // The same-value assignments must not move this branch to another variant.
    const stillOk: true = entry.ok;
    const stillValue: ReadonlyTimelineEntry = entry.value;
    void stillOk;
    void stillValue;
    // @ts-expect-error validated entry is read-only
    entry.value.summary = 'mutated';
    // @ts-expect-error validated nested scope is read-only
    entry.value.scope.subject.id = 'mutated';
    if (entry.value.contentState === 'visible') {
      if (entry.value.content.kind === 'comment') {
        if (entry.value.content.body.format === 'plain') {
          // @ts-expect-error validated nested body is read-only
          entry.value.content.body.text = 'mutated';
        }
      }
      if (entry.value.content.kind === 'change') {
        // @ts-expect-error validated changes array is read-only
        entry.value.content.changes.push(entry.value.content.changes[0]!);
      }
    }
  }

  const page = validateTimelinePage(input);
  if (page.ok) {
    // @ts-expect-error validated page is read-only
    page.value.viewId = 'mutated';
    // @ts-expect-error validated page entries are read-only
    page.value.entries.push(page.value.entries[0]!);
    // @ts-expect-error validated page capabilities are read-only
    page.value.capabilities.commentAudiences.push('internal');
  }

  const status = validateSubmissionStatus(input);
  if (status.ok && status.value.status === 'committed') {
    // @ts-expect-error validated receipt is read-only
    status.value.receipt.entryId = 'mutated';
    // @ts-expect-error validated receipt scope is read-only
    status.value.receipt.scope.tenantId = 'mutated';
  }

  const failed = validateTimelineEntry({});
  if (!failed.ok) {
    // @ts-expect-error issue path is read-only
    failed.issues[0]!.path = 'mutated';
  }
}

export function rejectReadonlyStatusMutation(
  status: ReadonlySubmissionStatus,
): void {
  // @ts-expect-error status discriminator is read-only
  status.status = 'expired';
}

export function rejectReadonlyPendingStatus(status: ReadonlySubmissionStatus): void {
  if (status.status === 'pending') {
    // @ts-expect-error pending retryAfterMs is read-only
    status.retryAfterMs = 1;
  }
}

export function rejectControllerStateMutation(
  state: TimelineControllerState,
): void {
  // @ts-expect-error state entry is read-only
  state.entries[0]!.summary = 'mutated';
  // @ts-expect-error state context is read-only
  state.context.scope.tenantId = 'mutated';
  // @ts-expect-error state filter is read-only
  state.filter.eventTypes?.push('mutated');
  // @ts-expect-error state capabilities are read-only
  state.capabilities!.maxCommentBytes = 1;
  // @ts-expect-error state pagination is read-only
  state.pagination.loadingMore = true;
  if (state.submission.body !== null) {
    // @ts-expect-error submission body is read-only
    state.submission.body.text = 'mutated';
  }
  if (state.submission.receipt !== null) {
    // @ts-expect-error submission receipt scope is read-only
    state.submission.receipt.scope.tenantId = 'mutated';
  }
  if (state.submission.rejection !== null) {
    // @ts-expect-error submission rejection is read-only
    state.submission.rejection.code = 'mutated';
  }
  if (state.submission.error !== null) {
    // @ts-expect-error submission error is read-only
    state.submission.error.message = 'mutated';
  }
}

export function rejectDisplayOutputMutation(view: EntryDisplayView): void {
  // @ts-expect-error display change element is read-only
  view.changes[0]!.fieldId = 'mutated';
  if (view.changes[0]?.before.state === 'value') {
    // @ts-expect-error display value payload is read-only
    view.changes[0].before.value = 'mutated';
  }
  if (view.preview !== null) {
    // @ts-expect-error display preview is read-only
    view.preview.text = 'mutated';
  }
}

export const rendererOutputCheck: EntryRenderer = {
  mount(_target, entry, _context) {
    // @ts-expect-error renderer receives a read-only entry
    entry.summary = 'mutated';
    return { destroy() {} };
  },
};

export const openHandlerOutputCheck: TimelineOpenEntryHandler = ({ scope }) => {
  // @ts-expect-error onOpenEntry scope is read-only
  scope.subject.id = 'mutated';
};

export function rejectDomEventDetailScope(
  detail: TimelineDomEventDetailMap['timeline-ready'],
): void {
  // @ts-expect-error DOM event detail scope is read-only
  detail.scope.tenantId = 'mutated';
}

export function rejectHandleStateMutation(handle: TimelineSubmissionHandle): void {
  const state = handle.getState();
  // @ts-expect-error handle state entry is read-only
  state.entries[0]!.summary = 'mutated';
}

/**
 * C4 follow-up: the controller-created detach callback info is an SDK output.
 * Its scope must be a ReadonlyScope, not the mutable input Scope.
 */
export function rejectSubmissionDetachedInfoMutation(
  info: SubmissionDetachedInfo,
): void {
  // @ts-expect-error detach info scope is read-only
  info.scope.tenantId = 'mutated';
  // @ts-expect-error detach info nested subject is read-only
  info.scope.subject.id = 'mutated';
}

/** The controller option callback channel exposes the same frozen info. */
export function rejectControllerDetachCallbackInfo(
  info: Parameters<
    NonNullable<TimelineControllerOptions['onSubmissionDetached']>
  >[0],
): void {
  // @ts-expect-error controller detach callback scope is read-only
  info.scope.tenantId = 'mutated';
  // @ts-expect-error controller detach callback nested subject is read-only
  info.scope.subject.id = 'mutated';
}

/** The element configuration callback channel exposes the same frozen info. */
export function rejectElementDetachCallbackInfo(
  info: Parameters<
    NonNullable<CreateTimelineOptions['onSubmissionDetached']>
  >[0],
): void {
  // @ts-expect-error element detach callback scope is read-only
  info.scope.tenantId = 'mutated';
  // @ts-expect-error element detach callback nested subject is read-only
  info.scope.subject.id = 'mutated';
}

/* ------------------------------------------------------------------ */
/* Valid mutable caller inputs                                         */
/* ------------------------------------------------------------------ */

export function acceptMutableWireEntry(entry: TimelineEntry): void {
  entry.summary = 'edited before validation';
  entry.occurredAt = '2026-11-30T00:00:00.000Z';
  entry.scope.tenantId = 'edited';
  entry.actor.label = 'edited';
  entry.source.name = 'edited';
  if (entry.contentState === 'visible') {
    if (entry.content.kind === 'comment') {
      entry.content.body = { format: 'plain', text: 'edited body' };
    }
  }
}

export function acceptMutableWirePage(page: TimelinePage): void {
  page.viewId = 'edited';
  page.accessVersion = 'edited';
  page.nextCursor = null;
  page.entries = [];
  page.capabilities.maxCommentBytes = 1;
}

export function acceptMutableContext(context: { scope: Scope; viewerKey: string }): void {
  context.viewerKey = 'edited';
  context.scope.subject.id = 'edited';
}

export function acceptMutableFilter(filter: TimelineFilter): void {
  filter.eventTypes = ['edited'];
}

export function acceptMutableSubmitInput(input: TimelineSubmitInput): void {
  input.audience = 'internal';
  input.body.text = 'edited before submit';
}

export function acceptMutableJsonLiteral(): JsonValue {
  const local = { items: [1, 2], nested: { ok: true } };
  const json: JsonValue = local;
  return json;
}

export function rejectJsonTreeMutation(object: JsonObject, array: JsonArray): void {
  // @ts-expect-error JsonValue object properties are read-only
  object['mutated'] = null;
  // @ts-expect-error JsonValue arrays are read-only
  array.push(null);
}

/* ------------------------------------------------------------------ */
/* Provider request types and live signal                              */
/* ------------------------------------------------------------------ */

export function rejectProviderRequestMutation(request: TimelineListRequest): void {
  // @ts-expect-error request scope is read-only
  request.scope.tenantId = 'mutated';
  // @ts-expect-error request filter is read-only
  request.filter.eventTypes = ['mutated'];
  // @ts-expect-error request limit is read-only
  request.limit = 1;
  const liveSignal: AbortSignal = request.signal;
  void liveSignal;
}

/* ------------------------------------------------------------------ */
/* Runtime controls                                                    */
/* ------------------------------------------------------------------ */

describe('C4 independent runtime controls', () => {
  it('freezes validator outputs while keeping mutable wire inputs usable', () => {
    const input = validEntry();
    input.summary = 'edited before validation';
    input.scope.tenantId = 'edited-before-validation';
    const result = validateTimelineEntry(input);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(Object.isFrozen(result.value)).toBe(true);
    expect(Object.isFrozen(result.value.scope)).toBe(true);
    expect(Object.isFrozen(result.value.actor)).toBe(true);

    const page: TimelinePage = {
      scope: result.value.scope,
      viewId: 'view-c4-independent',
      accessVersion: 'access-c4-independent',
      entries: [validEntry()],
      nextCursor: null,
      capabilities: { commentAudiences: ['participants'], maxCommentBytes: 1 },
    };
    const pageResult = validateTimelinePage(page);
    expect(pageResult.ok).toBe(true);
    if (pageResult.ok) {
      expect(Object.isFrozen(pageResult.value)).toBe(true);
      expect(Object.isFrozen(pageResult.value.entries[0])).toBe(true);
      expect(Object.isFrozen(pageResult.value.entries[0]!.scope)).toBe(true);
      expect(Object.isFrozen(pageResult.value.capabilities)).toBe(true);
    }

    const status: SubmissionStatus = {
      status: 'committed',
      receipt: {
        submissionId: 'submission-c4-independent',
        scope: result.value.scope,
        entryId: 'evt_c4_independent_1',
        committedAt: '2026-11-30T00:00:00.000Z',
        projection: 'ready',
      },
    };
    const statusResult = validateSubmissionStatus(status);
    expect(statusResult.ok).toBe(true);
    if (statusResult.ok && statusResult.value.status === 'committed') {
      expect(Object.isFrozen(statusResult.value.receipt)).toBe(true);
      expect(Object.isFrozen(statusResult.value.receipt.scope)).toBe(true);
    }
  });

  it('rejects family/content mismatch at runtime', () => {
    const mismatch = {
      ...validEntry(),
      family: 'change' as const,
      content: {
        kind: 'comment' as const,
        body: { format: 'plain' as const, text: 'body' },
      },
    };
    const result = validateTimelineEntry(mismatch);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.issues.map((issue) => issue.code)).toContain(
        'FAMILY_CONTENT_MISMATCH',
      );
    }
  });

  it('keeps provider request scope/filter frozen and signal live', async () => {
    const requests: TimelineListRequest[] = [];
    const provider: TimelineProvider = {
      async list(request) {
        requests.push(request);
        return {
          scope: request.scope,
          viewId: 'view-c4-signal',
          accessVersion: 'access-c4-signal',
          entries: [],
          nextCursor: null,
          capabilities: { commentAudiences: ['participants'], maxCommentBytes: 1 },
        };
      },
    };
    const controller = createTimelineController({
      provider,
      context: {
        scope: {
          tenantId: 'tenant_c4_signal',
          subject: { type: 'incident', id: 'INC-C4-SIGNAL' },
        },
        viewerKey: 'viewer-c4-signal',
      },
      createSubmissionId: () => 'submission-c4-signal',
    });

    await controller.refresh();
    const request = requests[0];
    expect(request).toBeDefined();
    if (request === undefined) {
      controller.destroy();
      return;
    }

    expect(Object.isFrozen(request)).toBe(true);
    expect(Object.isFrozen(request.scope)).toBe(true);
    expect(Object.isFrozen(request.scope.subject)).toBe(true);
    expect(Object.isFrozen(request.filter)).toBe(true);
    expect(Object.isFrozen(request.signal)).toBe(false);
    expect(request.signal).toBeInstanceOf(AbortSignal);
    expect(request.signal.aborted).toBe(false);

    let aborted = false;
    request.signal.addEventListener(
      'abort',
      () => {
        aborted = true;
      },
      { once: true },
    );
    controller.destroy();
    expect(request.signal.aborted).toBe(true);
    expect(aborted).toBe(true);
    expect(() => request.signal.throwIfAborted()).toThrow();
  });
});
