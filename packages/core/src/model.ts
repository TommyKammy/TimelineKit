/**
 * Pure model contract for `@timelinekit/core` (G0 shapes, T1 limits).
 *
 * This module holds only types and frozen contract data so that the public
 * entry (`index.ts`), the validators, and the display projections share one
 * source of truth without an import cycle. It must not import the controller
 * subpath, the element package, DOM APIs, fetch, a database driver, the real
 * clock, or a random source.
 */

/**
 * JSON value as defined by RFC 8259. Functions, DOM nodes, and Dates are not JSON.
 *
 * The tree is deeply read-only: a mutable literal or a local mutable array is
 * assignable to it, but once a value is viewed as `JsonValue`, its properties
 * and array elements cannot be mutated through that view. This mirrors the
 * validator's deep-frozen output. Readonly in TypeScript is structural, not a
 * nominal immutability guarantee.
 */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** Tenant and business record identity. Values are opaque; hosts must authorize them. */
export type Scope = {
  tenantId: string;
  subject: {
    type: string;
    id: string;
  };
};

/** Deep-read-only view of {@link Scope} returned by the SDK. */
export type ReadonlyScope = {
  readonly tenantId: string;
  readonly subject: {
    readonly type: string;
    readonly id: string;
  };
};

/** `participants` is the record audience; `internal` is an internal note class. */
export const AUDIENCES = Object.freeze(['participants', 'internal'] as const);
export type Audience = (typeof AUDIENCES)[number];

export const ENTRY_FAMILIES = Object.freeze(['comment', 'change', 'activity'] as const);
export type EntryFamily = (typeof ENTRY_FAMILIES)[number];

export const ACTOR_KINDS = Object.freeze(['user', 'service', 'system'] as const);
export type ActorKind = (typeof ACTOR_KINDS)[number];

/** Host-decided, disclosure-safe actor projection. `id` is present only when disclosable. */
export type ActorView = {
  kind: ActorKind;
  id?: string;
  label: string;
};

/** Deep-read-only view of {@link ActorView} returned by the SDK. */
export type ReadonlyActorView = {
  readonly kind: ActorKind;
  readonly id?: string;
  readonly label: string;
};

export const BODY_FORMATS = Object.freeze(['plain', 'structured'] as const);
export type BodyFormat = (typeof BODY_FORMATS)[number];

export type PlainBody = {
  format: 'plain';
  /**
   * Plain text. The host normalizes line endings to LF before hashing and
   * storing, and rejects whitespace-only bodies. The library never trims,
   * truncates, or otherwise rewrites the text.
   */
  text: string;
};

/**
 * Structured body carried through from another producer (for example a future
 * Nobita adapter). v0.1 standard display uses only `plainText`; `data` must
 * contain only content the current viewer is allowed to receive. Structured
 * bodies are accepted for display but are not accepted by the v0.1 submit
 * contract: `submitComment` takes `PlainBody` only.
 */
export type StructuredBody = {
  format: 'structured';
  codec: string;
  formatVersion: number;
  data: JsonValue;
  plainText: string;
};

export type Body = PlainBody | StructuredBody;

/** Deep-read-only view of {@link PlainBody} returned by the SDK. */
export type ReadonlyPlainBody = {
  readonly format: 'plain';
  readonly text: string;
};

/** Deep-read-only view of {@link StructuredBody} returned by the SDK. */
export type ReadonlyStructuredBody = {
  readonly format: 'structured';
  readonly codec: string;
  readonly formatVersion: number;
  readonly data: JsonValue;
  readonly plainText: string;
};

/** Deep-read-only view of {@link Body} returned by the SDK. */
export type ReadonlyBody = ReadonlyPlainBody | ReadonlyStructuredBody;

export const DISPLAY_VALUE_STATES = Object.freeze(['value', 'absent', 'redacted'] as const);
export type DisplayValueState = (typeof DISPLAY_VALUE_STATES)[number];

/**
 * A single disclosed field value. `null`, an absent value, a redacted value,
 * and an empty string are distinct states and must not be collapsed.
 */
