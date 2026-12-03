/**
 * Trusted reference-host directory and body-free notification intents.
 * Caller owns the DB transaction and passes actorViewerKey from the session,
 * never from request content. Provisioning is not a public HTTP operation.
 */
import type { DatabaseSync } from 'node:sqlite';
import type { Audience, Scope } from '@timelinekit/core';
// @ts-ignore Node type stripping requires explicit .ts.
import { HostError } from './errors.ts';

type Context = { scope: Scope; actorViewerKey: string; audience: Audience };
type Target = { userId: string; label: string };
type NotificationKey = {
  scopeKey: string;
  entryId: string;
  targetViewerKey: string;
};

function validString(value: unknown, max = 256): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    [...value].length <= max &&
    !/[\u0000-\u001f\u007f]/u.test(value)
  );
}
function assertIdentity(context: Context): string {
  if (
    !context ||
    !context.scope ||
    !context.scope.subject ||
    !validString(context.scope.tenantId) ||
    !validString(context.scope.subject.type) ||
    !validString(context.scope.subject.id) ||
    !validString(context.actorViewerKey) ||
    !['participants', 'internal'].includes(context.audience)
  )
    throw new HostError('CONTRACT_INVALID');
  return context.audience === 'internal'
    ? 'read_internal'
    : 'read_participants';
}
function scopeKey(db: DatabaseSync, context: Context, write: boolean): string {
  const readColumn = assertIdentity(context);
  const commentColumn =
    context.audience === 'internal'
      ? 'comment_internal'
      : 'comment_participants';
  const row = db
    .prepare(
      `SELECT s.scope_key FROM timeline_scope s JOIN timeline_acl a ON a.scope_key=s.scope_key
    WHERE s.tenant_id=? AND s.subject_type=? AND s.subject_id=? AND a.viewer_key=? AND a.${readColumn}=1 ${write ? `AND a.${commentColumn}=1` : ''}`,
    )
    .get(
      context.scope.tenantId,
      context.scope.subject.type,
      context.scope.subject.id,
      context.actorViewerKey,
    ) as { scope_key: string } | undefined;
  if (!row) throw new HostError('ACCESS_DENIED');
  return row.scope_key;
}

/** Trusted provisioning only; updates labels/active flags but never creates ACL grants. */
export function provisionMentionUser(
  db: DatabaseSync,
  input: {
    tenantId: string;
    viewerKey: string;
    label: string;
    active: boolean;
  },
): void {
  if (
    !validString(input.tenantId) ||
    !validString(input.viewerKey) ||
    !validString(input.label) ||
    typeof input.active !== 'boolean'
  )
    throw new HostError('CONTRACT_INVALID');
  db.prepare(
    `INSERT INTO timeline_mention_user(tenant_id,viewer_key,label,active) VALUES (?,?,?,?)
    ON CONFLICT(tenant_id,viewer_key) DO UPDATE SET label=excluded.label,active=excluded.active`,
  ).run(input.tenantId, input.viewerKey, input.label, input.active ? 1 : 0);
}

/** Composer search requires current read and post rights in one read snapshot. */
export function searchMentionCandidates(
  db: DatabaseSync,
  input: Context & { query: string },
): readonly Target[] {
  if (
    typeof input.query !== 'string' ||
    [...input.query].length > 80 ||
    Buffer.byteLength(input.query, 'utf8') > 320 ||
    /[\u0000-\u001f\u007f]/u.test(input.query)
  )
    throw new HostError('CONTRACT_INVALID');
  const key = scopeKey(db, input, true);
  const column =
    input.audience === 'internal' ? 'read_internal' : 'read_participants';
  return db
    .prepare(
      `SELECT u.viewer_key AS userId,u.label AS label FROM timeline_mention_user u
    JOIN timeline_acl a ON a.viewer_key=u.viewer_key AND a.scope_key=?
    WHERE u.tenant_id=? AND u.active=1 AND a.${column}=1 AND instr(lower(u.label),lower(?))>0
    ORDER BY u.label,u.viewer_key LIMIT 20`,
    )
    .all(key, input.scope.tenantId, input.query) as Target[];
}

/** Validate against current directory/ACL under the same write lock as commit. */
export function validateMentionTargets(
  db: DatabaseSync,
  input: Context & { mentions: readonly Target[] },
  options: {authorizedEdit?: boolean} = {},
): readonly string[] {
  const key = scopeKey(db, input, !options.authorizedEdit);
  const column =
    input.audience === 'internal' ? 'read_internal' : 'read_participants';
  if (!Array.isArray(input.mentions) || input.mentions.length > 20)
    throw new HostError('CONTRACT_INVALID');
  const check =
    db.prepare(`SELECT u.label FROM timeline_mention_user u JOIN timeline_acl a
    ON a.viewer_key=u.viewer_key AND a.scope_key=? WHERE u.tenant_id=? AND u.viewer_key=? AND u.active=1 AND a.${column}=1`);
  const unique = new Set<string>();
  for (const mention of input.mentions) {
    if (!mention || !validString(mention.userId) || !validString(mention.label))
      throw new HostError('CONTRACT_INVALID');
    const target = check.get(key, input.scope.tenantId, mention.userId) as
      | { label: string }
      | undefined;
    if (!target || target.label !== mention.label)
      throw new HostError('VIEW_CHANGED');
    unique.add(mention.userId);
  }
  return [...unique];
}

