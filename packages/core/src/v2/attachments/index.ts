/** Optional M3 contracts. All authorization and upload inspection belong to the host. */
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
import { validateRichBody, type RichBody } from '../rich/index.js';

export const ATTACHMENT_POLICY = Object.freeze({
  maxFiles: 5,
  maxFileBytes: 10485760,
  maxTotalBytes: 26214400,
  maxCandidates: 20,
  maxMentions: 20,
} as const);
export const ATTACHMENT_MIME_TYPES = Object.freeze([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'text/plain',
] as const);
export type AttachmentMime = (typeof ATTACHMENT_MIME_TYPES)[number];
export type FileMetadata = Readonly<{
  name: string;
  mimeType: AttachmentMime;
  size: number;
}>;
export type AttachmentContext = Readonly<{
  schemaVersion: 2;
  scope: ReadonlyScope;
  audience: Audience;
}>;
export type UploadCreate = AttachmentContext & Readonly<{ file: FileMetadata }>;
export type UploadRequest = AttachmentContext & Readonly<{ uploadId: string }>;
export type UploadStateRequest = UploadRequest;
export type UploadCancelRequest = UploadRequest;
export type UploadState = AttachmentContext &
  Readonly<
    | {
        uploadId: string;
        status:
          | 'awaiting_upload'
          | 'scanning'
          | 'rejected'
          | 'cancelled'
          | 'expired';
      }
    | { uploadId: string; status: 'ready'; file: FileMetadata }
  >;
export type DownloadRequest = Readonly<{
  schemaVersion: 2;
  scope: ReadonlyScope;
  entryId: string;
  attachmentId: string;
}>;
export type MentionCandidateRequest = AttachmentContext &
  Readonly<{ query: string }>;
export type MentionCandidateResponse = AttachmentContext &
  Readonly<{
    accessVersion: string;
    candidates: readonly Readonly<{ userId: string; label: string }>[];
  }>;
export type Mention = Readonly<{
  userId: string;
  label: string;
  start: number;
  end: number;
}>;
export type AttachmentRef = FileMetadata & Readonly<{ uploadId: string }>;
export type AttachmentView = FileMetadata & Readonly<{ attachmentId: string }>;
export type AnnotatedBody =
  | Readonly<{ format: 'plain'; text: string }>
  | RichBody;
export type AttachmentSubmission = AttachmentContext &
  Readonly<{
    submissionId: string;
    body: AnnotatedBody;
    attachments: readonly AttachmentRef[];
    mentions: readonly Mention[];
  }>;
export type AttachmentProjection = Readonly<{
  schemaVersion: 2;
  scope: ReadonlyScope;
  entryId: string;
  accessVersion: string;
  body: AnnotatedBody;
  attachments: readonly AttachmentView[];
  mentions: readonly Mention[];
}>;

type Obj = Record<string, unknown>;
const invalidInput = Symbol('invalid attachment input');
const failure = (): ValidationResult<never> => ({
  ok: false,
  issues: Object.freeze([Object.freeze({ path: '', code: 'TYPE' as const })]),
});
function copy(
  value: unknown,
  depth = 0,
  budget = { nodes: 10000, bytes: LIMITS.entryBytesMax },
): unknown {
  if (--budget.nodes < 0 || --budget.bytes < 0 || depth > 16)
    throw invalidInput;
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw invalidInput;
    return value;
  }
  if (typeof value === 'string') {
    if (
      !hasOnlyValidUnicode(value) ||
      (budget.bytes -= utf8ByteLength(value)) < 0
    )
      throw invalidInput;
    return value;
  }
  if (typeof value !== 'object') throw invalidInput;
  const proto = Object.getPrototypeOf(value);
  const descriptors: Record<string, PropertyDescriptor> =
    Object.getOwnPropertyDescriptors(value);
  if (Array.isArray(value)) {
    const size: unknown = descriptors.length?.value;
    if (
      proto !== Array.prototype ||
      typeof size !== 'number' ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > 4096 ||
      Reflect.ownKeys(descriptors).length !== size + 1
    )
      throw invalidInput;
    return Array.from({ length: size }, (_, i) => {
      const d = descriptors[String(i)];
      if (!d || !('value' in d) || !d.enumerable) throw invalidInput;
      return copy(d.value, depth + 1, budget);
    });
  }
  if (proto !== Object.prototype && proto !== null) throw invalidInput;
  const out: Obj = Object.create(null);
  for (const key of Reflect.ownKeys(descriptors)) {
    if (
      typeof key !== 'string' ||
      UNSAFE_KEYS.has(key) ||
      !hasOnlyValidUnicode(key) ||
      (budget.bytes -= utf8ByteLength(key)) < 0
    )
      throw invalidInput;
    const d = descriptors[key]!;
    if (!('value' in d) || !d.enumerable) throw invalidInput;
    out[key] = copy(d.value, depth + 1, budget);
  }
  return out;
}
function run<T>(
  input: unknown,
  parse: (value: unknown) => T,
): ValidationResult<T> {
  try {
    const snapshot = copy(input);
    if (jsonUtf8ByteLength(snapshot) > LIMITS.entryBytesMax) throw invalidInput;
    return { ok: true, value: deepFreeze(parse(snapshot)) };
  } catch {
    return failure();
  }
}
function fields(v: unknown, keys: string[]): v is Obj {
  return (
    typeof v === 'object' &&
    v !== null &&
    !Array.isArray(v) &&
    keys.every((k) => Object.hasOwn(v, k)) &&
    Object.keys(v).every((k) => keys.includes(k))
  );
}
const id = (v: unknown): v is string =>
  typeof v === 'string' &&
  v.length > 0 &&
  [...v].length <= LIMITS.identifierCharsMax &&
  !hasControlCharacters(v);
