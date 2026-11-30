/**
 * C4 compile-time contract for family/content correlation and public output
 * deep-readonly types.
 *
 * These checks are intentionally type-only. `@ts-expect-error` is a real
 * regression assertion: if an assignment becomes allowed again, tsc reports
 * TS2578 unused directive.
 */

import { describe, expect, it } from 'vitest';
import {
  validateTimelineEntry,
  type Capabilities,
  type EntryDisplayView,
  type JsonValue,
  type PlainBody,
  type ReadonlyCapabilities,
  type ReadonlyPlainBody,
  type ReadonlyScope,
  type ReadonlySubmissionStatus,
  type ReadonlyTimelineEntry,
  type ReadonlyTimelinePage,
  type Scope,
  type SubmissionStatus,
  type TimelineEntry,
  type TimelineFilter,
  type TimelinePage,
  type VisibleEntry,
  type ReadonlyVisibleEntry,
} from '@timelinekit/core';
import {
  createTimelineController,
  type ReadonlyTimelineContext,
  type SubmissionDetachedInfo,
  type TimelineControllerState,
  type TimelineContext,
  type TimelineListRequest,
  type TimelineProvider,
  type TimelineSubmitInput,
} from '@timelinekit/core/controller';

type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;
type KeysOfUnion<T> = T extends unknown ? keyof T : never;

export type ReadonlyEntryKeys = Expect<
  Equal<KeysOfUnion<ReadonlyTimelineEntry>, KeysOfUnion<TimelineEntry>>
>;
export type ReadonlyVisibleKeys = Expect<
  Equal<KeysOfUnion<ReadonlyVisibleEntry>, KeysOfUnion<VisibleEntry>>
>;
export type ReadonlyPageKeys = Expect<
  Equal<KeysOfUnion<ReadonlyTimelinePage>, KeysOfUnion<TimelinePage>>
>;
export type ReadonlyOutputAssignableToWire = Expect<
  Equal<ReadonlyTimelineEntry extends TimelineEntry ? true : false, true>
>;
export type ReadonlyPageAssignableToWire = Expect<
  Equal<ReadonlyTimelinePage extends TimelinePage ? true : false, true>
>;
export type ReadonlyScopeAssignableToWire = Expect<
  Equal<ReadonlyScope extends Scope ? true : false, true>
>;
export type ReadonlyBodyAssignableToWire = Expect<
  Equal<ReadonlyPlainBody extends PlainBody ? true : false, true>
>;
export type ReadonlyCapabilitiesAssignableToWire = Expect<
  Equal<ReadonlyCapabilities extends Capabilities ? true : false, true>
>;
export type ReadonlyStatusAssignableToWire = Expect<
  Equal<ReadonlySubmissionStatus extends SubmissionStatus ? true : false, true>
>;
export type ReadonlyScopeKeys = Expect<
  Equal<KeysOfUnion<ReadonlyScope>, KeysOfUnion<Scope>>
>;
export type ReadonlyBodyKeys = Expect<
  Equal<KeysOfUnion<ReadonlyPlainBody>, KeysOfUnion<PlainBody>>
>;
export type ReadonlyCapabilitiesKeys = Expect<
  Equal<KeysOfUnion<ReadonlyCapabilities>, KeysOfUnion<Capabilities>>
>;
export type ReadonlyStatusKeys = Expect<
  Equal<KeysOfUnion<ReadonlySubmissionStatus>, KeysOfUnion<SubmissionStatus>>
>;
export type DetachedInfoScopeIsReadonly = Expect<
  Equal<SubmissionDetachedInfo['scope'], ReadonlyScope>
>;

const wireBase = {
  schemaVersion: 1 as const,
  id: 'evt_c4_type_1',
  scope: {
    tenantId: 'tenant_c4',
    subject: { type: 'incident', id: 'INC-C4-1' },
  },
  projectionVersion: 1,
  eventType: 'comment.created',
  recordedAt: '2026-11-30T00:00:00.000Z',
  audience: 'participants' as const,
  actor: { kind: 'user' as const, label: 'C4' },
  summary: 'C4 type fixture',
  source: { name: 'c4-fixture' },
  contentState: 'visible' as const,
};

/** Baseline: a valid mutable wire entry remains constructible. */
export const wireEntry: TimelineEntry = {
  ...wireBase,
  family: 'comment',
  content: { kind: 'comment', body: { format: 'plain', text: 'body' } },
};