export type DisplayValue =
  | { state: 'value'; value: null | boolean | number | string }
  | { state: 'absent' }
  | { state: 'redacted' };

/** Deep-read-only view of {@link DisplayValue} returned by the SDK. */
export type ReadonlyDisplayValue =
  | { readonly state: 'value'; readonly value: null | boolean | number | string }
  | { readonly state: 'absent' }
  | { readonly state: 'redacted' };

export type ChangeView = {
  fieldId: string;
  label: string;
  before: DisplayValue;
  after: DisplayValue;
};

/** Deep-read-only view of {@link ChangeView} returned by the SDK. */
export type ReadonlyChangeView = {
  readonly fieldId: string;
  readonly label: string;
  readonly before: ReadonlyDisplayValue;
  readonly after: ReadonlyDisplayValue;
};

export type EntrySource = {
  name: string;
  eventId?: string;
};

/** Deep-read-only view of {@link EntrySource} returned by the SDK. */
export type ReadonlyEntrySource = {
  readonly name: string;
  readonly eventId?: string;
};

export const CONTENT_STATES = Object.freeze(['visible', 'redacted', 'deleted'] as const);
export type ContentState = (typeof CONTENT_STATES)[number];

/**
 * Fields shared by every entry. The union member adds `content` only when
 * `contentState === 'visible'`.
 */
export type EntryBase = {
  /** DTO schema version. G0 supports exactly `1`. */
  schemaVersion: 1;
  /** Logical event ID, unique within `scope` and stable across projections. */
  id: string;
  scope: Scope;
  /** Projection revision. Monotonically non-decreasing, `>= 1`. */
  projectionVersion: number;
  family: EntryFamily;
  /** Host vocabulary, e.g. `comment.created` or `record.fieldsChanged`. */
  eventType: string;
  /**
   * UTC timestamp of first registration. Used for display and date grouping;
   * it is not an ordering key. Order is the host's confirmed registration
   * order, and clients must not re-sort by this value.
   */
  recordedAt: string;
  /** Producer-reported occurrence time; may arrive late and is not an ordering key. */
  occurredAt?: string;
  /** Classification, not an authorization decision. */
  audience: Audience;
  actor: ActorView;
  /** Origin of a delegated/automated action, when disclosable. */
  initiatedBy?: ActorView;
  /** Safe, host-authored, non-HTML short description. */
  summary: string;
  source: EntrySource;
};

/** Deep-read-only view of {@link EntryBase} returned by the SDK. */
export type ReadonlyEntryBase = {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly scope: ReadonlyScope;
  readonly projectionVersion: number;
  readonly family: EntryFamily;
  readonly eventType: string;
  readonly recordedAt: string;
  readonly occurredAt?: string;
  readonly audience: Audience;
  readonly actor: ReadonlyActorView;
  readonly initiatedBy?: ReadonlyActorView;
  readonly summary: string;
  readonly source: ReadonlyEntrySource;
};

export const CONTENT_KINDS = Object.freeze(['comment', 'change', 'activity'] as const);
export type ContentKind = (typeof CONTENT_KINDS)[number];

export type CommentContent = {
  kind: 'comment';
  body: Body;
};

export type ChangeContent = {
  kind: 'change';
  changes: readonly ChangeView[];
};

export type ActivityContent = {
  kind: 'activity';
  body?: Body;
};

export type EntryContent = CommentContent | ChangeContent | ActivityContent;

/** Deep-read-only view of {@link CommentContent} returned by the SDK. */
export type ReadonlyCommentContent = {
  readonly kind: 'comment';
  readonly body: ReadonlyBody;
};

/** Deep-read-only view of {@link ChangeContent} returned by the SDK. */
export type ReadonlyChangeContent = {
  readonly kind: 'change';
  readonly changes: readonly ReadonlyChangeView[];
};

/** Deep-read-only view of {@link ActivityContent} returned by the SDK. */
export type ReadonlyActivityContent = {
  readonly kind: 'activity';
  readonly body?: ReadonlyBody;
};

