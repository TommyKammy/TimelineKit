import { describe, expect, it } from 'vitest';
import type {
  ActorView,
  Body,
  Capabilities,
  ChangeView,
  DisplayValue,
  EntryBase,
  EntryContent,
  EntrySource,
  RestrictedEntry,
  Scope,
  SubmissionReceipt,
  SubmissionStatus,
  TimelineEntry,
  TimelineFilter,
  TimelinePage,
  ValidationIssue,
  ValidationResult,
  VisibleEntry,
} from '@timelinekit/core';
import {
  CONTROLLER_CONTRACT_VIOLATIONS,
  PROVIDER_ERROR_CODES,
  SUBMISSION_PHASES,
  TERMINAL_SUBMISSION_PHASES,
  TIMELINE_LOAD_PHASES,
  type SubmissionState,
  type TimelineControllerState,
  type TimelineGenerations,
  type TimelinePaginationState,
} from '@timelinekit/core/controller';
import {
  createSchemaHarness,
  type JsonObject,
} from './contract-helpers.js';

type KeysOfUnion<T> = T extends unknown ? keyof T : never;
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;
type KeysCheck<T, K extends PropertyKey> = Equal<KeysOfUnion<T>, K>;

const ENTRY_COMMON_KEYS = [
  'schemaVersion',
  'id',
  'scope',
  'projectionVersion',
  'family',
  'eventType',
  'recordedAt',
  'occurredAt',
  'audience',
  'actor',
  'initiatedBy',
  'summary',
  'source',
] as const;

const ENTRY_SCHEMA_BASE_KEYS = [
  ...ENTRY_COMMON_KEYS,
  'contentState',
] as const;

const VISIBLE_ENTRY_KEYS = [...ENTRY_SCHEMA_BASE_KEYS, 'content'] as const;

const SCOPE_KEYS = ['tenantId', 'subject'] as const;
const SUBJECT_KEYS = ['type', 'id'] as const;
const ACTOR_KEYS = ['kind', 'id', 'label'] as const;
const BODY_KEYS = [
  'format',
  'text',
  'codec',
  'formatVersion',
  'data',
  'plainText',
] as const;
const DISPLAY_VALUE_KEYS = ['state', 'value'] as const;
const CHANGE_KEYS = ['fieldId', 'label', 'before', 'after'] as const;
const CONTENT_KEYS = ['kind', 'body', 'changes'] as const;
const SOURCE_KEYS = ['name', 'eventId'] as const;
const PAGE_KEYS = [
  'scope',
  'viewId',
  'accessVersion',
  'entries',
  'nextCursor',
  'capabilities',
] as const;
const CAPABILITIES_KEYS = ['commentAudiences', 'maxCommentBytes'] as const;
const RECEIPT_KEYS = [
  'submissionId',
  'scope',
  'entryId',
  'committedAt',
  'projection',
] as const;
const SUBMISSION_STATUS_KEYS = [
  'status',
  'receipt',
  'retryAfterMs',
  'code',
  'message',
] as const;
const FILTER_KEYS = ['eventTypes'] as const;
const VALIDATION_ISSUE_KEYS = ['path', 'code'] as const;
const VALIDATION_RESULT_KEYS = ['ok', 'value', 'issues'] as const;

const CONTROLLER_STATE_KEYS = [
  'context',
  'filter',
  'phase',
  'generations',
  'entries',
  'nextCursor',
  'capabilities',
  'viewId',
  'accessVersion',
  'retainedBytes',
  'pagination',
  'stale',
  'error',
  'contractViolation',
  'submission',
] as const;
const GENERATIONS_KEYS = ['session', 'access', 'list'] as const;
const PAGINATION_KEYS = [
  'loadingMore',
  'autoFollowStopped',
  'displayWindow',
  'retentionReached',
] as const;
const SUBMISSION_STATE_KEYS = [
  'phase',
  'audience',
  'submissionId',
  'body',
  'receipt',
  'rejection',
  'retryAfterMs',
  'reconciliationRequired',
  'error',
  'checking',
  'autoFollowCount',
  'autoFollowStopped',
] as const;

export type EntryBaseKeys = Expect<KeysCheck<
  EntryBase,
  (typeof ENTRY_COMMON_KEYS)[number]
>>;
export type RestrictedEntryKeys = Expect<KeysCheck<
  RestrictedEntry,
  (typeof ENTRY_SCHEMA_BASE_KEYS)[number]
>>;
export type VisibleEntryKeys = Expect<KeysCheck<
  VisibleEntry,
  (typeof VISIBLE_ENTRY_KEYS)[number]
>>;
export type TimelineEntryKeys = Expect<KeysCheck<
  TimelineEntry,
  (typeof VISIBLE_ENTRY_KEYS)[number]
>>;
export type ScopeKeys = Expect<KeysCheck<Scope, (typeof SCOPE_KEYS)[number]>>;
export type ActorKeys = Expect<KeysCheck<ActorView, (typeof ACTOR_KEYS)[number]>>;
export type BodyKeys = Expect<KeysCheck<Body, (typeof BODY_KEYS)[number]>>;
export type DisplayValueKeys = Expect<KeysCheck<
  DisplayValue,
  (typeof DISPLAY_VALUE_KEYS)[number]
