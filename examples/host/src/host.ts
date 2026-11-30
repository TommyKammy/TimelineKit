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

import { randomBytes as nodeRandomBytes } from 'node:crypto';

import type { ActorView, Audience, PlainBody, Scope, SubmissionStatus, TimelineEntry, TimelinePage, } from '@timelinekit/core';
import type { CommentingTimelineProvider } from '@timelinekit/core/controller';

// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { HostError, toProviderError, } from './errors.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { isoFromMs, readTransaction, writeTransaction, type HostDatabase, openHostDatabase, } from './sqlite.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import type { HostAccess, HostIngestResult, HostListInput, HostNotification, HostNotificationKind, HostNotificationQuery, HostRedactionMode, HostRedactionResult, HostSession, HostSourceEventInput, HostStatusInput, HostSubmitInput, HostViewer, ReferenceHostFaults, ReferenceHostOptions, ReferenceTimelineHost, SubmissionPolicyRejection, } from './types.ts';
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

type NormalizedAccessGrant = {
  scope: Scope;
  read: readonly Audience[];
  comment: readonly Audience[];
  viewResults: boolean;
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

  const db: HostDatabase = openHostDatabase(databasePath);
  const sessions = new Map<string, InternalSession>();
  let closed = false;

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

  function listPage(
    sessionInput: HostSession | string,
    input: HostListInput,
  ): TimelinePage {
    const session = resolveSession(sessionInput);
    const now = nowMs();
    const nowIso = isoFromMs(now);
    const request = readClosedRecord(input, 'listRequest', [
      'scope',
      'filter',
      'cursor',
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
    const cursorInput = prop(request, 'cursor');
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
            WHERE scope_key = ? AND position <= ? AND position < ?
              AND ${clause}${filterClause}
            ORDER BY position DESC
            LIMIT ?`,
        )
        .all(...params) as unknown as Array<Record<string, unknown>>;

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
      return { ...read.page, nextCursor };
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
    return read.page;
  }

  function buildCommentEntry(
    scope: Scope,
    entryId: string,
    audience: Audience,
    actor: ActorView,
    normalizedText: string,
    nowIso: string,
  ): PreparedEntry {
    const content = {
      kind: 'comment' as const,
      body: { format: 'plain' as const, text: normalizedText },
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
    const nowIso = isoFromMs(nowMs());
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
    const scopeKey = scopeKeyOf(scope);
    const fingerprint = sha256Hex([
      scope.tenantId,
      scope.subject.type,
      scope.subject.id,
      audience,
      'plain',
      body.text,
    ]);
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
      if (!mayPost) {
        // A request error, not a logical rejection: no terminal row is written.
        throw new HostError('ACCESS_DENIED', 'post denied');
      }
      if (utf8Bytes(body.text) > plainTextBytesMax) {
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
              body,
              actor: session.actor,
            });
      if (policy !== null && policy !== undefined) {
        const sanitized = sanitizePolicyRejection(policy, body.text);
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
        body.text,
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
      if (row.scope_key !== scopeKey) {
        return { status: 'unknown' } as SubmissionStatus;
      }
      return statusFromRow(row, submissionId, scope);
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
    const nowIso = isoFromMs(nowMs());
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
          `SELECT content_state, projection_version
             FROM timeline_entry
            WHERE scope_key = ? AND entry_id = ?`,
        )
        .get(scopeKey, entryId) as unknown as
        | { content_state: 'visible' | 'redacted' | 'deleted'; projection_version: number }
        | undefined;
      if (row === undefined) {
        return {
          updated: false,
          entryId,
          mode,
          projectionVersion: null,
        };
      }
      if (row.content_state === mode) {
        return {
          updated: false,
          entryId,
          mode,
          projectionVersion: Number(row.projection_version),
        };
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

  function createProviderForToken(token: string): CommentingTimelineProvider {
    return {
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

  function createProvider(session: HostSession | string): CommentingTimelineProvider {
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
    submitComment,
    getSubmissionStatus,
    ingestSourceEvent,
    redactEntry,
    listNotifications,
    close,
  };
}