/** Deep-read-only view of {@link EntryContent} returned by the SDK. */
export type ReadonlyEntryContent =
  | ReadonlyCommentContent
  | ReadonlyChangeContent
  | ReadonlyActivityContent;

/**
 * A row whose content is disclosed. `family` and `content.kind` must match
 * (`comment`/`comment`, `change`/`change`, `activity`/`activity`), mirroring
 * the JSON Schema `oneOf`.
 */
export type VisibleEntry =
  | (EntryBase & {
      family: 'comment';
      contentState: 'visible';
      content: CommentContent;
    })
  | (EntryBase & {
      family: 'change';
      contentState: 'visible';
      content: ChangeContent;
    })
  | (EntryBase & {
      family: 'activity';
      contentState: 'visible';
      content: ActivityContent;
    });

/**
 * Deep-read-only view of {@link VisibleEntry} returned by the SDK. The three
 * family/content branches stay correlated.
 */
export type ReadonlyVisibleEntry =
  | (ReadonlyEntryBase & {
      readonly family: 'comment';
      readonly contentState: 'visible';
      readonly content: ReadonlyCommentContent;
    })
  | (ReadonlyEntryBase & {
      readonly family: 'change';
      readonly contentState: 'visible';
      readonly content: ReadonlyChangeContent;
    })
  | (ReadonlyEntryBase & {
      readonly family: 'activity';
      readonly contentState: 'visible';
      readonly content: ReadonlyActivityContent;
    });

/**
 * A row whose existence is disclosed but whose content is not. No body,
 * change value, rich data, or pre-redaction value may be present.
 */
export type RestrictedEntry = EntryBase & {
  contentState: 'redacted' | 'deleted';
};

/** Deep-read-only view of {@link RestrictedEntry} returned by the SDK. */
export type ReadonlyRestrictedEntry = ReadonlyEntryBase & {
  readonly contentState: 'redacted' | 'deleted';
};

export type TimelineEntry = VisibleEntry | RestrictedEntry;

/** Deep-read-only view of {@link TimelineEntry} returned by the SDK. */
export type ReadonlyTimelineEntry =
  | ReadonlyVisibleEntry
  | ReadonlyRestrictedEntry;

/** DTO schema version supported by this package version. */
export const SUPPORTED_SCHEMA_VERSION = 1 as const;

/**
 * v0.1 server filter: immutable event types only.
 *
 * Contract (ADR-03): omitted or `[]` means all event types; duplicates are
 * removed before use; ordering is fixed by the controller (sorted) so equal
 * filters produce equal list generations. Unknown event types are allowed and
 * simply select no rows. More than {@link LIMITS.filterEventTypesMax} distinct
 * event types after de-duplication is a contract error, not a partial filter.
 */
export type TimelineFilter = {
  eventTypes?: readonly string[];
};

/** Deep-read-only view of {@link TimelineFilter} returned in controller state. */
export type ReadonlyTimelineFilter = {
  readonly eventTypes?: readonly string[];
};

/**
 * Current UI capability hints. Never an authorization proof: hosts must
 * re-check the current permission when accepting a submission.
 */
export type Capabilities = {
  commentAudiences: readonly Audience[];
  /** Maximum accepted plain-text body size in UTF-8 bytes; `0` means comments are unavailable. */
  maxCommentBytes: number;
};

/** Deep-read-only view of {@link Capabilities} returned by the SDK. */
export type ReadonlyCapabilities = {
  readonly commentAudiences: readonly Audience[];
  readonly maxCommentBytes: number;
};

/**
 * One authorized page. Order is the host's confirmed registration order
 * (newest first); clients must not re-sort by `occurredAt`, ID, or local clock.
 */
export type TimelinePage = {
  /** Fixed for one page series; a refresh starts a new view. */
  viewId: string;
  /**
   * Opaque revision of the viewer's disclosure context. It changes when the
   * authenticated principal or the disclosure conditions for this scope
   * change. A changed value invalidates old pages, drafts, and the frozen
   * submission body; it never grants access by itself.
   */
  accessVersion: string;
  scope: Scope;
  entries: readonly TimelineEntry[];
  /** Opaque server-side cursor, or `null` at the end of the authorized set. */
  nextCursor: string | null;
  capabilities: Capabilities;
};