>>;
export type ChangeKeys = Expect<KeysCheck<ChangeView, (typeof CHANGE_KEYS)[number]>>;
export type ContentKeys = Expect<KeysCheck<
  EntryContent,
  (typeof CONTENT_KEYS)[number]
>>;
export type SourceKeys = Expect<KeysCheck<EntrySource, (typeof SOURCE_KEYS)[number]>>;
export type PageKeys = Expect<KeysCheck<TimelinePage, (typeof PAGE_KEYS)[number]>>;
export type CapabilitiesKeys = Expect<KeysCheck<
  Capabilities,
  (typeof CAPABILITIES_KEYS)[number]
>>;
export type ReceiptKeys = Expect<KeysCheck<
  SubmissionReceipt,
  (typeof RECEIPT_KEYS)[number]
>>;
export type SubmissionStatusKeys = Expect<KeysCheck<
  SubmissionStatus,
  (typeof SUBMISSION_STATUS_KEYS)[number]
>>;
export type FilterKeys = Expect<KeysCheck<
  TimelineFilter,
  (typeof FILTER_KEYS)[number]
>>;
export type ValidationIssueKeys = Expect<KeysCheck<
  ValidationIssue,
  (typeof VALIDATION_ISSUE_KEYS)[number]
>>;
export type ValidationResultKeys = Expect<KeysCheck<
  ValidationResult<unknown>,
  (typeof VALIDATION_RESULT_KEYS)[number]
>>;
export type ControllerStateKeys = Expect<KeysCheck<
  TimelineControllerState,
  (typeof CONTROLLER_STATE_KEYS)[number]
>>;
export type GenerationsKeys = Expect<KeysCheck<
  TimelineGenerations,
  (typeof GENERATIONS_KEYS)[number]
>>;
export type PaginationKeys = Expect<KeysCheck<
  TimelinePaginationState,
  (typeof PAGINATION_KEYS)[number]
>>;
export type SubmissionStateKeys = Expect<KeysCheck<
  SubmissionState,
  (typeof SUBMISSION_STATE_KEYS)[number]
>>;

const sampleScope = {
  tenantId: 'tenant_example',
  subject: { type: 'incident', id: 'INC-EXAMPLE-001' },
} satisfies Scope;

export const sampleVisibleEntry = {
  schemaVersion: 1,
  id: 'evt_sample_visible',
  scope: sampleScope,
  projectionVersion: 1,
  family: 'comment',
  eventType: 'comment.created',
  recordedAt: '2026-11-30T01:00:00.000Z',
  audience: 'participants',
  actor: { kind: 'user', label: '担当者A' },
  summary: 'コメントが追加されました',
  source: { name: 'itsm-host' },
  contentState: 'visible',
  content: {
    kind: 'comment',
    body: { format: 'plain', text: '本文' },
  },
} satisfies TimelineEntry;

export const sampleRestrictedEntry = {
  schemaVersion: 1,
  id: 'evt_sample_restricted',
  scope: sampleScope,
  projectionVersion: 2,
  family: 'comment',
  eventType: 'comment.created',
  recordedAt: '2026-11-30T01:10:00.000Z',
  audience: 'internal',
  actor: { kind: 'system', label: '非公開' },
  summary: 'この活動は現在表示できません',
  source: { name: 'itsm-host' },
  contentState: 'redacted',
} satisfies TimelineEntry;

export const samplePage = {
  scope: sampleScope,
  viewId: 'view_sample',
  accessVersion: 'access_sample',
  entries: [sampleVisibleEntry, sampleRestrictedEntry],
  nextCursor: null,
  capabilities: {
    commentAudiences: ['participants'],
    maxCommentBytes: 16384,
  },
} satisfies TimelinePage;

export const sampleControllerState = {
  context: { scope: sampleScope, viewerKey: 'viewer_sample' },
  filter: { eventTypes: ['comment.created'] },
  phase: 'idle',
  generations: { session: 0, access: 0, list: 0 },
  entries: [],
  nextCursor: null,
  capabilities: null,
  viewId: null,
  accessVersion: null,
  retainedBytes: 0,
  pagination: {
    loadingMore: false,
    autoFollowStopped: false,
    displayWindow: 'latest',
    retentionReached: false,
  },
  stale: false,
  error: null,
  contractViolation: null,
  submission: {
    phase: 'editing',
    audience: 'internal',
    submissionId: null,
    body: null,
    receipt: null,
    rejection: null,
    retryAfterMs: null,
    reconciliationRequired: false,
    error: null,
    checking: false,
    autoFollowCount: 0,
    autoFollowStopped: false,
  },
} satisfies TimelineControllerState;

const { schemas } = createSchemaHarness();
const entrySchema = schemas.entry;
const pageSchema = schemas.page;
const submissionSchema = schemas['submission-status'];

const def = (schema: JsonObject, name: string): JsonObject =>
  (schema.$defs as Record<string, JsonObject>)[name] as JsonObject;

