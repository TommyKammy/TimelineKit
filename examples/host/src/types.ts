import type { BookmarkChange, BookmarkSnapshot } from '@timelinekit/core/controller/bookmark';
import type { HistoryProvider, ActivitySummary, ConversationSummary, SummaryRequest } from '@timelinekit/core/controller/history';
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
  Scope, ReadonlyScope,
  StructuredBody,
  SubmissionStatus,
  TimelineEntry,
  TimelineFilter,
  TimelinePage,
} from '@timelinekit/core';
import type { CommentingTimelineProvider } from '@timelinekit/core/controller';
import type * as V2Validators from '../../../packages/core/src/v2/index.js';
import type * as RichValidators from '../../../packages/core/src/v2/rich/index.js';
import type * as Attachments from '../../../packages/core/src/v2/attachments/index.js';
import type * as Edits from '../../../packages/core/src/v2/edits/index.js';
import type * as Conversation from '../../../packages/core/src/v2/conversation/index.js';
import type * as Sync from '../../../packages/core/src/v2/sync/index.js';
import type * as Search from '../../../packages/core/src/v2/search/index.js';
import type { PrivateBlobStorage, AttachmentScanner } from './attachment-storage.js';
import type { startSearchWorker } from './search-worker-client.js';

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
  /** Trusted, scope-specific permission to delete another author's comment. */
  administerComments?: boolean;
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
  provider: CommentingTimelineProvider & HistoryProvider;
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
  beforeCommit?: (operation: 'submit' | 'ingest' | 'redact' | 'v2') => void;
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
  /** Explicit personal-setting permission, independent of comment ownership. */
  bookmarks?: { canChange(viewerKey: string, scope: ReadonlyScope): boolean };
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
  /** Optional validator injection for source-only development and tests. */
  v2Validators?: Pick<typeof V2Validators, 'validateV2OperationCommand' | 'validateV2OperationLookup'>;
  richValidators?: Pick<typeof RichValidators, 'validateRichSubmission' | 'richFingerprintInput' | 'validateRichBody'>;
  attachmentValidators?: Pick<typeof Attachments, 'validateUploadCreate' | 'validateUploadRequest' | 'validateDownloadRequest' | 'validateMentionCandidateRequest' | 'validateAttachmentSubmission' | 'attachmentFingerprintInput'>;
  conversationValidators?: Pick<typeof Conversation, 'validateReplySubmission' | 'replyFingerprintInput' | 'validateReplyLookup' | 'validateReactionCommand' | 'reactionFingerprintInput' | 'validateReactionLookup' | 'validateReadMarkerRequest' | 'validateMarkReadCommand' | 'validateMarkReadLookup' | 'readFingerprintInput' | 'validateConversationSnapshot' | 'validateConversationPage' | 'validateConversationFrame'>;
  attachmentStorage?: PrivateBlobStorage;
  attachmentScanner?: AttachmentScanner;
  editValidators?: Pick<typeof Edits, 'validateEditCommand' | 'editFingerprintInput'>;
  syncValidators?: Pick<typeof Sync, 'validateSyncSnapshot' | 'validateSyncPage' | 'validateSyncFrame'>;
  searchValidators?: Pick<typeof Search, 'validateSearchRequest' | 'validateSearchResponse' | 'normalizeSearchQuery' | 'searchIndexTerms'>;
  searchWorker?: typeof startSearchWorker;
  evaluateSubmission?: (
    input: SubmissionPolicyInput,
  ) => SubmissionPolicyRejection | null;
  faults?: ReferenceHostFaults;
};

