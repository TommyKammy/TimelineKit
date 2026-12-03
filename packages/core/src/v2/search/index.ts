/** Optional M6 search helpers. Host performs ACL checks and orders results. */
import type { ReadonlyScope, ValidationResult } from '../../model.js';
import { LIMITS } from '../../model.js';
import {
  deepFreeze,
  hasControlCharacters,
  hasOnlyValidUnicode,
  jsonUtf8ByteLength,
  utf8ByteLength,
} from '../../internal/json.js';
import { validateV2OperationLookup } from '../index.js';

export type SearchQuery = Readonly<{
  normalized: string;
  terms: readonly string[];
  bigrams: readonly string[];
  words: readonly string[];
}>;
export type SearchIndexTerms = Readonly<{
  bigrams: readonly string[];
  words: readonly string[];
}>;
export type HighlightRange = Readonly<{ start: number; end: number }>;
export type SearchSnippet = Readonly<{
  text: string;
  ranges: readonly HighlightRange[];
}>;
export type SearchMatch = Readonly<{
  matched: boolean;
  snippet: SearchSnippet | null;
}>;
export type SearchRequest = Readonly<{
  schemaVersion: 2;
  scope: ReadonlyScope;
  query: string;
  cursor: string | null;
}>;
export type SearchResult = Readonly<{
  entryId: string;
  projectionVersion: number;
  parentEntryId?: string;
  snippet: SearchSnippet;
}>;
export type SearchResponse = Readonly<
  | {
      schemaVersion: 2;
      status: 'ok';
      scope: ReadonlyScope;
      accessVersion: string;
      results: readonly SearchResult[];
      nextCursor: string | null;
    }
  | { schemaVersion: 2; status: 'restart' | 'unavailable' }
>;

const invalid = Symbol('invalid search input');
const failure = (): ValidationResult<never> => ({
  ok: false,
  issues: Object.freeze([Object.freeze({ path: '', code: 'TYPE' as const })]),
});
const japanese =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30fc\u3005]/u;
const latinWord = /[\p{Script=Latin}\p{N}\p{M}_]/u;
const excludedControls = /[\u0000-\u0008\u000b\u000e-\u001f\u007f]/u;
const MAX_QUERY_POINTS = 80,
  MAX_QUERY_BYTES = 320,
  MAX_TEXT_BYTES = 65536,
  MAX_SNIPPET_POINTS = 300,
  MAX_RANGES = 32;