/** Deep-read-only view of {@link TimelinePage} returned by the SDK. */
export type ReadonlyTimelinePage = {
  readonly viewId: string;
  readonly accessVersion: string;
  readonly scope: ReadonlyScope;
  readonly entries: readonly ReadonlyTimelineEntry[];
  readonly nextCursor: string | null;
  readonly capabilities: ReadonlyCapabilities;
};

export const SUBMISSION_PROJECTIONS = Object.freeze(['ready', 'pending'] as const);
export type SubmissionProjection = (typeof SUBMISSION_PROJECTIONS)[number];

/** Host-confirmed commit result. `committedAt` is a UTC timestamp chosen by the server. */
export type SubmissionReceipt = {
  submissionId: string;
  scope: Scope;
  entryId: string;
  committedAt: string;
  projection: SubmissionProjection;
};

/** Deep-read-only view of {@link SubmissionReceipt} returned by the SDK. */
export type ReadonlySubmissionReceipt = {
  readonly submissionId: string;
  readonly scope: ReadonlyScope;
  readonly entryId: string;
  readonly committedAt: string;
  readonly projection: SubmissionProjection;
};

export const SUBMISSION_STATUSES = Object.freeze([
  'committed',
  'pending',
  'rejected',
  'unknown',
  'expired',
] as const);
export type SubmissionStatusName = (typeof SUBMISSION_STATUSES)[number];

/**
 * Provider result for a logical submission. `committed` and `rejected` are
 * terminal for one `submissionId`; `pending`, `unknown`, and `expired` are not
 * a success receipt.
 */
export type SubmissionStatus =
  | { status: 'committed'; receipt: SubmissionReceipt }
  | { status: 'pending'; retryAfterMs?: number }
  /** Terminal rejection; message is untrusted text, max 4 KiB UTF-8, no body echo. */
  | { status: 'rejected'; code: string; message: string }
  | { status: 'unknown' }
  | { status: 'expired' };

/** Deep-read-only view of {@link SubmissionStatus} returned by the SDK. */
export type ReadonlySubmissionStatus =
  | { readonly status: 'committed'; readonly receipt: ReadonlySubmissionReceipt }
  | { readonly status: 'pending'; readonly retryAfterMs?: number }
  | { readonly status: 'rejected'; readonly code: string; readonly message: string }
  | { readonly status: 'unknown' }
  | { readonly status: 'expired' };

/**
 * Initial numeric limits from design v0.1 section 12.1. These are defaults,
 * not measured performance. Hosts may return stricter values; a change that
 * relaxes them requires re-measurement.
 */
export const LIMITS = Object.freeze({
  /** First page size. */
  pageSizeDefault: 50,
  /** Hard maximum entries in one page response. */
  pageSizeMax: 100,
  /** Maximum entries retained by one controller display range. */
  retainedEntriesMax: 500,
  /** Maximum retained DTO JSON bytes across the display range. */
  retainedDtoBytesMax: 8 * 1024 * 1024,
  /** Maximum JSON bytes in one page response body (HTTP adapter enforcement). */
  pageResponseBytesMax: 1024 * 1024,
  /** Maximum JSON bytes for one entry. */
  entryBytesMax: 64 * 1024,
  /** Maximum UTF-8 bytes accepted for a plain-text submission. */
  plainTextBytesMax: 16 * 1024,
  /** Maximum disclosed change fields in one entry. */
  changesPerEntryMax: 50,
  /** Maximum UTF-8 bytes of `summary`. */
  summaryBytesMax: 1024,
  /** Maximum UTF-8 bytes of an error or submission-status message. */
  errorMessageBytesMax: 4 * 1024,
  /** Maximum JSON nesting depth. */
  jsonDepthMax: 16,
  /** Maximum characters for IDs, event types, and field IDs. */
  identifierCharsMax: 256,
  /**
   * Maximum cursor UTF-8 bytes. JSON Schema `maxLength` counts characters and
   * is only a necessary structural bound, not a byte guarantee.
   */
  cursorBytesMax: 8 * 1024,
  /** Maximum concurrent `loadMore` requests. */
  concurrentLoadMoreMax: 1,
  /** Maximum unresolved submissions per controller. */
  unresolvedSubmissionsMax: 1,
  /** Maximum automatic status polls per unresolved submission. */
  statusPollMax: 3,
  /** Maximum automatic follow-up requests after an empty page. */
  emptyPageAutoFollowMax: 3,
  /** Maximum distinct event types in one filter after de-duplication. */
  filterEventTypesMax: 100,
  /** Maximum JSON elements per entry. */
  jsonElementsPerEntryMax: 10_000,
  /** Preview length in characters before a long body is collapsed. */
  previewCharsMax: 2_000,
} as const);