export type HostListInput = {
  entryId?: string;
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
  createProvider(session: HostSession | string): CommentingTimelineProvider & HistoryProvider;

  /**
   * Trusted server-side session read. Returns `null` for an unknown/expired
   * token instead of leaking a session-existence error. The returned object
   * contains the CSRF token; it must never be sent to a browser response.
   */
  getSession(token: string): HostSession | null;

  getBookmark(session: HostSession | string, scope: ReadonlyScope, conversation?: boolean): BookmarkSnapshot;
  updateBookmark(session: HostSession | string, change: Omit<BookmarkChange, 'signal'>, conversation?: boolean): BookmarkSnapshot;
  getActivitySummary(session: HostSession | string, input: Omit<SummaryRequest, 'signal'>): ActivitySummary;
  conversationSummary(session: HostSession | string, input: Omit<SummaryRequest, 'signal'>): ConversationSummary;
  listNewer(session: HostSession | string, input: HostListInput & { entryId: string }): { page: TimelinePage; hasNewer: boolean };
  listPage(session: HostSession | string, input: HostListInput): TimelinePage;

  submitComment(
    session: HostSession | string,
    input: HostSubmitInput,
  ): SubmissionStatus;

  getSubmissionStatus(
    session: HostSession | string,
    input: HostStatusInput,
  ): SubmissionStatus;

  listV2(session: HostSession | string, input: HostListInput): V2Validators.V2Page;
  commandV2(session: HostSession | string, input: unknown): V2Validators.V2OperationResult;
  lookupV2(session: HostSession | string, input: unknown): V2Validators.V2OperationResult;
  richCapabilities(session: HostSession | string, scope: Scope): RichCapabilities;
  submitRich(session: HostSession | string, input: unknown): RichSubmissionStatus;
  richSubmissionStatus(session: HostSession | string, input: HostStatusInput): RichSubmissionStatus;
  createUpload(session: HostSession | string, input: unknown): Attachments.UploadState;
  uploadBytes(session: HostSession | string, input: unknown, bytes: Uint8Array): Promise<Attachments.UploadState>;
  uploadState(session: HostSession | string, input: unknown): Attachments.UploadState;
  cancelUpload(session: HostSession | string, input: unknown): Attachments.UploadState;
  downloadAttachment(session: HostSession | string, input: unknown): Promise<Uint8Array>;
  mentionCandidates(session: HostSession | string, input: unknown): Attachments.MentionCandidateResponse;
  provisionMentionUser(input: {tenantId:string;viewerKey:string;label:string;active:boolean}): void;
  reserveAttachments(session:HostSession|string,input:unknown): RichSubmissionStatus;
  commitAttachments(session:HostSession|string,input:unknown): RichSubmissionStatus;
  reserveReply(session:HostSession|string,input:unknown): Conversation.ReplyResult;
  commitReply(session:HostSession|string,input:unknown): Conversation.ReplyResult;
  lookupReply(session:HostSession|string,input:unknown): Conversation.ReplyResult;
  setReaction(session:HostSession|string,input:unknown): Conversation.ReactionResult;
  lookupReaction(session:HostSession|string,input:unknown): Conversation.ReactionResult;
  issueReadMarker(session:HostSession|string,input:unknown): Conversation.ReadMarkerResponse;
  markRead(session:HostSession|string,input:unknown): Conversation.MarkReadResult;
  lookupRead(session:HostSession|string,input:unknown): Conversation.MarkReadResult;
  conversationNewer(session:HostSession|string,input:{scope:Scope;surface:Conversation.ConversationSurface;limit:number;anchorId:string;checkpoint:string}): {page:Conversation.ConversationPage;hasNewer:boolean};
  conversationSnapshot(session:HostSession|string,input:{scope:Scope;surface:Conversation.ConversationSurface;limit:number;anchorId?:string;replyId?:string}): Conversation.ConversationSnapshot;
  conversationPage(session:HostSession|string,input:{scope:Scope;surface:Conversation.ConversationSurface;limit:number;cursor:string}): Conversation.ConversationPage;
  publishConversation(session:HostSession|string,scope:Scope,surface:Conversation.ConversationSurface,checkpoint:string,publish:(frame:Conversation.ConversationFrame)=>void):Conversation.ConversationFrame|null;
  attachmentProjection(session:HostSession|string,scope:Scope,entryId:string): Attachments.AttachmentProjection;
  attachmentCapabilities(session:HostSession|string,scope:Scope): {schemaVersion:2;scope:Scope;accessVersion:string;available:boolean};
  editProjection(session:HostSession|string,scope:Scope,entryId:string): Edits.EditProjection;
  reserveEdit(session:HostSession|string,input:unknown): V2Validators.V2OperationResult;
  commitEdit(session:HostSession|string,input:unknown): V2Validators.V2OperationResult;
  syncSnapshot(session:HostSession|string,input:HostListInput):Sync.SyncSnapshot;
  syncPage(session:HostSession|string,input:HostListInput):Sync.SyncPage;
  publishSync(session:HostSession|string,scope:Scope,checkpoint:string,publish:(frame:Sync.SyncFrame)=>void):Sync.SyncFrame|null;
  search(session:HostSession|string,input:unknown,signal:AbortSignal,publish:(result:Search.SearchResponse|{schemaVersion:2;status:'timeout'})=>void):Promise<void>;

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

export type RichCapabilities = {
  schemaVersion: 2;
  scope: Scope;
  accessVersion: string;
  audiences: Array<{
    audience: Audience;
    readable: Array<{codec: 'timelinekit.richtext'; formatVersion: 1}>;
    writable: Array<{codec: 'timelinekit.richtext'; formatVersion: 1}>;
  }>;
};

export type RichSubmissionStatus = {schemaVersion: 2; status: SubmissionStatus};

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
