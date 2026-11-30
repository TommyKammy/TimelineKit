/**
 * Public types for the T3 reference persistent host.
 *
 * The reference host is an *example* host: a single-process, single-writer
 * SQLite implementation that demonstrates the host side of the TimelineKit
 * contracts. It is not a production identity provider, authorization service,
 * audit log, or high-availability deployment. See docs/reference-host.md.
 *
 * Runtime imports: none. All `@timelinekit/*` imports are type-only, so the
 * host source can be executed directly by Node's TypeScript type stripping and
 * never pulls `node:*` into the SDK packages.
 */

import type {
  ActorView,
  Audience,
  EntryFamily,
  PlainBody,
  Scope,
  StructuredBody,
  SubmissionStatus,
  TimelineEntry,
  TimelineFilter,
  TimelinePage,
} from '@timelinekit/core';
import type { CommentingTimelineProvider } from '@timelinekit/core/controller';

/** Host-side authenticated viewer. `viewerKey` is the actor identity inside one tenant. */
export type HostViewer = {
  tenantId: string;
  viewerKey: string;
  /**
   * Disclosure-safe actor projection. The server owns this value; a request
   * body or header can never supply it.
   */
  actor: ActorView;
};

/** One scope grant. Rules are evaluated per request; nothing is cached on the client. */
export type HostScopeAccess = {
  subject: {
    type: string;
    id: string;
  };
  /** Audiences this viewer may read. Omitted means none. */
  read?: readonly Audience[];
  /** Audiences this viewer may post. Omitted means none. */
  comment?: readonly Audience[];
  /**
   * Whether this viewer may read submission results. This is deliberately
   * independent from `comment`: losing posting permission does not hide a
   * result the viewer is still allowed to see (acceptance C06).
   */
  viewResults?: boolean;
};

/** Explicit grants. There is no implicit or wildcard grant; default is deny. */
export type HostAccess = {
  scopes: readonly HostScopeAccess[];
};

/** Session returned by the trusted programmatic login. Tokens are opaque. */
export type HostSession = {
  /** Opaque cookie/session token. Do not log it. */
  token: string;
  /** CSRF token for cookie-authenticated unsafe requests. */
  csrfToken: string;
  tenantId: string;
  viewerKey: string;
  actor: ActorView;
  /** ISO UTC timestamp. */
  expiresAt: string;
  /** In-process provider bound to this authenticated session. */
  provider: CommentingTimelineProvider;
};

export type ReferenceHostFaults = {
  /**
   * Test-only hooks. They are constructor options, never parsed from HTTP
   * input, and are deliberately not documented as supported behavior.
   */
  throwAfterEntryInsert?: boolean;
  throwAfterSubmissionInsert?: boolean;
  throwAfterDedupInsert?: boolean;
  throwAfterRedaction?: boolean;
  /** Runs inside the write transaction, after the entry + result rows exist. */
  beforeCommit?: (operation: 'submit' | 'ingest' | 'redact') => void;
};

/** Optional host business policy. A returned value is a persisted, terminal rejection. */
export type SubmissionPolicyInput = {
  scope: Scope;
  audience: Audience;
  body: PlainBody;
  actor: ActorView;
};

export type SubmissionPolicyRejection = {
  code: string;
  /** Untrusted text shown to the submitting client; no body echo. */
  message: string;
};

export type ReferenceHostOptions = {
  /** Absolute path or `:memory:`. Tests use a real file in the OS temp directory. */
  databasePath: string;
  /** Injectable clock. Must return epoch milliseconds. */
  now?: () => number;
  /** Injectable random source. Must return cryptographically strong bytes. */
  randomBytes?: (size: number) => Uint8Array;
  sessionTtlMs?: number;
  cursorTtlMs?: number;
  cursorCapPerViewerScope?: number;
  cursorCapGlobal?: number;
  pageBytesMax?: number;
  entryBytesMax?: number;
  maxPageSize?: number;
  plainTextBytesMax?: number;
  evaluateSubmission?: (
    input: SubmissionPolicyInput,
  ) => SubmissionPolicyRejection | null;
  faults?: ReferenceHostFaults;
};

export type HostListInput = {
  scope: Scope;
  filter?: TimelineFilter;
  cursor?: string;
  limit: number;
};

export type HostSubmitInput = {
  scope: Scope;
  submissionId: string;
  audience: Audience;
  body: PlainBody;
};

export type HostStatusInput = {
  scope: Scope;
  submissionId: string;
};

export type HostActivityContent =
  | { kind: 'comment'; body: PlainBody | StructuredBody }
  | { kind: 'change'; changes: readonly HostChangeView[] }
  | { kind: 'activity'; body?: PlainBody | StructuredBody };

