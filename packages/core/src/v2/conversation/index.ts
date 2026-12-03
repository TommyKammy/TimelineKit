/** Negotiated M7 main/thread state; existing M5 wire remains unchanged. */
import type {
  Audience,
  ReadonlyScope,
  ReadonlySubmissionStatus,
  ValidationResult,
} from '../../model.js';
import { LIMITS } from '../../model.js';
import {
  canonicalJson,
  deepFreeze,
  hasControlCharacters,
  hasOnlyValidUnicode,
  jsonUtf8ByteLength,
  utf8ByteLength,
} from '../../internal/json.js';
import {
  applySyncFrame,
  applySyncPage,
  initializeSync,
  validateSyncFrame,
  validateSyncPage,
  validateSyncSnapshot,
  visibleSyncRows,
  type SyncChange,
  type SyncDelta,
  type SyncEntry,
  type SyncPage,
  type SyncSnapshot,
  type SyncState,
} from '../sync/index.js';
import { sha256 } from '../sync/sha256.js';
import type { EditProjection } from '../edits/index.js';
import { validateV2OperationLookup } from '../index.js';
import { validateSubmissionStatus } from '../../validate.js';
import {
  validateAttachmentSubmission,
  type AttachmentSubmission,
} from '../attachments/index.js';

export type ConversationSurface = Readonly<
  { kind: 'main' } | { kind: 'thread'; rootId: string; audience: Audience }
>;
export type ParentBinding = Readonly<{
  entryId: string;
  parentId: string | null;
}>;
export type ReplySummary = Readonly<{
  rootId: string;
  revision: number;
  replyCount: number;
}>;
export type ReactionValue = Readonly<{
  emoji: '👍' | '❤️' | '🎉';
  count: number;
  self: boolean;
}>;
export type ReactionAggregate = Readonly<{
  targetId: string;
  revision: number;
  values: readonly ReactionValue[];
}>;
export type SelfRead = Readonly<{
  revision: number;
  marker: string | null;
  unread: number;
  firstUnreadEntryId: string | null;
}>;
export type ReadMarkerRequest = Readonly<{
  schemaVersion: 2;
  scope: ReadonlyScope;
  surface: ConversationSurface;
  targetId: string;
}>;
export type ReadMarkerResponse = Readonly<{
  schemaVersion: 2;
  scope: ReadonlyScope;
  surface: ConversationSurface;
  accessVersion: string;
  targetId: string;
  marker: string;
}>;
export type MarkReadCommand = Readonly<{
  schemaVersion: 2;
  scope: ReadonlyScope;
  surface: ConversationSurface;
  operationId: string;
  marker: string;
}>;
export type MarkReadLookup = Readonly<{
  schemaVersion: 2;
  scope: ReadonlyScope;
  surface: ConversationSurface;
  operationId: string;
}>;
export type MarkReadResult = Readonly<
  | {
      schemaVersion: 2;
      operationId: string;
      status: 'committed';
      scope: ReadonlyScope;
      surface: ConversationSurface;
      accessVersion: string;
      read: SelfRead;
    }
  | {
      schemaVersion: 2;
      operationId: string;
      status: 'pending' | 'unknown' | 'expired';
    }
  | {
      schemaVersion: 2;
      operationId: string;
      status: 'rejected';
      code: 'NOT_ALLOWED' | 'INVALID_OPERATION';
    }
>;
export type ReplySubmission = AttachmentSubmission &
  Readonly<{ rootId: string }>;
export type ReplyLookup = Readonly<{
  schemaVersion: 2;
  scope: ReadonlyScope;
  rootId: string;
  audience: Audience;
  submissionId: string;
}>;
export type ReplyResult = Readonly<
  | {
      schemaVersion: 2;
      submissionId: string;
      status: Exclude<ReadonlySubmissionStatus, { status: 'committed' }>;
    }
  | {
      schemaVersion: 2;
      submissionId: string;
      status: Extract<ReadonlySubmissionStatus, { status: 'committed' }>;
      scope: ReadonlyScope;
      rootId: string;
      audience: Audience;
      accessVersion: string;
    }
>;
export type ReactionCommand = Readonly<{
  schemaVersion: 2;
  scope: ReadonlyScope;
  surface: ConversationSurface;
  operationId: string;
  targetId: string;
  emoji: ReactionValue['emoji'];
  active: boolean;
}>;
export type ReactionLookup = Readonly<{
  schemaVersion: 2;
  scope: ReadonlyScope;
  surface: ConversationSurface;
  operationId: string;
  targetId: string;
}>;
export type ReactionResult = Readonly<
  | {
      schemaVersion: 2;
      operationId: string;
      status: 'committed';
      scope: ReadonlyScope;
      surface: ConversationSurface;
      accessVersion: string;
      targetId: string;
      aggregate: ReactionAggregate;
    }
  | {
      schemaVersion: 2;
      operationId: string;
      status: 'pending' | 'unknown' | 'expired';
    }
  | {
      schemaVersion: 2;
      operationId: string;
      status: 'rejected';
      code: 'NOT_ALLOWED' | 'INVALID_OPERATION';
    }
>;
export type ThreadCapability = Readonly<{
  revision: number;
  reply: boolean;
  rootContentState: 'visible' | 'deleted';
}>;
export type ConversationChange =
  | Extract<SyncChange, { type: 'remove' }>
  | (Extract<SyncChange, { type: 'upsert' }> &
      Readonly<{ parentId: string | null }>);
