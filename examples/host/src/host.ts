// @ts-ignore Node type stripping requires explicit .ts.
import { enableBookmarks, parseBookmarkChange, bookmarkInTransaction } from './bookmark-storage.ts';
import type { HistoryProvider, ActivitySummary, ConversationSummary, SummaryRequest } from '@timelinekit/core/controller/history';
/**
 * T3 reference persistent host (TK-11/TK-12/TK-13).
 *
 * A single-process, single-writer `node:sqlite` host that demonstrates:
 * - confirmed registration order via a scope watermark inside BEGIN IMMEDIATE;
 * - opaque server-side cursors bound to viewer / scope / filter / access /
 *   membership upper bound, with a 15 minute TTL and count caps; revoked ACL
 *   grants leave a deny tombstone so the ACL revision (and therefore an old
 *   cursor's accessVersion) never returns to an earlier identity;
 * - SQL-level authorization (an unauthorized row never enters an authorized
 *   page), minimal capabilities, and audience-separated projections;
 * - `(tenant, actor, submissionId)` idempotency with a fixed-order fingerprint,
 *   LF normalization, 16 KiB / blank / closed-DTO validation, and terminal
 *   result recovery after the posting permission is revoked;
 * - separate internal source-event dedup that survives redaction;
 * - one transaction for entry + position + submission/dedup + outbox;
 * - soft delete / redaction that clears the disclosure projection and bumps
 *   `projectionVersion`, which changes `accessVersion` and invalidates cursors.
 *
 * Limits: this is a reference host. Authentication is a trusted programmatic
 * login (plus an explicit loopback demo login); availability, backup, audit,
 * retention, horizontal scaling, and a real identity provider are host
 * responsibilities and are not implemented here.
 */

import { createHash, randomBytes as nodeRandomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import type * as V2 from '../../../packages/core/src/v2/index.js';
import type * as Rich from '../../../packages/core/src/v2/rich/index.js';
import type * as Attachments from '../../../packages/core/src/v2/attachments/index.js';
import type * as Edits from '../../../packages/core/src/v2/edits/index.js';
import type * as Sync from '../../../packages/core/src/v2/sync/index.js';
import type * as Search from '../../../packages/core/src/v2/search/index.js';
import type * as Conversation from '../../../packages/core/src/v2/conversation/index.js';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { createAttachmentStorage, AttachmentUnavailableError, AttachmentQuotaError, AttachmentConflictError } from './attachment-storage.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { provisionMentionUser as provisionMentionUserRecord, searchMentionCandidates, validateMentionTargets, enqueueMentionNotifications } from './mention-directory.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { reserveEditInTransaction, applyEditInTransaction, detachAttachmentsInTransaction, expireEditReservationsInTransaction } from './edit-storage.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { createSyncCheckpointInTransaction, syncCheckpointContextInTransaction, readSyncFrameInTransaction, pruneSyncInTransaction } from './sync-journal.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { indexEntryInTransaction, backfillSearchBatchInTransaction, captureSearchFence, searchFenceCurrent, currentSearchAlgorithmKey, type SearchAudience, type SearchFence } from './search-index.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { startSearchWorker } from './search-worker-client.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { setReactionInTransaction, reactionAggregateInTransaction } from './conversation-storage.ts';

// Keep the v1 direct-Node host independent of a core build. The optional v2
// path resolves the compiled validator only when a v2 command is requested.
const requireV2 = createRequire(import.meta.url);
function v2Validators(): typeof V2 {
  return requireV2('../../../packages/core/dist/v2/index.js') as typeof V2;
}
function richValidators(): typeof Rich {
  return requireV2('../../../packages/core/dist/v2/rich/index.js') as typeof Rich;
}
function attachmentValidators(): typeof Attachments {
  return requireV2('../../../packages/core/dist/v2/attachments/index.js') as typeof Attachments;
}
function editValidators(): typeof Edits {
  return requireV2('../../../packages/core/dist/v2/edits/index.js') as typeof Edits;
}
function syncValidators(): typeof Sync {
  return requireV2('../../../packages/core/dist/v2/sync/index.js') as typeof Sync;
}
function searchValidators(): typeof Search {
  return requireV2('../../../packages/core/dist/v2/search/index.js') as typeof Search;
}
function conversationValidators(): typeof Conversation {
  return requireV2('../../../packages/core/dist/v2/conversation/index.js') as typeof Conversation;
}
const SEARCH_ADMISSION=new Map<string,{active:boolean;starts:number[]}>();
let activeSearchWorkers=0;
function admitSearch(key:string):()=>void {
  const now=performance.now();
  if (SEARCH_ADMISSION.size>=10_000) for (const [id,value] of SEARCH_ADMISSION) {
    if (!value.active && value.starts.every(time=>now-time>=1000)) SEARCH_ADMISSION.delete(id);
  }
  let state=SEARCH_ADMISSION.get(key);
  if (!state) {
    if (SEARCH_ADMISSION.size>=10_000) throw new HostError('RATE_LIMITED');
    state={active:false,starts:[]}; SEARCH_ADMISSION.set(key,state);
  }
  state.starts=state.starts.filter(time=>now-time<1000);
  if (state.active || state.starts.length>=5 || activeSearchWorkers>=20) throw new HostError('RATE_LIMITED');
  state.active=true; state.starts.push(now); activeSearchWorkers+=1;
  let released=false;
  return ()=>{if (!released) {released=true;state!.active=false;activeSearchWorkers-=1;}};
}

import type { ActorView, Audience, PlainBody, StructuredBody, Scope, SubmissionStatus, TimelineEntry, TimelinePage, } from '@timelinekit/core';
import type { CommentingTimelineProvider } from '@timelinekit/core/controller';

// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { HostError, TargetUnavailableError, toProviderError } from './errors.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { isoFromMs, readTransaction, writeTransaction, type HostDatabase, openHostDatabase, } from './sqlite.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import type { HostAccess, HostIngestResult, HostListInput, HostNotification, HostNotificationKind, HostNotificationQuery, HostRedactionMode, HostRedactionResult, HostSession, HostSourceEventInput, HostStatusInput, HostSubmitInput, HostViewer, ReferenceHostFaults, ReferenceHostOptions, ReferenceTimelineHost, RichCapabilities, RichSubmissionStatus, SubmissionPolicyRejection, } from './types.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { invalid, normalizePlainBody, prop, readActor, readActivityContent, readClosedRecord, readIdentifier, readScope, readText, readUtcTimestamp, sha256Hex, sha256Text, utf8Bytes, } from './validation.ts';

const DEFAULTS = Object.freeze({
  sessionTtlMs: 8 * 60 * 60 * 1000,
  cursorTtlMs: 15 * 60 * 1000,
  cursorCapPerViewerScope: 1000,
  cursorCapGlobal: 10_000,
  pageBytesMax: 1024 * 1024,
  entryBytesMax: 64 * 1024,
  maxPageSize: 100,
  plainTextBytesMax: 16 * 1024,
});

/** Fixed bounds so an injected option cannot silently disable a required cap. */
const REQUIRED_LIMITS = Object.freeze({
  plainTextBytesMax: 16 * 1024,
  pageSizeMax: 100,
  entryBytesMax: 64 * 1024,
  pageBytesMax: 1024 * 1024,
});

type InternalSession = {
  token: string;
  tokenHash: string;
  csrfToken: string;
  tenantId: string;
  viewerKey: string;
  actor: ActorView;
  expiresAtMs: number;
};

type AclRow = {
  read_participants: number;
  read_internal: number;
  comment_participants: number;
  comment_internal: number;
  view_results: number;
  revision: number;
};

type ScopeRow = {
  tenant_id: string;
  subject_type: string;
  subject_id: string;
  last_position: number;
};

type SubmissionRow = {
  scope_key: string;
  payload_fingerprint: string;
  status: 'pending' | 'committed' | 'rejected' | 'expired';
  entry_id: string | null;
  committed_at: string | null;
  projection: 'ready' | 'pending' | null;
  rejection_code: string | null;
  rejection_message: string | null;
};

type OperationRow = {
  scope_key: string;
  target_entry_id: string;
  payload_fingerprint: string;
  status: string;
  result_revision: number | null;
  result_projection_version: number | null;
  rejection_code: string | null;
};

type NormalizedAccessGrant = {
  scope: Scope;
  read: readonly Audience[];
  comment: readonly Audience[];
  viewResults: boolean;
  administerComments: boolean;
};

type PreparedEntry = {
  entry: TimelineEntry;
  entryId: string;
  contentJson: string;
  contentState: 'visible';
};

type Clock = () => number;

function intOption(
  value: number | undefined,
  fallback: number,
  name: string,
  min: number,
  max: number,
): number {
  const resolved = value ?? fallback;
  if (
    !Number.isSafeInteger(resolved) ||
    resolved < min ||
    resolved > max
  ) {
    throw new TypeError(`${name} must be an integer in ${min}..${max}`);
  }
  return resolved;
}

function scopeKeyOf(scope: Scope): string {
  return `${scope.tenantId}\u001f${scope.subject.type}\u001f${scope.subject.id}`;
}

function audienceList(value: unknown, name: string): readonly Audience[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    invalid(`${name} must be an array`);
  }
  const seen = new Set<Audience>();
  for (const item of value) {
    if (item !== 'participants' && item !== 'internal') {
      invalid(`${name} contains an invalid audience`);
    }
    seen.add(item);
  }
  return [...seen];
}

function normalizeAccess(access: unknown): NormalizedAccessGrant[] {
  const record = readClosedRecord(access, 'access', ['scopes']);
  const scopes = prop(record, 'scopes');
  if (!Array.isArray(scopes)) {
    invalid('access.scopes must be an array');
  }
  return scopes.map((value, index) => {
    const grant = readClosedRecord(value, `access.scopes[${index}]`, [
      'subject',
      'read',
      'comment',
      'viewResults',
      'administerComments',
    ]);
    const subject = readClosedRecord(
      prop(grant, 'subject'),
      `access.scopes[${index}].subject`,
      ['type', 'id'],
    );
    const viewResults = prop(grant, 'viewResults');
    if (viewResults !== undefined && typeof viewResults !== 'boolean') {
      invalid(`access.scopes[${index}].viewResults must be a boolean`);
    }
    const admin = prop(grant, 'administerComments');
    if (admin !== undefined && typeof admin !== 'boolean') invalid('administerComments must be a boolean');
    return {
      scope: {
        tenantId: '',
        subject: {
          type: readIdentifier(
            prop(subject, 'type'),
            `access.scopes[${index}].subject.type`,
          ),
          id: readIdentifier(
            prop(subject, 'id'),
            `access.scopes[${index}].subject.id`,
          ),
        },
      },
      read: audienceList(
        prop(grant, 'read'),
        `access.scopes[${index}].read`,
      ),
      comment: audienceList(
        prop(grant, 'comment'),
        `access.scopes[${index}].comment`,
      ),
      viewResults: viewResults === true,
      administerComments: admin === true,
    };
  });
}

function normalizeEventTypes(filter: unknown): string[] {
  if (filter === undefined) {
    return [];
  }
  const record = readClosedRecord(filter, 'filter', ['eventTypes']);
  const eventTypes = prop(record, 'eventTypes');
  if (eventTypes === undefined) {
    return [];
  }
  if (!Array.isArray(eventTypes)) {
    invalid('filter.eventTypes must be an array');
  }
  const seen = new Set<string>();
  for (const value of eventTypes) {
    seen.add(readIdentifier(value, 'filter.eventTypes[]'));
  }
  if (seen.size > 100) {
    invalid('filter has too many event types');
  }
  return [...seen].sort();
}

function filterKeyOf(eventTypes: readonly string[]): string {
  return eventTypes.length === 0 ? '' : JSON.stringify(eventTypes);
}

function audienceClause(acl: AclRow): string {
  const participants = acl.read_participants === 1;
  const internal = acl.read_internal === 1;
  if (participants && internal) {
    return "audience IN ('participants', 'internal')";
  }
  if (participants) {
    return "audience = 'participants'";
  }
  if (internal) {
    return "audience = 'internal'";
  }
  throw new HostError('ACCESS_DENIED', 'no read permission');
}

function parseJson(value: string, name: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new HostError('UNAVAILABLE', `${name} is corrupt`);
  }
}

function assertEntryShape(entry: TimelineEntry): void {
  if (entry.contentState === 'visible') {
    if (entry.content.kind !== entry.family) {
      throw new HostError('UNAVAILABLE', 'family/content mismatch');
    }
  }
}

function abortError(): Error {
  const error = new Error('The request was aborted.');
  error.name = 'AbortError';
  return error;
}

/**
 * Create the reference host. `databasePath` must point at a writable SQLite
 * file (tests use a temp directory); `:memory:` is accepted for smoke use but
 * cannot demonstrate restart persistence.
 */
