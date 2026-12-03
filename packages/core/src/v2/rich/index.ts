/** Optional, versioned rich-text wire contract. No editor or DOM dependency. */
import type {
  Audience,
  ReadonlyScope,
  ReadonlySubmissionStatus,
  ValidationResult,
} from '../../model.js';
import { LIMITS } from '../../model.js';
import { validateSubmissionStatus } from '../../validate.js';
import {
  UNSAFE_KEYS,
  canonicalJson,
  deepFreeze,
  hasControlCharacters,
  hasOnlyValidUnicode,
  jsonUtf8ByteLength,
  utf8ByteLength,
} from '../../internal/json.js';

// URL is a standard runtime global in the supported Node and browser hosts;
// declaring its minimal surface keeps the pure build independent of DOM types.
declare const URL: {
  new (input: string): {
    protocol: string;
    username: string;
    password: string;
    hostname: string;
    href: string;
  };
};

export const RICH_CODEC = 'timelinekit.richtext' as const;
export const RICH_FORMAT_VERSION = 1 as const;
export type RichMark = Readonly<
  { type: 'bold' | 'italic' } | { type: 'link'; href: string }
>;
export type RichInline = Readonly<
  { type: 'text'; text: string; marks: readonly RichMark[] } | { type: 'break' }
>;
export type RichParagraph = Readonly<{
  type: 'paragraph';
  children: readonly RichInline[];
}>;
export type RichBlock =
  | RichParagraph
  | Readonly<{ type: 'bulletList'; items: readonly RichParagraph[] }>;
export type RichData = Readonly<{ blocks: readonly RichBlock[] }>;
export type RichBody = Readonly<{
  format: 'structured';
  codec: typeof RICH_CODEC;
  formatVersion: 1;
  data: RichData;
  plainText: string;
}>;
export type RichSubmission = Readonly<{
  schemaVersion: 2;
  scope: ReadonlyScope;
  submissionId: string;
  audience: Audience;
  body: RichBody;
}>;
export type RichLookup = Readonly<{
  schemaVersion: 2;
  scope: ReadonlyScope;
  submissionId: string;
}>;
export type RichSubmissionStatus = Readonly<{
  schemaVersion: 2;
  status: ReadonlySubmissionStatus;
}>;
export type RichCodec = Readonly<{ codec: string; formatVersion: number }>;
export type RichCapabilities = Readonly<{
  schemaVersion: 2;
  scope: ReadonlyScope;
  accessVersion: string;
  audiences: readonly Readonly<{
    audience: Audience;
    readable: readonly RichCodec[];
    writable: readonly RichCodec[];
  }>[];
}>;
export type RichDisplay = Readonly<
  { mode: 'rich'; body: RichBody } | { mode: 'plain'; plainText: string }
>;

