/** M4 opt-in edit wire contracts. The authenticated principal comes from the host. */
import type { Audience, ReadonlyScope, ValidationResult } from '../../model.js';
import { LIMITS } from '../../model.js';
import {
  UNSAFE_KEYS,
  canonicalJson,
  deepFreeze,
  hasControlCharacters,
  hasOnlyValidUnicode,
  jsonUtf8ByteLength,
  utf8ByteLength,
} from '../../internal/json.js';
import {
  validateAttachmentProjection,
  validateAttachmentSubmission,
  type AnnotatedBody,
  type AttachmentView,
  type FileMetadata,
  type Mention,
} from '../attachments/index.js';

export type EditAttachment = Readonly<
  (
    | { kind: 'existing'; attachmentId: string }
    | { kind: 'upload'; uploadId: string }
  ) &
    FileMetadata
>;
export type EditCommand = Readonly<
  {
    schemaVersion: 2;
    scope: ReadonlyScope;
    operationId: string;
    targetId: string;
    expectedWriteRevision: string;
    audience: Audience;
  } & (
    | {
        action: 'edit';
        body: AnnotatedBody;
        attachments: readonly EditAttachment[];
        mentions: readonly Mention[];
      }
    | { action: 'delete'; reason?: string }
  )
>;
export type EditableFormat = Readonly<
  | { format: 'plain' }
  | { format: 'structured'; codec: 'timelinekit.richtext'; formatVersion: 1 }
>;
export type UnsupportedBody = Readonly<{
  format: 'unsupported';
  codec: string;
  formatVersion: number;
  plainText: string;
}>;
export type EditCapabilities = Readonly<{
  edit: boolean;
  delete: boolean;
  requiresDeleteReason: boolean;
  editableFormats: readonly EditableFormat[];
}>;
export type EditProjection = Readonly<
  {
    schemaVersion: 2;
    scope: ReadonlyScope;
    accessVersion: string;
    entryId: string;
    /** Monotonic display revision, when provided by the host. */
    projectionVersion?: number;
  } & (
    | {
        contentState: 'visible';
        writeRevision: string;
        audience: Audience;
        editedAt: string | null;
        body: AnnotatedBody | UnsupportedBody;
        attachments: readonly AttachmentView[];
        mentions: readonly Mention[];
        capabilities: EditCapabilities;
      }
    | {
        contentState: 'deleted' | 'redacted';
        writeRevision: null;
        capabilities: Readonly<{
          edit: false;
          delete: false;
          requiresDeleteReason: false;
          editableFormats: readonly [];
        }>;
      }
  )
>;

type Obj = Record<string, unknown>;
const invalid = Symbol('invalid edit contract');
const failure = (): ValidationResult<never> => ({
  ok: false,
  issues: Object.freeze([Object.freeze({ path: '', code: 'TYPE' as const })]),
});
function copy(
  value: unknown,
  depth = 0,
  budget = { nodes: 10000, bytes: LIMITS.entryBytesMax },
): unknown {
  if (--budget.nodes < 0 || --budget.bytes < 0 || depth > 16) throw invalid;
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw invalid;
    return value;
  }
  if (typeof value === 'string') {
    if (
      !hasOnlyValidUnicode(value) ||
      (budget.bytes -= utf8ByteLength(value)) < 0
    )
      throw invalid;
    return value;
  }
  if (typeof value !== 'object') throw invalid;
  const prototype = Object.getPrototypeOf(value);
  const descriptors: Record<string, PropertyDescriptor> =
    Object.getOwnPropertyDescriptors(value);
  if (Array.isArray(value)) {
    const size: unknown = descriptors.length?.value;
    if (
      prototype !== Array.prototype ||
      typeof size !== 'number' ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > 4096 ||
      Reflect.ownKeys(descriptors).length !== size + 1
    )
      throw invalid;
    return Array.from({ length: size }, (_, i) => {
      const d = descriptors[String(i)];
      if (!d || !('value' in d) || !d.enumerable) throw invalid;
      return copy(d.value, depth + 1, budget);
    });
  }
  if (prototype !== Object.prototype && prototype !== null) throw invalid;
  const result: Obj = Object.create(null);
  for (const key of Reflect.ownKeys(descriptors)) {
    if (
      typeof key !== 'string' ||
      UNSAFE_KEYS.has(key) ||
      !hasOnlyValidUnicode(key) ||
      (budget.bytes -= utf8ByteLength(key)) < 0
    )
      throw invalid;
    const d = descriptors[key]!;
    if (!('value' in d) || !d.enumerable) throw invalid;
    result[key] = copy(d.value, depth + 1, budget);
  }
  return result;
}
function run<T>(input: unknown, parse: (v: unknown) => T): ValidationResult<T> {
  try {
    const snapshot = copy(input);
    if (jsonUtf8ByteLength(snapshot) > LIMITS.entryBytesMax) throw invalid;
    return { ok: true, value: deepFreeze(parse(snapshot)) };
  } catch {
    return failure();
  }
}
function fields(
  value: unknown,
  keys: string[],
  optional: string[] = [],
): value is Obj {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    keys.every((k) => Object.hasOwn(value, k)) &&
    Object.keys(value).every((k) => keys.includes(k) || optional.includes(k))
  );
}
const id = (v: unknown): v is string =>
  typeof v === 'string' &&
  v.length > 0 &&
  [...v].length <= LIMITS.identifierCharsMax &&
  !hasControlCharacters(v);