const sorted = (values: Iterable<string>): string[] =>
  [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

const schemaKeys = (object: JsonObject): string[] =>
  sorted(Object.keys(object.properties as Record<string, unknown>));

const unionSchemaKeys = (...objects: JsonObject[]): string[] =>
  sorted(
    new Set(
      objects.flatMap((object) =>
        Object.keys(object.properties as Record<string, unknown>),
      ),
    ),
  );

const refName = (ref: string): string => ref.split('/').pop()!;

describe('TypeScript keys match JSON Schema properties', () => {
  it('scope and actor', () => {
    expect(schemaKeys(def(entrySchema, 'scope'))).toEqual(sorted(SCOPE_KEYS));
    expect(schemaKeys(def(entrySchema, 'scope').properties.subject)).toEqual(
      sorted(SUBJECT_KEYS),
    );
    expect(schemaKeys(def(entrySchema, 'actor'))).toEqual(sorted(ACTOR_KEYS));
  });

  it('entry base, visible, and restricted variants', () => {
    const base = def(entrySchema, 'entryBase');
    expect(schemaKeys(base)).toEqual(sorted(ENTRY_SCHEMA_BASE_KEYS));

    const visible = def(entrySchema, 'visibleEntry');
    const visibleBranch = visible.allOf[1].oneOf[0] as JsonObject;
    expect(unionSchemaKeys(base, visibleBranch)).toEqual(
      sorted(VISIBLE_ENTRY_KEYS),
    );

    expect(
      unionSchemaKeys(base, def(entrySchema, 'restrictedEntry')),
    ).toEqual(sorted(ENTRY_SCHEMA_BASE_KEYS));
  });

  it('body, display value, change, and content', () => {
    const bodyBranches = def(entrySchema, 'body').oneOf.map(
      (branch: JsonObject) => def(entrySchema, refName(branch.$ref)),
    );
    expect(unionSchemaKeys(...bodyBranches)).toEqual(sorted(BODY_KEYS));

    const displayBranches = def(entrySchema, 'displayValue').oneOf as JsonObject[];
    expect(unionSchemaKeys(...displayBranches)).toEqual(
      sorted(DISPLAY_VALUE_KEYS),
    );

    expect(schemaKeys(def(entrySchema, 'change'))).toEqual(sorted(CHANGE_KEYS));

    const contentBranches = [
      'commentContent',
      'changeContent',
      'activityContent',
    ].map((name) => def(entrySchema, name));
    expect(unionSchemaKeys(...contentBranches)).toEqual(sorted(CONTENT_KEYS));
  });

  it('page, capabilities, receipt, and submission status', () => {
    expect(schemaKeys(pageSchema)).toEqual(sorted(PAGE_KEYS));
    expect(schemaKeys(pageSchema.properties.capabilities)).toEqual(
      sorted(CAPABILITIES_KEYS),
    );
    expect(schemaKeys(def(submissionSchema, 'receipt'))).toEqual(
      sorted(RECEIPT_KEYS),
    );
    const statusBranches = submissionSchema.oneOf as JsonObject[];
    expect(unionSchemaKeys(...statusBranches)).toEqual(
      sorted(SUBMISSION_STATUS_KEYS),
    );
  });

  it('source and filter', () => {
    expect(schemaKeys(def(entrySchema, 'source'))).toEqual(sorted(SOURCE_KEYS));
    expect(sorted(FILTER_KEYS)).toEqual(['eventTypes']);
  });
});

describe('controller contract constants are frozen', () => {
  it('provider error codes', () => {
    expect(PROVIDER_ERROR_CODES).toEqual([
      'ACCESS_DENIED',
      'SESSION_EXPIRED',
      'VIEW_CHANGED',
      'CURSOR_EXPIRED',
      'RATE_LIMITED',
      'UNAVAILABLE',
      'CONTRACT_INVALID',
      'IDEMPOTENCY_CONFLICT',
      'RECONCILIATION_REQUIRED',
    ]);
  });

  it('controller contract violations', () => {
    expect(CONTROLLER_CONTRACT_VIOLATIONS).toEqual([
      'CURSOR_REPEATED',
      'PAGE_SERIES_BROKEN',
      'PROJECTION_CONFLICT',
      'SUBMISSION_TERMINAL_REGRESSION',
      'SUBMISSION_TERMINAL_CONFLICT',
      'SUBMISSION_RECEIPT_INVALID',
    ]);
  });

  it('load and submission phases', () => {
    expect(TIMELINE_LOAD_PHASES).toEqual([
      'idle',
      'loading',
      'ready',
      'error',
      'destroyed',
    ]);
    expect(SUBMISSION_PHASES).toEqual([
      'editing',
      'sending',
      'pending',
      'unknown',
      'committed',
      'rejected',
      'expired',
    ]);
    expect(TERMINAL_SUBMISSION_PHASES).toEqual(['committed', 'rejected']);
  });
});

describe('compile-time contract samples', () => {
  it('has constructible representative values', () => {
    expect(sampleVisibleEntry.contentState).toBe('visible');
    expect(sampleRestrictedEntry.contentState).toBe('redacted');
    expect(samplePage.entries).toHaveLength(2);
    expect(sampleControllerState.phase).toBe('idle');
  });
});