export type ConversationSnapshot = Readonly<{
  schemaVersion: 2;
  kind: 'conversation_snapshot';
  surface: ConversationSurface;
  sync: SyncSnapshot;
  parents: readonly ParentBinding[];
  summaries: readonly ReplySummary[];
  reactions: readonly ReactionAggregate[];
  read: SelfRead;
  threadCapability: ThreadCapability | null;
  anchorId: string | null;
}>;
export type ConversationPage = Readonly<{
  schemaVersion: 2;
  kind: 'conversation_page';
  surface: ConversationSurface;
  page: SyncPage;
  parents: readonly ParentBinding[];
  summaries: readonly ReplySummary[];
  reactions: readonly ReactionAggregate[];
}>;
export type ConversationDelta = Readonly<{
  schemaVersion: 2;
  kind: 'conversation_delta';
  surface: ConversationSurface;
  scope: ReadonlyScope;
  viewId: string;
  accessVersion: string;
  base: string;
  next: string;
  changes: readonly ConversationChange[];
  summaries: readonly ReplySummary[];
  reactions: readonly ReactionAggregate[];
  read: SelfRead | null;
  threadCapability: ThreadCapability | null;
}>;
export type ConversationReset = Readonly<{
  schemaVersion: 2;
  kind: 'conversation_reset';
  reason: 'gap' | 'expired' | 'overflow' | 'access_changed';
}>;
export type ConversationFrame = ConversationDelta | ConversationReset;
type Seen = Readonly<{ base: string; next: string; digest: string }>;
export type ConversationState = Readonly<
  | {
      phase: 'live';
      generation: number;
      surface: ConversationSurface;
      sync: Extract<SyncState, { phase: 'live' }>;
      summaries: readonly ReplySummary[];
      reactions: readonly ReactionAggregate[];
      read: SelfRead;
      threadCapability: ThreadCapability | null;
      anchorId: string | null;
      seen: readonly Seen[];
    }
  | {
      phase: 'reset_required';
      generation: number;
      reason: 'gap' | 'expired' | 'overflow' | 'invalid';
    }
  | { phase: 'revoked'; generation: number }
>;
export type ConversationView = Readonly<{
  surface: ConversationSurface;
  entries: readonly SyncEntry[];
  newEntries: readonly SyncEntry[];
  companions: readonly EditProjection[];
  nextCursor: string | null;
  summaries: readonly ReplySummary[];
  reactions: readonly ReactionAggregate[];
  read: SelfRead;
  threadCapability: ThreadCapability | null;
  anchorId: string | null;
}>;

const invalid = Symbol('invalid conversation contract');
const fail = (): ValidationResult<never> => ({
  ok: false,
  issues: Object.freeze([Object.freeze({ path: '', code: 'TYPE' as const })]),
});
type Obj = Record<string, unknown>;
function record(input: unknown, keys: readonly string[]): Obj {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw invalid;
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) throw invalid;
  const ds = Object.getOwnPropertyDescriptors(input);
  if (Reflect.ownKeys(ds).length !== keys.length) throw invalid;
  const out: Obj = Object.create(null);
  for (const key of keys) {
    const d = ds[key];
    if (!d || !('value' in d) || !d.enumerable) throw invalid;
    out[key] = d.value;
  }
  return out;
}
function array(input: unknown, max: number): unknown[] {
  if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype)
    throw invalid;
  const ds: Record<string, PropertyDescriptor> =
    Object.getOwnPropertyDescriptors(input);
  const n: unknown = ds.length?.value;
  if (
    typeof n !== 'number' ||
    !Number.isSafeInteger(n) ||
    n < 0 ||
    n > max ||
    Reflect.ownKeys(ds).length !== n + 1
  )
    throw invalid;
  return Array.from({ length: n }, (_, i) => {
    const d = ds[String(i)];
    if (!d || !('value' in d) || !d.enumerable) throw invalid;
    return d.value;
  });
}
const id = (v: unknown): v is string =>
  typeof v === 'string' &&
  v.length > 0 &&
  hasOnlyValidUnicode(v) &&
  [...v].length <= LIMITS.identifierCharsMax &&
  !hasControlCharacters(v);
const token = (v: unknown): v is string =>
  typeof v === 'string' &&
  v.length > 0 &&
  hasOnlyValidUnicode(v) &&
  !hasControlCharacters(v) &&
  utf8ByteLength(v) <= LIMITS.cursorBytesMax;