function normalized(value: string): string {
  return value.normalize('NFKC').toLowerCase();
}
function textValue(value: unknown, max: number): value is string {
  return (
    typeof value === 'string' &&
    hasOnlyValidUnicode(value) &&
    utf8ByteLength(value) <= max
  );
}
function unique(values: string[]): string[] {
  return [...new Set(values)];
}
function termsFor(value: string, query: boolean): SearchIndexTerms {
  const points = [...value];
  const bigrams: string[] = [];
  let run: string[] = [];
  function finish() {
    if (query && run.length === 1) throw invalid;
    for (let i = 0; i + 1 < run.length; i++)
      bigrams.push(run[i]! + run[i + 1]!);
    run = [];
  }
  for (const point of points) {
    if (japanese.test(point)) run.push(point);
    else finish();
  }
  finish();
  return {
    bigrams: unique(bigrams),
    words: unique(value.match(/[\p{Script=Latin}\p{N}\p{M}_]+/gu) ?? []),
  };
}
function result<T>(work: () => T): ValidationResult<T> {
  try {
    return { ok: true, value: deepFreeze(work()) };
  } catch {
    return failure();
  }
}
/** NFKC + Unicode lowercase; whitespace tokens are AND, mixed tokens stay contiguous. */
export function normalizeSearchQuery(
  input: unknown,
): ValidationResult<SearchQuery> {
  return result(() => {
    if (
      !textValue(input, MAX_QUERY_BYTES) ||
      [...input].length > MAX_QUERY_POINTS ||
      excludedControls.test(input)
    )
      throw invalid;
    const value = normalized(input).trim().replace(/\s+/gu, ' ');
    if (
      !value ||
      [...value].length > MAX_QUERY_POINTS ||
      utf8ByteLength(value) > MAX_QUERY_BYTES ||
      excludedControls.test(value)
    )
      throw invalid;
    const terms = value.split(' ');
    const parts = terms.map((term) => termsFor(term, true));
    return {
      normalized: value,
      terms,
      bigrams: unique(parts.flatMap((part) => part.bigrams)),
      words: unique(parts.flatMap((part) => part.words)),
    };
  });
}
/** Candidate terms may only narrow when their construction has no false negatives. */
export function searchIndexTerms(
  input: unknown,
): ValidationResult<SearchIndexTerms> {
  return result(() => {
    if (!textValue(input, MAX_TEXT_BYTES)) throw invalid;
    const value = normalized(input);
    if (utf8ByteLength(value) > MAX_TEXT_BYTES * 4) throw invalid;
    return termsFor(value, false);
  });
}
function hits(
  haystack: readonly string[],
  term: readonly string[],
): Array<{ start: number; end: number }> {
  const found: Array<{ start: number; end: number }> = [];
  for (let start = 0; start + term.length <= haystack.length; start++) {
    let same = true;
    for (let i = 0; i < term.length; i++)
      if (haystack[start + i] !== term[i]) {
        same = false;
        break;
      }
    if (!same) continue;
    const end = start + term.length;
    if (
      latinWord.test(term[0]!) &&
      start > 0 &&
      latinWord.test(haystack[start - 1]!)
    )
      continue;
    if (
      latinWord.test(term[term.length - 1]!) &&
      end < haystack.length &&
      latinWord.test(haystack[end]!)
    )
      continue;
    found.push({ start, end });
    if (found.length >= MAX_RANGES) break;
  }
  return found;
}
function mapping(
  original: string,
  full: string,
): Array<{ start: number; end: number }> | null {
  if (typeof Intl.Segmenter !== 'function') return null;
  const segmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });
  let offset = 0;
  let combined = '';
  const map: Array<{ start: number; end: number }> = [];
  for (const part of segmenter.segment(original)) {
    const start = offset;
    offset += [...part.segment].length;
    const value = normalized(part.segment);
    combined += value;
    for (const _point of value) map.push({ start, end: offset });
  }
  return combined === full ? map : null;
}
/** Matches one authorized text field; combine authorized fields with LF for AND across fields. */
export function matchSearchText(
  query: unknown,
  input: unknown,
): ValidationResult<SearchMatch> {
  return result(() => {
    const parsed = normalizeSearchQuery(query);
    if (!parsed.ok || !textValue(input, MAX_TEXT_BYTES)) throw invalid;
    const full = normalized(input);
    if (utf8ByteLength(full) > MAX_TEXT_BYTES * 4) throw invalid;
    const points = [...full];
    const all: Array<{ start: number; end: number }> = [];
    for (const term of parsed.value.terms) {
      const found = hits(points, [...term]);
      if (found.length === 0) return { matched: false, snippet: null };
      all.push(...found);
    }
    const map = mapping(input, full);
    const original = [...input];
    if (!map)
      return {
        matched: true,
        snippet: {
          text: original.slice(0, MAX_SNIPPET_POINTS).join(''),
          ranges: [],
        },
      };
    const raw = all
      .map((hit) => ({
        start: map[hit.start]!.start,
        end: map[hit.end - 1]!.end,
      }))
      .sort((a, b) => a.start - b.start || a.end - b.end);
    const merged: Array<{ start: number; end: number }> = [];
    for (const range of raw) {
      const previous = merged.at(-1);
      if (previous && range.start <= previous.end)
        previous.end = Math.max(previous.end, range.end);
      else merged.push({ ...range });
    }
    const first = merged[0]!;
    const begin = Math.max(0, first.start - 60);
    const end = Math.min(original.length, begin + MAX_SNIPPET_POINTS);
    const ranges = merged
      .filter((range) => range.end > begin && range.start < end)
      .map((range) => ({
        start: Math.max(range.start, begin) - begin,
        end: Math.min(range.end, end) - begin,
      }))
      .slice(0, MAX_RANGES);
    return {
      matched: true,
      snippet: { text: original.slice(begin, end).join(''), ranges },
    };
  });
}
type Obj = Record<string, unknown>;
function record(
  input: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Obj {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw invalid;
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) throw invalid;
  const descriptors = Object.getOwnPropertyDescriptors(input);
  const keys = Reflect.ownKeys(descriptors);
  if (
    keys.some(
      (key) =>
        typeof key !== 'string' ||
        (!required.includes(key) && !optional.includes(key)),
    ) ||
    required.some((key) => !Object.hasOwn(descriptors, key))
  )
    throw invalid;
  const output: Obj = Object.create(null);
  for (const key of keys) {
    const descriptor = descriptors[key as string]!;
    if (!('value' in descriptor) || !descriptor.enumerable) throw invalid;
    output[key as string] = descriptor.value;
  }
  return output;
}
function array(input: unknown, max: number): unknown[] {
  if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype)
    throw invalid;
  const descriptors: Record<string, PropertyDescriptor> =
    Object.getOwnPropertyDescriptors(input);
  const size: unknown = descriptors.length?.value;
  if (
    typeof size !== 'number' ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    size > max ||
    Reflect.ownKeys(descriptors).length !== size + 1
  )
    throw invalid;
  return Array.from({ length: size }, (_, i) => {
    const descriptor = descriptors[String(i)];
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable)
      throw invalid;
    return descriptor.value;
  });
}
const id = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  hasOnlyValidUnicode(value) &&
  [...value].length <= LIMITS.identifierCharsMax &&
  !hasControlCharacters(value);