/** Call after inserting the entry, in the caller's existing write transaction. */
export function enqueueMentionNotifications(
  db: DatabaseSync,
  input: Context & {
    entryId: string;
    mentions: readonly Target[];
    createdAt: string;
  },
  options: {authorizedEdit?: boolean} = {},
): void {
  if (!validString(input.entryId) || !validString(input.createdAt))
    throw new HostError('CONTRACT_INVALID');
  const targets = validateMentionTargets(db, input, options);
  const key = scopeKey(db, input, !options.authorizedEdit);
  const entry = db
    .prepare(
      'SELECT audience,content_state,family FROM timeline_entry WHERE scope_key=? AND entry_id=?',
    )
    .get(key, input.entryId) as
    | { audience: string; content_state: string; family: string }
    | undefined;
  if (
    !entry ||
    entry.audience !== input.audience ||
    entry.content_state !== 'visible' ||
    entry.family !== 'comment'
  )
    throw new HostError('ACCESS_DENIED');
  const insert =
    db.prepare(`INSERT INTO timeline_mention_notification(scope_key,entry_id,target_viewer_key,audience,created_at)
    VALUES (?,?,?,?,?) ON CONFLICT(scope_key,entry_id,target_viewer_key) DO NOTHING`);
  for (const target of targets)
    insert.run(key, input.entryId, target, input.audience, input.createdAt);
}

const ELIGIBLE = `FROM timeline_mention_notification n
  JOIN timeline_scope s ON s.scope_key=n.scope_key
  JOIN timeline_entry e ON e.scope_key=n.scope_key AND e.entry_id=n.entry_id
  JOIN timeline_attachment_projection p ON p.scope_key=n.scope_key AND p.entry_id=n.entry_id
  JOIN timeline_mention_user u ON u.tenant_id=s.tenant_id AND u.viewer_key=n.target_viewer_key AND u.active=1
  JOIN timeline_acl a ON a.scope_key=n.scope_key AND a.viewer_key=n.target_viewer_key
  WHERE n.handed_off_at IS NULL AND e.family='comment' AND e.content_state='visible' AND e.audience=n.audience
  AND ((n.audience='participants' AND a.read_participants=1) OR (n.audience='internal' AND a.read_internal=1))
  AND NOT EXISTS (SELECT 1 FROM timeline_reply r LEFT JOIN timeline_entry parent
    ON parent.scope_key=r.scope_key AND parent.entry_id=r.root_id AND parent.audience=r.audience
    WHERE r.scope_key=e.scope_key AND r.entry_id=e.entry_id AND (parent.entry_id IS NULL OR parent.content_state NOT IN ('visible','deleted')))
  AND EXISTS (SELECT 1 FROM json_each(p.mentions_json) mention WHERE json_extract(mention.value,'$.userId')=n.target_viewer_key)`;

/**
 * Internal queue inspection only; never a user-facing list or delivery claim.
 * An annotation removed by an edit is ineligible for handoff. The unique
 * intent key remains, including after a later re-addition.
 */
export function listEligibleMentionNotifications(
  db: DatabaseSync,
  input: { limit: number },
): readonly NotificationKey[] {
  if (
    !Number.isSafeInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > 100
  )
    throw new HostError('CONTRACT_INVALID');
  return db
    .prepare(
      `SELECT n.scope_key AS scopeKey,n.entry_id AS entryId,n.target_viewer_key AS targetViewerKey ${ELIGIBLE}
    ORDER BY n.created_at,n.scope_key,n.entry_id,n.target_viewer_key LIMIT ?`,
    )
    .all(input.limit) as NotificationKey[];
}

/** Records local handoff only, never external delivery. Rechecks authorization atomically. */
export function markMentionHandedOff(
  db: DatabaseSync,
  input: NotificationKey & { at: string },
): boolean {
  if (
    typeof input.scopeKey !== 'string' ||
    input.scopeKey.length === 0 ||
    input.scopeKey.length > 1024 ||
    !validString(input.entryId) ||
    !validString(input.targetViewerKey) ||
    !validString(input.at)
  )
    throw new HostError('CONTRACT_INVALID');
  const result = db
    .prepare(
      `UPDATE timeline_mention_notification SET handed_off_at=?
    WHERE scope_key=? AND entry_id=? AND target_viewer_key=? AND EXISTS
    (SELECT 1 ${ELIGIBLE} AND n.scope_key=? AND n.entry_id=? AND n.target_viewer_key=?)`,
    )
    .run(
      input.at,
      input.scopeKey,
      input.entryId,
      input.targetViewerKey,
      input.scopeKey,
      input.entryId,
      input.targetViewerKey,
    );
  return Number(result.changes) === 1;
}
