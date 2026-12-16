/** Optional, versioned rich-text wire contract. No editor or DOM dependency. */
import { fields, id, run, scope } from '../entry-input.js';
import type {
  Audience,
  ReadonlyScope,
  ReadonlySubmissionStatus,
  ValidationResult,
} from '../../model.js';
import { LIMITS } from '../../model.js';
import { validateSubmissionStatus } from '../../validate.js';
import {
  canonicalJson,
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
const validAudience = (v: unknown): v is Audience =>
  v === 'participants' || v === 'internal';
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