const cursor = (value: unknown): value is string | null =>
  value === null ||
  (typeof value === 'string' &&
    value.length > 0 &&
    hasOnlyValidUnicode(value) &&
    !hasControlCharacters(value) &&
    utf8ByteLength(value) <= LIMITS.cursorBytesMax);
function parseScope(value: unknown): ReadonlyScope {
  const parsed = validateV2OperationLookup({
    schemaVersion: 2,
    scope: value,
    operationId: 'scope',
  });
  if (!parsed.ok) throw invalid;
  return parsed.value.scope;
}
function parseSnippet(value: unknown): SearchSnippet {
  const raw = record(value, ['text', 'ranges']);
  if (
    !textValue(raw.text, MAX_SNIPPET_POINTS * 4) ||
    [...raw.text].length > MAX_SNIPPET_POINTS
  )
    throw invalid;
  const points = [...raw.text].length;
  let previous = 0;
  const ranges: HighlightRange[] = [];
  for (const item of array(raw.ranges, MAX_RANGES)) {
    const r = record(item, ['start', 'end']);
    if (!Number.isSafeInteger(r.start) || !Number.isSafeInteger(r.end))
      throw invalid;
    const start = r.start as number,
      end = r.end as number;
    if (start < previous || start < 0 || end <= start || end > points)
      throw invalid;
    previous = end;
    ranges.push({ start, end });
  }
  return { text: raw.text, ranges };
}
export function validateSearchRequest(
  input: unknown,
): ValidationResult<SearchRequest> {
  return result(() => {
    const raw = record(input, ['schemaVersion', 'scope', 'query', 'cursor']);
    if (
      raw.schemaVersion !== 2 ||
      !normalizeSearchQuery(raw.query).ok ||
      typeof raw.query !== 'string' ||
      !cursor(raw.cursor)
    )
      throw invalid;
    return {
      schemaVersion: 2,
      scope: parseScope(raw.scope),
      query: raw.query,
      cursor: raw.cursor,
    };
  });
}
export function validateSearchResponse(
  input: unknown,
): ValidationResult<SearchResponse> {
  return result(() => {
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw invalid;
    const descriptor = Object.getOwnPropertyDescriptor(input, 'status');
    if (!descriptor || !('value' in descriptor)) throw invalid;
    if (descriptor.value === 'restart' || descriptor.value === 'unavailable') {
      const raw = record(input, ['schemaVersion', 'status']);
      if (raw.schemaVersion !== 2) throw invalid;
      return { schemaVersion: 2, status: descriptor.value };
    }
    const raw = record(input, [
      'schemaVersion',
      'status',
      'scope',
      'accessVersion',
      'results',
      'nextCursor',
    ]);
    if (
      raw.schemaVersion !== 2 ||
      raw.status !== 'ok' ||
      !id(raw.accessVersion) ||
      !cursor(raw.nextCursor)
    )
      throw invalid;
    const results: SearchResult[] = [];
    const ids = new Set<string>();
    for (const item of array(raw.results, 30)) {
      const r = record(
        item,
        ['entryId', 'projectionVersion', 'snippet'],
        ['parentEntryId'],
      );
      if (
        !id(r.entryId) ||
        !Number.isSafeInteger(r.projectionVersion) ||
        (r.projectionVersion as number) < 1 ||
        ids.has(r.entryId) ||
        (Object.hasOwn(r, 'parentEntryId') &&
          (!id(r.parentEntryId) || r.parentEntryId === r.entryId))
      )
        throw invalid;
      ids.add(r.entryId);
      const snippet = parseSnippet(r.snippet);
      const base = {
        entryId: r.entryId,
        projectionVersion: r.projectionVersion as number,
        snippet,
      };
      results.push(
        Object.hasOwn(r, 'parentEntryId')
          ? { ...base, parentEntryId: r.parentEntryId as string }
          : base,
      );
    }
    const value: SearchResponse = {
      schemaVersion: 2,
      status: 'ok',
      scope: parseScope(raw.scope),
      accessVersion: raw.accessVersion,
      results,
      nextCursor: raw.nextCursor,
    };
    if (jsonUtf8ByteLength(value) > LIMITS.pageResponseBytesMax) throw invalid;
    return value;
  });
}