const scope = (v: unknown): v is ReadonlyScope =>
  fields(v, ['tenantId', 'subject']) &&
  id(v.tenantId) &&
  fields(v.subject, ['type', 'id']) &&
  id(v.subject.type) &&
  id(v.subject.id);
const audience = (v: unknown): v is Audience =>
  v === 'participants' || v === 'internal';
function context(v: Obj): boolean {
  return v.schemaVersion === 2 && scope(v.scope) && audience(v.audience);
}
function label(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    v.length > 0 &&
    [...v].length <= 256 &&
    !hasControlCharacters(v) &&
    !/[\r\n]/u.test(v)
  );
}
function metadata(
  v: unknown,
  idKey?: 'uploadId' | 'attachmentId',
): v is FileMetadata {
  const keys = ['name', 'mimeType', 'size', ...(idKey ? [idKey] : [])];
  return (
    fields(v, keys) &&
    (!idKey || id(v[idKey])) &&
    typeof v.name === 'string' &&
    v.name.length > 0 &&
    [...v.name].length <= 255 &&
    !hasControlCharacters(v.name) &&
    !/[\\/]/u.test(v.name) &&
    v.name !== '.' &&
    v.name !== '..' &&
    ATTACHMENT_MIME_TYPES.includes(v.mimeType as AttachmentMime) &&
    Number.isSafeInteger(v.size) &&
    (v.size as number) >= 0 &&
    (v.size as number) <= ATTACHMENT_POLICY.maxFileBytes
  );
}
function attachmentList(v: unknown, key: 'uploadId' | 'attachmentId'): boolean {
  if (!Array.isArray(v) || v.length > ATTACHMENT_POLICY.maxFiles) return false;
  const seen = new Set<string>();
  let bytes = 0;
  for (const f of v) {
    if (!metadata(f, key)) return false;
    const record = f as FileMetadata & Record<typeof key, string>;
    if (seen.has(record[key])) return false;
    seen.add(record[key]);
    bytes += record.size;
  }
  return bytes <= ATTACHMENT_POLICY.maxTotalBytes;
}
function parseBody(v: unknown): { body: AnnotatedBody; text: string } {
  if (
    fields(v, ['format', 'text']) &&
    v.format === 'plain' &&
    typeof v.text === 'string' &&
    !v.text.includes('\r') &&
    utf8ByteLength(v.text) <= LIMITS.plainTextBytesMax
  )
    return { body: { format: 'plain', text: v.text }, text: v.text };
  const rich = validateRichBody(v);
  if (!rich.ok) throw invalidInput;
  return { body: rich.value, text: rich.value.plainText };
}
function mentions(v: unknown, text: string): boolean {
  if (!Array.isArray(v) || v.length > ATTACHMENT_POLICY.maxMentions)
    return false;
  const points = [...text];
  let last = 0;
  for (const mention of v) {
    if (
      !fields(mention, ['userId', 'label', 'start', 'end']) ||
      !id(mention.userId) ||
      !label(mention.label) ||
      !Number.isSafeInteger(mention.start) ||
      !Number.isSafeInteger(mention.end)
    )
      return false;
    const start = mention.start as number,
      end = mention.end as number;
    if (
      start < last ||
      end <= start ||
      end > points.length ||
      points.slice(start, end).join('') !== `@${mention.label}`
    )
      return false;
    last = end;
  }
  return true;
}
export function validateUploadCreate(
  input: unknown,
): ValidationResult<UploadCreate> {
  return run(input, (v) => {
    if (
      !fields(v, ['schemaVersion', 'scope', 'audience', 'file']) ||
      !context(v) ||
      !metadata(v.file)
    )
      throw invalidInput;
    return v as UploadCreate;
  });
}
export function validateUploadRequest(
  input: unknown,
): ValidationResult<UploadRequest> {
  return run(input, (v) => {
    if (
      !fields(v, ['schemaVersion', 'scope', 'audience', 'uploadId']) ||
      !context(v) ||
      !id(v.uploadId)
    )
      throw invalidInput;
    return v as UploadRequest;
  });
}
export function validateUploadStateRequest(
  input: unknown,
): ValidationResult<UploadStateRequest> {
  return validateUploadRequest(input);
}
export function validateUploadCancelRequest(
  input: unknown,
): ValidationResult<UploadCancelRequest> {
  return validateUploadRequest(input);
}
export function validateUploadState(
  input: unknown,
): ValidationResult<UploadState> {
  return run(input, (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw invalidInput;
    const record = v as Obj;
    const ready = record.status === 'ready';
    if (
      !fields(v, [
        'schemaVersion',
        'scope',
        'audience',
        'uploadId',
        'status',
        ...(ready ? ['file'] : []),
      ]) ||
      !context(v) ||
      !id(v.uploadId) ||
      ![
        'awaiting_upload',
        'scanning',
        'ready',
        'rejected',
        'cancelled',
        'expired',
      ].includes(v.status as string) ||
      (ready && !metadata(v.file))
    )
      throw invalidInput;
    return v as UploadState;
  });
}
export function validateDownloadRequest(
  input: unknown,
): ValidationResult<DownloadRequest> {
  return run(input, (v) => {
    if (
      !fields(v, ['schemaVersion', 'scope', 'entryId', 'attachmentId']) ||
      v.schemaVersion !== 2 ||
      !scope(v.scope) ||
      !id(v.entryId) ||
      !id(v.attachmentId)
    )
      throw invalidInput;
    return v as DownloadRequest;
  });
}
export function validateMentionCandidateRequest(
  input: unknown,
): ValidationResult<MentionCandidateRequest> {
  return run(input, (v) => {
    if (
      !fields(v, ['schemaVersion', 'scope', 'audience', 'query']) ||
      !context(v) ||
      typeof v.query !== 'string' ||
      [...v.query].length > 80 ||
      utf8ByteLength(v.query) > 320 ||
      hasControlCharacters(v.query)
    )
      throw invalidInput;
    return v as MentionCandidateRequest;
  });
}
export function validateMentionCandidateResponse(
  input: unknown,
): ValidationResult<MentionCandidateResponse> {
  return run(input, (v) => {
    if (
      !fields(v, [
        'schemaVersion',
        'scope',
        'audience',
        'accessVersion',
        'candidates',
      ]) ||
      !context(v) ||
      !id(v.accessVersion) ||
      !Array.isArray(v.candidates) ||
      v.candidates.length > ATTACHMENT_POLICY.maxCandidates
    )
      throw invalidInput;
    const ids = new Set<string>();
    for (const c of v.candidates) {
      if (
        !fields(c, ['userId', 'label']) ||
        !id(c.userId) ||
        !label(c.label) ||
        ids.has(c.userId)
      )
        throw invalidInput;
      ids.add(c.userId);
    }
    return v as MentionCandidateResponse;
  });
}
export function validateAttachmentSubmission(
  input: unknown,
): ValidationResult<AttachmentSubmission> {
  return run(input, (v) => {
    if (
      !fields(v, [
        'schemaVersion',
        'scope',
        'audience',
        'submissionId',
        'body',
        'attachments',
        'mentions',
      ]) ||
      !context(v) ||
      !id(v.submissionId) ||
      !attachmentList(v.attachments, 'uploadId')
    )
      throw invalidInput;
    const parsed = parseBody(v.body);
    if (
      (!parsed.text.trim() && (v.attachments as unknown[]).length === 0) ||
      !mentions(v.mentions, parsed.text)
    )
      throw invalidInput;
    return { ...v, body: parsed.body } as AttachmentSubmission;
  });
}
export function validateAttachmentProjection(
  input: unknown,
): ValidationResult<AttachmentProjection> {
  return run(input, (v) => {
    if (
      !fields(v, [
        'schemaVersion',
        'scope',
        'entryId',
        'accessVersion',
        'body',
        'attachments',
        'mentions',
      ]) ||
      v.schemaVersion !== 2 ||
      !scope(v.scope) ||
      !id(v.entryId) ||
      !id(v.accessVersion) ||
      !attachmentList(v.attachments, 'attachmentId')
    )
      throw invalidInput;
    const parsed = parseBody(v.body);
    if (
      (!parsed.text.trim() && (v.attachments as unknown[]).length === 0) ||
      !mentions(v.mentions, parsed.text)
    )
      throw invalidInput;
    return { ...v, body: parsed.body } as AttachmentProjection;
  });
}
/** Host binds canonical contents to the authenticated tenant/actor/submissionId ledger key. */
export function attachmentFingerprintInput(
  input: unknown,
): ValidationResult<string> {
  const result = validateAttachmentSubmission(input);
  if (!result.ok) return result;
  const {
    scope: scopeValue,
    audience: audienceValue,
    body,
    attachments,
    mentions: annotations,
  } = result.value;
  return {
    ok: true,
    value: canonicalJson({
      scope: scopeValue,
      audience: audienceValue,
      body,
      attachments,
      mentions: annotations,
    }),
  };
}