const counter = (v: unknown, min = 0): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min;
function surface(value: unknown): ConversationSurface {
  if (!value || typeof value !== 'object') throw invalid;
  const kind = Object.getOwnPropertyDescriptor(value, 'kind');
  if (!kind || !('value' in kind)) throw invalid;
  if (kind.value === 'main') {
    record(value, ['kind']);
    return { kind: 'main' };
  }
  const v = record(value, ['kind', 'rootId', 'audience']);
  if (
    v.kind !== 'thread' ||
    !id(v.rootId) ||
    (v.audience !== 'participants' && v.audience !== 'internal')
  )
    throw invalid;
  return { kind: 'thread', rootId: v.rootId, audience: v.audience };
}
function read(value: unknown): SelfRead {
  const v = record(value, [
    'revision',
    'marker',
    'unread',
    'firstUnreadEntryId',
  ]);
  if (
    !counter(v.revision, 1) ||
    !(v.marker === null || token(v.marker)) ||
    !counter(v.unread) ||
    !(v.firstUnreadEntryId === null || id(v.firstUnreadEntryId)) ||
    (v.unread === 0) !== (v.firstUnreadEntryId === null)
  )
    throw invalid;
  return {
    revision: v.revision,
    marker: v.marker,
    unread: v.unread,
    firstUnreadEntryId: v.firstUnreadEntryId,
  };
}
function threadCapability(value: unknown): ThreadCapability {
  const v = record(value, ['revision', 'reply', 'rootContentState']);
  if (
    !counter(v.revision, 1) ||
    typeof v.reply !== 'boolean' ||
    (v.rootContentState !== 'visible' && v.rootContentState !== 'deleted') ||
    (v.rootContentState === 'deleted' && v.reply)
  )
    throw invalid;
  return {
    revision: v.revision,
    reply: v.reply,
    rootContentState: v.rootContentState,
  };
}
function summaries(value: unknown, s: ConversationSurface): ReplySummary[] {
  const out: ReplySummary[] = [],
    seen = new Set<string>();
  for (const item of array(value, 100)) {
    const v = record(item, ['rootId', 'revision', 'replyCount']);
    if (
      !id(v.rootId) ||
      !counter(v.revision, 1) ||
      !counter(v.replyCount) ||
      seen.has(v.rootId) ||
      (s.kind === 'thread' && v.rootId !== s.rootId)
    )
      throw invalid;
    seen.add(v.rootId);
    out.push({
      rootId: v.rootId,
      revision: v.revision,
      replyCount: v.replyCount,
    });
  }
  return out;
}
function reactions(
  value: unknown,
  s: ConversationSurface,
): ReactionAggregate[] {
  const out: ReactionAggregate[] = [],
    seen = new Set<string>();
  const names = ['👍', '❤️', '🎉'];
  for (const item of array(value, 100)) {
    const v = record(item, ['targetId', 'revision', 'values']);
    if (
      !id(v.targetId) ||
      !counter(v.revision, 1) ||
      seen.has(v.targetId) ||
      (s.kind === 'thread' && v.targetId === s.rootId)
    )
      throw invalid;
    const items = array(v.values, 3);
    if (items.length !== 3) throw invalid;
    const values: ReactionValue[] = [];
    for (let i = 0; i < 3; i++) {
      const r = record(items[i], ['emoji', 'count', 'self']);
      if (
        r.emoji !== names[i] ||
        !counter(r.count) ||
        typeof r.self !== 'boolean' ||
        (r.self && r.count === 0)
      )
        throw invalid;
      values.push({
        emoji: r.emoji as ReactionValue['emoji'],
        count: r.count,
        self: r.self,
      });
    }
    seen.add(v.targetId);
    out.push({ targetId: v.targetId, revision: v.revision, values });
  }
  return out;
}
function parents(
  value: unknown,
  entries: readonly SyncEntry[],
  s: ConversationSurface,
): ParentBinding[] {
  const all = array(value, 100);
  if (all.length !== entries.length) throw invalid;
  const output: ParentBinding[] = [],
    seen = new Set<string>();
  for (const item of all) {
    const v = record(item, ['entryId', 'parentId']);
    if (!id(v.entryId) || seen.has(v.entryId)) throw invalid;
    const row = entries.find((entry) => entry.entry.id === v.entryId);
    if (!row) throw invalid;
    if (s.kind === 'main') {
      if (v.parentId !== null) throw invalid;
    } else if (
      v.parentId !== s.rootId ||
      v.entryId === s.rootId ||
      row.entry.family !== 'comment' ||
      row.entry.audience !== s.audience
    )
      throw invalid;
    seen.add(v.entryId);
    output.push({ entryId: v.entryId, parentId: v.parentId as string | null });
  }
  return output;
}
function bindPageMetadata(
  summary: readonly ReplySummary[],
  reaction: readonly ReactionAggregate[],
  entries: readonly SyncEntry[],
  s: ConversationSurface,
): void {
  const rows = new Map(entries.map((row) => [row.entry.id, row]));
  for (const item of summary) {
    if (s.kind === 'thread' && item.rootId === s.rootId) continue;
    const row = rows.get(item.rootId);
    if (
      !row ||
      row.entry.family !== 'comment' ||
      row.entry.contentState === 'redacted'
    )
      throw invalid;
  }
  for (const item of reaction) {
    const row = rows.get(item.targetId);
    if (
      !row ||
      row.entry.family !== 'comment' ||
      row.entry.contentState !== 'visible'
    )
      throw invalid;
  }
}
function parsed<T>(work: () => T): ValidationResult<T> {
  try {
    const value = work();
    if (jsonUtf8ByteLength(value) > LIMITS.pageResponseBytesMax) throw invalid;
    return { ok: true, value: deepFreeze(value) };
  } catch {
    return fail();
  }
}
function parseScope(value: unknown): ReadonlyScope {
  const result = validateV2OperationLookup({
    schemaVersion: 2,
    scope: value,
    operationId: 'scope',
  });
  if (!result.ok) throw invalid;
  return result.value.scope;
}
export function validateReadMarkerRequest(
  input: unknown,
): ValidationResult<ReadMarkerRequest> {
  return parsed(() => {
    const v = record(input, ['schemaVersion', 'scope', 'surface', 'targetId']);
    const s = surface(v.surface);
    if (
      v.schemaVersion !== 2 ||
      !id(v.targetId) ||
      (s.kind === 'thread' && s.rootId === v.targetId)
    )
      throw invalid;
    return {
      schemaVersion: 2,
      scope: parseScope(v.scope),
      surface: s,
      targetId: v.targetId,
    };
  });
}
export function validateReadMarkerResponse(
  input: unknown,
): ValidationResult<ReadMarkerResponse> {
  return parsed(() => {
    const v = record(input, [
      'schemaVersion',
      'scope',
      'surface',
      'accessVersion',
      'targetId',
      'marker',
    ]);
    const s = surface(v.surface);
    if (
      v.schemaVersion !== 2 ||
      !id(v.targetId) ||
      !id(v.accessVersion) ||
      !token(v.marker) ||
      (s.kind === 'thread' && s.rootId === v.targetId)
    )
      throw invalid;
    return {
      schemaVersion: 2,
      scope: parseScope(v.scope),
      surface: s,
      accessVersion: v.accessVersion,
      targetId: v.targetId,
      marker: v.marker,
    };
  });
}
export function validateMarkReadCommand(
  input: unknown,
): ValidationResult<MarkReadCommand> {
  return parsed(() => {
    const v = record(input, [
      'schemaVersion',
      'scope',
      'surface',
      'operationId',
      'marker',
    ]);
    if (v.schemaVersion !== 2 || !id(v.operationId) || !token(v.marker))
      throw invalid;
    return {
      schemaVersion: 2,
      scope: parseScope(v.scope),
      surface: surface(v.surface),
      operationId: v.operationId,
      marker: v.marker,
    };
  });
}
export function validateMarkReadLookup(
  input: unknown,
): ValidationResult<MarkReadLookup> {
  return parsed(() => {
    const v = record(input, [
      'schemaVersion',
      'scope',
      'surface',
      'operationId',
    ]);
    if (v.schemaVersion !== 2 || !id(v.operationId)) throw invalid;
    return {
      schemaVersion: 2,
      scope: parseScope(v.scope),
      surface: surface(v.surface),
      operationId: v.operationId,
    };
  });
}
export function validateMarkReadResult(
  input: unknown,
): ValidationResult<MarkReadResult> {
  return parsed(() => {
    if (!input || typeof input !== 'object') throw invalid;
    const status = Object.getOwnPropertyDescriptor(input, 'status');
    if (!status || !('value' in status)) throw invalid;
    const base = ['schemaVersion', 'operationId', 'status'];
    const v = record(
      input,
      status.value === 'committed'
        ? [...base, 'scope', 'surface', 'accessVersion', 'read']
        : status.value === 'rejected'
          ? [...base, 'code']
          : base,
    );
    if (v.schemaVersion !== 2 || !id(v.operationId)) throw invalid;
    if (v.status === 'committed') {
      const s = surface(v.surface),
        self = read(v.read);
      if (
        !id(v.accessVersion) ||
        (s.kind === 'thread' && self.firstUnreadEntryId === s.rootId)
      )
        throw invalid;
      return {
        schemaVersion: 2,
        operationId: v.operationId,
        status: 'committed',
        scope: parseScope(v.scope),
        surface: s,
        accessVersion: v.accessVersion,
        read: self,
      };
    }
    if (
      v.status === 'rejected' &&
      (v.code === 'NOT_ALLOWED' || v.code === 'INVALID_OPERATION')
    )
      return {
        schemaVersion: 2,
        operationId: v.operationId,
        status: 'rejected',
        code: v.code,
      };
    if (
      v.status === 'pending' ||
      v.status === 'unknown' ||
      v.status === 'expired'
    )
      return { schemaVersion: 2, operationId: v.operationId, status: v.status };
    throw invalid;
  });
}
export function validateReplySubmission(
  input: unknown,
): ValidationResult<ReplySubmission> {
  return parsed(() => {
    const v = record(input, [
      'schemaVersion',
      'scope',
      'rootId',
      'audience',
      'submissionId',
      'body',
      'attachments',
      'mentions',
    ]);
    if (!id(v.rootId)) throw invalid;
    const body = validateAttachmentSubmission({
      schemaVersion: v.schemaVersion,
      scope: v.scope,
      audience: v.audience,
      submissionId: v.submissionId,
      body: v.body,
      attachments: v.attachments,
      mentions: v.mentions,
    });
    if (!body.ok) throw invalid;
    return { ...body.value, rootId: v.rootId };
  });
}
export function replyFingerprintInput(
  input: unknown,
): ValidationResult<string> {
  const parsedValue = validateReplySubmission(input);
  if (!parsedValue.ok) return parsedValue;
  const { submissionId: _, ...content } = parsedValue.value;
  return { ok: true, value: canonicalJson(content) };
}
export function validateReplyLookup(
  input: unknown,
): ValidationResult<ReplyLookup> {
  return parsed(() => {
    const v = record(input, [
      'schemaVersion',
      'scope',
      'rootId',
      'audience',
      'submissionId',
    ]);
    if (
      v.schemaVersion !== 2 ||
      !id(v.rootId) ||
      !id(v.submissionId) ||
      (v.audience !== 'participants' && v.audience !== 'internal')
    )
      throw invalid;
    return {
      schemaVersion: 2,
      scope: parseScope(v.scope),
      rootId: v.rootId,
      audience: v.audience,
      submissionId: v.submissionId,
    };
  });
}
export function validateReplyResult(
  input: unknown,
): ValidationResult<ReplyResult> {
  return parsed(() => {
    if (!input || typeof input !== 'object') throw invalid;
    const outer = Object.getOwnPropertyDescriptor(input, 'status');
    if (!outer || !('value' in outer)) throw invalid;
    const status = validateSubmissionStatus(outer.value);
    if (!status.ok) throw invalid;
    const v = record(
      input,
      status.value.status === 'committed'
        ? [
            'schemaVersion',
            'scope',
            'rootId',
            'audience',
            'accessVersion',
            'submissionId',
            'status',
          ]
        : ['schemaVersion', 'submissionId', 'status'],
    );
    if (v.schemaVersion !== 2 || !id(v.submissionId)) throw invalid;
    if (status.value.status !== 'committed')
      return {
        schemaVersion: 2,
        submissionId: v.submissionId,
        status: status.value,
      };
    if (
      !id(v.rootId) ||
      !id(v.accessVersion) ||
      (v.audience !== 'participants' && v.audience !== 'internal')
    )
      throw invalid;
    const s = parseScope(v.scope);
    if (
      !sameScope(status.value.receipt.scope, s) ||
      status.value.receipt.submissionId !== v.submissionId ||
      status.value.receipt.entryId === v.rootId
    )
      throw invalid;
    return {
      schemaVersion: 2,
      submissionId: v.submissionId,
      status: status.value,
      scope: s,
      rootId: v.rootId,
      audience: v.audience,
      accessVersion: v.accessVersion,
    };
  });
}
function reactionTarget(
  scopeValue: unknown,
  surfaceValue: unknown,
  operationId: unknown,
  targetId: unknown,
): ReactionLookup {
  const s = surface(surfaceValue);
  if (
    !id(operationId) ||
    !id(targetId) ||
    (s.kind === 'thread' && s.rootId === targetId)
  )
    throw invalid;
  return {
    schemaVersion: 2,
    scope: parseScope(scopeValue),
    surface: s,
    operationId,
    targetId,
  };
}
export function validateReactionCommand(
  input: unknown,
): ValidationResult<ReactionCommand> {
  return parsed(() => {
    const v = record(input, [
      'schemaVersion',
      'scope',
      'surface',
      'operationId',
      'targetId',
      'emoji',
      'active',
    ]);
    if (
      v.schemaVersion !== 2 ||
      !['👍', '❤️', '🎉'].includes(v.emoji as string) ||
      typeof v.active !== 'boolean'
    )
      throw invalid;
    return {
      ...reactionTarget(v.scope, v.surface, v.operationId, v.targetId),
      emoji: v.emoji as ReactionValue['emoji'],
      active: v.active,
    };
  });
}
export function reactionFingerprintInput(
  input: unknown,
): ValidationResult<string> {
  const value = validateReactionCommand(input);
  if (!value.ok) return value;
  const { operationId: _, ...content } = value.value;
  return { ok: true, value: canonicalJson(content) };
}
export function readFingerprintInput(input: unknown): ValidationResult<string> {
  const value = validateMarkReadCommand(input);
  if (!value.ok) return value;
  const { operationId: _, ...content } = value.value;
  return { ok: true, value: canonicalJson(content) };
}
export function validateReactionLookup(
  input: unknown,
): ValidationResult<ReactionLookup> {
  return parsed(() => {
    const v = record(input, [
      'schemaVersion',
      'scope',
      'surface',
      'operationId',
      'targetId',
    ]);
    if (v.schemaVersion !== 2) throw invalid;
    return reactionTarget(v.scope, v.surface, v.operationId, v.targetId);
  });
}
export function validateReactionResult(
  input: unknown,
): ValidationResult<ReactionResult> {
  return parsed(() => {
    if (!input || typeof input !== 'object') throw invalid;
    const status = Object.getOwnPropertyDescriptor(input, 'status');
    if (!status || !('value' in status)) throw invalid;
    const base = ['schemaVersion', 'operationId', 'status'];
    const v = record(
      input,
      status.value === 'committed'
        ? [
            ...base,
            'scope',
            'surface',
            'accessVersion',
            'targetId',
            'aggregate',
          ]
        : status.value === 'rejected'
          ? [...base, 'code']
          : base,
    );
    if (v.schemaVersion !== 2 || !id(v.operationId)) throw invalid;
    if (v.status === 'committed') {
      if (!id(v.accessVersion)) throw invalid;
      const key = reactionTarget(v.scope, v.surface, v.operationId, v.targetId);
      const values = reactions([v.aggregate], key.surface);
      if (values[0]?.targetId !== key.targetId) throw invalid;
      return {
        ...key,
        accessVersion: v.accessVersion,
        status: 'committed',
        aggregate: values[0],
      };
    }
    if (
      v.status === 'rejected' &&
      (v.code === 'NOT_ALLOWED' || v.code === 'INVALID_OPERATION')
    )
      return {
        schemaVersion: 2,
        operationId: v.operationId,
        status: 'rejected',
        code: v.code,
      };
    if (
      v.status === 'pending' ||
      v.status === 'unknown' ||
      v.status === 'expired'
    )
      return { schemaVersion: 2, operationId: v.operationId, status: v.status };
    throw invalid;
  });
}
export function validateConversationSnapshot(
  input: unknown,
): ValidationResult<ConversationSnapshot> {
  return parsed(() => {
    const v = record(input, [
      'schemaVersion',
      'kind',
      'surface',
      'sync',
      'parents',
      'summaries',
      'reactions',
      'read',
      'threadCapability',
      'anchorId',
    ]);
    if (v.schemaVersion !== 2 || v.kind !== 'conversation_snapshot')
      throw invalid;
    const s = surface(v.surface),
      sync = validateSyncSnapshot(v.sync);
    if (!sync.ok) throw invalid;
    if (s.kind === 'thread' && sync.value.page.entries.length > 30)
      throw invalid;
    if (
      !(v.anchorId === null || id(v.anchorId)) ||
      (v.anchorId !== null &&
        !sync.value.page.entries.some((item) => item.entry.id === v.anchorId))
    )
      throw invalid;
    const summary = summaries(v.summaries, s),
      reaction = reactions(v.reactions, s),
      selfRead = read(v.read);
    const capability =
      v.threadCapability === null ? null : threadCapability(v.threadCapability);
    if (
      (s.kind === 'main' && capability !== null) ||
      (s.kind === 'thread' && capability === null)
    )
      throw invalid;
    bindPageMetadata(summary, reaction, sync.value.page.entries, s);
    if (
      sync.value.page.entries.some(
        (row) =>
          row.entry.id === selfRead.firstUnreadEntryId &&
          row.entry.contentState !== 'visible',
      )
    )
      throw invalid;
    if (s.kind === 'thread' && selfRead.firstUnreadEntryId === s.rootId)
      throw invalid;
    return {
      schemaVersion: 2,
      kind: 'conversation_snapshot',
      surface: s,
      sync: sync.value,
      parents: parents(v.parents, sync.value.page.entries, s),
      summaries: summary,
      reactions: reaction,
      read: selfRead,
      threadCapability: capability,
      anchorId: v.anchorId,
    };
  });
}
export function validateConversationPage(
  input: unknown,
): ValidationResult<ConversationPage> {
  return parsed(() => {
    const v = record(input, [
      'schemaVersion',
      'kind',
      'surface',
      'page',
      'parents',
      'summaries',
      'reactions',
    ]);
    if (v.schemaVersion !== 2 || v.kind !== 'conversation_page') throw invalid;
    const s = surface(v.surface),
      page = validateSyncPage(v.page);
    if (
      !page.ok ||
      (s.kind === 'thread' && page.value.page.entries.length > 30)
    )
      throw invalid;
    const summary = summaries(v.summaries, s),
      reaction = reactions(v.reactions, s);
    bindPageMetadata(summary, reaction, page.value.page.entries, s);
    return {
      schemaVersion: 2,
      kind: 'conversation_page',
      surface: s,
      page: page.value,
      parents: parents(v.parents, page.value.page.entries, s),
      summaries: summary,
      reactions: reaction,
    };
  });
}
export function validateConversationFrame(
  input: unknown,
): ValidationResult<ConversationFrame> {
  return parsed(() => {
    if (!input || typeof input !== 'object') throw invalid;
    const kind = Object.getOwnPropertyDescriptor(input, 'kind');
    if (!kind || !('value' in kind)) throw invalid;
    if (kind.value === 'conversation_reset') {
      const r = record(input, ['schemaVersion', 'kind', 'reason']);
      if (
        r.schemaVersion !== 2 ||
        !['gap', 'expired', 'overflow', 'access_changed'].includes(
          r.reason as string,
        )
      )
        throw invalid;
      return {
        schemaVersion: 2,
        kind: 'conversation_reset',
        reason: r.reason as ConversationReset['reason'],
      };
    }
    const v = record(input, [
      'schemaVersion',
      'kind',
      'surface',
      'scope',
      'viewId',
      'accessVersion',
      'base',
      'next',
      'changes',
      'summaries',
      'reactions',
      'read',
      'threadCapability',
    ]);
    if (v.schemaVersion !== 2 || v.kind !== 'conversation_delta') throw invalid;
    const s = surface(v.surface),
      items = array(v.changes, 100),
      clean: unknown[] = [],
      bindings: ParentBinding[] = [];
    for (const item of items) {
      if (!item || typeof item !== 'object') throw invalid;
      const type = Object.getOwnPropertyDescriptor(item, 'type');
      if (!type || !('value' in type)) throw invalid;
      if (type.value === 'remove') {
        const r = record(item, ['type', 'entryId']);
        if (s.kind === 'thread' && r.entryId === s.rootId) throw invalid;
        clean.push(r);
      } else if (type.value === 'upsert') {
        const withCompanion =
          Object.getOwnPropertyDescriptor(item, 'companion') !== undefined;
        const r = record(
          item,
          withCompanion
            ? ['type', 'placement', 'entry', 'parentId', 'companion']
            : ['type', 'placement', 'entry', 'parentId'],
        );
        clean.push(
          withCompanion
            ? {
                type: r.type,
                placement: r.placement,
                entry: r.entry,
                companion: r.companion,
              }
            : { type: r.type, placement: r.placement, entry: r.entry },
        );
        bindings.push({ entryId: '', parentId: r.parentId as string | null });
      } else throw invalid;
    }
    const metadata = summaries(v.summaries, s),
      react = reactions(v.reactions, s),
      currentRead = v.read === null ? null : read(v.read),
      capability =
        v.threadCapability === null
          ? null
          : threadCapability(v.threadCapability);
    if (s.kind === 'main' && capability !== null) throw invalid;
    if (
      items.length === 0 &&
      metadata.length === 0 &&
      react.length === 0 &&
      currentRead === null &&
      capability === null
    )
      throw invalid;
    const inner = validateSyncFrame({
      schemaVersion: 2,
      kind: 'delta',
      scope: v.scope,
      viewId: v.viewId,
      accessVersion: v.accessVersion,
      base: v.base,
      next: v.next,
      changes: clean.length
        ? clean
        : [{ type: 'remove', entryId: 'validation-only' }],
    });
    if (!inner.ok || inner.value.kind !== 'delta') throw invalid;
    let index = 0;
    const changes: ConversationChange[] = items.length
      ? inner.value.changes.map((change) => {
          if (change.type === 'remove') return change;
          const binding = bindings[index++]!;
          const row = change.entry.entry;
          if (s.kind === 'main') {
            if (binding.parentId !== null) throw invalid;
          } else if (
            binding.parentId !== s.rootId ||
            row.id === s.rootId ||
            row.family !== 'comment' ||
            row.audience !== s.audience
          )
            throw invalid;
          return { ...change, parentId: binding.parentId };
        })
      : [];
    return {
      schemaVersion: 2,
      kind: 'conversation_delta',
      surface: s,
      scope: inner.value.scope,
      viewId: inner.value.viewId,
      accessVersion: inner.value.accessVersion,
      base: inner.value.base,
      next: inner.value.next,
      changes,
      summaries: metadata,
      reactions: react,
      read: currentRead,
      threadCapability: capability,
    };
  });
}