export type HostDisplayValue =
  | { state: 'value'; value: null | boolean | number | string }
  | { state: 'absent' }
  | { state: 'redacted' };

export type HostChangeView = {
  fieldId: string;
  label: string;
  before: HostDisplayValue;
  after: HostDisplayValue;
};

/**
 * Trusted source-event ingestion input (TK-13). This is called by host code
 * after a business process committed, never from the browser.
 */
export type HostSourceEventInput = {
  scope: Scope;
  sourceName: string;
  sourceEventId: string;
  /**
   * Optional correlation ID. It is deliberately *not* part of the dedup key:
   * one business process may legitimately have several events (approval,
   * commit, external completion) that share a correlation ID.
   */
  correlationId?: string;
  family: EntryFamily;
  eventType: string;
  audience: Audience;
  actor: ActorView;
  initiatedBy?: ActorView;
  summary: string;
  occurredAt?: string;
  content: HostActivityContent;
};

export type HostIngestResult = {
  entryId: string;
  deduped: boolean;
  projectionVersion: number;
};

export type HostRedactionMode = 'redacted' | 'deleted';

export type HostRedactionResult = {
  updated: boolean;
  entryId: string;
  mode: HostRedactionMode;
  projectionVersion: number | null;
};

export type HostNotificationKind =
  | 'entry.created'
  | 'entry.redacted'
  | 'entry.deleted'
  | 'access.changed';

export type HostNotification = {
  id: number;
  kind: HostNotificationKind;
  scope: Scope | null;
  viewerKey: string | null;
  entryId: string | null;
  createdAt: string;
};

export type HostNotificationQuery = {
  scope?: Scope;
  sinceId?: number;
  limit?: number;
};

/** Synchronous reference-host API. The async SDK view is `createProvider`. */
export interface ReferenceTimelineHost {
  readonly databasePath: string;

  /** Trusted programmatic login. Access is applied to persisted ACL rows. */
  createSession(input: { viewer: HostViewer; access: HostAccess }): HostSession;

  /** Replace grants for an existing authenticated session. */
  updateAccess(
    session: HostSession | string,
    access: HostAccess,
  ): HostSession;

  /** In-process `TimelineProvider` bound to one authenticated session. */
  createProvider(session: HostSession | string): CommentingTimelineProvider;

  /**
   * Trusted server-side session read. Returns `null` for an unknown/expired
   * token instead of leaking a session-existence error. The returned object
   * contains the CSRF token; it must never be sent to a browser response.
   */
  getSession(token: string): HostSession | null;

  listPage(session: HostSession | string, input: HostListInput): TimelinePage;

  submitComment(
    session: HostSession | string,
    input: HostSubmitInput,
  ): SubmissionStatus;

  getSubmissionStatus(
    session: HostSession | string,
    input: HostStatusInput,
  ): SubmissionStatus;

  /** Trusted internal source-event ingestion with durable dedup. */
  ingestSourceEvent(input: HostSourceEventInput): HostIngestResult;

  /** Soft delete / redact the disclosure projection; internal dedup is kept. */
  redactEntry(input: {
    scope: Scope;
    entryId: string;
    mode: HostRedactionMode;
  }): HostRedactionResult;

  /** Internal notifications (no body). Used by tests and by a host delivery job. */
  listNotifications(
    query?: HostNotificationQuery,
  ): readonly HostNotification[];

  close(): void;
}

export type ReferenceHostServerFaults = {
  /** Test-only: drop the HTTP response once, after the commit succeeded. */
  dropResponseAfterCommitOnce?: boolean;
};

export type DemoLoginUser = {
  user: string;
  password: string;
  viewer: HostViewer;
  access: HostAccess;
};

/**
 * Explicitly opt-in demo login. Loopback only; configures fixed users, never
 * grants requested by the client. This is not production authentication.
 */
export type DemoLoginOptions = {
  users: readonly DemoLoginUser[];
};

export type ReferenceHostServerOptions = {
  host: ReferenceTimelineHost;
  hostname?: string;
  port?: number;
  /** Exact allowed `Origin` values for unsafe cookie requests. */
  allowedOrigins?: readonly string[];
  cookieName?: string;
  cookieSecure?: boolean;
  demoLogin?: DemoLoginOptions;
  /** Sanitized request log: method, pathname, status, duration, code. */
  logger?: (record: {
    method: string;
    path: string;
    status: number;
    durationMs: number;
    code?: string;
  }) => void;
  faults?: ReferenceHostServerFaults;
};

export type ReferenceHostServer = {
  readonly url: string;
  readonly hostname: string;
  readonly port: number;
  readonly server: import('node:http').Server;
  close(): Promise<void>;
};


export type { TimelineEntry, TimelinePage, SubmissionStatus };