/** Valid family/content mismatch rejection on the input union. */
export function rejectInputFamilyMismatch(): void {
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

/** The same mismatch is rejected on the output union. */
export function rejectOutputFamilyMismatch(entry: ReadonlyTimelineEntry): void {
  const commentWithChange: ReadonlyTimelineEntry = {
    ...entry,
    family: 'comment',
    contentState: 'visible',
    // @ts-expect-error readonly comment family cannot carry change content
    content: { kind: 'change', changes: [] },
  };
  void commentWithChange;
}

/** Every nested field of the frozen entry output is read-only. */
export function rejectReadonlyEntryMutation(entry: ReadonlyTimelineEntry): void {
  // @ts-expect-error root scalar
  entry.id = 'mutated';
  // @ts-expect-error root scalar
  entry.summary = 'mutated';
  // @ts-expect-error discriminator
  entry.family = 'change';
  // @ts-expect-error root scalar
  entry.projectionVersion = 2;
  // @ts-expect-error optional root field
  entry.occurredAt = '2026-11-30T00:00:00.000Z';
  // @ts-expect-error readonly scope
  entry.scope.tenantId = 'mutated';
  // @ts-expect-error readonly nested subject
  entry.scope.subject.id = 'mutated';
  // @ts-expect-error readonly actor
  entry.actor.label = 'mutated';
  // @ts-expect-error readonly optional actor
  entry.initiatedBy = { kind: 'service', label: 'mutated' };
  // @ts-expect-error readonly source
  entry.source.name = 'mutated';

  if (entry.contentState === 'visible') {
    if (
      entry.content.kind === 'comment' &&
      entry.content.body.format === 'plain'
    ) {
      // @ts-expect-error readonly plain body
      entry.content.body.text = 'mutated';
    }

    if (entry.content.kind === 'change') {
      // @ts-expect-error readonly changes array
      entry.content.changes.push(entry.content.changes[0]!);
      // @ts-expect-error readonly change element
      entry.content.changes[0]!.fieldId = 'mutated';
      // @ts-expect-error readonly display value
      entry.content.changes[0]!.before.state = 'absent';
      const before = entry.content.changes[0]!.before;
      if (before.state === 'value') {
        // @ts-expect-error readonly display value payload
        before.value = 'mutated';
      }
    }

    // Keep this inside the visible guard: outside it, RestrictedEntry has no
    // content at all and TS2339 would satisfy the directive instead of the
    // readonly property error.
    // @ts-expect-error readonly content discriminator
    entry.content.kind = 'activity';
  }

  // @ts-expect-error readonly content state
  entry.contentState = 'redacted';
}

/** The frozen page output is deeply read-only. */
export function rejectReadonlyPageMutation(
  page: ReadonlyTimelinePage,
  entry: ReadonlyTimelineEntry,
): void {
  // @ts-expect-error root scalar
  page.viewId = 'mutated';
  // @ts-expect-error root scalar
  page.accessVersion = 'mutated';
  // @ts-expect-error root scalar
  page.nextCursor = null;
  // @ts-expect-error readonly entries array
  page.entries.push(entry);
  // @ts-expect-error readonly entries element
  page.entries[0] = entry;
  // @ts-expect-error readonly capabilities
  page.capabilities.maxCommentBytes = 1;
  // @ts-expect-error readonly audience array
  page.capabilities.commentAudiences.push('internal');
  // @ts-expect-error readonly page scope
  page.scope.tenantId = 'mutated';
}

/** The detached callback DTO exposes a read-only scope. */
export function rejectReadonlyDetachedInfoMutation(
  info: SubmissionDetachedInfo,
): void {
  // @ts-expect-error readonly outer scope property
  info.scope = info.scope;
  // @ts-expect-error readonly detached scope
  info.scope.tenantId = 'mutated';
  // @ts-expect-error readonly nested subject
  info.scope.subject.id = 'mutated';
}

/** Controller state exposes the same frozen DTO views. */
export function rejectReadonlyControllerStateMutation(
  state: TimelineControllerState,
): void {
  // @ts-expect-error readonly entry element
  state.entries[0]!.summary = 'mutated';
  // @ts-expect-error readonly context
  state.context.scope.tenantId = 'mutated';
  // @ts-expect-error readonly filter
  state.filter.eventTypes?.push('mutated');
  // @ts-expect-error readonly capabilities
  state.capabilities!.maxCommentBytes = 1;
  // @ts-expect-error readonly pagination
  state.pagination.loadingMore = true;
  if (state.submission.body !== null) {
    // @ts-expect-error readonly frozen body
    state.submission.body.text = 'mutated';
  }
  if (state.submission.receipt !== null) {
    // @ts-expect-error readonly receipt
    state.submission.receipt.entryId = 'mutated';
  }
  if (state.submission.rejection !== null) {
    // @ts-expect-error readonly rejection
    state.submission.rejection.code = 'mutated';
  }
  if (state.submission.error !== null) {
    // @ts-expect-error readonly provider error
    state.submission.error.message = 'mutated';
  }
}

/** Validator/status output is deeply read-only. */
export function rejectReadonlyStatusMutation(
  status: ReadonlySubmissionStatus,
): void {
  if (status.status === 'committed') {
    // @ts-expect-error readonly receipt
    status.receipt.entryId = 'mutated';
    // @ts-expect-error readonly receipt scope
    status.receipt.scope.tenantId = 'mutated';
  } else if (status.status === 'pending') {
    // @ts-expect-error readonly optional field
    status.retryAfterMs = 1;
  } else if (status.status === 'rejected') {
    // @ts-expect-error readonly rejection message
    status.message = 'mutated';
  }
  // @ts-expect-error readonly status discriminator
  status.status = 'expired';
}

/** Display view is already a frozen projection; nested aliases stay read-only. */
export function rejectDisplayMutation(view: EntryDisplayView): void {
  // @ts-expect-error readonly root
  view.summary = 'mutated';
  // @ts-expect-error readonly change array
  view.changes.push(view.changes[0]!);
  // @ts-expect-error readonly change element
  view.changes[0]!.label = 'mutated';
  if (view.preview !== null) {
    // @ts-expect-error readonly preview
    view.preview.text = 'mutated';
  }
}

type JsonArray = Extract<JsonValue, readonly unknown[]>;
type JsonObject = Extract<JsonValue, { readonly [key: string]: JsonValue }>;

/** JsonValue is a readonly tree even at the input boundary. */
export function rejectJsonArrayMutation(value: JsonArray): void {
  // @ts-expect-error readonly JSON array
  value.push(null);
}

export function rejectJsonObjectMutation(value: JsonObject): void {
  // @ts-expect-error readonly JSON object index
  value['mutated'] = null;
}

/** Mutable wire DTOs remain editable before validation. */
export function acceptMutableWireEntry(entry: TimelineEntry): void {
  entry.summary = 'edited before validation';
  entry.scope.tenantId = 'edited';
  entry.actor.label = 'edited';
  entry.source.name = 'edited';
  if (entry.contentState === 'visible') {
    if (
      entry.content.kind === 'comment' &&
      entry.content.body.format === 'plain'
    ) {
      entry.content.body.text = 'edited before validation';
    }
  }
}

export function acceptMutableWirePage(page: TimelinePage): void {
  page.viewId = 'edited';
  page.nextCursor = null;
  page.entries = [];
  page.capabilities.maxCommentBytes = 1;
}

export function acceptMutableWireContext(context: TimelineContext): void {
  context.viewerKey = 'edited';
  context.scope.subject.id = 'edited';
}

export function acceptMutableWireFilter(filter: TimelineFilter): void {
  filter.eventTypes = ['edited'];
}

export function acceptMutableSubmitInput(input: TimelineSubmitInput): void {
  input.audience = 'internal';
  input.body.text = 'edited before submit';
}

export function acceptMutableRequestScope(request: TimelineListRequest): void {
  const tenantId: string = request.scope.tenantId;
  void tenantId;
}

/** Input request scope is intentionally read-only for providers. */
export function rejectProviderRequestMutation(request: TimelineListRequest): void {
  // @ts-expect-error provider request scope is read-only
  request.scope.tenantId = 'mutated';
  // @ts-expect-error provider request filter is read-only
  request.filter.eventTypes = ['mutated'];
  // @ts-expect-error provider request limit is read-only
  request.limit = 1;
}

/** Output context alias is read-only. */
export function rejectReadonlyContextMutation(
  context: ReadonlyTimelineContext,
): void {
  // @ts-expect-error readonly viewer key
  context.viewerKey = 'mutated';
  // @ts-expect-error readonly scope
  context.scope.subject.id = 'mutated';
}

function validEntry(): TimelineEntry {
  return {
    ...wireBase,
    family: 'comment',
    content: { kind: 'comment', body: { format: 'plain', text: 'body' } },
  };
}

describe('C4 output readonly contract', () => {
  it('accepts mutable wire input and returns a frozen entry', () => {
    const input = validEntry();
    input.summary = 'edited before validation';
    if (
      input.contentState === 'visible' &&
      input.content.kind === 'comment' &&
      input.content.body.format === 'plain'
    ) {
      input.content.body.text = 'edited body';
    }

    const result = validateTimelineEntry(input);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(Object.isFrozen(result.value)).toBe(true);
    expect(Object.isFrozen(result.value.scope)).toBe(true);
    if (
      result.value.contentState === 'visible' &&
      result.value.content.kind === 'comment'
    ) {
      expect(Object.isFrozen(result.value.content.body)).toBe(true);
    }
  });

  it('freezes provider request DTOs but leaves the abort signal live', async () => {
    const requests: TimelineListRequest[] = [];
    const provider: TimelineProvider = {
      async list(request) {
        requests.push(request);
        return {
          scope: request.scope,
          viewId: 'view-c4',
          accessVersion: 'access-c4',
          entries: [],
          nextCursor: null,
          capabilities: {
            commentAudiences: ['participants'],
            maxCommentBytes: 1,
          },
        };
      },
    };
    const controller = createTimelineController({
      provider,
      context: {
        scope: {
          tenantId: 'tenant_c4',
          subject: { type: 'incident', id: 'INC-C4-1' },
        },
        viewerKey: 'viewer_c4',
      },
      createSubmissionId: () => 'submission_c4',
    });
    await controller.refresh();
    try {
      const captured = requests[0];
      expect(captured).toBeDefined();
      if (captured === undefined) {
        return;
      }
      expect(Object.isFrozen(captured)).toBe(true);
      expect(Object.isFrozen(captured.scope)).toBe(true);
      expect(Object.isFrozen(captured.filter)).toBe(true);
      expect(Object.isFrozen(captured.signal)).toBe(false);
      expect(typeof captured.signal.addEventListener).toBe('function');
    } finally {
      controller.destroy();
    }
  });

  it('still rejects family/content mismatch at runtime', () => {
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
});