const reset = (
  generation: number,
  reason: 'gap' | 'expired' | 'overflow' | 'invalid',
): ConversationState =>
  deepFreeze({ phase: 'reset_required', generation, reason });
const revoked = (generation: number): ConversationState =>
  deepFreeze({ phase: 'revoked', generation });
const sameScope = (a: ReadonlyScope, b: ReadonlyScope) =>
  a.tenantId === b.tenantId &&
  a.subject.type === b.subject.type &&
  a.subject.id === b.subject.id;
function mergeVersioned<T extends { revision: number }>(
  current: readonly T[],
  incoming: readonly T[],
  key: (value: T) => string,
): T[] {
  const output = new Map(current.map((value) => [key(value), value]));
  for (const value of incoming) {
    const old = output.get(key(value));
    if (old && value.revision < old.revision) continue;
    if (
      old &&
      value.revision === old.revision &&
      canonicalJson(old) !== canonicalJson(value)
    )
      throw invalid;
    output.set(key(value), value);
  }
  return [...output.values()];
}
function mergeRead(current: SelfRead, incoming: SelfRead | null): SelfRead {
  if (!incoming || incoming.revision < current.revision) return current;
  if (
    incoming.revision === current.revision &&
    canonicalJson(incoming) !== canonicalJson(current)
  )
    throw invalid;
  return incoming;
}
function mergeCapability(
  current: ThreadCapability | null,
  incoming: ThreadCapability | null,
): ThreadCapability | null {
  if (!incoming) return current;
  if (!current) throw invalid;
  if (incoming.revision < current.revision) return current;
  if (
    incoming.revision === current.revision &&
    canonicalJson(incoming) !== canonicalJson(current)
  )
    throw invalid;
  if (
    current.rootContentState === 'deleted' &&
    incoming.rootContentState === 'visible'
  )
    throw invalid;
  return incoming;
}
function withinBudget(
  state: Extract<ConversationState, { phase: 'live' }>,
): boolean {
  return (
    state.summaries.length <= LIMITS.retainedEntriesMax &&
    state.reactions.length <= LIMITS.retainedEntriesMax &&
    jsonUtf8ByteLength(state) <= LIMITS.retainedDtoBytesMax
  );
}
function suppressed(sync: Extract<SyncState, { phase: 'live' }>): {
  restricted: Set<string>;
  hidden: Set<string>;
} {
  const restricted = new Set<string>(),
    hidden = new Set<string>();
  for (const row of sync.baseline) {
    if (row.entry.contentState !== 'visible') restricted.add(row.entry.id);
    if (row.entry.contentState === 'redacted') hidden.add(row.entry.id);
  }
  for (const item of sync.overlay) {
    if (item.type === 'remove') {
      hidden.add(item.entryId);
      restricted.add(item.entryId);
    } else if (item.entry.entry.contentState !== 'visible') {
      restricted.add(item.entryId);
      if (item.entry.entry.contentState === 'redacted')
        hidden.add(item.entryId);
    }
  }
  return { restricted, hidden };
}
export function initializeConversation(
  input: unknown,
  generation: number,
): ValidationResult<ConversationState> {
  const snapshot = validateConversationSnapshot(input);
  if (!snapshot.ok || !counter(generation)) return fail();
  const sync = initializeSync(snapshot.value.sync, generation);
  if (!sync.ok || sync.value.phase !== 'live') return fail();
  if (
    snapshot.value.read.firstUnreadEntryId !== null &&
    suppressed(sync.value).restricted.has(
      snapshot.value.read.firstUnreadEntryId,
    )
  )
    return fail();
  const state = {
    phase: 'live' as const,
    generation,
    surface: snapshot.value.surface,
    sync: sync.value,
    summaries: snapshot.value.summaries,
    reactions: snapshot.value.reactions,
    read: snapshot.value.read,
    threadCapability: snapshot.value.threadCapability,
    anchorId: snapshot.value.anchorId,
    seen: [],
  };
  if (!withinBudget(state)) return fail();
  return { ok: true, value: deepFreeze(state) };
}
/** Apply body, summary, reaction and self-read updates as one transaction. */
export function applyConversationFrame(
  state: ConversationState,
  input: unknown,
  generation: number,
): ConversationState {
  if (state.phase !== 'live' || state.generation !== generation) return state;
  const parsedFrame = validateConversationFrame(input);
  if (!parsedFrame.ok) return reset(generation, 'invalid');
  const frame = parsedFrame.value;
  if (frame.kind === 'conversation_reset')
    return frame.reason === 'access_changed'
      ? revoked(generation)
      : reset(generation, frame.reason);
  if (
    canonicalJson(frame.surface) !== canonicalJson(state.surface) ||
    !sameScope(frame.scope, state.sync.scope) ||
    frame.viewId !== state.sync.viewId
  )
    return reset(generation, 'gap');
  if (frame.accessVersion !== state.sync.accessVersion)
    return revoked(generation);
  const digest = sha256(canonicalJson(frame));
  const duplicate = state.seen.find(
    (item) => item.base === frame.base && item.next === frame.next,
  );
  if (duplicate)
    return duplicate.digest === digest ? state : reset(generation, 'gap');
  if (
    frame.base !== state.sync.checkpoint ||
    state.seen.some(
      (item) => item.base === frame.base || item.next === frame.next,
    )
  )
    return reset(generation, 'gap');
  const changes: SyncChange[] = frame.changes.map((change) => {
    if (change.type === 'remove') return change;
    const { parentId: _, ...rest } = change;
    return rest;
  });
  const syncFrame: SyncDelta = {
    schemaVersion: 2,
    kind: 'delta',
    scope: frame.scope,
    viewId: frame.viewId,
    accessVersion: frame.accessVersion,
    base: frame.base,
    next: frame.next,
    changes,
  };
  const nextSync = changes.length
    ? applySyncFrame(state.sync, syncFrame, generation)
    : deepFreeze({ ...state.sync, checkpoint: frame.next });
  if (nextSync.phase === 'revoked') return revoked(generation);
  if (nextSync.phase !== 'live') return reset(generation, nextSync.reason);
  try {
    let summary = mergeVersioned(
      state.summaries,
      frame.summaries,
      (item) => item.rootId,
    );
    let reaction = mergeVersioned(
      state.reactions,
      frame.reactions,
      (item) => item.targetId,
    );
    const { restricted, hidden } = suppressed(nextSync);
    const known = new Map<string, SyncEntry | null>(
      nextSync.baseline.map((item) => [item.entry.id, item]),
    );
    for (const item of nextSync.overlay)
      known.set(item.entryId, item.type === 'remove' ? null : item.entry);
    if (
      frame.summaries.some((item) => {
        if (
          state.surface.kind === 'thread' &&
          item.rootId === state.surface.rootId
        )
          return false;
        if (!known.has(item.rootId)) return true;
        const row = known.get(item.rootId);
        return (
          row !== null && row !== undefined && row.entry.family !== 'comment'
        );
      }) ||
      frame.reactions.some((item) => {
        if (!known.has(item.targetId)) return true;
        const row = known.get(item.targetId);
        return (
          row !== null && row !== undefined && row.entry.family !== 'comment'
        );
      })
    )
      return reset(generation, 'gap');
    reaction = reaction.filter((item) => !restricted.has(item.targetId));
    if (state.surface.kind === 'main')
      summary = summary.filter((item) => !hidden.has(item.rootId));
    const nextRead = mergeRead(state.read, frame.read);
    const nextCapability = mergeCapability(
      state.threadCapability,
      frame.threadCapability,
    );
    if (
      state.surface.kind === 'thread' &&
      nextRead.firstUnreadEntryId === state.surface.rootId
    )
      return reset(generation, 'gap');
    if (
      nextRead.firstUnreadEntryId !== null &&
      restricted.has(nextRead.firstUnreadEntryId)
    )
      return reset(generation, 'gap');
    const seen = [
      ...state.seen,
      { base: frame.base, next: frame.next, digest },
    ].slice(-32);
    const updated = {
      ...state,
      sync: nextSync,
      summaries: summary,
      reactions: reaction,
      read: nextRead,
      threadCapability: nextCapability,
      anchorId:
        state.anchorId && hidden.has(state.anchorId) ? null : state.anchorId,
      seen,
    };
    if (!withinBudget(updated)) return reset(generation, 'overflow');
    return deepFreeze(updated);
  } catch {
    return reset(generation, 'gap');
  }
}
/** Paging cannot mutate self-read state; stale cursor/generation responses are ignored. */
export function applyConversationPage(
  state: ConversationState,
  input: unknown,
  generation: number,
  requestedCursor: string,
): ConversationState {
  if (state.phase !== 'live' || state.generation !== generation) return state;
  if (state.sync.nextCursor !== requestedCursor) return state;
  const parsedPage = validateConversationPage(input);
  if (!parsedPage.ok) return reset(generation, 'invalid');
  const page = parsedPage.value;
  if (canonicalJson(page.surface) !== canonicalJson(state.surface))
    return reset(generation, 'gap');
  let nextSync = applySyncPage(
    state.sync,
    page.page,
    generation,
    requestedCursor,
  );
  if (nextSync.phase === 'revoked') return revoked(generation);
  if (nextSync.phase !== 'live') return reset(generation, nextSync.reason);
  if (nextSync === state.sync) return state;
  if (state.surface.kind === 'thread') {
    const previous = new Set(state.sync.baseline.map((item) => item.entry.id));
    const rows = new Map(
      nextSync.baseline.map((item) => [item.entry.id, item]),
    );
    const older = page.page.page.entries.flatMap((item) => {
      const row = rows.get(item.entry.id);
      return !previous.has(item.entry.id) && row ? [row] : [];
    });
    nextSync = deepFreeze({
      ...nextSync,
      baseline: [
        ...older,
        ...nextSync.baseline.filter((item) => previous.has(item.entry.id)),
      ],
    });
  }
  try {
    let summary = mergeVersioned(
      state.summaries,
      page.summaries,
      (item) => item.rootId,
    );
    let reaction = mergeVersioned(
      state.reactions,
      page.reactions,
      (item) => item.targetId,
    );
    const { restricted, hidden } = suppressed(nextSync);
    reaction = reaction.filter((item) => !restricted.has(item.targetId));
    if (state.surface.kind === 'main')
      summary = summary.filter((item) => !hidden.has(item.rootId));
    if (
      state.read.firstUnreadEntryId !== null &&
      restricted.has(state.read.firstUnreadEntryId)
    )
      return reset(generation, 'gap');
    const updated = {
      ...state,
      sync: nextSync,
      summaries: summary,
      reactions: reaction,
    };
    if (!withinBudget(updated)) return reset(generation, 'overflow');
    return deepFreeze(updated);
  } catch {
    return reset(generation, 'gap');
  }
}
export function visibleConversation(
  state: ConversationState,
): ConversationView | null {
  if (state.phase !== 'live') return null;
  const view = visibleSyncRows(state.sync);
  if (!view) return null;
  return deepFreeze({
    surface: state.surface,
    ...view,
    summaries: state.summaries,
    reactions: state.reactions,
    read: state.read,
    threadCapability: state.threadCapability,
    anchorId: state.anchorId,
  });
}
/** Local controller can combine authorized IDs and bytes across open surfaces. */
export function conversationUsage(
  state: ConversationState,
): Readonly<{ entryIds: readonly string[]; bytes: number }> {
  if (state.phase !== 'live')
    return Object.freeze({ entryIds: Object.freeze([]), bytes: 0 });
  const ids = new Set([
    ...state.sync.baseline.map((row) => row.entry.id),
    ...state.sync.overlay.map((row) => row.entryId),
  ]);
  return deepFreeze({ entryIds: [...ids], bytes: jsonUtf8ByteLength(state) });
}