const invalidInput = Symbol('invalid rich input');
const failure = (): ValidationResult<never> => ({
  ok: false,
  issues: Object.freeze([Object.freeze({ path: '', code: 'TYPE' as const })]),
});
type Obj = Record<string, unknown>;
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
  const result: Obj = Object.create(null);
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
    result[key] = copy(d.value, depth + 1, budget);
  }
  return result;
}
function fields(value: unknown, keys: string[]): value is Obj {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    keys.every((k) => Object.hasOwn(value, k)) &&
    Object.keys(value).every((k) => keys.includes(k))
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
const validAudience = (v: unknown): v is Audience =>
  v === 'participants' || v === 'internal';
function run<T>(input: unknown, parse: (v: unknown) => T): ValidationResult<T> {
  try {
    const snapshot = copy(input);
    if (jsonUtf8ByteLength(snapshot) > LIMITS.entryBytesMax) throw invalidInput;
    return { ok: true, value: deepFreeze(parse(snapshot)) };
  } catch {
    return failure();
  }
}
/** Return the standard serialized HTTPS URL, excluding ambiguous or unsafe inputs. */
function safeHref(href: unknown): string | null {
  if (
    typeof href !== 'string' ||
    utf8ByteLength(href) > 2048 ||
    /[\s\u0000-\u001f\u007f\\]/u.test(href) ||
    /%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(href) ||
    /%(?![0-9a-f]{2})/i.test(href) ||
    !/^https:\/\//i.test(href) ||
    /^https:\/\/[^/?#]*@/i.test(href)
  )
    return null;
  try {
    const url = new URL(href);
    if (
      url.protocol !== 'https:' ||
      !url.hostname ||
      url.username ||
      url.password ||
      utf8ByteLength(url.href) > 2048
    )
      return null;
    return url.href;
  } catch {
    return null;
  }
}
function parseData(value: unknown): RichBody {
  if (
    !fields(value, ['blocks']) ||
    !Array.isArray(value.blocks) ||
    value.blocks.length === 0 ||
    value.blocks.length > 1024
  )
    throw invalidInput;
  let count = 0;
  function paragraph(v: unknown): { paragraph: RichParagraph; text: string } {
    if (
      !fields(v, ['type', 'children']) ||
      v.type !== 'paragraph' ||
      !Array.isArray(v.children) ||
      v.children.length > 4096
    )
      throw invalidInput;
    const children: RichInline[] = [];
    let text = '';
    for (const inline of v.children) {
      if (++count > 4096) throw invalidInput;
      if (fields(inline, ['type']) && inline.type === 'break') {
        children.push({ type: 'break' });
        text += '\n';
        continue;
      }
      if (
        !fields(inline, ['type', 'text', 'marks']) ||
        inline.type !== 'text' ||
        typeof inline.text !== 'string' ||
        inline.text.length === 0 ||
        /[\r\n]/u.test(inline.text) ||
        !Array.isArray(inline.marks) ||
        inline.marks.length > 3
      )
        throw invalidInput;
      const marks: RichMark[] = [];
      const seen = new Set<string>();
      for (const mark of inline.marks) {
        if (
          !mark ||
          typeof mark !== 'object' ||
          !('type' in mark) ||
          typeof mark.type !== 'string' ||
          seen.has(mark.type)
        )
          throw invalidInput;
        seen.add(mark.type);
        if (
          fields(mark, ['type']) &&
          (mark.type === 'bold' || mark.type === 'italic')
        )
          marks.push({ type: mark.type });
        else if (fields(mark, ['type', 'href']) && mark.type === 'link') {
          const href = safeHref(mark.href);
          if (href === null) throw invalidInput;
          marks.push({ type: 'link', href });
        } else throw invalidInput;
      }
      const order = { bold: 0, italic: 1, link: 2 };
      marks.sort((a, b) => order[a.type] - order[b.type]);
      children.push({ type: 'text', text: inline.text, marks });
      text += inline.text;
    }
    return { paragraph: { type: 'paragraph', children }, text };
  }
  const blocks: RichBlock[] = [];
  const lines: string[] = [];
  for (const block of value.blocks) {
    if (
      fields(block, ['type', 'items']) &&
      block.type === 'bulletList' &&
      Array.isArray(block.items) &&
      block.items.length > 0 &&
      block.items.length <= 1024
    ) {
      const items = block.items.map(paragraph);
      blocks.push({
        type: 'bulletList',
        items: items.map((item) => item.paragraph),
      });
      lines.push(items.map((item) => item.text).join('\n'));
    } else {
      const item = paragraph(block);
      blocks.push(item.paragraph);
      lines.push(item.text);
    }
  }
  const data: RichData = { blocks };
  const plainText = lines.join('\n');
  if (
    jsonUtf8ByteLength(data) > 32768 ||
    utf8ByteLength(plainText) > LIMITS.plainTextBytesMax ||
    plainText.trim().length === 0
  )
    throw invalidInput;
  return {
    format: 'structured',
    codec: RICH_CODEC,
    formatVersion: 1,
    data,
    plainText,
  };
}
/** Produces a canonical immutable snapshot; mark order is normalized. */
export function normalizeRichData(input: unknown): ValidationResult<RichBody> {
  return run(input, parseData);
}
function parseBody(v: unknown): RichBody {
  if (
    !fields(v, ['format', 'codec', 'formatVersion', 'data', 'plainText']) ||
    v.format !== 'structured' ||
    v.codec !== RICH_CODEC ||
    v.formatVersion !== 1 ||
    typeof v.plainText !== 'string'
  )
    throw invalidInput;
  const result = parseData(v.data);
  if (
    v.plainText !== result.plainText ||
    canonicalJson(v.data) !== canonicalJson(result.data)
  )
    throw invalidInput;
  return result;
}
export function validateRichBody(input: unknown): ValidationResult<RichBody> {
  return run(input, parseBody);
}
export function validateRichSubmission(
  input: unknown,
): ValidationResult<RichSubmission> {
  return run(input, (v) => {
    if (
      !fields(v, [
        'schemaVersion',
        'scope',
        'submissionId',
        'audience',
        'body',
      ]) ||
      v.schemaVersion !== 2 ||
      !scope(v.scope) ||
      !id(v.submissionId) ||
      !validAudience(v.audience)
    )
      throw invalidInput;
    return {
      schemaVersion: 2,
      scope: v.scope,
      submissionId: v.submissionId,
      audience: v.audience,
      body: parseBody(v.body),
    };
  });
}
export function validateRichLookup(
  input: unknown,
): ValidationResult<RichLookup> {
  return run(input, (v) => {
    if (
      !fields(v, ['schemaVersion', 'scope', 'submissionId']) ||
      v.schemaVersion !== 2 ||
      !scope(v.scope) ||
      !id(v.submissionId)
    )
      throw invalidInput;
    return { schemaVersion: 2, scope: v.scope, submissionId: v.submissionId };
  });
}
/** Host adds authenticated tenant/principal identity and hashes this canonical input. */
export function richFingerprintInput(input: unknown): ValidationResult<string> {
  const result = validateRichSubmission(input);
  if (!result.ok) return result;
  const { scope: scopeValue, audience, body } = result.value;
  return {
    ok: true,
    value: canonicalJson({ scope: scopeValue, audience, body }),
  };
}
export function validateRichSubmissionStatus(
  input: unknown,
): ValidationResult<RichSubmissionStatus> {
  return run(input, (v) => {
    if (!fields(v, ['schemaVersion', 'status']) || v.schemaVersion !== 2)
      throw invalidInput;
    const status = validateSubmissionStatus(v.status);
    if (!status.ok) throw invalidInput;
    return { schemaVersion: 2, status: status.value };
  });
}
export function validateRichCapabilities(
  input: unknown,
): ValidationResult<RichCapabilities> {
  return run(input, (v) => {
    if (
      !fields(v, ['schemaVersion', 'scope', 'accessVersion', 'audiences']) ||
      v.schemaVersion !== 2 ||
      !scope(v.scope) ||
      !id(v.accessVersion) ||
      !Array.isArray(v.audiences) ||
      v.audiences.length > 2
    )
      throw invalidInput;
    const seen = new Set<string>();
    for (const a of v.audiences) {
      if (
        !fields(a, ['audience', 'readable', 'writable']) ||
        !validAudience(a.audience) ||
        seen.has(a.audience)
      )
        throw invalidInput;
      seen.add(a.audience);
      for (const list of [a.readable, a.writable]) {
        if (!Array.isArray(list) || list.length > 32) throw invalidInput;
        const codecs = new Set<string>();
        for (const c of list) {
          if (
            !fields(c, ['codec', 'formatVersion']) ||
            !id(c.codec) ||
            !Number.isSafeInteger(c.formatVersion) ||
            (c.formatVersion as number) < 0 ||
            codecs.has(`${c.codec}:${c.formatVersion}`)
          )
            throw invalidInput;
          codecs.add(`${c.codec}:${c.formatVersion}`);
        }
      }
    }
    return v as unknown as RichCapabilities;
  });
}
/** Unknown codec/versions retain only their authorized plain-text fallback. */
export function readRichDisplay(input: unknown): ValidationResult<RichDisplay> {
  return run(input, (v) => {
    if (
      !fields(v, ['format', 'codec', 'formatVersion', 'data', 'plainText']) ||
      v.format !== 'structured' ||
      !id(v.codec) ||
      !Number.isSafeInteger(v.formatVersion) ||
      (v.formatVersion as number) < 0 ||
      typeof v.plainText !== 'string' ||
      utf8ByteLength(v.plainText) > LIMITS.plainTextBytesMax
    )
      throw invalidInput;
    if (v.codec === RICH_CODEC && v.formatVersion === 1)
      return { mode: 'rich', body: parseBody(v) };
    return { mode: 'plain', plainText: v.plainText };
  });
}