/** Stricter per-instance overrides of {@link LIMITS}. */
export type LimitOverrides = Partial<{
  [K in keyof typeof LIMITS]: number;
}>;

export const VALIDATION_ISSUE_CODES = Object.freeze([
  'NOT_AN_OBJECT',
  'REQUIRED',
  'UNKNOWN_PROPERTY',
  'TYPE',
  'ENUM',
  'FORMAT',
  'LIMIT',
  'SCHEMA_VERSION_UNSUPPORTED',
  'FAMILY_CONTENT_MISMATCH',
  'SCOPE_MISMATCH',
  'UNSAFE_KEY',
  'NON_FINITE_NUMBER',
  'CYCLE',
  'PROJECTION_CONFLICT',
  'CAPABILITIES_INVALID',
  'CURSOR_INVALID',
  /** An option-supplied `expectedViewId` / `expectedSubmissionId` did not match. */
  'VALUE_MISMATCH',
] as const);
export type ValidationIssueCode = (typeof VALIDATION_ISSUE_CODES)[number];

/**
 * One structural or semantic problem. `path` is a JSON Pointer into the
 * submitted value; `code` is a fixed vocabulary. Issues never carry the
 * offending value, a raw payload, or a stack trace.
 */
export type ValidationIssue = {
  readonly path: string;
  readonly code: ValidationIssueCode;
};

/**
 * Validation result contract. A failed result carries issues and no value;
 * raw payloads are not echoed into errors.
 */
export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] };

export type EntryValidationOptions = {
  /** When supplied, every `scope` in the entry must equal this value. */
  expectedScope?: Scope;
  limits?: LimitOverrides;
};

export type PageValidationOptions = {
  /** When supplied, the page scope and every entry scope must equal this value. */
  expectedScope?: Scope;
  /** When supplied, the page `viewId` must equal this value. */
  expectedViewId?: string;
  limits?: LimitOverrides;
};

export type SubmissionValidationOptions = {
  /** When supplied, the receipt scope must equal this value. */
  expectedScope?: Scope;
  /** When supplied, the receipt submission ID must equal this value. */
  expectedSubmissionId?: string;
};

/**
 * Contract for the T1 entry validator. Not implemented at G0.
 * Implementations must enforce the byte limits in {@link LIMITS}, reject
 * unknown `schemaVersion`, non-finite numbers, cycles, unsafe keys, and scope
 * mismatches without reflecting input values.
 */
export type ValidateTimelineEntry = (
  input: unknown,
  options?: EntryValidationOptions,
) => ValidationResult<ReadonlyTimelineEntry>;

/**
 * Contract for the T1 page validator. In addition to entry checks it must
 * verify page/entry scope agreement, the page limit, cursor shape, capabilities,
 * and same-ID projection conflicts. Exact duplicates of the same ID and
 * projection version are deduplicated, not rejected.
 */
export type ValidateTimelinePage = (
  input: unknown,
  options?: PageValidationOptions,
) => ValidationResult<ReadonlyTimelinePage>;

/** Contract for the T3 provider-response validator. Not implemented at G0. */
export type ValidateSubmissionStatus = (
  input: unknown,
  options?: SubmissionValidationOptions,
) => ValidationResult<ReadonlySubmissionStatus>;