function timestamp(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?Z$/.exec(
      value,
    );
  if (!match) return false;
  const year = Number(match[1]),
    month = Number(match[2]),
    day = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= (days[month - 1] ?? 0) &&
    Number(match[4]) <= 23 &&
    Number(match[5]) <= 59 &&
    Number(match[6]) <= 59
  );
}
const scope = (v: unknown): v is ReadonlyScope =>
  fields(v, ['tenantId', 'subject']) &&
  id(v.tenantId) &&
  fields(v.subject, ['type', 'id']) &&
  id(v.subject.type) &&
  id(v.subject.id);
function parseAttachments(value: unknown): {
  original: readonly EditAttachment[];
  converted: unknown[];
} {
  if (!Array.isArray(value) || value.length > 5) throw invalid;
  const seen = new Set<string>();
  const converted = value.map((v, index) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw invalid;
    const obj = v as Obj;
    const key =
      obj.kind === 'existing'
        ? 'attachmentId'
        : obj.kind === 'upload'
          ? 'uploadId'
          : null;
    if (
      !key ||
      !fields(obj, ['kind', key, 'name', 'mimeType', 'size']) ||
      !id(obj[key])
    )
      throw invalid;
    const stable = `${obj.kind}:${obj[key]}`;
    if (seen.has(stable)) throw invalid;
    seen.add(stable);
    return {
      uploadId: String(index),
      name: obj.name,
      mimeType: obj.mimeType,
      size: obj.size,
    };
  });
  return { original: value as EditAttachment[], converted };
}
export function validateEditCommand(
  input: unknown,
): ValidationResult<EditCommand> {
  return run(input, (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw invalid;
    const record = v as Obj;
    const base = [
      'schemaVersion',
      'scope',
      'operationId',
      'targetId',
      'expectedWriteRevision',
      'audience',
      'action',
    ];
    if (record.action === 'delete') {
      if (
        !fields(v, base, ['reason']) ||
        v.schemaVersion !== 2 ||
        !scope(v.scope) ||
        !id(v.operationId) ||
        !id(v.targetId) ||
        !id(v.expectedWriteRevision) ||
        (v.audience !== 'participants' && v.audience !== 'internal')
      )
        throw invalid;
      if (
        Object.hasOwn(v, 'reason') &&
        (typeof v.reason !== 'string' ||
          [...v.reason].length > 1000 ||
          utf8ByteLength(v.reason) > 4096 ||
          !v.reason.trim())
      )
        throw invalid;
      return v as EditCommand;
    }
    if (
      !fields(v, [...base, 'body', 'attachments', 'mentions']) ||
      v.schemaVersion !== 2 ||
      v.action !== 'edit' ||
      !scope(v.scope) ||
      !id(v.operationId) ||
      !id(v.targetId) ||
      !id(v.expectedWriteRevision) ||
      (v.audience !== 'participants' && v.audience !== 'internal')
    )
      throw invalid;
    const files = parseAttachments(v.attachments);
    const parsed = validateAttachmentSubmission({
      schemaVersion: 2,
      scope: v.scope,
      submissionId: v.operationId,
      audience: v.audience,
      body: v.body,
      attachments: files.converted,
      mentions: v.mentions,
    });
    if (!parsed.ok) throw invalid;
    return {
      ...v,
      body: parsed.value.body,
      attachments: files.original,
      mentions: parsed.value.mentions,
    } as EditCommand;
  });
}
/** Stable content only. Host binds authenticated actor and operation ID in its ledger. */
export function editFingerprintInput(input: unknown): ValidationResult<string> {
  const result = validateEditCommand(input);
  if (!result.ok) return result;
  const { operationId: _, ...contents } = result.value;
  return { ok: true, value: canonicalJson(contents) };
}
export function validateEditProjection(
  input: unknown,
): ValidationResult<EditProjection> {
  return run(input, (v) => {
    const base = [
      'schemaVersion',
      'scope',
      'accessVersion',
      'entryId',
      'contentState',
      'writeRevision',
      'capabilities',
    ];
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw invalid;
    const obj = v as Obj;
    const visible = obj.contentState === 'visible';
    if (
      !fields(
        v,
        visible
          ? [...base, 'audience', 'editedAt', 'body', 'attachments', 'mentions']
          : base,
        ['projectionVersion'],
      ) ||
      v.schemaVersion !== 2 ||
      !scope(v.scope) ||
      !id(v.accessVersion) ||
      !id(v.entryId) ||
      (Object.hasOwn(v, 'projectionVersion') &&
        (typeof v.projectionVersion !== 'number' ||
          !Number.isSafeInteger(v.projectionVersion) ||
          v.projectionVersion < 1)) ||
      !fields(v.capabilities, [
        'edit',
        'delete',
        'requiresDeleteReason',
        'editableFormats',
      ]) ||
      typeof v.capabilities.edit !== 'boolean' ||
      typeof v.capabilities.delete !== 'boolean' ||
      typeof v.capabilities.requiresDeleteReason !== 'boolean' ||
      (v.capabilities.requiresDeleteReason && !v.capabilities.delete) ||
      !Array.isArray(v.capabilities.editableFormats) ||
      v.capabilities.editableFormats.length > 2
    )
      throw invalid;
    const formats = new Set<string>();
    for (const f of v.capabilities.editableFormats) {
      let key: string;
      if (fields(f, ['format']) && f.format === 'plain') key = 'plain';
      else if (
        fields(f, ['format', 'codec', 'formatVersion']) &&
        f.format === 'structured' &&
        f.codec === 'timelinekit.richtext' &&
        f.formatVersion === 1
      )
        key = 'rich';
      else throw invalid;
      if (formats.has(key)) throw invalid;
      formats.add(key);
    }
    if (!visible) {
      if (
        (v.contentState !== 'deleted' && v.contentState !== 'redacted') ||
        v.writeRevision !== null ||
        v.capabilities.edit ||
        v.capabilities.delete ||
        formats.size
      )
        throw invalid;
      return v as EditProjection;
    }
    if (
      !id(v.writeRevision) ||
      (v.audience !== 'participants' && v.audience !== 'internal') ||
      !(v.editedAt === null || timestamp(v.editedAt))
    )
      throw invalid;
    const unsupportedBody =
      fields(v.body, ['format', 'codec', 'formatVersion', 'plainText']) &&
      v.body.format === 'unsupported'
        ? v.body
        : null;
    const unsupported = unsupportedBody !== null;
    if (
      unsupportedBody &&
      (!id(unsupportedBody.codec) ||
        !Number.isSafeInteger(unsupportedBody.formatVersion) ||
        (unsupportedBody.formatVersion as number) < 0 ||
        typeof unsupportedBody.plainText !== 'string' ||
        utf8ByteLength(unsupportedBody.plainText) > LIMITS.plainTextBytesMax ||
        v.capabilities.edit ||
        formats.size)
    )
      throw invalid;
    const body = unsupportedBody
      ? { format: 'plain', text: unsupportedBody.plainText }
      : v.body;
    const plain = validateAttachmentProjection({
      schemaVersion: 2,
      scope: v.scope,
      entryId: v.entryId,
      accessVersion: v.accessVersion,
      body,
      attachments: v.attachments,
      mentions: v.mentions,
    });
    const emptyUnsupported =
      unsupported &&
      unsupportedBody &&
      typeof unsupportedBody.plainText === 'string' &&
      !unsupportedBody.plainText.trim() &&
      Array.isArray(v.attachments) &&
      v.attachments.length === 0 &&
      Array.isArray(v.mentions) &&
      v.mentions.length === 0;
    if (!plain.ok && !emptyUnsupported) throw invalid;
    const currentFormat = unsupported
      ? 'unsupported'
      : fields(body, ['format', 'text']) && body.format === 'plain'
        ? 'plain'
        : 'rich';
    if (
      v.capabilities.edit
        ? formats.size !== 1 || !formats.has(currentFormat)
        : formats.size !== 0
    )
      throw invalid;
    return {
      ...v,
      body: unsupported ? v.body : plain.ok ? plain.value.body : v.body,
      attachments: plain.ok ? plain.value.attachments : v.attachments,
      mentions: plain.ok ? plain.value.mentions : v.mentions,
    } as EditProjection;
  });
}