export function createReferenceTimelineHost(
  options: ReferenceHostOptions,
): ReferenceTimelineHost {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('options must be an object');
  }
  const databasePath = options.databasePath;
  const clock: Clock = options.now ?? Date.now;
  const random =
    options.randomBytes ??
    ((size: number): Uint8Array => new Uint8Array(nodeRandomBytes(size)));

  const sessionTtlMs = intOption(
    options.sessionTtlMs,
    DEFAULTS.sessionTtlMs,
    'sessionTtlMs',
    1,
    Number.MAX_SAFE_INTEGER,
  );
  const cursorTtlMs = intOption(
    options.cursorTtlMs,
    DEFAULTS.cursorTtlMs,
    'cursorTtlMs',
    1,
    Number.MAX_SAFE_INTEGER,
  );
  const cursorCapPerViewerScope = intOption(
    options.cursorCapPerViewerScope,
    DEFAULTS.cursorCapPerViewerScope,
    'cursorCapPerViewerScope',
    1,
    1_000_000,
  );
  const cursorCapGlobal = intOption(
    options.cursorCapGlobal,
    DEFAULTS.cursorCapGlobal,
    'cursorCapGlobal',
    1,
    10_000_000,
  );
  const pageBytesMax = intOption(
    options.pageBytesMax,
    DEFAULTS.pageBytesMax,
    'pageBytesMax',
    4096,
    REQUIRED_LIMITS.pageBytesMax,
  );
  const entryBytesMax = intOption(
    options.entryBytesMax,
    DEFAULTS.entryBytesMax,
    'entryBytesMax',
    1024,
    REQUIRED_LIMITS.entryBytesMax,
  );
  const maxPageSize = intOption(
    options.maxPageSize,
    DEFAULTS.maxPageSize,
    'maxPageSize',
    1,
    REQUIRED_LIMITS.pageSizeMax,
  );
  const plainTextBytesMax = intOption(
    options.plainTextBytesMax,
    DEFAULTS.plainTextBytesMax,
    'plainTextBytesMax',
    1,
    REQUIRED_LIMITS.plainTextBytesMax,
  );
  if (pageBytesMax < entryBytesMax) {
    throw new TypeError('pageBytesMax must be at least entryBytesMax');
  }
  const evaluateSubmission = options.evaluateSubmission;
  if (
    evaluateSubmission !== undefined &&
    typeof evaluateSubmission !== 'function'
  ) {
    throw new TypeError('evaluateSubmission must be a function');
  }
  const faults: ReferenceHostFaults = options.faults ?? {};
  const validators = () => options.v2Validators ?? v2Validators();
  const rich = () => options.richValidators ?? richValidators();
  const attachments = () => options.attachmentValidators ?? attachmentValidators();
  const edits = () => options.editValidators ?? editValidators();
  const sync = () => options.syncValidators ?? syncValidators();
  const searchCore = () => options.searchValidators ?? searchValidators();
  const conversation = () => options.conversationValidators ?? conversationValidators();

  const db: HostDatabase = openHostDatabase(databasePath);
  if (!!options.attachmentStorage !== !!options.attachmentScanner) {
    db.close();
    throw new TypeError('attachment storage and scanner must be configured together');
  }
  if (options.bookmarks) {
    try { enableBookmarks(db); } catch (error) { db.close(); throw error; }
  }
  const uploads = options.attachmentStorage && options.attachmentScanner
    ? createAttachmentStorage({db,storage:options.attachmentStorage,scanner:options.attachmentScanner,now:clock})
    : null;
  // Reservations without files still need a durable ledger on the default host.
  const replyReservations=uploads ?? createAttachmentStorage({db,now:clock,
    storage:{acquire(){throw new Error('storage unavailable');},async read(){throw new Error('storage unavailable');},async delete(){throw new Error('storage unavailable');}},
    scanner:{async scan(){throw new Error('scanner unavailable');}},
  });
  let closed = false;
  let cleanupRunning=false;
  let searchBackfillTimer:ReturnType<typeof setTimeout>|undefined;
  function scheduleSearchBackfill():void {
    if (closed || databasePath === ':memory:' || searchBackfillTimer) return;
    searchBackfillTimer=setTimeout(()=>{
      searchBackfillTimer=undefined;
      if (closed) return;
      try {
        const core=searchCore();
        const pending=writeTransaction(db,()=>{
          const part=db.prepare(`SELECT p.scope_key,p.audience FROM timeline_search_partition p
            WHERE p.ready=0 OR EXISTS (SELECT 1 FROM timeline_search_dirty d WHERE d.scope_key=p.scope_key AND d.audience=p.audience)
            ORDER BY p.scope_key,p.audience LIMIT 1`).get() as {scope_key:string;audience:SearchAudience}|undefined;
          if (!part) return false;
          backfillSearchBatchInTransaction(db,part.scope_key,part.audience,core.searchIndexTerms,128);
          return true;
        });
        if (pending) scheduleSearchBackfill();
      } catch { /* index stays gated; retry on the next maintenance tick */ }
    },0);
    searchBackfillTimer.unref();
  }
  function indexCurrentEntry(scopeKey:string,entryId:string):void {
    // V1 writes remain available without optional search build or on runtime
    // mismatch. The trigger's dirty row remains, so search fails closed.
    try { indexEntryInTransaction(db,scopeKey,entryId,searchCore().searchIndexTerms); }
    catch { /* background backfill or operator rebuild is required */ }
  }
  const runCleanup=() => {
    if (closed || cleanupRunning) return;
    scheduleSearchBackfill();
    cleanupRunning=true;
    try { writeTransaction(db,()=>{
      const now=nowMs();
      expireEditReservationsInTransaction(db,now);
      pruneSyncInTransaction(db,now);
      db.prepare('DELETE FROM timeline_conversation_checkpoint WHERE token IN (SELECT token FROM timeline_conversation_checkpoint WHERE expires_at_ms<=? ORDER BY expires_at_ms LIMIT 200)').run(now);
      db.prepare('DELETE FROM timeline_conversation_cursor WHERE token IN (SELECT token FROM timeline_conversation_cursor WHERE expires_at_ms<=? ORDER BY expires_at_ms LIMIT 200)').run(now);
      db.prepare('DELETE FROM timeline_read_marker WHERE marker_id IN (SELECT marker_id FROM timeline_read_marker WHERE expires_at_ms<=? ORDER BY expires_at_ms LIMIT 200)').run(now);
      db.prepare(`DELETE FROM timeline_conversation_journal WHERE sequence IN (
        SELECT j.sequence FROM timeline_conversation_journal j LEFT JOIN timeline_reply r ON r.scope_key=j.scope_key AND r.entry_id=j.entry_id
        WHERE j.created_at_ms<=? AND NOT EXISTS (
          SELECT 1 FROM timeline_conversation_checkpoint c WHERE c.scope_key=j.scope_key AND c.expires_at_ms>? AND c.sequence<j.sequence
            AND (j.kind<>'read' OR c.viewer_key=j.owner_key)
            AND ((c.surface_kind='main' AND r.entry_id IS NULL) OR
              (c.surface_kind='thread' AND c.audience=j.audience AND (r.root_id=c.root_id OR (j.entry_id=c.root_id AND j.kind IN ('entry','summary')))))
        ) ORDER BY j.sequence LIMIT 200)`).run(now-86400000,now);
      db.prepare(`DELETE FROM timeline_operation_audit WHERE audit_id IN (
        SELECT audit_id FROM timeline_operation_audit WHERE created_at<=? ORDER BY created_at,audit_id LIMIT 100
      )`).run(isoFromMs(Math.max(0,now-90*24*60*60*1000)));
    }); }
    catch { cleanupRunning=false; return; }
    void replyReservations.cleanup().catch(()=>undefined).finally(()=>{cleanupRunning=false;});
  };
  const cleanupTimer=setInterval(runCleanup,5_000);
  cleanupTimer?.unref();
  queueMicrotask(runCleanup);
  const sessions = new Map<string, InternalSession>();

  function nowMs(): number {
    const value = clock();
    if (!Number.isFinite(value) || value < 0) {
      throw new HostError('UNAVAILABLE', 'clock returned an invalid time');
    }
    return value;
  }

  function randomToken(size: number): string {
    const bytes = random(size);
    if (!(bytes instanceof Uint8Array) || bytes.length !== size) {
      throw new HostError('UNAVAILABLE', 'random source returned invalid bytes');
    }
    return Buffer.from(bytes).toString('base64url');
  }

  function newSessionToken(): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const token = randomToken(32);
      if (!sessions.has(sha256Text(token))) {
        return token;
      }
    }
    throw new HostError('UNAVAILABLE', 'could not allocate a unique session token');
  }

  function newCsrfToken(): string {
    return randomToken(32);
  }

  function newCursorId(): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const token = randomToken(32);
      const found = db
        .prepare('SELECT 1 AS found FROM timeline_cursor WHERE cursor_id = ?')
        .get(token);
      if (found === undefined) {
        return token;
      }
    }
    throw new HostError('UNAVAILABLE', 'could not allocate a unique cursor');
  }

  function newV2CursorId(): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const token = randomToken(32);
      if (!db.prepare('SELECT 1 FROM timeline_v2_cursor WHERE cursor_id = ?').get(token)) return token;
    }
    throw new HostError('UNAVAILABLE', 'could not allocate a v2 cursor');
  }

  function assertOpen(): void {
    if (closed) {
      throw new HostError('UNAVAILABLE', 'host is closed');
    }
  }

  function readAcl(scopeKey: string, viewerKey: string): AclRow | undefined {
    const row = db
      .prepare(
        `SELECT read_participants, read_internal, comment_participants,
                comment_internal, view_results, revision
           FROM timeline_acl
          WHERE scope_key = ? AND viewer_key = ?`,
      )
      .get(scopeKey, viewerKey) as unknown as AclRow | undefined;
    return row;
  }

  function readScopeRow(scopeKey: string): ScopeRow | undefined {
    return db
      .prepare(
        `SELECT tenant_id, subject_type, subject_id, last_position
           FROM timeline_scope
          WHERE scope_key = ?`,
      )
      .get(scopeKey) as unknown as ScopeRow | undefined;
  }

  function verifyScopeRow(
    row: ScopeRow,
    scope: Scope,
  ): void {
    if (
      row.tenant_id !== scope.tenantId ||
      row.subject_type !== scope.subject.type ||
      row.subject_id !== scope.subject.id
    ) {
      throw new HostError('UNAVAILABLE', 'scope key collision');
    }
  }

  function resolveSession(session: HostSession | string): InternalSession {
    assertOpen();
    const token =
      typeof session === 'string'
        ? session
        : session !== null && typeof session === 'object'
          ? session.token
          : undefined;
    if (typeof token !== 'string' || token.length === 0 || token.length > 1024) {
      throw new HostError('SESSION_EXPIRED', 'missing session token');
    }
    const tokenHash = sha256Text(token);
    const found = sessions.get(tokenHash);
    if (found === undefined) {
      throw new HostError('SESSION_EXPIRED', 'unknown session token');
    }
    if (found.expiresAtMs <= nowMs()) {
      sessions.delete(tokenHash);
      throw new HostError('SESSION_EXPIRED', 'expired session token');
    }
    return found;
  }

  function sessionView(session: InternalSession): HostSession {
    // Return copies. A caller mutating the returned session object must not
    // change the authenticated actor bound to the internal token.
    return Object.freeze({
      token: session.token,
      csrfToken: session.csrfToken,
      tenantId: session.tenantId,
      viewerKey: session.viewerKey,
      actor: Object.freeze({ ...session.actor }),
      expiresAt: isoFromMs(session.expiresAtMs),
      provider: createProviderForToken(session.token),
    });
  }

  function applyAccess(
    tenantId: string,
    viewerKey: string,
    access: HostAccess,
    nowIso: string,
  ): void {
    const grants = normalizeAccess(access);
    const targetKeys = new Set<string>();
    for (const grant of grants) {
      targetKeys.add(
        scopeKeyOf({ tenantId, subject: grant.scope.subject }),
      );
    }

    // A revoked grant is retained as a deny tombstone (all permission flags
    // zero) instead of being physically deleted. `revision` therefore never
    // returns to 1 when the same scope is granted again, not even across a
    // host restart. That monotonic revision is what keeps an old cursor and
    // the accessVersion bound to it from being revived by revoke -> re-grant.
    // The tombstone also keeps the scope/ACL primary key so the next grant takes
    // the UPDATE path and advances the revision.
    const existingGrants = db
      .prepare(
        `SELECT a.scope_key AS scope_key,
                a.read_participants AS read_participants,
                a.read_internal AS read_internal,
                a.comment_participants AS comment_participants,
                a.comment_internal AS comment_internal,
                a.view_results AS view_results
           FROM timeline_acl a
           JOIN timeline_scope s ON s.scope_key = a.scope_key
          WHERE a.viewer_key = ? AND s.tenant_id = ?
          ORDER BY a.scope_key ASC`,
      )
      .all(viewerKey, tenantId) as unknown as Array<{
      scope_key: string;
      read_participants: number;
      read_internal: number;
      comment_participants: number;
      comment_internal: number;
      view_results: number;
    }>;

    for (const stale of existingGrants) {
      if (targetKeys.has(stale.scope_key)) {
        continue;
      }
      db.prepare(`UPDATE timeline_v2_admin SET allowed = 0, revision = revision + 1
        WHERE scope_key = ? AND viewer_key = ? AND allowed = 1`).run(stale.scope_key, viewerKey);
      const alreadyDenied =
        stale.read_participants === 0 &&
        stale.read_internal === 0 &&
        stale.comment_participants === 0 &&
        stale.comment_internal === 0 &&
        stale.view_results === 0;
      // Re-applying an already empty access list must not keep advancing the
      // revision (and must not emit a duplicate notification) on every login.
      if (alreadyDenied) {
        continue;
      }
      db.prepare(
        `UPDATE timeline_acl
            SET read_participants = 0, read_internal = 0,
                comment_participants = 0, comment_internal = 0,
                view_results = 0, revision = revision + 1, updated_at = ?
          WHERE scope_key = ? AND viewer_key = ?`,
      ).run(nowIso, stale.scope_key, viewerKey);
      insertNotification(
        stale.scope_key,
        viewerKey,
        'access.changed',
        null,
        nowIso,
      );
    }

    for (const grant of grants) {
      const scope: Scope = {
        tenantId,
        subject: grant.scope.subject,
      };
      const scopeKey = scopeKeyOf(scope);
      db.prepare(
        `INSERT INTO timeline_scope
           (scope_key, tenant_id, subject_type, subject_id,
            last_position, created_at, updated_at)
         VALUES (?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT (scope_key) DO NOTHING`,
      ).run(
        scopeKey,
        scope.tenantId,
        scope.subject.type,
        scope.subject.id,
        nowIso,
        nowIso,
      );
      const row = readScopeRow(scopeKey);
      if (row === undefined) {
        throw new HostError('UNAVAILABLE', 'scope row missing');
      }
      verifyScopeRow(row, scope);

      db.prepare(`INSERT INTO timeline_v2_admin (scope_key, viewer_key, allowed, revision)
        VALUES (?, ?, ?, 1)
        ON CONFLICT(scope_key, viewer_key) DO UPDATE SET allowed = excluded.allowed,
          revision = timeline_v2_admin.revision + 1
        WHERE timeline_v2_admin.allowed <> excluded.allowed`).run(scopeKey, viewerKey, grant.administerComments ? 1 : 0);

      const next = {
        read_participants: grant.read.includes('participants') ? 1 : 0,
        read_internal: grant.read.includes('internal') ? 1 : 0,
        comment_participants: grant.comment.includes('participants') ? 1 : 0,
        comment_internal: grant.comment.includes('internal') ? 1 : 0,
        view_results: grant.viewResults ? 1 : 0,
      };
      const existing = readAcl(scopeKey, viewerKey);
      if (existing === undefined) {
        db.prepare(
          `INSERT INTO timeline_acl
             (scope_key, viewer_key, read_participants, read_internal,
              comment_participants, comment_internal, view_results,
              revision, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        ).run(
          scopeKey,
          viewerKey,
          next.read_participants,
          next.read_internal,
          next.comment_participants,
          next.comment_internal,
          next.view_results,
          nowIso,
          nowIso,
        );
        insertNotification(scopeKey, viewerKey, 'access.changed', null, nowIso);
        continue;
      }
      const changed =
        existing.read_participants !== next.read_participants ||
        existing.read_internal !== next.read_internal ||
        existing.comment_participants !== next.comment_participants ||
        existing.comment_internal !== next.comment_internal ||
        existing.view_results !== next.view_results;
      if (changed) {
        db.prepare(
          `UPDATE timeline_acl
              SET read_participants = ?, read_internal = ?,
                  comment_participants = ?, comment_internal = ?,
                  view_results = ?, revision = revision + 1, updated_at = ?
            WHERE scope_key = ? AND viewer_key = ?`,
        ).run(
          next.read_participants,
          next.read_internal,
          next.comment_participants,
          next.comment_internal,
          next.view_results,
          nowIso,
          scopeKey,
          viewerKey,
        );
        insertNotification(scopeKey, viewerKey, 'access.changed', null, nowIso);
      }
    }
  }

  function insertNotification(
    scopeKey: string,
    viewerKey: string | null,
    kind: HostNotificationKind,
    entryId: string | null,
    nowIso: string,
  ): void {
    db.prepare(
      `INSERT INTO timeline_outbox
         (scope_key, viewer_key, kind, entry_id, payload_json, created_at)
       VALUES (?, ?, ?, ?, '{}', ?)`,
    ).run(scopeKey, viewerKey, kind, entryId, nowIso);
  }

  function createSession(input: {
    viewer: HostViewer;
    access: HostAccess;
  }): HostSession {
    assertOpen();
    const record = readClosedRecord(input, 'login', ['viewer', 'access']);
    const viewerRecord = readClosedRecord(prop(record, 'viewer'), 'viewer', [
      'tenantId',
      'viewerKey',
      'actor',
    ]);
    const viewer: HostViewer = {
      tenantId: readIdentifier(prop(viewerRecord, 'tenantId'), 'viewer.tenantId'),
      viewerKey: readIdentifier(
        prop(viewerRecord, 'viewerKey'),
        'viewer.viewerKey',
      ),
      actor: readActor(prop(viewerRecord, 'actor'), 'viewer.actor'),
    };
    const access = prop(record, 'access') as HostAccess;
    const now = nowMs();
    const nowIso = isoFromMs(now);

    writeTransaction(db, () => {
      applyAccess(viewer.tenantId, viewer.viewerKey, access, nowIso);
    });

    const token = newSessionToken();
    const tokenHash = sha256Text(token);
    const csrfToken = newCsrfToken();
    const session: InternalSession = {
      token,
      tokenHash,
      csrfToken,
      tenantId: viewer.tenantId,
      viewerKey: viewer.viewerKey,
      actor: Object.freeze({ ...viewer.actor }),
      expiresAtMs: now + sessionTtlMs,
    };
    sessions.set(tokenHash, session);
    return sessionView(session);
  }

  function updateAccess(
    sessionInput: HostSession | string,
    access: HostAccess,
  ): HostSession {
    const session = resolveSession(sessionInput);
    const nowIso = isoFromMs(nowMs());
    writeTransaction(db, () => {
      applyAccess(session.tenantId, session.viewerKey, access, nowIso);
    });
    return sessionView(session);
  }

  function computeAccessVersion(
    scopeKey: string,
    viewerKey: string,
    acl: AclRow,
    upper: number,
    clause: string,
  ): string {
    // The access version answers one question: "did the disclosure context
    // for this viewer change?" It is not a page membership/version counter.
    //
    // - A newly registered row has projection_version = 1 and contributes
    //   nothing. A fresh refresh advances `upper` and creates a new `viewId`,
    //   but the disclosure context is unchanged, so a committed submission
    //   receipt survives refresh in the SDK.
    // - Redaction / soft delete increments projection_version, so the
    //   deterministic (entryId, projectionVersion) digest changes exactly for
    //   viewers authorized to see that row.
    // - ACL revision changes still invalidate every old cursor for the viewer.
    //   Revocation keeps a deny tombstone and advances the revision, so a
    //   later re-grant cannot reproduce an earlier revision or accessVersion.
    // - The av3 namespace retires every av2 accessVersion issued by a host
    //   that physically deleted ACL rows. An existing database whose ACL row
    //   was re-created at revision 1 therefore cannot revive a pre-upgrade
    //   av2 cursor, and new cursors are always av3.
    // - Rows above the fixed cursor upper remain excluded; the cursor binds
    //   upper separately.
    // - Unauthorized internal rows never enter the SQL set, so their addition
    //   or change cannot affect a participant viewer's version.
    //
    // A deterministic digest (rather than a count/sum) avoids state collisions
    // between different redacted row/version combinations. The reference host
    // never physically deletes entries; if a host adds physical deletion, it
    // must add a monotonic tombstone/revision because deleting a version-1 row
    // is intentionally invisible to this formula.
    const rows = db
      .prepare(
        `SELECT entry_id, projection_version
           FROM timeline_entry
          WHERE scope_key = ? AND position <= ? AND ${clause}
            AND projection_version > 1
            AND NOT EXISTS (SELECT 1 FROM timeline_reply r WHERE r.scope_key=timeline_entry.scope_key AND r.entry_id=timeline_entry.entry_id)
          ORDER BY entry_id ASC`,
      )
      .all(scopeKey, upper) as unknown as Array<{
      entry_id: string;
      projection_version: number;
    }>;
    const projectionDigest = sha256Hex(
      rows.map(
        (row) => `${row.entry_id}\u001f${String(row.projection_version)}`,
      ),
    );
    // Bind the actual permission mask as well as the monotonic revision. The
    // revision alone is sufficient for every change this host performs, but
    // the mask keeps the version tied to the disclosure context even if an
    // upgraded database still contains a legacy revision-1 row.
    const aclMask = [
      acl.read_participants,
      acl.read_internal,
      acl.comment_participants,
      acl.comment_internal,
      acl.view_results,
    ].join('');
    return `av3_${sha256Hex([
      'reference-host-access-v3',
      viewerKey,
      scopeKey,
      String(acl.revision),
      `acl:${aclMask}`,
      projectionDigest,
    ]).slice(0, 40)}`;
  }

  function readEntryRow(
    row: Record<string, unknown>,
    scope: Scope,
    entryBytesLimit: number,
  ): { entry: TimelineEntry; position: number } {
    if (row.content_state === 'visible') {
      if (typeof row.content_json !== 'string') {
        throw new HostError('UNAVAILABLE', 'visible entry has no content');
      }
    } else if (row.content_state !== 'redacted' && row.content_state !== 'deleted') {
      throw new HostError('UNAVAILABLE', 'entry content state is corrupt');
    }
    const actor = parseJson(String(row.actor_json), 'actor_json');
    const source = parseJson(String(row.source_json), 'source_json');
    const base = {
      schemaVersion: 1 as const,
      id: String(row.entry_id),
      scope,
      projectionVersion: Number(row.projection_version),
      family: row.family as 'comment' | 'change' | 'activity',
      eventType: String(row.event_type),
      recordedAt: String(row.recorded_at),
      audience: row.audience as Audience,
      actor: actor as ActorView,
      summary: String(row.summary),
      source: source as { name: string; eventId?: string },
    };
    let entry: TimelineEntry;
    if (row.content_state === 'visible') {
      const content = parseJson(String(row.content_json), 'content_json') as {
        kind: 'comment' | 'change' | 'activity';
      };
      entry = {
        ...base,
        contentState: 'visible',
        content: content as never,
      } as TimelineEntry;
    } else {
      entry = {
        ...base,
        contentState: row.content_state,
      } as TimelineEntry;
    }
    if (row.occurred_at !== null && row.occurred_at !== undefined) {
      entry = { ...entry, occurredAt: String(row.occurred_at) };
    }
    if (row.initiated_by_json !== null && row.initiated_by_json !== undefined) {
      entry = {
        ...entry,
        initiatedBy: parseJson(String(row.initiated_by_json), 'initiated_by_json') as ActorView,
      };
    }
    assertEntryShape(entry);
    if (utf8Bytes(JSON.stringify(entry)) > entryBytesLimit) {
      throw new HostError('CONTRACT_INVALID', 'entry exceeds the byte limit');
    }
    return { entry, position: Number(row.position) };
  }

  function pageByteLength(
    scope: Scope,
    viewId: string,
    accessVersion: string,
    capabilities: { commentAudiences: readonly Audience[]; maxCommentBytes: number },
    entries: readonly TimelineEntry[],
    nextCursor: string | null,
  ): number {
    return utf8Bytes(
      JSON.stringify({
        scope,
        viewId,
        accessVersion,
        entries,
        nextCursor,
        capabilities,
      }),
    );
  }

  function bookmark(sessionInput: HostSession | string, input: unknown, conversation: boolean, write: boolean) {
    const session = resolveSession(sessionInput);
    const config = options.bookmarks;
    if (!config) throw new HostError('ACCESS_DENIED');
    const change = write ? parseBookmarkChange(input, conversation) : undefined;
    const scope = change?.scope ?? readScope(input);
    const transaction = write ? writeTransaction : readTransaction;
    return transaction(db, () => {
      const { key, acl, clause, accessVersion: version } = v2Context(session, scope);
      const row = readScopeRow(key);
      if (!row) throw new HostError('ACCESS_DENIED');
      verifyScopeRow(row, scope);
      if (write && (acl.read_participants !== 1 || config.canChange(session.viewerKey, scope) !== true))
        throw new HostError('ACCESS_DENIED');
      const accessVersion = conversation ? version :
        computeAccessVersion(key, session.viewerKey, acl, row.last_position, clause);
      return bookmarkInTransaction(db, key, session.viewerKey, conversation, acl.read_participants === 1,
        { scope, accessVersion }, change);
    });
  }

  // Classify only authorized rows. A reply remains readable under a deleted
  // parent, but never under a redacted or inaccessible one. The unique scope
  // position orders even registrations sharing the same millisecond.
  function activitySummary(
    sessionInput: HostSession | string, input: Omit<SummaryRequest, 'signal'>, conversation: boolean,
  ): ConversationSummary {
    const session = resolveSession(sessionInput);
    const request = readClosedRecord(input, 'summary', ['scope', 'periodHours']);
    const scope = readScope(prop(request, 'scope'));
    const hours = prop(request, 'periodHours');
    if (hours !== 24 && hours !== 168) invalid('invalid history period');
    return readTransaction(db, () => {
      const { key, acl, clause, accessVersion: version } = v2Context(session, scope);
      const row = readScopeRow(key);
      if (!row) throw new HostError('ACCESS_DENIED');
      verifyScopeRow(row, scope);
      const accessVersion = conversation ? version :
        computeAccessVersion(key, session.viewerKey, acl, row.last_position, clause);
      const now = nowMs();
      const from = isoFromMs(now - hours * 3600000), until = isoFromMs(now);
      const replies = conversation ? `OR (r.audience=e.audience AND EXISTS (
        SELECT 1 FROM timeline_entry p WHERE p.scope_key=e.scope_key AND p.entry_id=r.root_id
        AND p.family='comment' AND p.audience=e.audience AND p.content_state IN ('visible','deleted')
      ))` : '';
      const rows = db.prepare(`WITH counts AS (
          SELECT CASE WHEN r.root_id IS NULL THEN e.family ELSE 'reply' END AS category,
            count(*) AS total, min(e.position) AS first_position
          FROM timeline_entry e LEFT JOIN timeline_reply r
            ON r.scope_key=e.scope_key AND r.entry_id=e.entry_id
          WHERE e.scope_key=? AND e.recorded_at>=? AND e.recorded_at<? AND e.${clause}
            AND e.content_state='visible' AND (r.entry_id IS NULL ${replies})
          GROUP BY category
        )
        SELECT category,total,e.entry_id,r.root_id FROM counts
          JOIN timeline_entry e ON e.scope_key=? AND e.position=first_position
          LEFT JOIN timeline_reply r ON r.scope_key=e.scope_key AND r.entry_id=e.entry_id`)
        .all(key, from, until, key) as {category:string; total:number; entry_id:string; root_id:string|null}[];
      const families: Array<'comment' | 'change' | 'activity' | 'reply'> = ['comment', 'change', 'activity'];
      if (conversation) families.push('reply');
      const buckets: ConversationSummary['buckets'] = families.map(family => {
        const found = rows.find(item => item.category === family);
        return found ? { family, count: found.total, first: {
          entryId: found.entry_id, ...(found.root_id && { parentEntryId: found.root_id }),
        } } : { family, count: 0, first: null };
      });
      return { scope, accessVersion, from, until, buckets };
    });
  }

  function getActivitySummary(session: HostSession | string, input: Omit<SummaryRequest, 'signal'>) {
    return activitySummary(session, input, false) as ActivitySummary;
  }

  function listPage(session: HostSession | string, input: HostListInput): TimelinePage {
    return listWindow(session, input, false).page;
  }

  function listWindow(sessionInput: HostSession | string, input: HostListInput, newer: boolean) {
    const session = resolveSession(sessionInput);
    const now = nowMs();
    const nowIso = isoFromMs(now);
    const request = readClosedRecord(input, 'listRequest', [
      'scope',
      'filter',
      'cursor',
      'entryId',
      'limit',
    ]);
    const scope = readScope(prop(request, 'scope'));
    if (scope.tenantId !== session.tenantId) {
      throw new HostError('ACCESS_DENIED', 'tenant mismatch');
    }
    const rawLimit = prop(request, 'limit');
    if (
      typeof rawLimit !== 'number' ||
      !Number.isSafeInteger(rawLimit) ||
      rawLimit < 1 ||
      rawLimit > maxPageSize
    ) {
      throw new HostError('CONTRACT_INVALID', 'limit is invalid');
    }
    const limit = rawLimit;
    const eventTypes = normalizeEventTypes(prop(request, 'filter'));
    const filterKey = filterKeyOf(eventTypes);
    const anchor = prop(request, 'entryId');
    const entryId = anchor === undefined ? undefined : readIdentifier(anchor, 'entryId');
    if (newer && (!entryId || limit < 2)) invalid('invalid newer boundary');
    const cursorInput = prop(request, 'cursor');
    if (entryId && cursorInput !== undefined) invalid('entryId and cursor cannot be combined');
    let cursorId: string | null = null;
    if (cursorInput !== undefined) {
      if (typeof cursorInput !== 'string' || cursorInput.length === 0) {
        throw new HostError('CURSOR_EXPIRED', 'empty cursor');
      }
      if (utf8Bytes(cursorInput) > 8192) {
        throw new HostError('CURSOR_EXPIRED', 'cursor exceeds the byte limit');
      }
      cursorId = cursorInput;
    }

    const scopeKey = scopeKeyOf(scope);

    const read = readTransaction(db, () => {
      const acl = readAcl(scopeKey, session.viewerKey);
      if (acl === undefined) {
        throw new HostError('ACCESS_DENIED', 'no ACL row');
      }
      const clause = audienceClause(acl);
      const scopeRow = readScopeRow(scopeKey);
      if (scopeRow === undefined) {
        throw new HostError('UNAVAILABLE', 'scope row missing');
      }
      verifyScopeRow(scopeRow, scope);

      let upper: number;
      let before: number;
      let viewId: string;
      let storedAccessVersion: string | null = null;
      let cursorExpiresAt: string | null = null;
      let oldCursorExists = false;
      if (cursorId !== null) {
        const row = db
          .prepare(
            `SELECT scope_key, viewer_key, filter_key, view_id,
                    access_version, upper_position, last_position, expires_at
               FROM timeline_cursor
              WHERE cursor_id = ?`,
          )
          .get(cursorId) as unknown as
          | {
              scope_key: string;
              viewer_key: string;
              filter_key: string;
              view_id: string;
              access_version: string;
              upper_position: number;
              last_position: number;
              expires_at: string;
            }
          | undefined;
        if (row === undefined) {
          throw new HostError('CURSOR_EXPIRED', 'unknown cursor');
        }
        if (
          row.scope_key !== scopeKey ||
          row.viewer_key !== session.viewerKey
        ) {
          // Do not reveal whether another viewer's cursor exists.
          throw new HostError('CURSOR_EXPIRED', 'cursor binding mismatch');
        }
        if (row.filter_key !== filterKey) {
          throw new HostError('CURSOR_EXPIRED', 'filter binding mismatch');
        }
        if (row.expires_at <= nowIso) {
          throw new HostError('CURSOR_EXPIRED', 'cursor expired');
        }
        upper = row.upper_position;
        before = row.last_position;
        viewId = row.view_id;
        storedAccessVersion = row.access_version;
        cursorExpiresAt = row.expires_at;
        oldCursorExists = true;
      } else {
        upper = scopeRow.last_position;
        before = upper + 1;
        if (entryId) {
          // Apply the normal ACL and filter again below. Missing, restricted and
          // mismatched targets all produce an empty, authorized page.
          const target = db.prepare(`SELECT position FROM timeline_entry
            WHERE scope_key=? AND entry_id=? AND content_state='visible' AND ${clause}`)
            .get(scopeKey, entryId) as { position: number } | undefined;
          before = target ? target.position + (newer ? 0 : 1) : newer ? upper + 1 : 0;
        }
        viewId = `view_${randomToken(16)}`;
      }

      const accessVersion = computeAccessVersion(
        scopeKey,
        session.viewerKey,
        acl,
        upper,
        clause,
      );
      if (
        storedAccessVersion !== null &&
        storedAccessVersion !== accessVersion
      ) {
        throw new HostError('VIEW_CHANGED', 'access version changed');
      }

      const params: Array<string | number> = [scopeKey, upper, before];
      let filterClause = '';
      if (eventTypes.length > 0) {
        filterClause = ` AND event_type IN (${eventTypes
          .map(() => '?')
          .join(', ')})`;
        params.push(...eventTypes);
      }
      params.push(limit + 1);
      const rows = db
        .prepare(
          `SELECT entry_id, position, family, event_type, recorded_at,
                  occurred_at, audience, actor_json, initiated_by_json,
                  summary, source_json, content_state, content_json,
                  projection_version
             FROM timeline_entry
            WHERE scope_key = ? AND position <= ? AND position ${newer ? '>=' : '<'} ?
              ${newer ? "AND content_state='visible'" : ''}
              AND ${clause}${filterClause}
              AND NOT EXISTS (SELECT 1 FROM timeline_reply r WHERE r.scope_key=timeline_entry.scope_key AND r.entry_id=timeline_entry.entry_id)
            ORDER BY position ${newer ? 'ASC' : 'DESC'}
            LIMIT ?`,
        )
        .all(...params) as unknown as Array<Record<string, unknown>>;

      if (entryId && rows[0]?.entry_id !== entryId) rows.length = 0;
      const mapped: Array<{ entry: TimelineEntry; position: number }> = [];
      for (const row of rows) {
        mapped.push(readEntryRow(row, scope, entryBytesMax));
      }
      const capacity = mapped.slice(0, limit);
      const returned: Array<{ entry: TimelineEntry; position: number }> = [];
      const commentAudiences: Audience[] = [];
      if (acl.comment_participants === 1) {
        commentAudiences.push('participants');
      }
      if (acl.comment_internal === 1) {
        commentAudiences.push('internal');
      }
      const capabilities = {
        commentAudiences,
        maxCommentBytes:
          commentAudiences.length === 0 ? 0 : plainTextBytesMax,
      };
      let hasMore = rows.length > 0;
      for (const pair of capacity) {
        const attempt = [...returned, pair];
        const bytes = pageByteLength(
          scope,
          viewId,
          accessVersion,
          capabilities,
          attempt.map((item) => item.entry),
          hasMore ? 'c'.repeat(43) : null,
        );
        if (bytes > pageBytesMax) {
          hasMore = true;
          break;
        }
        returned.push(pair);
      }
      if (
        returned.length === 0 &&
        rows.length > 0 &&
        pageByteLength(
          scope,
          viewId,
          accessVersion,
          capabilities,
          [capacity[0]!.entry],
          'c'.repeat(43),
        ) > pageBytesMax
      ) {
        throw new HostError(
          'CONTRACT_INVALID',
          'an entry does not fit in the configured page byte limit',
        );
      }
      if (returned.length < rows.length) {
        hasMore = true;
      } else {
        hasMore = false;
      }
      // If the first row is returned and there are more SQL rows than the
      // returned set (lookahead or byte cut), a cursor continues from the last
      // actually returned row.
      if (returned.length < capacity.length) {
        hasMore = true;
      }
      const hasNewer = newer && hasMore;
      if (newer) {
        if (hasNewer && returned.length < 2) invalid('newer window exceeds byte budget');
        returned.reverse();
        // The lookahead above describes the newer side only. Seek the older
        // side independently, using the same ordinary-list disclosure policy.
        hasMore = returned.length > 0 && !!db.prepare(`SELECT 1 FROM timeline_entry
          WHERE scope_key=? AND position<? AND ${clause}${filterClause}
          AND NOT EXISTS (SELECT 1 FROM timeline_reply r WHERE r.scope_key=timeline_entry.scope_key AND r.entry_id=timeline_entry.entry_id)
          LIMIT 1`).get(scopeKey, before, ...eventTypes);
      }
      const lastPosition = returned[returned.length - 1]?.position ?? null;
      const page = {
        scope,
        viewId,
        accessVersion,
        entries: returned.map((item) => item.entry),
        nextCursor: null as string | null,
        capabilities,
      };
      if (
        pageByteLength(
          scope,
          viewId,
          accessVersion,
          capabilities,
          page.entries,
          hasMore ? 'c'.repeat(43) : null,
        ) > pageBytesMax
      ) {
        throw new HostError('CONTRACT_INVALID', 'page exceeds the byte limit');
      }
      return {
        page,
        scopeKey,
        upper,
        viewId,
        accessVersion,
        hasMore,
        hasNewer,
        lastPosition,
        cursorExpiresAt,
        oldCursorExists,
      };
    });

    let nextCursor: string | null = null;
    if (read.hasMore) {
      if (read.lastPosition === null) {
        throw new HostError('CONTRACT_INVALID', 'continuation without a row');
      }
      nextCursor = writeTransaction(db, () => {
        const newCursor = newCursorId();
        db.prepare(
          `DELETE FROM timeline_cursor WHERE expires_at <= ?`,
        ).run(nowIso);
        if (read.oldCursorExists && cursorId !== null) {
          db.prepare('DELETE FROM timeline_cursor WHERE cursor_id = ?').run(
            cursorId,
          );
        }
        // ADR-03: the 15 minute lifetime belongs to the whole cursor series,
        // counted from the first fetch. A continuation inherits the received
        // cursor's deadline instead of resetting the clock, so repeated
        // loadMore calls cannot extend a series indefinitely. A fresh first
        // page has no received deadline and starts a new independent series.
        const expiresAt = read.cursorExpiresAt ?? isoFromMs(now + cursorTtlMs);
        db.prepare(
          `INSERT INTO timeline_cursor
             (cursor_id, scope_key, viewer_key, filter_key, view_id,
              access_version, upper_position, last_position, expires_at,
              created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          newCursor,
          read.scopeKey,
          session.viewerKey,
          filterKey,
          read.viewId,
          read.accessVersion,
          read.upper,
          read.lastPosition,
          expiresAt,
          nowIso,
        );
        db.prepare(
          `DELETE FROM timeline_cursor
            WHERE cursor_id IN (
              SELECT cursor_id FROM timeline_cursor
               WHERE scope_key = ? AND viewer_key = ? AND cursor_id <> ?
               ORDER BY created_at DESC, cursor_id DESC
               LIMIT -1 OFFSET ?
            )`,
        ).run(
          read.scopeKey,
          session.viewerKey,
          newCursor,
          cursorCapPerViewerScope - 1,
        );
        db.prepare(
          `DELETE FROM timeline_cursor
            WHERE cursor_id IN (
              SELECT cursor_id FROM timeline_cursor
               WHERE cursor_id <> ?
               ORDER BY created_at DESC, cursor_id DESC
               LIMIT -1 OFFSET ?
            )`,
        ).run(newCursor, cursorCapGlobal - 1);
        return newCursor;
      });
      return { page: { ...read.page, nextCursor }, hasNewer: read.hasNewer };
    }

    if (read.oldCursorExists && cursorId !== null) {
      try {
        writeTransaction(db, () => {
          db.prepare('DELETE FROM timeline_cursor WHERE cursor_id = ?').run(
            cursorId,
          );
        });
      } catch {
        // A cursor row is not business data. The terminal page is still
        // correct; an undelivered stale cursor simply expires.
      }
    }
    return { page: read.page, hasNewer: read.hasNewer };
  }

  function buildCommentEntry(
    scope: Scope,
    entryId: string,
    audience: Audience,
    actor: ActorView,
    body: PlainBody | StructuredBody,
    nowIso: string,
  ): PreparedEntry {
    const content = {
      kind: 'comment' as const,
      body,
    };
    const entry: TimelineEntry = {
      schemaVersion: 1,
      id: entryId,
      scope,
      projectionVersion: 1,
      family: 'comment',
      eventType: 'comment.created',
      recordedAt: nowIso,
      audience,
      actor,
      summary:
        audience === 'internal'
          ? '内部メモが追加されました。'
          : 'コメントが追加されました。',
      source: { name: 'timeline-host' },
      contentState: 'visible',
      content,
    };
    return {
      entry,
      entryId,
      contentJson: JSON.stringify(content),
      contentState: 'visible',
    };
  }

  function insertEntry(
    scopeKey: string,
    prepared: PreparedEntry,
    position: number,
    nowIso: string,
  ): void {
    const entry = prepared.entry;
    db.prepare(
      `INSERT INTO timeline_entry
         (scope_key, entry_id, position, schema_version, family, event_type,
          recorded_at, occurred_at, audience, actor_json, initiated_by_json,
          summary, source_json, content_state, content_json,
          projection_version, created_at, updated_at)
       VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      scopeKey,
      prepared.entryId,
      position,
      entry.family,
      entry.eventType,
      entry.recordedAt,
      entry.occurredAt ?? null,
      entry.audience,
      JSON.stringify(entry.actor),
      entry.initiatedBy === undefined ? null : JSON.stringify(entry.initiatedBy),
      entry.summary,
      JSON.stringify(entry.source),
      entry.contentState,
      prepared.contentJson,
      entry.projectionVersion,
      nowIso,
      nowIso,
    );
    indexCurrentEntry(scopeKey,prepared.entryId);
  }

  function allocatePosition(
    scope: Scope,
    scopeKey: string,
    nowIso: string,
  ): number {
    db.prepare(
      `INSERT INTO timeline_scope
         (scope_key, tenant_id, subject_type, subject_id,
          last_position, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?)
       ON CONFLICT (scope_key) DO NOTHING`,
    ).run(
      scopeKey,
      scope.tenantId,
      scope.subject.type,
      scope.subject.id,
      nowIso,
      nowIso,
    );
    const row = readScopeRow(scopeKey);
    if (row === undefined) {
      throw new HostError('UNAVAILABLE', 'scope row missing');
    }
    verifyScopeRow(row, scope);
    const updated = db
      .prepare(
        `UPDATE timeline_scope
            SET last_position = last_position + 1, updated_at = ?
          WHERE scope_key = ?
          RETURNING last_position`,
      )
      .get(nowIso, scopeKey) as unknown as { last_position: number } | undefined;
    if (updated === undefined) {
      throw new HostError('UNAVAILABLE', 'could not allocate a position');
    }
    return Number(updated.last_position);
  }

  function readSubmission(
    tenantId: string,
    actorKey: string,
    submissionId: string,
  ): SubmissionRow | undefined {
    return db
      .prepare(
        `SELECT scope_key, payload_fingerprint, status, entry_id,
                committed_at, projection, rejection_code, rejection_message
           FROM timeline_submission
          WHERE tenant_id = ? AND actor_key = ? AND submission_id = ?`,
      )
      .get(tenantId, actorKey, submissionId) as unknown as
      | SubmissionRow
      | undefined;
  }

  function assertRichResultDisclosure(session: InternalSession, scopeKey: string, submissionId: string, row: SubmissionRow, acl: AclRow): void {
    const pendingReply=db.prepare(`SELECT s.scope_key,s.audience,p.content_state AS parent_state FROM timeline_reply_submission s
      LEFT JOIN timeline_entry p ON p.scope_key=s.scope_key AND p.entry_id=s.root_id AND p.audience=s.audience
      WHERE s.tenant_id=? AND s.actor_key=? AND s.submission_id=?`).get(session.tenantId,session.viewerKey,submissionId) as {scope_key:string;audience:Audience;parent_state:string|null}|undefined;
    if (pendingReply && (pendingReply.scope_key!==scopeKey || !acl.view_results || (pendingReply.audience==='participants' ? !acl.read_participants : !acl.read_internal) || (pendingReply.parent_state!=='visible' && pendingReply.parent_state!=='deleted'))) throw new HostError('ACCESS_DENIED');
    const reply = row.entry_id ? db.prepare(`SELECT r.audience,p.content_state AS parent_state FROM timeline_reply r LEFT JOIN timeline_entry p
      ON p.scope_key=r.scope_key AND p.entry_id=r.root_id AND p.audience=r.audience
      WHERE r.scope_key=? AND r.entry_id=?`).get(row.scope_key,row.entry_id) as {audience:Audience;parent_state:string|null}|undefined : undefined;
    if (reply && (row.scope_key !== scopeKey || !acl.view_results || (reply.audience==='participants' ? !acl.read_participants : !acl.read_internal) || (reply.parent_state!=='visible' && reply.parent_state!=='deleted'))) throw new HostError('ACCESS_DENIED');
    const marker = db.prepare(`SELECT audience FROM timeline_rich_submission WHERE tenant_id=? AND actor_key=? AND submission_id=?
      UNION ALL SELECT audience FROM timeline_attachment_submission WHERE tenant_id=? AND owner_key=? AND submission_id=? LIMIT 1`)
      .get(session.tenantId, session.viewerKey, submissionId,session.tenantId,session.viewerKey,submissionId) as {audience: Audience} | undefined;
    if (!marker) return;
    const mayRead = marker.audience === 'participants' ? acl.read_participants === 1 : acl.read_internal === 1;
    if (row.scope_key !== scopeKey || acl.view_results !== 1 || !mayRead) throw new HostError('ACCESS_DENIED');
  }

  function statusFromRow(
    row: SubmissionRow,
    submissionId: string,
    scope: Scope,
  ): SubmissionStatus {
    if (row.status === 'committed') {
      if (
        row.entry_id === null ||
        row.committed_at === null ||
        row.projection === null
      ) {
        throw new HostError('UNAVAILABLE', 'committed submission is corrupt');
      }
      return {
        status: 'committed',
        receipt: {
          submissionId,
          scope,
          entryId: row.entry_id,
          committedAt: row.committed_at,
          projection: row.projection,
        },
      };
    }
    if (row.status === 'rejected') {
      if (row.rejection_code === null || row.rejection_message === null) {
        throw new HostError('UNAVAILABLE', 'rejected submission is corrupt');
      }
      return {
        status: 'rejected',
        code: row.rejection_code,
        message: row.rejection_message,
      };
    }
    if (row.status === 'pending') {
      return { status: 'pending' };
    }
    if (row.status === 'expired') {
      return { status: 'expired' };
    }
    return { status: 'unknown' };
  }

  function sanitizePolicyRejection(
    policy: SubmissionPolicyRejection,
    normalizedText: string,
  ): { code: string; message: string } {
    const code = readIdentifier(policy.code, 'rejection.code');
    let message = readText(policy.message, 'rejection.message', 4096);
    if (normalizedText.length > 0 && message.includes(normalizedText)) {
      message = 'The submission was rejected by the host policy.';
    }
    return { code, message };
  }

  function submitComment(
    sessionInput: HostSession | string,
    input: HostSubmitInput,
  ): SubmissionStatus {
    const session = resolveSession(sessionInput);
    const request = readClosedRecord(input, 'submitRequest', [
      'scope',
      'submissionId',
      'audience',
      'body',
    ]);
    const scope = readScope(prop(request, 'scope'));
    if (scope.tenantId !== session.tenantId) {
      throw new HostError('ACCESS_DENIED', 'tenant mismatch');
    }
    const submissionId = readIdentifier(
      prop(request, 'submissionId'),
      'submissionId',
    );
    const audienceValue = prop(request, 'audience');
    if (audienceValue !== 'participants' && audienceValue !== 'internal') {
      throw new HostError('CONTRACT_INVALID', 'audience is invalid');
    }
    const audience: Audience = audienceValue;
    // Fingerprint lookup must remain possible when a host later configures a
    // smaller acceptance limit. Normalization/fingerprint therefore use the
    // fixed wire bound (16 KiB); the current acceptance limit is enforced only
    // for a genuinely new submission below.
    const body = normalizePlainBody(
      prop(request, 'body'),
      REQUIRED_LIMITS.plainTextBytesMax,
    ) as PlainBody;
    const fingerprint = sha256Hex([
      scope.tenantId,
      scope.subject.type,
      scope.subject.id,
      audience,
      'plain',
      body.text,
    ]);
    return persistSubmission(session, scope, submissionId, audience, body, fingerprint);
  }

  function persistSubmission(
    session: InternalSession,
    scope: Scope,
    submissionId: string,
    audience: Audience,
    body: PlainBody | StructuredBody,
    fingerprint: string,
  ): SubmissionStatus {
    const nowIso = isoFromMs(nowMs());
    const scopeKey = scopeKeyOf(scope);
    const plainText = body.format === 'plain' ? body.text : body.plainText;
    const entryId = `evt_${sha256Hex([
      scope.tenantId,
      scope.subject.type,
      scope.subject.id,
      'submission',
      session.viewerKey,
      submissionId,
    ]).slice(0, 40)}`;

    return writeTransaction(db, () => {
      const acl = readAcl(scopeKey, session.viewerKey);
      if (acl === undefined) {
        throw new HostError('ACCESS_DENIED', 'no ACL row');
      }
      const existing = readSubmission(
        session.tenantId,
        session.viewerKey,
        submissionId,
      );
      if (existing !== undefined) {
        assertRichResultDisclosure(session, scopeKey, submissionId, existing, acl);
        if (body.format === 'structured') {
          if (existing.scope_key !== scopeKey || acl.view_results !== 1) throw new HostError('ACCESS_DENIED');
          if (existing.entry_id !== null && !v2Target(scopeKey, existing.entry_id, audienceClause(acl))) throw new HostError('ACCESS_DENIED');
        }
        if (existing.payload_fingerprint !== fingerprint) {
          throw new HostError('IDEMPOTENCY_CONFLICT', 'payload differs');
        }
        // Posting permission is independent from result viewing. Losing the
        // former must not hide a result the viewer may still read (C06).
        if (acl.view_results !== 1) {
          throw new HostError('ACCESS_DENIED', 'result view denied');
        }
        if (existing.scope_key !== scopeKey) {
          return { status: 'unknown' } as SubmissionStatus;
        }
        return statusFromRow(existing, submissionId, scope);
      }

      const mayPost =
        audience === 'participants'
          ? acl.comment_participants === 1
          : acl.comment_internal === 1;
      if (body.format === 'structured' && (acl.view_results !== 1 || (audience === 'participants' ? acl.read_participants !== 1 : acl.read_internal !== 1))) {
        throw new HostError('ACCESS_DENIED', 'rich result disclosure denied');
      }
      if (!mayPost) {
        // A request error, not a logical rejection: no terminal row is written.
        throw new HostError('ACCESS_DENIED', 'post denied');
      }
      if (utf8Bytes(plainText) > plainTextBytesMax) {
        // Current host policy is stricter than the saved normalization spec.
        // A new logical submission is rejected; an existing key was already
        // returned above and is never re-executed under the new limit.
        throw new HostError('CONTRACT_INVALID', 'body exceeds the host limit');
      }

      const policy =
        evaluateSubmission === undefined
          ? null
          : evaluateSubmission({
              scope,
              audience,
              body: {format:'plain',text:plainText},
              actor: session.actor,
            });
      if (policy !== null && policy !== undefined) {
        const sanitized = sanitizePolicyRejection(policy, plainText);
        db.prepare(
          `INSERT INTO timeline_submission
             (tenant_id, actor_key, submission_id, scope_key,
              payload_fingerprint, status, rejection_code, rejection_message,
              created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'rejected', ?, ?, ?, ?)`,
        ).run(
          session.tenantId,
          session.viewerKey,
          submissionId,
          scopeKey,
          fingerprint,
          sanitized.code,
          sanitized.message,
          nowIso,
          nowIso,
        );
        if (body.format === 'structured') {
          db.prepare('INSERT INTO timeline_rich_submission VALUES (?, ?, ?, ?)').run(session.tenantId, session.viewerKey, submissionId, audience);
        }
        return {
          status: 'rejected',
          code: sanitized.code,
          message: sanitized.message,
        } as SubmissionStatus;
      }

      const position = allocatePosition(scope, scopeKey, nowIso);
      const prepared = buildCommentEntry(
        scope,
        entryId,
        audience,
        session.actor,
        body,
        nowIso,
      );
      if (utf8Bytes(JSON.stringify(prepared.entry)) > entryBytesMax) {
        throw new HostError('CONTRACT_INVALID', 'entry exceeds the byte limit');
      }
      insertEntry(scopeKey, prepared, position, nowIso);
      if (faults.throwAfterEntryInsert === true) {
        throw new HostError('UNAVAILABLE', 'injected failure');
      }
      db.prepare(
        `INSERT INTO timeline_submission
           (tenant_id, actor_key, submission_id, scope_key,
            payload_fingerprint, status, entry_id, committed_at, projection,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'committed', ?, ?, 'ready', ?, ?)`,
      ).run(
        session.tenantId,
        session.viewerKey,
        submissionId,
        scopeKey,
        fingerprint,
        entryId,
        nowIso,
        nowIso,
        nowIso,
      );
      if (body.format === 'structured') {
        db.prepare('INSERT INTO timeline_rich_submission VALUES (?, ?, ?, ?)').run(session.tenantId, session.viewerKey, submissionId, audience);
      }
      if (faults.throwAfterSubmissionInsert === true) {
        throw new HostError('UNAVAILABLE', 'injected failure');
      }
      insertNotification(scopeKey, null, 'entry.created', entryId, nowIso);
      faults.beforeCommit?.('submit');
      return {
        status: 'committed',
        receipt: {
          submissionId,
          scope,
          entryId,
          committedAt: nowIso,
          projection: 'ready',
        },
      } as SubmissionStatus;
    });
  }

  function getSubmissionStatus(
    sessionInput: HostSession | string,
    input: HostStatusInput,
  ): SubmissionStatus {
    const session = resolveSession(sessionInput);
    const request = readClosedRecord(input, 'statusRequest', [
      'scope',
      'submissionId',
    ]);
    const scope = readScope(prop(request, 'scope'));
    if (scope.tenantId !== session.tenantId) {
      throw new HostError('ACCESS_DENIED', 'tenant mismatch');
    }
    const submissionId = readIdentifier(
      prop(request, 'submissionId'),
      'submissionId',
    );
    const scopeKey = scopeKeyOf(scope);
    if (uploads) {
      readTransaction(db,()=>{
        const acl=readAcl(scopeKey,session.viewerKey);
        if (!acl || acl.view_results !== 1) throw new HostError('ACCESS_DENIED');
      });
      uploads.expireSubmission(session.tenantId,session.viewerKey,scopeKey,submissionId);
    }
    return readTransaction(db, () => {
      const acl = readAcl(scopeKey, session.viewerKey);
      if (acl === undefined || acl.view_results !== 1) {
        throw new HostError('ACCESS_DENIED', 'result view denied');
      }
      const row = readSubmission(
        session.tenantId,
        session.viewerKey,
        submissionId,
      );
      if (row === undefined) {
        // Unknown means "not known now"; it is not proof that no commit can
        // happen later. It is never a 404 and never a logical rejection.
        return { status: 'unknown' } as SubmissionStatus;
      }
      assertRichResultDisclosure(session, scopeKey, submissionId, row, acl);
      if (row.scope_key !== scopeKey) {
        return { status: 'unknown' } as SubmissionStatus;
      }
      return statusFromRow(row, submissionId, scope);
    });
  }

  function richCapabilities(sessionInput: HostSession | string, scopeInput: Scope): RichCapabilities {
    const session = resolveSession(sessionInput);
    const scope = readScope(scopeInput);
    if (scope.tenantId !== session.tenantId) throw new HostError('ACCESS_DENIED');
    return readTransaction(db, () => {
      const ctx = v2Context(session, scope);
      const acl = ctx.acl;
      const format = {codec:'timelinekit.richtext' as const, formatVersion:1 as const};
      const audiences: RichCapabilities['audiences'] = [];
      if (acl.read_participants || acl.comment_participants) audiences.push({audience:'participants',readable:acl.read_participants ? [format] : [],writable:acl.comment_participants && acl.read_participants && acl.view_results ? [format] : []});
      if (acl.read_internal || acl.comment_internal) audiences.push({audience:'internal',readable:acl.read_internal ? [format] : [],writable:acl.comment_internal && acl.read_internal && acl.view_results ? [format] : []});
      return {schemaVersion:2, scope, accessVersion:ctx.accessVersion, audiences};
    });
  }

  function submitRich(sessionInput: HostSession | string, input: unknown): RichSubmissionStatus {
    const session = resolveSession(sessionInput);
    const validated = rich().validateRichSubmission(input);
    if (!validated.ok) invalid('invalid rich submission');
    const {scope, submissionId, audience, body} = validated.value;
    if (scope.tenantId !== session.tenantId) throw new HostError('ACCESS_DENIED');
    const fingerprintInput = rich().richFingerprintInput(validated.value);
    if (!fingerprintInput.ok) invalid('invalid rich fingerprint');
    const safeBody = structuredClone(body) as unknown as StructuredBody;
    const fingerprint = sha256Hex(['structured', fingerprintInput.value]);
    return {schemaVersion:2, status:persistSubmission(session, scope, submissionId, audience, safeBody, fingerprint)};
  }

  function richSubmissionStatus(sessionInput: HostSession | string, input: HostStatusInput): RichSubmissionStatus {
    const session = resolveSession(sessionInput);
    const scope = readScope(input.scope);
    const submissionId = readIdentifier(input.submissionId, 'submissionId');
    if (scope.tenantId !== session.tenantId) throw new HostError('ACCESS_DENIED');
    if (uploads) {
      readTransaction(db,()=>{
        const acl=readAcl(scopeKeyOf(scope),session.viewerKey);
        if (!acl || acl.view_results !== 1) throw new HostError('ACCESS_DENIED');
      });
      uploads.expireSubmission(session.tenantId,session.viewerKey,scopeKeyOf(scope),submissionId);
    }
    return readTransaction(db, () => {
      const key = scopeKeyOf(scope);
      const acl = readAcl(key, session.viewerKey);
      if (!acl || acl.view_results !== 1) throw new HostError('ACCESS_DENIED');
      const row = readSubmission(session.tenantId, session.viewerKey, submissionId);
      if (!row || row.scope_key !== key) return {schemaVersion:2, status:{status:'unknown'}};
      assertRichResultDisclosure(session, key, submissionId, row, acl);
      if (row.entry_id !== null && !v2Target(key, row.entry_id, audienceClause(acl))) throw new HostError('ACCESS_DENIED');
      return {schemaVersion:2, status:statusFromRow(row, submissionId, scope)};
    });
  }

  function requireUploads() {
    if (!uploads) throw new HostError('UNAVAILABLE', 'attachments are not configured');
    return uploads;
  }
  function attachmentError(error:unknown):HostError {
    if (error instanceof HostError) return error;
    if (error instanceof AttachmentUnavailableError) return new HostError('ACCESS_DENIED');
    if (error instanceof AttachmentQuotaError) return new HostError('RATE_LIMITED');
    if (error instanceof AttachmentConflictError) return new HostError('IDEMPOTENCY_CONFLICT');
    if (error instanceof TypeError) return new HostError('CONTRACT_INVALID');
    return new HostError('UNAVAILABLE');
  }
  function attachmentCapabilities(sessionInput:HostSession|string,scopeInput:Scope) {
    const session=resolveSession(sessionInput);
    const scope=readScope(scopeInput);
    return readTransaction(db,()=>({schemaVersion:2 as const,scope,accessVersion:v2Context(session,scope).accessVersion,available:uploads !== null}));
  }
  function attachmentOwner(session: InternalSession, scope: Scope, audience: Audience) {
    if (scope.tenantId !== session.tenantId) throw new HostError('ACCESS_DENIED');
    return {tenantId:session.tenantId,scopeKey:scopeKeyOf(scope),ownerKey:session.viewerKey,audience};
  }
  function replyRoot(session:InternalSession,scope:Scope,rootId:string,audience:Audience,posting:boolean) {
    const ctx=v2Context(session,scope);
    const root=v2Target(ctx.key,rootId,ctx.clause);
    if (!root || root.family!=='comment' || root.audience!==audience ||
      (root.content_state!=='visible' && (posting || root.content_state!=='deleted')) ||
      db.prepare('SELECT 1 FROM timeline_reply WHERE scope_key=? AND entry_id=?').get(ctx.key,rootId)) throw new HostError('ACCESS_DENIED');
    const epoch=db.prepare('SELECT revision FROM timeline_thread_disclosure WHERE scope_key=? AND root_id=?').get(ctx.key,rootId) as {revision:number}|undefined;
    return {...ctx,accessVersion:`thread_${sha256Hex([ctx.accessVersion,rootId,String(epoch?.revision ?? 0)]).slice(0,40)}`};
  }
  function replyResult(session:InternalSession,request:Conversation.ReplyLookup,status:SubmissionStatus):Conversation.ReplyResult {
    if (status.status!=='committed') return {schemaVersion:2,submissionId:request.submissionId,status};
    const ctx=replyRoot(session,request.scope as Scope,request.rootId,request.audience,false);
    return {schemaVersion:2,submissionId:request.submissionId,status,scope:request.scope,rootId:request.rootId,audience:request.audience,accessVersion:ctx.accessVersion};
  }
  function lookupReply(sessionInput:HostSession|string,input:unknown):Conversation.ReplyResult {
    const session=resolveSession(sessionInput);
    const parsed=conversation().validateReplyLookup(input);
    if (!parsed.ok) invalid('invalid reply lookup');
    const request=parsed.value;
    const exists=readTransaction(db,()=>{
      const ctx=replyRoot(session,request.scope as Scope,request.rootId,request.audience,false);
      if (!ctx.acl.view_results) throw new HostError('ACCESS_DENIED');
      const row=readSubmission(session.tenantId,session.viewerKey,request.submissionId);
      if (!row) return false;
      assertRichResultDisclosure(session,ctx.key,request.submissionId,row,ctx.acl);
      const binding=db.prepare('SELECT scope_key,root_id,audience FROM timeline_reply_submission WHERE tenant_id=? AND actor_key=? AND submission_id=?').get(session.tenantId,session.viewerKey,request.submissionId) as {scope_key:string;root_id:string;audience:string}|undefined;
      if (!binding || binding.scope_key!==ctx.key || binding.root_id!==request.rootId || binding.audience!==request.audience) throw new HostError('ACCESS_DENIED');
      return true;
    });
    if (exists) replyReservations.expireSubmission(session.tenantId,session.viewerKey,scopeKeyOf(request.scope as Scope),request.submissionId);
    return readTransaction(db,()=>{
      const ctx=replyRoot(session,request.scope as Scope,request.rootId,request.audience,false);
      const row=readSubmission(session.tenantId,session.viewerKey,request.submissionId);
      if (!row) return replyResult(session,request,{status:'unknown'});
      assertRichResultDisclosure(session,ctx.key,request.submissionId,row,ctx.acl);
      const binding=db.prepare('SELECT scope_key,root_id,audience FROM timeline_reply_submission WHERE tenant_id=? AND actor_key=? AND submission_id=?').get(session.tenantId,session.viewerKey,request.submissionId) as {scope_key:string;root_id:string;audience:string}|undefined;
      if (!binding || binding.scope_key!==ctx.key || binding.root_id!==request.rootId || binding.audience!==request.audience) throw new HostError('ACCESS_DENIED');
      return replyResult(session,request,statusFromRow(row,request.submissionId,request.scope as Scope));
    });
  }
  function replyInput(input:unknown) {
    const parsed=conversation().validateReplySubmission(input);
    if (!parsed.ok) invalid('invalid reply');
    const fingerprint=conversation().replyFingerprintInput(parsed.value);
    if (!fingerprint.ok) invalid('invalid reply');
    return {value:parsed.value,fingerprint:sha256Hex(['reply',fingerprint.value])};
  }
  function reserveReply(sessionInput:HostSession|string,input:unknown):Conversation.ReplyResult {
    const session=resolveSession(sessionInput);
    const {value,fingerprint}=replyInput(input);
    const owner=attachmentOwner(session,value.scope as Scope,value.audience);
    const prior=readTransaction(db,()=>{
      const ctx=replyRoot(session,value.scope as Scope,value.rootId,value.audience,false);
      const row=readSubmission(session.tenantId,session.viewerKey,value.submissionId);
      if (!row) return null;
      if (!ctx.acl.view_results) throw new HostError('ACCESS_DENIED');
      assertRichResultDisclosure(session,ctx.key,value.submissionId,row,ctx.acl);
      if (row.scope_key!==ctx.key) throw new HostError('ACCESS_DENIED');
      if (row.entry_id && !v2Target(ctx.key,row.entry_id,ctx.clause)) throw new HostError('ACCESS_DENIED');
      if (row.payload_fingerprint!==fingerprint) throw new HostError('IDEMPOTENCY_CONFLICT');
      return statusFromRow(row,value.submissionId,value.scope as Scope);
    });
    if (prior && prior.status!=='pending') return replyResult(session,value,prior);
    if (value.attachments.length && !uploads) throw new HostError('UNAVAILABLE');
    try {
      const status=replyReservations.reserve(owner,value.submissionId,fingerprint,value.attachments,()=>{
        replyRoot(session,value.scope as Scope,value.rootId,value.audience,true);
        db.prepare('INSERT INTO timeline_reply_submission VALUES (?, ?, ?, ?, ?, ?)').run(session.tenantId,session.viewerKey,value.submissionId,owner.scopeKey,value.rootId,value.audience);
      });
      return replyResult(session,value,{status});
    } catch (error) {throw attachmentError(error);}
  }
  function commitReply(sessionInput:HostSession|string,input:unknown):Conversation.ReplyResult {
    const session=resolveSession(sessionInput);
    const {value,fingerprint}=replyInput(input);
    readTransaction(db,()=>{
      const ctx=replyRoot(session,value.scope as Scope,value.rootId,value.audience,false);
      if (!ctx.acl.view_results) throw new HostError('ACCESS_DENIED');
      const row=readSubmission(session.tenantId,session.viewerKey,value.submissionId);
      if (!row) return;
      assertRichResultDisclosure(session,ctx.key,value.submissionId,row,ctx.acl);
      if (row.scope_key!==ctx.key || (row.entry_id && !v2Target(ctx.key,row.entry_id,ctx.clause))) throw new HostError('ACCESS_DENIED');
      if (row.payload_fingerprint!==fingerprint) throw new HostError('IDEMPOTENCY_CONFLICT');
    });
    const prior=lookupReply(sessionInput,{schemaVersion:2,scope:value.scope,rootId:value.rootId,audience:value.audience,submissionId:value.submissionId});
    const owner=attachmentOwner(session,value.scope as Scope,value.audience);
    const ledger=readSubmission(session.tenantId,session.viewerKey,value.submissionId);
    if (ledger && ledger.payload_fingerprint!==fingerprint) throw new HostError('IDEMPOTENCY_CONFLICT');
    if (prior.status.status!=='pending') return prior;
    if (!ledger) throw new HostError('UNAVAILABLE');
    try {
      const result=replyReservations.commit(owner,value.submissionId,fingerprint,()=>{
        replyRoot(session,value.scope as Scope,value.rootId,value.audience,true);
        try {validateMentionTargets(db,{scope:value.scope as Scope,actorViewerKey:session.viewerKey,audience:value.audience,mentions:value.mentions});}
        catch(error) {if(error instanceof HostError && error.code==='VIEW_CHANGED') return {rejectionCode:'MENTION_CHANGED',rejectionMessage:'Mention candidates changed. Select them again.'}; throw error;}
        const now=isoFromMs(nowMs());
        const entryId=`evt_${sha256Hex([value.scope.tenantId,value.scope.subject.type,value.scope.subject.id,'submission',session.viewerKey,value.submissionId]).slice(0,40)}`;
        const position=allocatePosition(value.scope as Scope,owner.scopeKey,now);
        const prepared=buildCommentEntry(value.scope as Scope,entryId,value.audience,session.actor,structuredClone(value.body) as PlainBody|StructuredBody,now);
        if (utf8Bytes(JSON.stringify(prepared.entry))>entryBytesMax) throw new HostError('CONTRACT_INVALID');
        insertEntry(owner.scopeKey,prepared,position,now);
        db.prepare('INSERT INTO timeline_reply VALUES (?, ?, ?, ?)').run(owner.scopeKey,entryId,value.rootId,value.audience);
        db.prepare('INSERT INTO timeline_attachment_projection VALUES (?, ?, ?)').run(owner.scopeKey,entryId,JSON.stringify(value.mentions));
        enqueueMentionNotifications(db,{scope:value.scope as Scope,actorViewerKey:session.viewerKey,audience:value.audience,entryId,mentions:value.mentions,createdAt:now});
        insertNotification(owner.scopeKey,null,'entry.created',entryId,now);
        faults.beforeCommit?.('submit');
        return {entryId,committedAt:now};
      });
      if (result.status==='expired') return replyResult(session,value,{status:'expired'});
      if (result.status==='rejected') return replyResult(session,value,{status:'rejected',code:result.code,message:result.message});
      return replyResult(session,value,{status:'committed',receipt:{submissionId:value.submissionId,scope:value.scope as Scope,entryId:result.entryId,committedAt:result.committedAt,projection:'ready'}});
    } catch(error) {throw attachmentError(error);}
  }
  function visibleConversationTarget(
    ctx: {key:string;clause:string},
    surface: Conversation.ConversationSurface,
    targetId: string,
  ) {
    const row=v2Target(ctx.key,targetId,ctx.clause);
    if (!row || row.content_state!=='visible') throw new HostError('ACCESS_DENIED');
    const binding=db.prepare('SELECT root_id,audience FROM timeline_reply WHERE scope_key=? AND entry_id=?')
      .get(ctx.key,targetId) as {root_id:string;audience:Audience}|undefined;
    if (surface.kind==='main' ? binding : !binding || binding.root_id!==surface.rootId || binding.audience!==surface.audience)
      throw new HostError('ACCESS_DENIED');
    return row;
  }
  function reactionTarget(session:InternalSession,scope:Scope,surface:Conversation.ConversationSurface,targetId:string) {
    const ctx=readContext(session,scope,surface);
    if (visibleConversationTarget(ctx,surface,targetId).family!=='comment') throw new HostError('ACCESS_DENIED');
    return ctx;
  }
  type InteractionRow={scope_key:string;surface_kind:'main'|'thread';root_id:string;audience:Audience|'';operation_type:'reaction'|'read';target_id:string;fingerprint:string;receipt_json:string};
  function interactionRow(session:InternalSession,operationId:string):InteractionRow|undefined {
    return db.prepare('SELECT * FROM timeline_interaction_operation WHERE tenant_id=? AND subject_key=? AND operation_id=?').get(session.tenantId,session.viewerKey,operationId) as InteractionRow|undefined;
  }
  function oldInteractionTarget(session:InternalSession,scope:Scope,row:InteractionRow) {
    if (row.scope_key!==scopeKeyOf(scope)) throw new HostError('ACCESS_DENIED');
    const surface:Conversation.ConversationSurface=row.surface_kind==='main' ? {kind:'main'} : {kind:'thread',rootId:row.root_id,audience:row.audience as Audience};
    return reactionTarget(session,scope,surface,row.target_id);
  }
  function reactionReceipt(session:InternalSession,scope:Scope,surface:Conversation.ConversationSurface,operationId:string,targetId:string,row:InteractionRow):Conversation.ReactionResult {
    const ctx=reactionTarget(session,scope,surface,targetId);
    if (!ctx.acl.view_results) throw new HostError('ACCESS_DENIED');
    oldInteractionTarget(session,scope,row);
    if (row.operation_type!=='reaction' || row.target_id!==targetId || row.surface_kind!==surface.kind || (surface.kind==='thread' && (row.root_id!==surface.rootId || row.audience!==surface.audience))) throw new HostError('IDEMPOTENCY_CONFLICT');
    return {schemaVersion:2,status:'committed',scope,surface,accessVersion:ctx.accessVersion,operationId,targetId,aggregate:parseJson(row.receipt_json,'reaction receipt') as Conversation.ReactionAggregate};
  }
  function lookupReaction(sessionInput:HostSession|string,input:unknown):Conversation.ReactionResult {
    const session=resolveSession(sessionInput);
    const parsed=conversation().validateReactionLookup(input);
    if (!parsed.ok) invalid('invalid reaction lookup');
    const value=parsed.value;
    return readTransaction(db,()=>{
      const ctx=reactionTarget(session,value.scope as Scope,value.surface,value.targetId);
      if (!ctx.acl.view_results) throw new HostError('ACCESS_DENIED');
      const row=interactionRow(session,value.operationId);
      if (!row) return {schemaVersion:2,operationId:value.operationId,status:'unknown'};
      return reactionReceipt(session,value.scope as Scope,value.surface,value.operationId,value.targetId,row);
    });
  }
  function setReaction(sessionInput:HostSession|string,input:unknown):Conversation.ReactionResult {
    const session=resolveSession(sessionInput);
    const parsed=conversation().validateReactionCommand(input);
    if (!parsed.ok) invalid('invalid reaction command');
    const value=parsed.value;
    const normalized=conversation().reactionFingerprintInput(value);
    if (!normalized.ok) invalid('invalid reaction fingerprint');
    const fingerprint=sha256Hex(['reaction',normalized.value]);
    return writeTransaction(db,()=>{
      const ctx=reactionTarget(session,value.scope as Scope,value.surface,value.targetId);
      if (!ctx.acl.view_results) throw new HostError('ACCESS_DENIED');
      const prior=interactionRow(session,value.operationId);
      if (prior) {
        const receipt=reactionReceipt(session,value.scope as Scope,value.surface,value.operationId,value.targetId,prior);
        if (prior.fingerprint!==fingerprint) throw new HostError('IDEMPOTENCY_CONFLICT');
        return receipt;
      }
      const other=db.prepare('SELECT scope_key,target_entry_id FROM timeline_operation WHERE tenant_id=? AND subject_key=? AND operation_id=?').get(session.tenantId,session.viewerKey,value.operationId) as {scope_key:string;target_entry_id:string}|undefined;
      if (other) {
        if (other.scope_key!==ctx.key || !v2Target(ctx.key,other.target_entry_id,ctx.clause)) throw new HostError('ACCESS_DENIED');
        throw new HostError('IDEMPOTENCY_CONFLICT');
      }
      const aggregate=setReactionInTransaction(db,ctx.key,value.targetId,session.viewerKey,value.emoji,value.active,nowMs());
      db.prepare('INSERT INTO timeline_interaction_operation VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(session.tenantId,session.viewerKey,value.operationId,ctx.key,value.surface.kind,value.surface.kind==='thread' ? value.surface.rootId : '',value.surface.kind==='thread' ? value.surface.audience : '', 'reaction',value.targetId,fingerprint,JSON.stringify(aggregate),isoFromMs(nowMs()));
      return {schemaVersion:2,status:'committed',scope:value.scope,surface:value.surface,accessVersion:ctx.accessVersion,operationId:value.operationId,targetId:value.targetId,aggregate};
    });
  }
  function readContext(session:InternalSession,scope:Scope,surface:Conversation.ConversationSurface) {
    return surface.kind==='main' ? v2Context(session,scope) : replyRoot(session,scope,surface.rootId,surface.audience,false);
  }
  function surfaceParts(surface:Conversation.ConversationSurface) {
    return surface.kind==='main' ? {root:'',audience:''} : {root:surface.rootId,audience:surface.audience};
  }
  function currentSelfRead(session:InternalSession,scope:Scope,surface:Conversation.ConversationSurface):Conversation.SelfRead {
    const ctx=readContext(session,scope,surface),parts=surfaceParts(surface);
    const saved=db.prepare('SELECT position,marker_id,participants_position,internal_position FROM timeline_self_read WHERE tenant_id=? AND viewer_key=? AND scope_key=? AND surface_kind=? AND root_id=? AND audience=?')
      .get(session.tenantId,session.viewerKey,ctx.key,surface.kind,parts.root,parts.audience) as {position:number;marker_id:string;participants_position:number;internal_position:number}|undefined;
    const audience=ctx.clause.replace(/\baudience\b/g,'e.audience');
    const where=surface.kind==='main'
      ? `NOT EXISTS (SELECT 1 FROM timeline_reply r WHERE r.scope_key=e.scope_key AND r.entry_id=e.entry_id)`
      : `EXISTS (SELECT 1 FROM timeline_reply r WHERE r.scope_key=e.scope_key AND r.entry_id=e.entry_id AND r.root_id=? AND r.audience=?)`;
    const participantsPosition=saved?.participants_position ?? 0;
    const internalPosition=saved?.internal_position ?? 0;
    const unreadPosition=surface.kind==='main'
      ? "e.position>? AND e.position>CASE e.audience WHEN 'participants' THEN ? ELSE ? END"
      : 'e.position>?';
    const floor=ctx.acl.read_participants && ctx.acl.read_internal
      ? Math.min(participantsPosition,internalPosition)
      : ctx.acl.read_participants ? participantsPosition : internalPosition;
    const args:(string|number)[]=surface.kind==='main'
      ? [ctx.key,floor,participantsPosition,internalPosition]
      : [ctx.key,saved?.position ?? 0,surface.rootId,surface.audience];
    const base=`FROM timeline_entry e WHERE e.scope_key=? AND ${unreadPosition} AND e.family='comment' AND e.content_state='visible' AND ${audience} AND ${where}`;
    const count=db.prepare(`SELECT COUNT(*) AS n ${base}`).get(...args) as {n:number};
    const first=db.prepare(`SELECT e.entry_id ${base} ORDER BY e.position LIMIT 1`).get(...args) as {entry_id:string}|undefined;
    const payload={marker:saved?.marker_id ?? null,unread:Number(count.n),firstUnreadEntryId:first?.entry_id ?? null};
    const digest=sha256Hex([JSON.stringify(payload)]);
    db.prepare(`INSERT INTO timeline_read_observation VALUES (?, ?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT(tenant_id,viewer_key,scope_key,surface_kind,root_id,audience) DO UPDATE SET payload_digest=excluded.payload_digest,revision=revision+1
      WHERE payload_digest<>excluded.payload_digest`).run(session.tenantId,session.viewerKey,ctx.key,surface.kind,parts.root,parts.audience,digest);
    const observed=db.prepare('SELECT revision FROM timeline_read_observation WHERE tenant_id=? AND viewer_key=? AND scope_key=? AND surface_kind=? AND root_id=? AND audience=?')
      .get(session.tenantId,session.viewerKey,ctx.key,surface.kind,parts.root,parts.audience) as {revision:number};
    return {revision:Number(observed.revision),...payload};
  }
  function issueReadMarker(sessionInput:HostSession|string,input:unknown):Conversation.ReadMarkerResponse {
    const session=resolveSession(sessionInput),parsed=conversation().validateReadMarkerRequest(input);
    if (!parsed.ok) invalid('invalid read marker');
    const value=parsed.value;
    return writeTransaction(db,()=>{
      const ctx=reactionTarget(session,value.scope as Scope,value.surface,value.targetId),parts=surfaceParts(value.surface);
      const target=db.prepare('SELECT position FROM timeline_entry WHERE scope_key=? AND entry_id=?').get(ctx.key,value.targetId) as {position:number};
      db.prepare('DELETE FROM timeline_read_marker WHERE marker_id IN (SELECT marker_id FROM timeline_read_marker WHERE expires_at_ms<=? ORDER BY expires_at_ms LIMIT 200)').run(nowMs());
      const existing=db.prepare(`SELECT marker_id FROM timeline_read_marker WHERE tenant_id=? AND viewer_key=? AND scope_key=? AND surface_kind=? AND root_id=? AND audience=? AND access_version=? AND entry_id=? AND expires_at_ms>? ORDER BY expires_at_ms DESC LIMIT 1`)
        .get(session.tenantId,session.viewerKey,ctx.key,value.surface.kind,parts.root,parts.audience,ctx.accessVersion,value.targetId,nowMs()) as {marker_id:string}|undefined;
      if (existing) return {schemaVersion:2,scope:value.scope,surface:value.surface,accessVersion:ctx.accessVersion,targetId:value.targetId,marker:existing.marker_id};
      const owned=db.prepare('SELECT COUNT(*) AS n FROM timeline_read_marker WHERE tenant_id=? AND viewer_key=? AND scope_key=?').get(session.tenantId,session.viewerKey,ctx.key) as {n:number};
      const total=db.prepare('SELECT COUNT(*) AS n FROM timeline_read_marker').get() as {n:number};
      if (Number(owned.n)>=1000 || Number(total.n)>=100000) throw new HostError('RATE_LIMITED');
      const marker=`m_${randomToken(32)}`;
      db.prepare('INSERT INTO timeline_read_marker VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(marker,session.tenantId,session.viewerKey,ctx.key,value.surface.kind,parts.root,parts.audience,ctx.accessVersion,value.targetId,target.position,nowMs(),nowMs()+86400000);
      return {schemaVersion:2,scope:value.scope,surface:value.surface,accessVersion:ctx.accessVersion,targetId:value.targetId,marker};
    });
  }
  function readReceipt(session:InternalSession,scope:Scope,surface:Conversation.ConversationSurface,operationId:string,row:InteractionRow):Conversation.MarkReadResult {
    const ctx=readContext(session,scope,surface),parts=surfaceParts(surface);
    if (!ctx.acl.view_results) throw new HostError('ACCESS_DENIED');
    oldInteractionTarget(session,scope,row);
    if (row.operation_type!=='read' || row.surface_kind!==surface.kind || row.root_id!==parts.root || row.audience!==parts.audience) throw new HostError('IDEMPOTENCY_CONFLICT');
    const saved=parseJson(row.receipt_json,'read receipt') as {accessVersion:string;read:Conversation.SelfRead};
    if (saved.accessVersion!==ctx.accessVersion) throw new HostError('ACCESS_DENIED');
    return {schemaVersion:2,status:'committed',scope,surface,accessVersion:ctx.accessVersion,operationId,read:saved.read};
  }
  function lookupRead(sessionInput:HostSession|string,input:unknown):Conversation.MarkReadResult {
    const session=resolveSession(sessionInput),parsed=conversation().validateMarkReadLookup(input);
    if (!parsed.ok) invalid('invalid read lookup');
    const value=parsed.value;
    return readTransaction(db,()=>{
      const ctx=readContext(session,value.scope as Scope,value.surface);
      if (!ctx.acl.view_results) throw new HostError('ACCESS_DENIED');
      const row=interactionRow(session,value.operationId);
      return row ? readReceipt(session,value.scope as Scope,value.surface,value.operationId,row) : {schemaVersion:2,operationId:value.operationId,status:'unknown'};
    });
  }
  function markRead(sessionInput:HostSession|string,input:unknown):Conversation.MarkReadResult {
    const session=resolveSession(sessionInput),parsed=conversation().validateMarkReadCommand(input);
    if (!parsed.ok) invalid('invalid read command');
    const value=parsed.value,normalized=conversation().readFingerprintInput(value);
    if (!normalized.ok) invalid('invalid read fingerprint');
    const fingerprint=sha256Hex(['read',normalized.value]);
    return writeTransaction(db,()=>{
      const ctx=readContext(session,value.scope as Scope,value.surface),parts=surfaceParts(value.surface);
      if (!ctx.acl.view_results) throw new HostError('ACCESS_DENIED');
      const prior=interactionRow(session,value.operationId);
      if (prior) {const receipt=readReceipt(session,value.scope as Scope,value.surface,value.operationId,prior);if(prior.fingerprint!==fingerprint) throw new HostError('IDEMPOTENCY_CONFLICT');return receipt;}
      const other=db.prepare('SELECT scope_key,target_entry_id FROM timeline_operation WHERE tenant_id=? AND subject_key=? AND operation_id=?').get(session.tenantId,session.viewerKey,value.operationId) as {scope_key:string;target_entry_id:string}|undefined;
      if(other) {if(other.scope_key!==ctx.key || !v2Target(ctx.key,other.target_entry_id,ctx.clause)) throw new HostError('ACCESS_DENIED');throw new HostError('IDEMPOTENCY_CONFLICT');}
      const marker=db.prepare('SELECT * FROM timeline_read_marker WHERE marker_id=? AND tenant_id=? AND viewer_key=? AND scope_key=? AND surface_kind=? AND root_id=? AND audience=?')
        .get(value.marker,session.tenantId,session.viewerKey,ctx.key,value.surface.kind,parts.root,parts.audience) as {access_version:string;entry_id:string;position:number;expires_at_ms:number}|undefined;
      if(!marker || marker.access_version!==ctx.accessVersion || Number(marker.expires_at_ms)<=nowMs()) throw new HostError('ACCESS_DENIED');
      reactionTarget(session,value.scope as Scope,value.surface,marker.entry_id);
      const position=Number(marker.position);
      const participantsPosition=value.surface.kind==='main' && ctx.acl.read_participants ? position : 0;
      const internalPosition=value.surface.kind==='main' && ctx.acl.read_internal ? position : 0;
      const changed=db.prepare(`INSERT INTO timeline_self_read
        (tenant_id,viewer_key,scope_key,surface_kind,root_id,audience,position,revision,marker_id,updated_at,participants_position,internal_position)
        VALUES (?, ?, ?, ?, ?, ?, ?, 2, ?, ?, ?, ?)
        ON CONFLICT(tenant_id,viewer_key,scope_key,surface_kind,root_id,audience) DO UPDATE SET
          position=MAX(position,excluded.position), revision=revision+1, marker_id=excluded.marker_id, updated_at=excluded.updated_at,
          participants_position=MAX(participants_position,excluded.participants_position),
          internal_position=MAX(internal_position,excluded.internal_position)
        WHERE (excluded.surface_kind='thread' AND excluded.position>position)
          OR excluded.participants_position>participants_position OR excluded.internal_position>internal_position`)
        .run(session.tenantId,session.viewerKey,ctx.key,value.surface.kind,parts.root,parts.audience,
          position,value.marker,isoFromMs(nowMs()),participantsPosition,internalPosition);
      if (changed.changes) {
        db.prepare(`INSERT INTO timeline_conversation_journal(scope_key,audience,kind,entry_id,root_id,owner_key,created_at_ms)
          SELECT e.scope_key,e.audience,'read',e.entry_id,?,?,? FROM timeline_entry e WHERE e.scope_key=? AND e.entry_id=?`)
          .run(parts.root || null,session.viewerKey,nowMs(),ctx.key,marker.entry_id);
      }
      const read=currentSelfRead(session,value.scope as Scope,value.surface);
      db.prepare('INSERT INTO timeline_interaction_operation VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(session.tenantId,session.viewerKey,value.operationId,ctx.key,value.surface.kind,parts.root,parts.audience,'read',marker.entry_id,fingerprint,JSON.stringify({accessVersion:ctx.accessVersion,read}),isoFromMs(nowMs()));
      return {schemaVersion:2,status:'committed',scope:value.scope,surface:value.surface,accessVersion:ctx.accessVersion,operationId:value.operationId,read};
    });
  }
  function checkedSurface(input:unknown):Conversation.ConversationSurface {
    const value=readClosedRecord(input,'surface',['kind','rootId','audience']);
    if (value.kind==='main' && !Object.hasOwn(value,'rootId') && !Object.hasOwn(value,'audience')) return {kind:'main'};
    if (value.kind==='thread' && (value.audience==='participants' || value.audience==='internal')) return {kind:'thread',rootId:readIdentifier(value.rootId,'rootId'),audience:value.audience};
    return invalid('invalid surface');
  }
  function conversationPageCore(session:InternalSession,scope:Scope,surface:Conversation.ConversationSurface,limit:number,cursor?:string,anchorId?:string,replyId?:string,checkpoint?:string) {
    if (!Number.isSafeInteger(limit) || limit<1 || limit>maxPageSize || (surface.kind==='thread' && limit>30)) invalid('invalid conversation page');
    const ctx=readContext(session,scope,surface),parts=surfaceParts(surface);
    let upper=Number(readScopeRow(ctx.key)?.last_position ?? 0),before=upper+1,viewId=randomToken(32);
    let expires=nowMs()+cursorTtlMs;
    if (checkpoint) {
      // Keep the live SSE view and watermark. Only the older cursor series changes.
      const base = db.prepare(`SELECT view_id,access_version,upper_position FROM timeline_conversation_checkpoint
        WHERE token=? AND tenant_id=? AND viewer_key=? AND scope_key=? AND surface_kind=?
          AND root_id=? AND audience=? AND expires_at_ms>?`)
        .get(checkpoint, session.tenantId, session.viewerKey, ctx.key, surface.kind, parts.root,
          parts.audience, nowMs()) as {view_id:string; access_version:string; upper_position:number} | undefined;
      if (!base) throw new HostError('CURSOR_EXPIRED');
      if (base.access_version !== ctx.accessVersion) throw new HostError('VIEW_CHANGED');
      viewId = base.view_id;
      // Post-snapshot inserts belong to the live overlay, not the historical baseline.
      upper = Number(base.upper_position);
    }
    if (cursor) {
      const c=db.prepare('SELECT * FROM timeline_conversation_cursor WHERE token=?').get(cursor) as {tenant_id:string;viewer_key:string;scope_key:string;surface_kind:string;root_id:string;audience:string;access_version:string;view_id:string;upper_position:number;before_position:number;expires_at_ms:number}|undefined;
      if (!c || c.tenant_id!==session.tenantId || c.viewer_key!==session.viewerKey || c.scope_key!==ctx.key || c.surface_kind!==surface.kind || c.root_id!==parts.root || c.audience!==parts.audience || c.access_version!==ctx.accessVersion || Number(c.expires_at_ms)<=nowMs()) throw new HostError('CURSOR_EXPIRED');
      upper=Number(c.upper_position);before=Number(c.before_position);viewId=c.view_id;expires=Number(c.expires_at_ms);
    } else if (anchorId) {
      // readContext above has already authorized this surface. Only the target
      // lookup may be translated to a miss, never a session or scope failure.
      try {
        if (replyId && surface.kind === 'main') {
          // A deleted root is only an anchor when its authorized reply belongs to it.
          const root = v2Target(ctx.key, anchorId, ctx.clause);
          if (!root || (root.audience !== 'participants' && root.audience !== 'internal')) throw new TargetUnavailableError();
          const thread = { kind: 'thread' as const, rootId: anchorId, audience: root.audience as Audience };
          const authorized = replyRoot(session, scope, anchorId, thread.audience, false);
          visibleConversationTarget(authorized, thread, replyId);
          before = Number(root.position) + 1;
        } else {
          const target = visibleConversationTarget(ctx, surface, anchorId);
          before = Number(target.position) + (checkpoint ? 0 : 1);
        }
      } catch (error) {
        if (error instanceof HostError && error.code === 'ACCESS_DENIED') throw new TargetUnavailableError();
        throw error;
      }
    }
    const audienceClauseSql=ctx.clause.replace(/\baudience\b/g,'e.audience');
    const surfaceSql=surface.kind==='main' ? 'NOT EXISTS (SELECT 1 FROM timeline_reply r WHERE r.scope_key=e.scope_key AND r.entry_id=e.entry_id)' : 'EXISTS (SELECT 1 FROM timeline_reply r WHERE r.scope_key=e.scope_key AND r.entry_id=e.entry_id AND r.root_id=? AND r.audience=?)';
    const args:(string|number)[]=[ctx.key,upper,before];
    if (surface.kind==='thread') args.push(surface.rootId,surface.audience);
    args.push(limit+1);
    const rows=db.prepare(`SELECT e.entry_id FROM timeline_entry e
      WHERE e.scope_key=? AND e.position<=? AND e.position ${checkpoint ? '>=' : '<'} ?
      ${checkpoint ? "AND e.content_state='visible'" : ''} AND ${audienceClauseSql} AND ${surfaceSql}
      ORDER BY e.position ${checkpoint ? 'ASC' : 'DESC'} LIMIT ?`).all(...args) as Array<{entry_id:string}>;
    if (checkpoint && rows[0]?.entry_id !== anchorId) throw new TargetUnavailableError();
    const entries:V2.V2Page['entries'][number][]=[],companions:Edits.EditProjection[]=[],summaries:Conversation.ReplySummary[]=[],reactions:Conversation.ReactionAggregate[]=[];
    let lastPosition=0,budget=16384;
    for (const candidate of rows.slice(0,limit)) {
      const row=v2Target(ctx.key,candidate.entry_id,ctx.clause);
      if (!row) throw new HostError('ACCESS_DENIED');
      const entry=readEntryRow(row,scope,entryBytesMax).entry;
      const item={entry,writeRevision:row.family==='comment' && row.content_state==='visible' ? String(row.write_revision) : null,capabilities:v2Capabilities(row,session,ctx.admin,nowMs())};
      const companion=entry.contentState==='visible' && entry.family==='comment' ? {...editProjectionCore(session,scope,entry.id),accessVersion:ctx.accessVersion} as Edits.EditProjection : undefined;
      const summary=surface.kind==='main' && entry.family==='comment' && entry.contentState!=='redacted' ? db.prepare('SELECT revision,reply_count FROM timeline_reply_summary WHERE scope_key=? AND root_id=?').get(ctx.key,entry.id) as {revision:number;reply_count:number}|undefined : undefined;
      const reaction=entry.family==='comment' && entry.contentState==='visible' ? reactionAggregateInTransaction(db,ctx.key,entry.id,session.viewerKey) : undefined;
      const delta=utf8Bytes(JSON.stringify({item,companion,summary,reaction}))+100;
      if (budget+delta>1024*1024) {if(!entries.length) throw new HostError('CONTRACT_INVALID');break;}
      budget+=delta;entries.push(item);lastPosition=Number(row.position);
      if(companion) companions.push(companion);
      if(summary) summaries.push({rootId:entry.id,revision:Number(summary.revision),replyCount:Number(summary.reply_count)});
      if(reaction) reactions.push(reaction);
    }
    let nextCursor:string|null=null;
    const hasNewer = !!checkpoint && rows.length > entries.length;
    if (checkpoint) {
      if (hasNewer && entries.length < 2) invalid('newer window exceeds byte budget');
      entries.reverse();
      lastPosition = before;
    }
    if(checkpoint ? db.prepare(`SELECT 1 FROM timeline_entry e WHERE e.scope_key=? AND e.position<?
      AND ${audienceClauseSql} AND ${surfaceSql} LIMIT 1`).get(ctx.key, before, ...args.slice(3,-1)) : rows.length>entries.length) {
      // Retain input cursors to recover dropped GET responses. Reuse the next
      // boundary so repeated requests do not consume the cursor quota.
      const next=db.prepare(`SELECT token FROM timeline_conversation_cursor
        WHERE tenant_id=? AND viewer_key=? AND scope_key=? AND view_id=? AND before_position=? AND expires_at_ms=?`)
        .get(session.tenantId,session.viewerKey,ctx.key,viewId,lastPosition,expires) as {token:string}|undefined;
      nextCursor=next?.token ?? `cc_${randomToken(32)}`;
      if (!next) {
        db.prepare('DELETE FROM timeline_conversation_cursor WHERE token IN (SELECT token FROM timeline_conversation_cursor WHERE expires_at_ms<=? ORDER BY expires_at_ms LIMIT 200)').run(nowMs());
        // Keep recent boundaries per series so walking a long history does not
        // exhaust the viewer quota before the original series expires.
        if (cursor) db.prepare(`DELETE FROM timeline_conversation_cursor WHERE token IN (
          SELECT token FROM timeline_conversation_cursor
          WHERE tenant_id=? AND viewer_key=? AND scope_key=? AND view_id=? AND token<>?
          ORDER BY before_position ASC LIMIT -1 OFFSET 30)`)
          .run(session.tenantId,session.viewerKey,ctx.key,viewId,cursor);
        const ownerCount=db.prepare('SELECT COUNT(*) AS n FROM timeline_conversation_cursor WHERE tenant_id=? AND viewer_key=? AND scope_key=?').get(session.tenantId,session.viewerKey,ctx.key) as {n:number};
        // Direct navigation creates a new view on each restore. At capacity
        // expire the oldest boundary outside the current series. Keep this
        // viewer's in-flight retry and other viewers' cursors intact.
        if (Number(ownerCount.n) === 1000) {
          const removed = db.prepare(`DELETE FROM timeline_conversation_cursor WHERE token=(
            SELECT token FROM timeline_conversation_cursor
            WHERE tenant_id=? AND viewer_key=? AND scope_key=? AND view_id<>?
            ORDER BY expires_at_ms, rowid LIMIT 1)`)
            .run(session.tenantId, session.viewerKey, ctx.key, viewId);
          if (!removed.changes) throw new HostError('RATE_LIMITED');
        }
        const total=db.prepare('SELECT COUNT(*) AS n FROM timeline_conversation_cursor').get() as {n:number};
        if(Number(ownerCount.n)>1000 || Number(total.n)>=100000) throw new HostError('RATE_LIMITED');
        db.prepare('INSERT INTO timeline_conversation_cursor VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(nextCursor,session.tenantId,session.viewerKey,ctx.key,surface.kind,parts.root,parts.audience,ctx.accessVersion,viewId,upper,lastPosition,expires);
      }
    }
    if(surface.kind==='thread' && !checkpoint) entries.reverse();
    const page:V2.V2Page={schemaVersion:2,scope,viewId,accessVersion:ctx.accessVersion,entries,nextCursor,capabilities:{edit:true,delete:true}};
    return {ctx,upper,page,hasNewer,companions,parents:entries.map(item=>({entryId:item.entry.id,parentId:surface.kind==='thread' ? surface.rootId : null})),summaries,reactions};
  }
  function conversationSnapshot(sessionInput:HostSession|string,input:{scope:Scope;surface:Conversation.ConversationSurface;limit:number;anchorId?:string;replyId?:string}):Conversation.ConversationSnapshot {
    const session=resolveSession(sessionInput),scope=readScope(input.scope),surface=checkedSurface(input.surface);
    return writeTransaction(db,()=>{
      if (input.replyId !== undefined) {
        if (!input.anchorId || surface.kind !== 'main') invalid('reply requires a main anchor');
        readIdentifier(input.replyId, 'replyId');
      }
      const page=conversationPageCore(session,scope,surface,input.limit,undefined,input.anchorId,input.replyId);
      const parts=surfaceParts(surface),token=`cs_${randomToken(32)}`;
      db.prepare('DELETE FROM timeline_conversation_checkpoint WHERE token IN (SELECT token FROM timeline_conversation_checkpoint WHERE expires_at_ms<=? ORDER BY expires_at_ms LIMIT 200)').run(nowMs());
      db.prepare(`DELETE FROM timeline_conversation_checkpoint WHERE token IN (SELECT token FROM timeline_conversation_checkpoint WHERE tenant_id=? AND viewer_key=? AND scope_key=? ORDER BY created_at_ms DESC,token DESC LIMIT -1 OFFSET 999)`).run(session.tenantId,session.viewerKey,page.ctx.key);
      const owned=db.prepare('SELECT COUNT(*) AS n FROM timeline_conversation_checkpoint WHERE tenant_id=? AND viewer_key=? AND scope_key=?').get(session.tenantId,session.viewerKey,page.ctx.key) as {n:number};
      const total=db.prepare('SELECT COUNT(*) AS n FROM timeline_conversation_checkpoint').get() as {n:number};
      if(Number(owned.n)>=1000 || Number(total.n)>=100000) throw new HostError('RATE_LIMITED');
      const watermark=db.prepare("SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name='timeline_conversation_journal'),0) AS n").get() as {n:number};
      db.prepare('INSERT INTO timeline_conversation_checkpoint VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)')
        .run(token,session.tenantId,session.viewerKey,page.ctx.key,surface.kind,parts.root,parts.audience,page.ctx.accessVersion,page.page.viewId,page.upper,Number(watermark.n),nowMs(),nowMs()+86400000);
      const summary=surface.kind==='thread' ? db.prepare('SELECT revision,reply_count FROM timeline_reply_summary WHERE scope_key=? AND root_id=?').get(page.ctx.key,surface.rootId) as {revision:number;reply_count:number}|undefined : undefined;
      const root=surface.kind==='thread' ? v2Target(page.ctx.key,surface.rootId,page.ctx.clause) : undefined;
      const threadCapability=surface.kind==='thread' && root ? {revision:Number(root.projection_version),rootContentState:root.content_state as 'visible'|'deleted',reply:root.content_state==='visible' && !!page.ctx.acl.view_results && !!(surface.audience==='participants' ? page.ctx.acl.comment_participants : page.ctx.acl.comment_internal)} : null;
      const candidate={schemaVersion:2 as const,kind:'conversation_snapshot' as const,surface,sync:{schemaVersion:2 as const,kind:'snapshot' as const,checkpoint:token,page:page.page,companions:page.companions},parents:page.parents,summaries:surface.kind==='thread' ? [{rootId:surface.rootId,revision:Number(summary?.revision ?? 1),replyCount:Number(summary?.reply_count ?? 0)}] : page.summaries,reactions:page.reactions,read:currentSelfRead(session,scope,surface),threadCapability,anchorId:input.anchorId ?? null};
      const validated=conversation().validateConversationSnapshot(candidate);
      if(!validated.ok) throw new HostError('CONTRACT_INVALID');
      return validated.value;
    });
  }
  function conversationNewer(sessionInput:HostSession|string, input:{
    scope:Scope; surface:Conversation.ConversationSurface; limit:number; anchorId:string; checkpoint:string;
  }) {
    const session=resolveSession(sessionInput), scope=readScope(input.scope), surface=checkedSurface(input.surface);
    const anchor = readIdentifier(input.anchorId, 'anchorId');
    if (input.limit < 2 || typeof input.checkpoint !== 'string' || !input.checkpoint ||
        utf8Bytes(input.checkpoint)>8192) invalid('invalid newer request');
    return writeTransaction(db, () => {
      const page=conversationPageCore(session,scope,surface,input.limit,undefined,anchor,undefined,input.checkpoint);
      return { page: conversationEnvelope(surface, page), hasNewer: page.hasNewer };
    });
  }

  function conversationPage(sessionInput:HostSession|string,input:{scope:Scope;surface:Conversation.ConversationSurface;limit:number;cursor:string}):Conversation.ConversationPage {
    const session=resolveSession(sessionInput),scope=readScope(input.scope),surface=checkedSurface(input.surface);
    if(typeof input.cursor!=='string' || !input.cursor || utf8Bytes(input.cursor)>8192) throw new HostError('CURSOR_EXPIRED');
    return writeTransaction(db,()=>{
      return conversationEnvelope(surface, conversationPageCore(session,scope,surface,input.limit,input.cursor));
    });
  }
  function conversationEnvelope(surface: Conversation.ConversationSurface, page: ReturnType<typeof conversationPageCore>) {
      const candidate={schemaVersion:2 as const,kind:'conversation_page' as const,surface,page:{schemaVersion:2 as const,kind:'page' as const,page:page.page,companions:page.companions},parents:page.parents,summaries:page.summaries,reactions:page.reactions};
      const validated=conversation().validateConversationPage(candidate);
      if(!validated.ok) throw new HostError('CONTRACT_INVALID');
      return validated.value;
  }
  function publishConversation(sessionInput:HostSession|string,scopeInput:Scope,surfaceInput:Conversation.ConversationSurface,checkpoint:string,publish:(frame:Conversation.ConversationFrame)=>void):Conversation.ConversationFrame|null {
    const session=resolveSession(sessionInput),scope=readScope(scopeInput),surface=checkedSurface(surfaceInput);
    if(typeof checkpoint!=='string' || !checkpoint || utf8Bytes(checkpoint)>8192 || typeof publish!=='function') invalid('invalid conversation checkpoint');
    return writeTransaction(db,()=>{
      const ctx=readContext(resolveSession(sessionInput),scope,surface),parts=surfaceParts(surface);
      const reset=(reason:Conversation.ConversationReset['reason'])=>{const frame:Conversation.ConversationReset={schemaVersion:2,kind:'conversation_reset',reason};publish(frame);return frame;};
      type Checkpoint={tenant_id:string;viewer_key:string;scope_key:string;surface_kind:string;root_id:string;audience:string;access_version:string;view_id:string;upper_position:number;sequence:number;expires_at_ms:number;next_token:string|null;edge_digest:string|null};
      const base=db.prepare('SELECT * FROM timeline_conversation_checkpoint WHERE token=?').get(checkpoint) as Checkpoint|undefined;
      if(!base || base.tenant_id!==session.tenantId || base.viewer_key!==session.viewerKey || base.scope_key!==ctx.key || base.surface_kind!==surface.kind || base.root_id!==parts.root || base.audience!==parts.audience || Number(base.expires_at_ms)<=nowMs()) return reset('expired');
      if(base.access_version!==ctx.accessVersion) return reset('access_changed');
      const next=base.next_token ? db.prepare('SELECT * FROM timeline_conversation_checkpoint WHERE token=?').get(base.next_token) as Checkpoint|undefined : undefined;
      if(base.next_token && (!next || Number(next.expires_at_ms)<=nowMs())) return reset('expired');
      const allowed:Audience[]=[...(ctx.acl.read_participants ? ['participants' as const] : []),...(ctx.acl.read_internal ? ['internal' as const] : [])];
      if(!allowed.length) throw new HostError('ACCESS_DENIED');
      const args:(string|number)[]=[ctx.key,Number(base.sequence),...allowed,session.viewerKey];
      let surfaceSql:string;
      if(surface.kind==='main') surfaceSql=`((j.kind='entry' AND r.entry_id IS NULL) OR (j.kind='summary' AND r.entry_id IS NULL) OR (j.kind='reaction' AND r.entry_id IS NULL) OR (j.kind='read' AND r.entry_id IS NULL))`;
      else {surfaceSql=`((j.kind='entry' AND (r.root_id=? OR (j.entry_id=? AND r.entry_id IS NULL))) OR (j.kind='summary' AND j.entry_id=?) OR (j.kind='reaction' AND r.root_id=?) OR (j.kind='read' AND r.root_id=?))`;args.push(surface.rootId,surface.rootId,surface.rootId,surface.rootId,surface.rootId);}
      const boundary=next ? ' AND j.sequence<=?' : '';
      if(next) args.push(Number(next.sequence));
      // A single row and its optional edit companion can each approach 64 KiB.
      // Keep a bounded prefix so valid large changes are split across edges.
      args.push(6);
      const rows=db.prepare(`SELECT j.sequence,j.kind,j.entry_id FROM timeline_conversation_journal j LEFT JOIN timeline_reply r ON r.scope_key=j.scope_key AND r.entry_id=j.entry_id
        WHERE j.scope_key=? AND j.sequence>? AND j.audience IN (${allowed.map(()=>'?').join(',')}) AND (j.owner_key IS NULL OR j.owner_key=?) AND ${surfaceSql}${boundary}
        ORDER BY j.sequence LIMIT ?`).all(...args) as Array<{sequence:number;kind:string;entry_id:string}>;
      if(!rows.length) return next ? reset('gap') : null;
      const changes:Conversation.ConversationChange[]=[],summaries:Conversation.ReplySummary[]=[],reactions:Conversation.ReactionAggregate[]=[];
      const positions=new Map<string,number>();
      const ids=[...new Set(rows.filter(row=>row.kind!=='read').map(row=>row.entry_id))];
      for(const id of ids) {
        if(surface.kind==='thread' && id===surface.rootId) continue;
        const row=v2Target(ctx.key,id,ctx.clause);
        if(!row) return reset('access_changed');
        positions.set(id,Number(row.position));
        const entry=readEntryRow(row,scope,entryBytesMax).entry;
        const item={entry,writeRevision:row.family==='comment' && row.content_state==='visible' ? String(row.write_revision) : null,capabilities:v2Capabilities(row,session,ctx.admin,nowMs())};
        const companion=entry.contentState==='visible' && entry.family==='comment' ? {...editProjectionCore(session,scope,id),accessVersion:ctx.accessVersion} as Edits.EditProjection : undefined;
        changes.push({type:'upsert',placement:Number(row.position)<=Number(base.upper_position) ? 'existing' : 'new',entry:item,parentId:surface.kind==='thread' ? surface.rootId : null,...(companion ? {companion} : {})});
        if(surface.kind==='main' && entry.family==='comment' && entry.contentState!=='redacted') {
          const summary=db.prepare('SELECT revision,reply_count FROM timeline_reply_summary WHERE scope_key=? AND root_id=?').get(ctx.key,id) as {revision:number;reply_count:number}|undefined;
          if(summary) summaries.push({rootId:id,revision:Number(summary.revision),replyCount:Number(summary.reply_count)});
        }
        if(entry.family==='comment' && entry.contentState==='visible') reactions.push(reactionAggregateInTransaction(db,ctx.key,id,session.viewerKey));
      }
      changes.sort((a,b)=>(positions.get(a.type==='upsert' ? a.entry.entry.id : a.entryId) ?? 0)-(positions.get(b.type==='upsert' ? b.entry.entry.id : b.entryId) ?? 0));
      if(surface.kind==='thread' && rows.some(row=>row.kind==='summary')) {
        const summary=db.prepare('SELECT revision,reply_count FROM timeline_reply_summary WHERE scope_key=? AND root_id=?').get(ctx.key,surface.rootId) as {revision:number;reply_count:number}|undefined;
        if(summary) summaries.push({rootId:surface.rootId,revision:Number(summary.revision),replyCount:Number(summary.reply_count)});
      }
      const root=surface.kind==='thread' ? v2Target(ctx.key,surface.rootId,ctx.clause) : undefined;
      const capability=surface.kind==='thread' && root ? {revision:Number(root.projection_version),rootContentState:root.content_state as 'visible'|'deleted',reply:root.content_state==='visible' && !!ctx.acl.view_results && !!(surface.audience==='participants' ? ctx.acl.comment_participants : ctx.acl.comment_internal)} : null;
      const token=base.next_token ?? `cs_${randomToken(32)}`;
      const candidate={schemaVersion:2 as const,kind:'conversation_delta' as const,surface,scope,viewId:base.view_id,accessVersion:ctx.accessVersion,base:checkpoint,next:token,changes,summaries,reactions,read:currentSelfRead(session,scope,surface),threadCapability:capability};
      const validated=conversation().validateConversationFrame(candidate);
      if(!validated.ok) return reset('overflow');
      const digest=sha256Hex([JSON.stringify(validated.value)]);
      if(next) {if(base.edge_digest!==digest) return reset('gap');publish(validated.value);return validated.value;}
      db.prepare(`DELETE FROM timeline_conversation_checkpoint WHERE token IN (SELECT token FROM timeline_conversation_checkpoint WHERE tenant_id=? AND viewer_key=? AND scope_key=? AND token<>? ORDER BY created_at_ms DESC,token DESC LIMIT -1 OFFSET 998)`).run(session.tenantId,session.viewerKey,ctx.key,checkpoint);
      const owned=db.prepare('SELECT COUNT(*) AS n FROM timeline_conversation_checkpoint WHERE tenant_id=? AND viewer_key=? AND scope_key=?').get(session.tenantId,session.viewerKey,ctx.key) as {n:number};
      const total=db.prepare('SELECT COUNT(*) AS n FROM timeline_conversation_checkpoint').get() as {n:number};
      if(Number(owned.n)>=1000 || Number(total.n)>=100000) return reset('overflow');
      db.prepare('INSERT INTO timeline_conversation_checkpoint VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)')
        .run(token,session.tenantId,session.viewerKey,ctx.key,surface.kind,parts.root,parts.audience,ctx.accessVersion,base.view_id,base.upper_position,Number(rows.at(-1)!.sequence),nowMs(),nowMs()+86400000);
      db.prepare('UPDATE timeline_conversation_checkpoint SET next_token=?,edge_digest=? WHERE token=? AND next_token IS NULL').run(token,digest,checkpoint);
      publish(validated.value);return validated.value;
    });
  }
  function uploadState(sessionInput: HostSession | string, input: unknown): Attachments.UploadState {
    const session=resolveSession(sessionInput);
    const parsed=attachments().validateUploadRequest(input);
    if (!parsed.ok) invalid('invalid upload request');
    const {scope,audience,uploadId}=parsed.value;
    try { return {schemaVersion:2,scope,audience,...requireUploads().state(attachmentOwner(session,scope,audience),uploadId)} as Attachments.UploadState; }
    catch (error) { throw attachmentError(error); }
  }
  function createUpload(sessionInput: HostSession | string, input: unknown): Attachments.UploadState {
    const session=resolveSession(sessionInput);
    const parsed=attachments().validateUploadCreate(input);
    if (!parsed.ok) invalid('invalid upload create');
    const {scope,audience,file}=parsed.value;
    try {
      const service=requireUploads();
      const owner=attachmentOwner(session,scope,audience);
      const uploadId=service.create(owner,file);
      return {schemaVersion:2,scope,audience,...service.state(owner,uploadId)} as Attachments.UploadState;
    } catch (error) { throw attachmentError(error); }
  }
  async function uploadBytes(sessionInput: HostSession | string, input: unknown, bytes: Uint8Array): Promise<Attachments.UploadState> {
    const session=resolveSession(sessionInput);
    const parsed=attachments().validateUploadRequest(input);
    if (!parsed.ok) invalid('invalid upload request');
    const {scope,audience,uploadId}=parsed.value;
    try {
      const service=requireUploads();
      const owner=attachmentOwner(session,scope,audience);
      await service.upload(owner,uploadId,bytes);
      return {schemaVersion:2,scope,audience,...service.state(owner,uploadId)} as Attachments.UploadState;
    } catch (error) { throw attachmentError(error); }
  }
  function cancelUpload(sessionInput: HostSession | string, input: unknown): Attachments.UploadState {
    const session=resolveSession(sessionInput);
    const parsed=attachments().validateUploadRequest(input);
    if (!parsed.ok) invalid('invalid upload request');
    const {scope,audience,uploadId}=parsed.value;
    try {
      const service=requireUploads();
      const owner=attachmentOwner(session,scope,audience);
      service.cancel(owner,uploadId);
      return {schemaVersion:2,scope,audience,...service.state(owner,uploadId)} as Attachments.UploadState;
    } catch (error) { throw attachmentError(error); }
  }
  async function downloadAttachment(sessionInput: HostSession | string, input: unknown):Promise<Uint8Array> {
    resolveSession(sessionInput);
    const parsed=attachments().validateDownloadRequest(input);
    if (!parsed.ok) invalid('invalid download request');
    const {scope,entryId,attachmentId}=parsed.value;
    if (!options.attachmentStorage) throw new HostError('UNAVAILABLE');
    const load = () => readTransaction(db,()=>{
      const ctx=v2Context(resolveSession(sessionInput),scope);
      const row=db.prepare(`SELECT u.blob_key,u.file_size,u.content_sha256 FROM timeline_attachment_commit c
        JOIN timeline_upload u ON u.upload_id=c.upload_id
        JOIN timeline_entry e ON e.scope_key=c.scope_key AND e.entry_id=c.entry_id
        WHERE c.scope_key=? AND c.entry_id=? AND c.upload_id=? AND e.content_state='visible' AND ${ctx.clause.replace(/\baudience\b/g,'e.audience')}
          AND NOT EXISTS (SELECT 1 FROM timeline_reply r LEFT JOIN timeline_entry p ON p.scope_key=r.scope_key AND p.entry_id=r.root_id AND p.audience=e.audience
            WHERE r.scope_key=e.scope_key AND r.entry_id=e.entry_id AND (p.entry_id IS NULL OR p.content_state NOT IN ('visible','deleted')))`).get(ctx.key,entryId,attachmentId) as {blob_key:string;file_size:number;content_sha256:string}|undefined;
      if (!row) throw new HostError('ACCESS_DENIED');
      return row;
    });
    const row=load();
    let bytes:Uint8Array;
    try { bytes=await options.attachmentStorage.read(row.blob_key); }
    catch { throw new HostError('UNAVAILABLE'); }
    if (bytes.byteLength !== Number(row.file_size) || createHash('sha256').update(bytes).digest('hex') !== row.content_sha256) throw new HostError('UNAVAILABLE');
    const current=load();
    if (current.blob_key !== row.blob_key || current.content_sha256 !== row.content_sha256) throw new HostError('ACCESS_DENIED');
    return bytes;
  }
  function mentionCandidates(sessionInput:HostSession|string,input:unknown):Attachments.MentionCandidateResponse {
    const session=resolveSession(sessionInput);
    const parsed=attachments().validateMentionCandidateRequest(input);
    if (!parsed.ok) invalid('invalid mention query');
    const {scope,audience,query}=parsed.value;
    return readTransaction(db,()=>{
      const ctx=v2Context(session,scope);
      const candidates=searchMentionCandidates(db,{scope,actorViewerKey:session.viewerKey,audience,query});
      return {schemaVersion:2,scope,audience,accessVersion:ctx.accessVersion,candidates};
    });
  }
  function provisionMentionUser(input:{tenantId:string;viewerKey:string;label:string;active:boolean}):void {
    assertOpen();
    writeTransaction(db,()=>provisionMentionUserRecord(db,input));
  }
  function validatedAttachmentSubmission(input:unknown) {
    const result=attachments().validateAttachmentSubmission(input);
    if (!result.ok) invalid('invalid attachment submission');
    const fingerprint=attachments().attachmentFingerprintInput(result.value);
    if (!fingerprint.ok) invalid('invalid attachment fingerprint');
    return {value:result.value,fingerprint:sha256Hex(['attachments',fingerprint.value])};
  }
  function reserveAttachments(sessionInput:HostSession|string,input:unknown):RichSubmissionStatus {
    const session=resolveSession(sessionInput);
    const {value,fingerprint}=validatedAttachmentSubmission(input);
    const owner=attachmentOwner(session,value.scope,value.audience);
    const prior=readTransaction(db,()=>{
      const ctx=v2Context(session,value.scope);
      const row=readSubmission(session.tenantId,session.viewerKey,value.submissionId);
      if (!row) return null;
      if (ctx.acl.view_results !== 1) throw new HostError('ACCESS_DENIED');
      assertRichResultDisclosure(session,ctx.key,value.submissionId,row,ctx.acl);
      if (row.scope_key !== ctx.key) throw new HostError('ACCESS_DENIED');
      if (row.payload_fingerprint !== fingerprint) throw new HostError('IDEMPOTENCY_CONFLICT');
      return statusFromRow(row,value.submissionId,value.scope);
    });
    if (prior && prior.status !== 'pending') return {schemaVersion:2,status:prior};
    let reserved:'pending'|'expired';
    try { reserved=requireUploads().reserve(owner,value.submissionId,fingerprint,value.attachments); }
    catch (error) { throw attachmentError(error); }
    return {schemaVersion:2,status:{status:reserved}};
  }
  function commitAttachments(sessionInput:HostSession|string,input:unknown):RichSubmissionStatus {
    const session=resolveSession(sessionInput);
    const {value,fingerprint}=validatedAttachmentSubmission(input);
    const owner=attachmentOwner(session,value.scope,value.audience);
    // Check result visibility before a retry can observe an existing receipt.
    const status=richSubmissionStatus(sessionInput,{scope:value.scope,submissionId:value.submissionId});
    if (status.status.status === 'unknown') return status;
    const prior=readSubmission(session.tenantId,session.viewerKey,value.submissionId);
    if (prior && prior.payload_fingerprint !== fingerprint) throw new HostError('IDEMPOTENCY_CONFLICT');
    let result:ReturnType<NonNullable<typeof uploads>['commit']>;
    try {
      result=requireUploads().commit(owner,value.submissionId,fingerprint,()=>{
        try { validateMentionTargets(db,{scope:value.scope,actorViewerKey:session.viewerKey,audience:value.audience,mentions:value.mentions}); }
        catch (error) {
          if (error instanceof HostError && error.code === 'VIEW_CHANGED') return {rejectionCode:'MENTION_CHANGED',rejectionMessage:'Mention candidates changed. Select them again.'};
          throw error;
        }
        const now=isoFromMs(nowMs());
        const entryId=`evt_${sha256Hex([value.scope.tenantId,value.scope.subject.type,value.scope.subject.id,'submission',session.viewerKey,value.submissionId]).slice(0,40)}`;
        const position=allocatePosition(value.scope,owner.scopeKey,now);
        const prepared=buildCommentEntry(value.scope,entryId,value.audience,session.actor,structuredClone(value.body) as unknown as PlainBody|StructuredBody,now);
        if (utf8Bytes(JSON.stringify(prepared.entry))>entryBytesMax) throw new HostError('CONTRACT_INVALID');
        insertEntry(owner.scopeKey,prepared,position,now);
        db.prepare('INSERT INTO timeline_attachment_projection VALUES (?, ?, ?)').run(owner.scopeKey,entryId,JSON.stringify(value.mentions));
        enqueueMentionNotifications(db,{scope:value.scope,actorViewerKey:session.viewerKey,audience:value.audience,entryId,mentions:value.mentions,createdAt:now});
        insertNotification(owner.scopeKey,null,'entry.created',entryId,now);
        faults.beforeCommit?.('submit');
        return {entryId,committedAt:now};
      });
    } catch (error) { throw attachmentError(error); }
    if (result.status === 'expired') return {schemaVersion:2,status:{status:'expired'}};
    if (result.status === 'rejected') return {schemaVersion:2,status:{status:'rejected',code:result.code,message:result.message}};
    return {schemaVersion:2,status:{status:'committed',receipt:{submissionId:value.submissionId,scope:value.scope,entryId:result.entryId,committedAt:result.committedAt,projection:'ready'}}};
  }
  function attachmentProjection(sessionInput:HostSession|string,scopeInput:Scope,entryIdInput:string):Attachments.AttachmentProjection {
    const session=resolveSession(sessionInput);
    const scope=readScope(scopeInput);
    const entryId=readIdentifier(entryIdInput,'entryId');
    return readTransaction(db,()=>{
      const ctx=v2Context(session,scope);
      const row=v2Target(ctx.key,entryId,ctx.clause);
      if (!row || row.content_state !== 'visible' || row.family !== 'comment') throw new HostError('ACCESS_DENIED');
      const projection=db.prepare('SELECT mentions_json FROM timeline_attachment_projection WHERE scope_key=? AND entry_id=?').get(ctx.key,entryId) as {mentions_json:string}|undefined;
      if (!projection) throw new HostError('ACCESS_DENIED');
      const entry=readEntryRow(row,scope,entryBytesMax).entry;
      if (entry.contentState !== 'visible' || entry.content.kind !== 'comment') throw new HostError('UNAVAILABLE');
      const files=db.prepare(`SELECT u.upload_id AS attachmentId,u.file_name AS name,u.mime_type AS mimeType,u.file_size AS size FROM timeline_attachment_commit c JOIN timeline_upload u ON u.upload_id=c.upload_id WHERE c.scope_key=? AND c.entry_id=? ORDER BY c.upload_id`).all(ctx.key,entryId);
      return {schemaVersion:2,scope,entryId,accessVersion:ctx.accessVersion,body:entry.content.body as Attachments.AnnotatedBody,attachments:files as Attachments.AttachmentView[],mentions:parseJson(projection.mentions_json,'mentions') as Attachments.Mention[]};
    });
  }

  function editProjection(sessionInput:HostSession|string,scopeInput:Scope,entryIdInput:string):Edits.EditProjection {
    const session=resolveSession(sessionInput);
    const scope=readScope(scopeInput);
    const entryId=readIdentifier(entryIdInput,'entryId');
    return readTransaction(db,()=>editProjectionCore(session,scope,entryId));
  }
  function editProjectionCore(session:InternalSession,scope:Scope,entryId:string):Edits.EditProjection {
      const ctx=v2Context(session,scope);
      const row=v2Target(ctx.key,entryId,ctx.clause);
      if (!row || row.family !== 'comment') throw new HostError('ACCESS_DENIED');
      const base={schemaVersion:2 as const,scope,accessVersion:ctx.accessVersion,entryId,projectionVersion:Number(row.projection_version)};
      if (row.content_state !== 'visible') {
        return {...base,contentState:row.content_state as 'deleted'|'redacted',writeRevision:null,capabilities:{edit:false,delete:false,requiresDeleteReason:false,editableFormats:[]}};
      }
      const entry=readEntryRow(row,scope,entryBytesMax).entry;
      if (entry.contentState !== 'visible' || entry.content.kind !== 'comment') throw new HostError('UNAVAILABLE');
      const source=entry.content.body;
      let body:Attachments.AnnotatedBody|Edits.UnsupportedBody;
      let editableFormats:Edits.EditableFormat[]=[];
      if (source.format === 'plain') { body=source; editableFormats=[{format:'plain'}]; }
      else {
        const validated=rich().validateRichBody(source);
        if (validated.ok) { body=validated.value; editableFormats=[{format:'structured',codec:'timelinekit.richtext',formatVersion:1}]; }
        else body={format:'unsupported',codec:source.codec,formatVersion:source.formatVersion,plainText:source.plainText};
      }
      const owner=row.owner === session.viewerKey;
      const recorded=Date.parse(String(row.recorded_at));
      const editable=owner && Number.isFinite(recorded) && nowMs()>=recorded && nowMs()-recorded<=86400000 && editableFormats.length>0;
      const canDelete=owner || ctx.admin;
      const metadata=db.prepare('SELECT edited_at FROM timeline_edit_metadata WHERE scope_key=? AND entry_id=?').get(ctx.key,entryId) as {edited_at:string}|undefined;
      const annotation=db.prepare('SELECT mentions_json FROM timeline_attachment_projection WHERE scope_key=? AND entry_id=?').get(ctx.key,entryId) as {mentions_json:string}|undefined;
      const files=db.prepare(`SELECT u.upload_id AS attachmentId,u.file_name AS name,u.mime_type AS mimeType,u.file_size AS size FROM timeline_attachment_commit c JOIN timeline_upload u ON u.upload_id=c.upload_id WHERE c.scope_key=? AND c.entry_id=? ORDER BY c.upload_id`).all(ctx.key,entryId) as Attachments.AttachmentView[];
      return {...base,contentState:'visible',writeRevision:String(row.write_revision),audience:row.audience as Audience,body,attachments:files,mentions:annotation ? parseJson(annotation.mentions_json,'mentions') as Attachments.Mention[] : [],editedAt:metadata?.edited_at ?? null,capabilities:{edit:editable,delete:canDelete,requiresDeleteReason:canDelete && !owner,editableFormats:editable ? editableFormats : []}};
  }

  function editCommandInput(input:unknown) {
    const validated=edits().validateEditCommand(input);
    if (!validated.ok) invalid('invalid edit command');
    const fingerprint=edits().editFingerprintInput(validated.value);
    if (!fingerprint.ok) invalid('invalid edit fingerprint');
    return {command:validated.value,fingerprint:sha256Hex(['edit-v2',fingerprint.value])};
  }
  function reserveEdit(sessionInput:HostSession|string,input:unknown):V2.V2OperationResult {
    const session=resolveSession(sessionInput);
    const {command,fingerprint}=editCommandInput(input);
    if (command.scope.tenantId !== session.tenantId) throw new HostError('ACCESS_DENIED');
    return writeTransaction(db,()=>reserveEditInTransaction({db,tenantId:session.tenantId,subjectKey:session.viewerKey,scopeKey:scopeKeyOf(command.scope),now:nowMs(),fingerprint},command));
  }
  function commitEdit(sessionInput:HostSession|string,input:unknown):V2.V2OperationResult {
    const session=resolveSession(sessionInput);
    const {command,fingerprint}=editCommandInput(input);
    if (command.scope.tenantId !== session.tenantId) throw new HostError('ACCESS_DENIED');
    return writeTransaction(db,()=>{
      const pending=db.prepare("SELECT 1 FROM timeline_operation WHERE tenant_id=? AND subject_key=? AND operation_id=? AND status='pending'").get(session.tenantId,session.viewerKey,command.operationId);
      const result=applyEditInTransaction({db,tenantId:session.tenantId,subjectKey:session.viewerKey,scopeKey:scopeKeyOf(command.scope),now:nowMs(),fingerprint},command);
      if (pending && result.status === 'committed') {
        const entry=db.prepare('SELECT * FROM timeline_entry WHERE scope_key=? AND entry_id=?').get(scopeKeyOf(command.scope),command.targetId) as Record<string,unknown>;
        readEntryRow(entry,command.scope,entryBytesMax);
        indexCurrentEntry(scopeKeyOf(command.scope),command.targetId);
        faults.beforeCommit?.('v2');
      }
      return result;
    });
  }

  function v2Context(session: InternalSession, scope: Scope) {
    if (scope.tenantId !== session.tenantId) throw new HostError('ACCESS_DENIED');
    const key = scopeKeyOf(scope);
    const acl = readAcl(key, session.viewerKey);
    if (!acl) throw new HostError('ACCESS_DENIED');
    const clause = audienceClause(acl);
    const admin = db.prepare('SELECT allowed, revision FROM timeline_v2_admin WHERE scope_key = ? AND viewer_key = ?')
      .get(key, session.viewerKey) as { allowed: number; revision: number } | undefined;
    // A visible deletion marker is an ordinary delta; actual redaction is a
    // disclosure change and only affects viewers allowed to see its audience.
    const disclosure = db.prepare(`SELECT audience, revision FROM timeline_v2_disclosure WHERE scope_key = ? AND ${clause} ORDER BY audience`).all(key);
    const accessVersion = `v2_${sha256Hex([key, session.viewerKey, String(acl.revision), String(admin?.revision ?? 0), JSON.stringify(disclosure)]).slice(0, 40)}`;
    return { key, acl, clause, admin: admin?.allowed === 1, accessVersion };
  }

  function v2Target(key: string, id: string, clause: string) {
    return db.prepare(`SELECT e.*, COALESCE(r.revision,1) AS write_revision,
      (SELECT s.actor_key FROM timeline_submission s WHERE s.scope_key=e.scope_key AND s.entry_id=e.entry_id AND s.status='committed' LIMIT 1) AS owner
      FROM timeline_entry e LEFT JOIN timeline_write_revision r ON r.scope_key=e.scope_key AND r.entry_id=e.entry_id
      WHERE e.scope_key=? AND e.entry_id=? AND ${clause}
      AND NOT EXISTS (SELECT 1 FROM timeline_reply reply LEFT JOIN timeline_entry parent
        ON parent.scope_key=reply.scope_key AND parent.entry_id=reply.root_id AND parent.audience=reply.audience
        WHERE reply.scope_key=e.scope_key AND reply.entry_id=e.entry_id
          AND (parent.entry_id IS NULL OR parent.content_state NOT IN ('visible','deleted')))`).get(key, id) as Record<string, unknown> | undefined;
  }

  function v2Capabilities(row: Record<string, unknown>, session: InternalSession, admin: boolean, now: number) {
    const visible = row.family === 'comment' && row.content_state === 'visible';
    const owner = row.owner === session.viewerKey;
    const withinWindow = now >= Date.parse(String(row.recorded_at)) && now - Date.parse(String(row.recorded_at)) <= 86400000;
    const content = visible ? parseJson(String(row.content_json), 'content_json') as {body?: {format?: string}} : null;
    const annotated = !!db.prepare('SELECT 1 FROM timeline_attachment_projection WHERE scope_key=? AND entry_id=?').get(String(row.scope_key),String(row.entry_id));
    return { edit: visible && owner && withinWindow && content?.body?.format === 'plain' && !annotated, delete: visible && (owner || admin) };
  }

  function listV2(sessionInput: HostSession | string, input: HostListInput): V2.V2Page {
    const session = resolveSession(sessionInput);
    const scope = readScope(input.scope);
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > maxPageSize || input.filter) invalid('invalid v2 list');
    if (input.cursor !== undefined && (typeof input.cursor !== 'string' || input.cursor.length === 0 || utf8Bytes(input.cursor) > 8192)) throw new HostError('CURSOR_EXPIRED');
    return writeTransaction(db, () => listV2Core(session,scope,input));
  }
  function listV2Core(session:InternalSession,scope:Scope,input:HostListInput,accept?:(candidate:V2.V2Page['entries'][number])=>boolean):V2.V2Page {
      const ctx = v2Context(session, scope);
      const now = nowMs();
      const stored = input.cursor ? db.prepare('SELECT * FROM timeline_v2_cursor WHERE cursor_id = ?').get(input.cursor) as Record<string, unknown> | undefined : undefined;
      if (input.cursor && (!stored || stored.scope_key !== ctx.key || stored.viewer_key !== session.viewerKey || stored.expires_at as string <= isoFromMs(now) || stored.access_version !== ctx.accessVersion)) throw new HostError('CURSOR_EXPIRED');
      const upper = stored ? Number(stored.upper_position) : Number(readScopeRow(ctx.key)?.last_position ?? 0);
      const before = stored ? Number(stored.before_position) : upper + 1;
      const viewId = stored ? String(stored.view_id) : randomToken(32);
      const rows = db.prepare(`SELECT entry_id FROM timeline_entry WHERE scope_key=? AND ${ctx.clause} AND position<=? AND position<? AND NOT EXISTS (SELECT 1 FROM timeline_reply r WHERE r.scope_key=timeline_entry.scope_key AND r.entry_id=timeline_entry.entry_id) ORDER BY position DESC LIMIT ?`).all(ctx.key, upper, before, input.limit + 1) as Array<{entry_id:string}>;
      const selected: Record<string, unknown>[] = [];
      const entries: Array<{entry: TimelineEntry; writeRevision: string | null; capabilities: {edit:boolean; delete:boolean}}> = [];
      for (const {entry_id} of rows.slice(0, input.limit)) {
        const row = v2Target(ctx.key, entry_id, ctx.clause)!;
        const entry = readEntryRow(row, scope, entryBytesMax).entry;
        const capabilities = v2Capabilities(row, session, ctx.admin, now);
        const candidate = {entry, writeRevision: row.family === 'comment' && row.content_state === 'visible' ? String(row.write_revision) : null, capabilities};
        const size = utf8Bytes(JSON.stringify({schemaVersion:2,scope,viewId,accessVersion:ctx.accessVersion,entries:[...entries,candidate],nextCursor:'c'.repeat(43),capabilities:{edit:true,delete:true}}));
        if (size > pageBytesMax) {
          if (entries.length === 0) throw new HostError('CONTRACT_INVALID');
          break;
        }
        if (accept && !accept(candidate)) {
          if (entries.length === 0) throw new HostError('CONTRACT_INVALID');
          break;
        }
        entries.push(candidate); selected.push(row);
      }
      let nextCursor: string | null = null;
      if (stored) db.prepare('DELETE FROM timeline_v2_cursor WHERE cursor_id=?').run(input.cursor!);
      if (rows.length > entries.length) {
        nextCursor = newV2CursorId();
        db.prepare('DELETE FROM timeline_v2_cursor WHERE expires_at <= ?').run(isoFromMs(now));
        db.prepare('INSERT INTO timeline_v2_cursor VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(nextCursor, ctx.key, session.viewerKey, viewId, ctx.accessVersion, upper, Number(selected.at(-1)!.position), stored ? String(stored.expires_at) : isoFromMs(now + cursorTtlMs));
        db.prepare(`DELETE FROM timeline_v2_cursor WHERE cursor_id IN (SELECT cursor_id FROM timeline_v2_cursor WHERE scope_key=? AND viewer_key=? AND cursor_id<>? ORDER BY expires_at DESC, cursor_id DESC LIMIT -1 OFFSET ?)`).run(ctx.key,session.viewerKey,nextCursor,cursorCapPerViewerScope-1);
        db.prepare(`DELETE FROM timeline_v2_cursor WHERE cursor_id IN (SELECT cursor_id FROM timeline_v2_cursor WHERE cursor_id<>? ORDER BY expires_at DESC, cursor_id DESC LIMIT -1 OFFSET ?)`).run(nextCursor,cursorCapGlobal-1);
      }
      return {schemaVersion:2, scope, viewId, accessVersion:ctx.accessVersion, entries, nextCursor, capabilities:{edit:true, delete:true}};
  }

  function syncPageParts(session:InternalSession,scope:Scope,input:HostListInput) {
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > maxPageSize || input.filter) invalid('invalid sync page');
    if (input.cursor !== undefined && (typeof input.cursor !== 'string' || input.cursor.length === 0 || utf8Bytes(input.cursor)>8192)) throw new HostError('CURSOR_EXPIRED');
    // Reserve a conservative bound for the envelope, scope and tokens; each
    // accepted row and companion is measured once before consuming a cursor.
    let budget=8192;
    const companions:Edits.EditProjection[]=[];
    const page=listV2Core(session,scope,input,candidate=>{
      const companion=candidate.entry.contentState === 'visible' && candidate.entry.family === 'comment' ? editProjectionCore(session,scope,candidate.entry.id) : undefined;
      const size=utf8Bytes(JSON.stringify(candidate))+(companion ? utf8Bytes(JSON.stringify(companion)) : 0)+2;
      if (budget+size>1024*1024) return false;
      budget+=size;
      if (companion) companions.push(companion);
      return true;
    });
    return {page,companions};
  }
  function syncSnapshot(sessionInput:HostSession|string,input:HostListInput):Sync.SyncSnapshot {
    const session=resolveSession(sessionInput);
    const scope=readScope(input.scope);
    if (input.cursor !== undefined) invalid('snapshot must start without a cursor');
    return writeTransaction(db,()=>{
      const {page,companions}=syncPageParts(session,scope,input);
      const ctx=v2Context(session,scope);
      const upper=Number(readScopeRow(ctx.key)?.last_position ?? 0);
      const audiences:Audience[]=[...(ctx.acl.read_participants ? ['participants' as const] : []),...(ctx.acl.read_internal ? ['internal' as const] : [])];
      const checkpoint=createSyncCheckpointInTransaction(db,{tenantId:session.tenantId,viewerKey:session.viewerKey,scopeKey:ctx.key,scope,viewId:page.viewId,accessVersion:ctx.accessVersion,upperPosition:upper,audiences,eventTypes:[],now:nowMs()});
      const result={schemaVersion:2 as const,kind:'snapshot' as const,checkpoint,page,companions};
      const valid=sync().validateSyncSnapshot(result);
      if (!valid.ok) throw new HostError('CONTRACT_INVALID');
      return valid.value;
    });
  }
  function syncPage(sessionInput:HostSession|string,input:HostListInput):Sync.SyncPage {
    const session=resolveSession(sessionInput);
    const scope=readScope(input.scope);
    if (!input.cursor) throw new HostError('CURSOR_EXPIRED');
    return writeTransaction(db,()=>{
      const {page,companions}=syncPageParts(session,scope,input);
      const result={schemaVersion:2 as const,kind:'page' as const,page,companions};
      const valid=sync().validateSyncPage(result);
      if (!valid.ok) throw new HostError('CONTRACT_INVALID');
      return valid.value;
    });
  }
  function publishSync(sessionInput:HostSession|string,scopeInput:Scope,checkpoint:string,publish:(frame:Sync.SyncFrame)=>void):Sync.SyncFrame|null {
    const session=resolveSession(sessionInput);
    const scope=readScope(scopeInput);
    if (typeof checkpoint !== 'string' || checkpoint.length === 0 || utf8Bytes(checkpoint)>8192 || typeof publish !== 'function') invalid('invalid checkpoint');
    return writeTransaction(db,()=>{
      const current=resolveSession(sessionInput);
      const ctx=v2Context(current,scope);
      const bound=syncCheckpointContextInTransaction(db,{token:checkpoint,tenantId:session.tenantId,viewerKey:session.viewerKey,scopeKey:ctx.key,now:nowMs()});
      if (!bound) {
        const expired:Sync.SyncReset={schemaVersion:2,kind:'reset',reason:'expired'};
        publish(expired);
        return expired;
      }
      const audiences:Audience[]=[...(ctx.acl.read_participants ? ['participants' as const] : []),...(ctx.acl.read_internal ? ['internal' as const] : [])];
      const frame=readSyncFrameInTransaction(db,{tenantId:session.tenantId,viewerKey:session.viewerKey,scopeKey:ctx.key,scope,viewId:bound.viewId,accessVersion:ctx.accessVersion,upperPosition:bound.upperPosition,audiences,eventTypes:bound.eventTypes,now:nowMs()},checkpoint,(entryId)=>{
        const row=v2Target(ctx.key,entryId,ctx.clause);
        if (!row) return null;
        const entry=readEntryRow(row,scope,entryBytesMax).entry;
        const item={entry,writeRevision:row.family === 'comment' && row.content_state === 'visible' ? String(row.write_revision) : null,capabilities:v2Capabilities(row,current,ctx.admin,nowMs())};
        const companion=entry.contentState === 'visible' && entry.family === 'comment' ? editProjectionCore(current,scope,entryId) : undefined;
        return {entry:item,position:Number(row.position),...(companion ? {companion} : {})};
      });
      if (frame) {
        if (!sync().validateSyncFrame(frame).ok) throw new HostError('CONTRACT_INVALID');
        publish(frame);
      }
      return frame;
    });
  }

  async function search(sessionInput:HostSession|string,input:unknown,signal:AbortSignal,publish:(result:Search.SearchResponse|{schemaVersion:2;status:'timeout'})=>void):Promise<void> {
    const session=resolveSession(sessionInput);
    const parsed=searchCore().validateSearchRequest(input);
    if (!parsed.ok) invalid('invalid search request');
    const request=parsed.value;
    if (request.scope.tenantId !== session.tenantId) throw new HostError('ACCESS_DENIED');
    if (typeof publish !== 'function' || !signal || typeof signal.aborted !== 'boolean') invalid('invalid search request');
    const release=admitSearch(`${session.tenantId}\u001f${session.viewerKey}`);
    const deadline=performance.now()+1000;
    let published=false;
    const emit=(result:Search.SearchResponse|{schemaVersion:2;status:'timeout'})=>{published=true;publish(result);};
    let handedOff=false;
    try {
      if (signal.aborted) return;
      if (databasePath === ':memory:') {emit({schemaVersion:2,status:'unavailable'}); return;}
      const query=searchCore().normalizeSearchQuery(request.query);
      if (!query.ok) invalid('invalid search query');
      const queryHash=sha256Hex(['search-query-v1',query.value.normalized]);
      let prepared:{fence:SearchFence;before:number;accessVersion:string;expires:number}|null;
      try {
        prepared=readTransaction(db,()=>{
          const ctx=v2Context(session,request.scope);
          const audiences:SearchAudience[]=[...(ctx.acl.read_participants ? ['participants' as const] : []),...(ctx.acl.read_internal ? ['internal' as const] : [])];
          if (request.cursor !== null) {
            const row=db.prepare('SELECT * FROM timeline_search_cursor WHERE cursor_id=?').get(request.cursor) as {tenant_id:string;viewer_key:string;scope_key:string;query_hash:string;access_version:string;fence_json:string;before_position:number;expires_at_ms:number}|undefined;
            if (!row || row.tenant_id!==session.tenantId || row.viewer_key!==session.viewerKey || row.scope_key!==ctx.key || row.query_hash!==queryHash || Number(row.expires_at_ms)<=nowMs()) return null;
            if (row.access_version!==ctx.accessVersion) throw new HostError('ACCESS_DENIED');
            let fence:SearchFence;
            try { fence=JSON.parse(row.fence_json) as SearchFence; } catch { return null; }
            if (!searchFenceCurrent(db,fence) || JSON.stringify(fence.partitions.map(p=>p.audience).sort())!==JSON.stringify([...audiences].sort())) return null;
            return {fence,before:Number(row.before_position),accessVersion:ctx.accessVersion,expires:Number(row.expires_at_ms)};
          }
          const upper=Number(readScopeRow(ctx.key)?.last_position ?? 0);
          const fence=captureSearchFence(db,ctx.key,audiences,upper);
          return {fence,before:upper+1,accessVersion:ctx.accessVersion,expires:nowMs()+15*60*1000};
        });
      } catch (error) {
        if (error instanceof HostError) throw error;
        emit({schemaVersion:2,status:'unavailable'}); return;
      }
      if (!prepared) {emit({schemaVersion:2,status:'restart'}); return;}
      const remaining=Math.ceil(deadline-performance.now());
      if (remaining<=0) {emit({schemaVersion:2,status:'timeout'});return;}
      const worker=(options.searchWorker ?? startSearchWorker)(databasePath,{scopeKey:prepared.fence.scopeKey,query:query.value,upper:prepared.fence.upper,before:prepared.before,fence:prepared.fence},{signal,timeoutMs:remaining});
      handedOff=true;
      void worker.drained.then(release,release);
      const result=await worker.result;
      if (signal.aborted || result.status === 'aborted') return;
      // Normal replies wait for actual child exit so a completed fetch does
      // not leave its viewer slot occupied. Timed-out work keeps its slot
      // until the later drain callback without delaying the timeout response.
      if (result.status !== 'timeout') {
        let timer:ReturnType<typeof setTimeout>|undefined;
        await Promise.race([worker.drained,new Promise<void>(resolve=>{timer=setTimeout(resolve,Math.max(0,deadline-performance.now()));})]);
        if (timer) clearTimeout(timer);
      }
      // Never wait on another process while holding the publication fence.
      db.exec('PRAGMA busy_timeout=0');
      try {
        writeTransaction(db,()=>{
          if (signal.aborted) return;
          const current=resolveSession(sessionInput);
          const ctx=v2Context(current,request.scope);
          if (ctx.accessVersion !== prepared!.accessVersion) throw new HostError('ACCESS_DENIED');
          if (performance.now()>=deadline) {emit({schemaVersion:2,status:'timeout'}); return;}
          if (result.status === 'timeout') {emit({schemaVersion:2,status:'timeout'}); return;}
          if (result.status === 'unavailable') {emit({schemaVersion:2,status:'unavailable'}); return;}
          if (result.status === 'restart' || !searchFenceCurrent(db,prepared!.fence)) {emit({schemaVersion:2,status:'restart'}); return;}
          if (result.status !== 'ok') return;
          let previous=prepared!.before;
          const visible=result.hits.slice(0,30);
          for (const hit of result.hits) {
            if (!Number.isSafeInteger(hit.position) || hit.position>=previous || hit.position>prepared!.fence.upper) throw new HostError('UNAVAILABLE');
            previous=hit.position;
            const row=db.prepare(`SELECT e.position,e.projection_version,e.content_state,r.root_id AS parent_id,p.content_state AS parent_state
              FROM timeline_entry e LEFT JOIN timeline_reply r ON r.scope_key=e.scope_key AND r.entry_id=e.entry_id
              LEFT JOIN timeline_entry p ON p.scope_key=r.scope_key AND p.entry_id=r.root_id AND p.audience=e.audience
              WHERE e.scope_key=? AND e.entry_id=? AND ${ctx.clause.replace(/\baudience\b/g,'e.audience')}`).get(ctx.key,hit.entryId) as {position:number;projection_version:number;content_state:string;parent_id:string|null;parent_state:string|null}|undefined;
            if (!row || row.content_state!=='visible' || Number(row.position)!==hit.position || Number(row.projection_version)!==hit.projectionVersion || (row.parent_id ?? undefined)!==hit.parentEntryId || (row.parent_id && row.parent_state!=='visible' && row.parent_state!=='deleted')) {emit({schemaVersion:2,status:'restart'}); return;}
          }
          let nextCursor:string|null=null;
          if (result.hits.length>30) {
            db.prepare('DELETE FROM timeline_search_cursor WHERE cursor_id IN (SELECT cursor_id FROM timeline_search_cursor WHERE expires_at_ms<=? ORDER BY expires_at_ms LIMIT 100)').run(nowMs());
            db.prepare(`DELETE FROM timeline_search_cursor WHERE cursor_id IN (SELECT cursor_id FROM timeline_search_cursor WHERE tenant_id=? AND viewer_key=? AND scope_key=? ORDER BY created_at_ms DESC LIMIT -1 OFFSET 999)`).run(session.tenantId,session.viewerKey,ctx.key);
            const count=db.prepare('SELECT COUNT(*) AS n FROM timeline_search_cursor').get() as {n:number};
            if (Number(count.n)>=100_000) {emit({schemaVersion:2,status:'unavailable'}); return;}
            for (let i=0;i<8;i+=1) { const candidate=`q_${randomToken(32)}`; if (!db.prepare('SELECT 1 FROM timeline_search_cursor WHERE cursor_id=?').get(candidate)) {nextCursor=candidate;break;} }
            if (!nextCursor) throw new HostError('UNAVAILABLE');
            db.prepare('INSERT INTO timeline_search_cursor VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(nextCursor,session.tenantId,session.viewerKey,ctx.key,queryHash,ctx.accessVersion,JSON.stringify(prepared!.fence),visible.at(-1)!.position,nowMs(),prepared!.expires);
          }
          const response={schemaVersion:2 as const,status:'ok' as const,scope:request.scope,accessVersion:ctx.accessVersion,results:visible.map(({position:_,...hit})=>hit),nextCursor};
          const validated=searchCore().validateSearchResponse(response);
          if (!validated.ok) throw new HostError('UNAVAILABLE');
          if (performance.now()>=deadline) {emit({schemaVersion:2,status:'timeout'}); return;}
          emit(validated.value);
        });
      } catch (error) {
        if (error instanceof HostError && (error.code === 'ACCESS_DENIED' || error.code === 'SESSION_EXPIRED')) throw error;
        if (!signal.aborted && !published) emit({schemaVersion:2,status:'unavailable'});
      } finally { db.exec('PRAGMA busy_timeout=5000'); }
    } finally { if (!handedOff) release(); }
  }

  function operationResult(row: OperationRow, scope: Scope, operationId: string): V2.V2OperationResult {
    if (row.status === 'committed' && row.result_revision !== null && row.result_projection_version !== null) {
      return {schemaVersion:2, status:'committed', scope, operationId, targetId:row.target_entry_id, writeRevision:String(row.result_revision), projectionVersion:row.result_projection_version};
    }
    if (row.status === 'rejected' && (row.rejection_code === 'NOT_ALLOWED' || row.rejection_code === 'REVISION_CONFLICT' || row.rejection_code === 'INVALID_OPERATION')) {
      return {schemaVersion:2, status:'rejected', operationId, code:row.rejection_code};
    }
    if (row.status === 'pending' || row.status === 'expired') return {schemaVersion:2, status:row.status, operationId};
    throw new HostError('UNAVAILABLE', 'invalid operation result');
  }

  function lookupV2(sessionInput: HostSession | string, input: unknown): V2.V2OperationResult {
    const session = resolveSession(sessionInput);
    const parsed = validators().validateV2OperationLookup(input);
    if (!parsed.ok) invalid('invalid v2 lookup');
    const {scope, operationId} = parsed.value;
    return readTransaction(db, () => {
      const ctx = v2Context(session, scope);
      if (ctx.acl.view_results !== 1) throw new HostError('ACCESS_DENIED');
      const row = db.prepare('SELECT * FROM timeline_operation WHERE tenant_id=? AND subject_key=? AND operation_id=?').get(session.tenantId, session.viewerKey, operationId) as OperationRow | undefined;
      if (!row || row.scope_key !== ctx.key) return {schemaVersion:2, status:'unknown', operationId};
      if (!v2Target(ctx.key, String(row.target_entry_id), ctx.clause)) throw new HostError('ACCESS_DENIED');
      return operationResult(row, scope, operationId);
    });
  }

  function commandV2(sessionInput: HostSession | string, input: unknown): V2.V2OperationResult {
    const session = resolveSession(sessionInput);
    const parsed = validators().validateV2OperationCommand(input);
    if (!parsed.ok) invalid('invalid v2 command');
    const command = parsed.value;
    const normalized = command.kind === 'edit' ? normalizePlainBody(command.body, REQUIRED_LIMITS.plainTextBytesMax).text : null;
    const fingerprint = sha256Hex([JSON.stringify([command.scope, command.kind, command.targetId, command.expectedWriteRevision, normalized, command.kind === 'delete' ? command.reason ?? null : null])]);
    return writeTransaction(db, () => {
      const ctx = v2Context(session, command.scope);
      const target = v2Target(ctx.key, command.targetId, ctx.clause);
      if (!target) throw new HostError('ACCESS_DENIED');
      const interaction=interactionRow(session,command.operationId);
      if (interaction) {oldInteractionTarget(session,command.scope,interaction);throw new HostError('IDEMPOTENCY_CONFLICT');}
      const prior = db.prepare('SELECT * FROM timeline_operation WHERE tenant_id=? AND subject_key=? AND operation_id=?').get(session.tenantId, session.viewerKey, command.operationId) as OperationRow | undefined;
      if (prior) {
        if (prior.scope_key !== ctx.key || !v2Target(ctx.key, String(prior.target_entry_id), ctx.clause)) throw new HostError('ACCESS_DENIED');
        if (ctx.acl.view_results !== 1) throw new HostError('ACCESS_DENIED');
        if (prior.payload_fingerprint !== fingerprint) throw new HostError('IDEMPOTENCY_CONFLICT');
        return operationResult(prior, command.scope, command.operationId);
      }
      if (normalized !== null && utf8Bytes(normalized) > plainTextBytesMax) invalid('body exceeds host limit');
      const caps = v2Capabilities(target, session, ctx.admin, nowMs());
      if (!caps[command.kind] || (command.kind === 'delete' && target.owner !== session.viewerKey && !command.reason)) throw new HostError('ACCESS_DENIED');
      if (command.expectedWriteRevision !== String(target.write_revision)) {
        const now = isoFromMs(nowMs());
        db.prepare(`INSERT INTO timeline_operation VALUES (?, ?, ?, ?, ?, ?, ?, 'rejected', NULL, NULL, 'REVISION_CONFLICT', ?, ?)`).run(session.tenantId,session.viewerKey,command.operationId,ctx.key,command.kind,command.targetId,fingerprint,now,now);
        db.prepare(`INSERT INTO timeline_operation_audit (tenant_id,subject_key,operation_id,scope_key,target_entry_id,operation_type,outcome,created_at) VALUES (?, ?, ?, ?, ?, ?, 'rejected', ?)`).run(session.tenantId,session.viewerKey,command.operationId,ctx.key,command.targetId,command.kind,now);
        return {schemaVersion:2, status:'rejected', operationId:command.operationId, code:'REVISION_CONFLICT'};
      }
      const revision = Number(target.write_revision) + 1;
      const projection = Number(target.projection_version) + 1;
      const at = nowMs();
      const now = isoFromMs(at);
      if (command.kind === 'edit') {
        db.prepare('UPDATE timeline_entry SET content_json=?, projection_version=?, updated_at=? WHERE scope_key=? AND entry_id=?').run(JSON.stringify({kind:'comment',body:{format:'plain',text:normalized}}),projection,now,ctx.key,command.targetId);
      } else {
        detachAttachmentsInTransaction(db, ctx.key, command.targetId, command.operationId, at);
        db.prepare('DELETE FROM timeline_attachment_projection WHERE scope_key=? AND entry_id=?').run(ctx.key,command.targetId);
        db.prepare(`UPDATE timeline_entry SET content_state='deleted', content_json=NULL, summary='この活動は削除されました。', actor_json='{"kind":"system","label":"非公開"}', initiated_by_json=NULL, source_json='{"name":"redacted"}', occurred_at=NULL, projection_version=?, updated_at=? WHERE scope_key=? AND entry_id=?`).run(projection,now,ctx.key,command.targetId);
      }
      readEntryRow(db.prepare('SELECT * FROM timeline_entry WHERE scope_key=? AND entry_id=?').get(ctx.key,command.targetId) as Record<string, unknown>, command.scope, entryBytesMax);
      indexCurrentEntry(ctx.key,command.targetId);
      db.prepare(`INSERT INTO timeline_write_revision VALUES (?, ?, ?, ?) ON CONFLICT(scope_key,entry_id) DO UPDATE SET revision=excluded.revision, updated_at=excluded.updated_at`).run(ctx.key,command.targetId,revision,now);
      db.prepare(`INSERT INTO timeline_operation VALUES (?, ?, ?, ?, ?, ?, ?, 'committed', ?, ?, NULL, ?, ?)`).run(session.tenantId,session.viewerKey,command.operationId,ctx.key,command.kind,command.targetId,fingerprint,revision,projection,now,now);
      db.prepare(`INSERT INTO timeline_operation_audit (tenant_id,subject_key,operation_id,scope_key,target_entry_id,operation_type,outcome,revision,moderation_reason,created_at) VALUES (?, ?, ?, ?, ?, ?, 'committed', ?, ?, ?)`).run(session.tenantId,session.viewerKey,command.operationId,ctx.key,command.targetId,command.kind,revision,command.kind === 'delete' && target.owner !== session.viewerKey ? command.reason ?? null : null,now);
      db.prepare(`INSERT INTO timeline_operation_outbox (tenant_id,scope_key,target_entry_id,operation_type,revision,created_at) VALUES (?, ?, ?, ?, ?, ?)`).run(session.tenantId,ctx.key,command.targetId,command.kind,revision,now);
      faults.beforeCommit?.('v2');
      return {schemaVersion:2,status:'committed',scope:command.scope,operationId:command.operationId,targetId:command.targetId,writeRevision:String(revision),projectionVersion:projection};
    });
  }

  function ingestSourceEvent(
    input: HostSourceEventInput,
  ): HostIngestResult {
    assertOpen();
    const nowIso = isoFromMs(nowMs());
    const request = readClosedRecord(input, 'sourceEvent', [
      'scope',
      'sourceName',
      'sourceEventId',
      'correlationId',
      'family',
      'eventType',
      'audience',
      'actor',
      'initiatedBy',
      'summary',
      'occurredAt',
      'content',
    ]);
    const scope = readScope(prop(request, 'scope'));
    const sourceName = readIdentifier(
      prop(request, 'sourceName'),
      'sourceName',
    );
    const sourceEventId = readIdentifier(
      prop(request, 'sourceEventId'),
      'sourceEventId',
    );
    if (prop(request, 'correlationId') !== undefined) {
      readIdentifier(prop(request, 'correlationId'), 'correlationId');
    }
    const family = prop(request, 'family');
    if (
      family !== 'comment' &&
      family !== 'change' &&
      family !== 'activity'
    ) {
      throw new HostError('CONTRACT_INVALID', 'family is invalid');
    }
    const eventType = readIdentifier(prop(request, 'eventType'), 'eventType');
    const audienceValue = prop(request, 'audience');
    if (audienceValue !== 'participants' && audienceValue !== 'internal') {
      throw new HostError('CONTRACT_INVALID', 'audience is invalid');
    }
    const audience: Audience = audienceValue;
    const actor = readActor(prop(request, 'actor'), 'actor');
    let initiatedBy: ActorView | undefined;
    if (prop(request, 'initiatedBy') !== undefined) {
      initiatedBy = readActor(prop(request, 'initiatedBy'), 'initiatedBy');
    }
    const summary = readText(prop(request, 'summary'), 'summary', 1024);
    let occurredAt: string | undefined;
    if (prop(request, 'occurredAt') !== undefined) {
      occurredAt = readUtcTimestamp(prop(request, 'occurredAt'), 'occurredAt');
    }
    const content = readActivityContent(
      prop(request, 'content'),
      plainTextBytesMax,
    );
    if (content.kind !== family) {
      throw new HostError(
        'CONTRACT_INVALID',
        'family and content.kind must match',
      );
    }
    const scopeKey = scopeKeyOf(scope);
    const entryId = `evt_${sha256Hex([
      scope.tenantId,
      scope.subject.type,
      scope.subject.id,
      'source',
      sourceName,
      sourceEventId,
    ]).slice(0, 40)}`;
    const entryBase = {
      schemaVersion: 1 as const,
      id: entryId,
      scope,
      projectionVersion: 1,
      eventType,
      recordedAt: nowIso,
      ...(occurredAt === undefined ? {} : { occurredAt }),
      audience,
      actor,
      ...(initiatedBy === undefined ? {} : { initiatedBy }),
      summary,
      source: { name: sourceName },
    };
    // The runtime check above proves content.kind === family. Build the DTO
    // branch-by-branch so the family/content union stays correlated without a
    // cast; the default is unreachable.
    let entry: TimelineEntry;
    switch (content.kind) {
      case 'comment':
        entry = {
          ...entryBase,
          family: 'comment',
          contentState: 'visible',
          content,
        };
        break;
      case 'change':
        entry = {
          ...entryBase,
          family: 'change',
          contentState: 'visible',
          content,
        };
        break;
      case 'activity':
        entry = {
          ...entryBase,
          family: 'activity',
          contentState: 'visible',
          content,
        };
        break;
      default:
        throw new HostError('CONTRACT_INVALID', 'content.kind is invalid');
    }
    if (utf8Bytes(JSON.stringify(entry)) > entryBytesMax) {
      throw new HostError('CONTRACT_INVALID', 'entry exceeds the byte limit');
    }
    const prepared: PreparedEntry = {
      entry,
      entryId,
      contentJson: JSON.stringify(content),
      contentState: 'visible',
    };

    return writeTransaction(db, () => {
      const existing = db
        .prepare(
          `SELECT d.entry_id AS entry_id, e.projection_version AS projection_version
             FROM timeline_source_dedup d
             JOIN timeline_entry e
               ON e.scope_key = d.scope_key AND e.entry_id = d.entry_id
            WHERE d.scope_key = ? AND d.source_name = ? AND d.source_event_id = ?`,
        )
        .get(scopeKey, sourceName, sourceEventId) as unknown as
        | { entry_id: string; projection_version: number }
        | undefined;
      if (existing !== undefined) {
        return {
          entryId: existing.entry_id,
          deduped: true,
          projectionVersion: Number(existing.projection_version),
        };
      }
      const position = allocatePosition(scope, scopeKey, nowIso);
      insertEntry(scopeKey, prepared, position, nowIso);
      if (faults.throwAfterEntryInsert === true) {
        throw new HostError('UNAVAILABLE', 'injected failure');
      }
      db.prepare(
        `INSERT INTO timeline_source_dedup
           (scope_key, source_name, source_event_id, entry_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(scopeKey, sourceName, sourceEventId, entryId, nowIso);
      if (faults.throwAfterDedupInsert === true) {
        throw new HostError('UNAVAILABLE', 'injected failure');
      }
      insertNotification(scopeKey, null, 'entry.created', entryId, nowIso);
      faults.beforeCommit?.('ingest');
      return { entryId, deduped: false, projectionVersion: 1 };
    });
  }

  function redactEntry(input: {
    scope: Scope;
    entryId: string;
    mode: HostRedactionMode;
  }): HostRedactionResult {
    assertOpen();
    const at = nowMs();
    const nowIso = isoFromMs(at);
    const request = readClosedRecord(input, 'redaction', [
      'scope',
      'entryId',
      'mode',
    ]);
    const scope = readScope(prop(request, 'scope'));
    const entryId = readIdentifier(prop(request, 'entryId'), 'entryId');
    const mode = prop(request, 'mode');
    if (mode !== 'redacted' && mode !== 'deleted') {
      throw new HostError('CONTRACT_INVALID', 'redaction mode is invalid');
    }
    const scopeKey = scopeKeyOf(scope);
    return writeTransaction(db, () => {
      const row = db
        .prepare(
          `SELECT content_state, projection_version, audience, family
             FROM timeline_entry
            WHERE scope_key = ? AND entry_id = ?`,
        )
        .get(scopeKey, entryId) as unknown as
        | { content_state: 'visible' | 'redacted' | 'deleted'; projection_version: number; audience: string; family: string }
        | undefined;
      if (row === undefined) {
        return {
          updated: false,
          entryId,
          mode,
          projectionVersion: null,
        };
      }
      if (mode === 'deleted' && row.family === 'comment') {
        detachAttachmentsInTransaction(db, scopeKey, entryId, `host_delete_${randomToken(32)}`, at);
        db.prepare('DELETE FROM timeline_attachment_projection WHERE scope_key=? AND entry_id=?').run(scopeKey,entryId);
      }
      if (row.content_state === mode) {
        return {
          updated: false,
          entryId,
          mode,
          projectionVersion: Number(row.projection_version),
        };
      }
      if ((mode === 'redacted' || row.content_state === 'redacted') &&
          !db.prepare('SELECT 1 FROM timeline_reply WHERE scope_key=? AND entry_id=?').get(scopeKey,entryId)) {
        db.prepare(`INSERT INTO timeline_v2_disclosure VALUES (?, ?, 1)
          ON CONFLICT(scope_key,audience) DO UPDATE SET revision=revision+1`).run(scopeKey, row.audience);
      }
      if (row.family === 'comment') {
        db.prepare(`INSERT INTO timeline_write_revision VALUES (?, ?, 2, ?)
          ON CONFLICT(scope_key,entry_id) DO UPDATE SET revision=revision+1, updated_at=excluded.updated_at`).run(scopeKey, entryId, nowIso);
      }
      db.prepare(
        `UPDATE timeline_entry
            SET content_state = ?,
                content_json = NULL,
                summary = ?,
                actor_json = '{"kind":"system","label":"非公開"}',
                initiated_by_json = NULL,
                source_json = '{"name":"redacted"}',
                occurred_at = NULL,
                projection_version = projection_version + 1,
                updated_at = ?
          WHERE scope_key = ? AND entry_id = ?`,
      ).run(
        mode,
        mode === 'deleted'
          ? 'この活動は削除されました。'
          : 'この活動は表示できません。',
        nowIso,
        scopeKey,
        entryId,
      );
      indexCurrentEntry(scopeKey,entryId);
      if (faults.throwAfterRedaction === true) {
        throw new HostError('UNAVAILABLE', 'injected failure');
      }
      insertNotification(
        scopeKey,
        null,
        mode === 'deleted' ? 'entry.deleted' : 'entry.redacted',
        entryId,
        nowIso,
      );
      faults.beforeCommit?.('redact');
      return {
        updated: true,
        entryId,
        mode,
        projectionVersion: Number(row.projection_version) + 1,
      };
    });
  }

  function listNotifications(
    query?: HostNotificationQuery,
  ): readonly HostNotification[] {
    assertOpen();
    let scopeKey: string | null = null;
    let sinceId = 0;
    let limit = 100;
    if (query !== undefined) {
      const record = readClosedRecord(query, 'notificationQuery', [
        'scope',
        'sinceId',
        'limit',
      ]);
      if (prop(record, 'scope') !== undefined) {
        scopeKey = scopeKeyOf(readScope(prop(record, 'scope')));
      }
      const rawSince = prop(record, 'sinceId');
      if (rawSince !== undefined) {
        if (
          typeof rawSince !== 'number' ||
          !Number.isSafeInteger(rawSince) ||
          rawSince < 0
        ) {
          throw new HostError('CONTRACT_INVALID', 'sinceId is invalid');
        }
        sinceId = rawSince;
      }
      const rawLimit = prop(record, 'limit');
      if (rawLimit !== undefined) {
        if (
          typeof rawLimit !== 'number' ||
          !Number.isSafeInteger(rawLimit) ||
          rawLimit < 1 ||
          rawLimit > 500
        ) {
          throw new HostError('CONTRACT_INVALID', 'notification limit is invalid');
        }
        limit = rawLimit;
      }
    }
    const params: Array<string | number> = [sinceId];
    let clause = '';
    if (scopeKey !== null) {
      clause = ' AND o.scope_key = ?';
      params.push(scopeKey);
    }
    params.push(limit);
    const rows = db
      .prepare(
        `SELECT o.outbox_id, o.kind, o.viewer_key, o.entry_id, o.created_at,
                s.tenant_id, s.subject_type, s.subject_id
           FROM timeline_outbox o
           LEFT JOIN timeline_scope s ON s.scope_key = o.scope_key
          WHERE o.outbox_id > ?${clause}
          ORDER BY o.outbox_id ASC
          LIMIT ?`,
      )
      .all(...params) as unknown as Array<{
      outbox_id: number;
      kind: HostNotificationKind;
      viewer_key: string | null;
      entry_id: string | null;
      created_at: string;
      tenant_id: string | null;
      subject_type: string | null;
      subject_id: string | null;
    }>;
    return rows.map((row) => ({
      id: Number(row.outbox_id),
      kind: row.kind,
      scope:
        row.tenant_id === null ||
        row.subject_type === null ||
        row.subject_id === null
          ? null
          : {
              tenantId: row.tenant_id,
              subject: { type: row.subject_type, id: row.subject_id },
            },
      viewerKey: row.viewer_key,
      entryId: row.entry_id,
      createdAt: row.created_at,
    }));
  }

  function createProviderForToken(token: string): CommentingTimelineProvider & HistoryProvider {
    return {
      async getActivitySummary({ scope, periodHours, signal }) {
        if (signal.aborted) throw abortError();
        try {
          return getActivitySummary(token, { scope, periodHours });
        } catch (error) {
          throw toProviderError(error);
        }
      },
      async listNewer({ scope, filter, entryId, limit, signal }) {
        if (signal.aborted) throw abortError();
        try {
          return listWindow(token, { scope, filter, entryId, limit }, true);
        } catch (error) {
          throw toProviderError(error);
        }
      },
      async listAround({ scope, filter, entryId, limit, signal }) {
        if (signal.aborted) throw abortError();
        try {
          return listPage(token, { scope, filter, entryId, limit });
        } catch (error) {
          throw toProviderError(error);
        }
      },
      async list(request): Promise<TimelinePage> {
        if (request.signal.aborted) {
          throw abortError();
        }
        try {
          const filter = request.filter as { eventTypes?: readonly string[] };
          return listPage(token, {
            scope: request.scope,
            filter,
            ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
            limit: request.limit,
          });
        } catch (error) {
          throw toProviderError(error);
        }
      },
      async submitComment(request): Promise<SubmissionStatus> {
        if (request.signal.aborted) {
          throw abortError();
        }
        try {
          return submitComment(token, {
            scope: request.scope,
            submissionId: request.submissionId,
            audience: request.audience,
            body: request.body,
          });
        } catch (error) {
          throw toProviderError(error);
        }
      },
      async getSubmissionStatus(request): Promise<SubmissionStatus> {
        if (request.signal.aborted) {
          throw abortError();
        }
        try {
          return getSubmissionStatus(token, {
            scope: request.scope,
            submissionId: request.submissionId,
          });
        } catch (error) {
          throw toProviderError(error);
        }
      },
    };
  }

  function createProvider(session: HostSession | string): CommentingTimelineProvider & HistoryProvider {
    const resolved = resolveSession(session);
    return createProviderForToken(resolved.token);
  }

  function getSession(token: string): HostSession | null {
    try {
      return sessionView(resolveSession(token));
    } catch {
      return null;
    }
  }

  function close(): void {
    if (closed) {
      return;
    }
    closed = true;
    if (cleanupTimer) clearInterval(cleanupTimer);
    if (searchBackfillTimer) clearTimeout(searchBackfillTimer);
    sessions.clear();
    db.close();
  }

  return {
    databasePath,
    createSession,
    updateAccess,
    createProvider,
    getSession,
    listPage,
    getBookmark: (session, scope, conversation = false) => bookmark(session, scope, conversation, false),
    updateBookmark: (session, change, conversation = false) => bookmark(session, change, conversation, true),
    getActivitySummary,
    conversationSummary: (session, input) => activitySummary(session, input, true),
    listNewer: (session, input) => listWindow(session, input, true),
    submitComment,
    getSubmissionStatus,
    listV2,
    syncSnapshot,
    syncPage,
    publishSync,
    search,
    commandV2,
    lookupV2,
    richCapabilities,
    submitRich,
    richSubmissionStatus,
    createUpload,
    uploadBytes,
    uploadState,
    cancelUpload,
    downloadAttachment,
    mentionCandidates,
    provisionMentionUser,
    reserveAttachments,
    commitAttachments,
    reserveReply,
    commitReply,
    lookupReply,
    setReaction,
    lookupReaction,
    issueReadMarker,
    markRead,
    lookupRead,
    conversationSnapshot,
    conversationNewer,
    conversationPage,
    publishConversation,
    attachmentProjection,
    attachmentCapabilities,
    editProjection,
    reserveEdit,
    commitEdit,
    ingestSourceEvent,
    redactEntry,
    listNotifications,
    close,
  };
}
