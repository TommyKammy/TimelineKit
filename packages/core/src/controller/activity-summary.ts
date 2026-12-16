import { codePointLength, hasControlCharacters, hasOnlyValidUnicode, isPlainObject } from '../internal/json.js';
import { LIMITS } from '../model.js';
import type { ActivitySummary, ConversationSummary, SummaryRequest } from './history.js';

function fields(value: unknown, ...keys: string[]) {
  return isPlainObject(value) && Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => Object.getOwnPropertyDescriptor(value, key)?.value !== undefined);
}

function identifier(value: string) {
  return typeof value === 'string' && value.length > 0 && codePointLength(value) <= LIMITS.identifierCharsMax &&
    hasOnlyValidUnicode(value) && !hasControlCharacters(value);
}

/** Fail closed on unrecognized fields, mixed scopes, malformed counts and invalid navigation targets.
 * Compare accessVersion with the current authorized view before publishing the result. */
export function readActivitySummary(value: unknown, request: SummaryRequest, conversation?: false): ActivitySummary;
export function readActivitySummary(value: unknown, request: SummaryRequest, conversation: boolean): ConversationSummary;
export function readActivitySummary(value: unknown, { scope, periodHours }: SummaryRequest, conversation = false): ConversationSummary {
  const result = value as ConversationSummary;
  function check(ok: unknown): asserts ok {
    if (!ok) throw new TypeError('Invalid activity summary');
  }
  check(fields(result, 'scope', 'accessVersion', 'from', 'until', 'buckets'));
  const { scope: actual, from, until, accessVersion, buckets } = result;
  check(fields(actual, 'tenantId', 'subject') && fields(actual.subject, 'type', 'id') &&
    actual.tenantId === scope.tenantId && actual.subject.type === scope.subject.type &&
    actual.subject.id === scope.subject.id && identifier(accessVersion));
  check((periodHours === 24 || periodHours === 168) &&
    [from, until].every(time => typeof time === 'string' && time.length === 24 &&
      Number.isFinite(Date.parse(time)) && new Date(time).toISOString() === time) &&
    Date.parse(until) - Date.parse(from) === periodHours * 3600000);
  const families = new Set(['comment', 'change', 'activity']);
  if (conversation) families.add('reply');
  const ids = new Set<string>();
  check(Array.isArray(buckets) && buckets.length && buckets.length <= families.size);
  for (const bucket of buckets) {
    check(fields(bucket, 'family', 'count', 'first'));
    const { family, count, first } = bucket;
    check(families.delete(family) && Number.isSafeInteger(count) && count >= 0);
    if (count === 0) {
      check(first === null);
      continue;
    }
    check(first && fields(first, 'entryId', ...(family === 'reply' ? ['parentEntryId'] : []),
      ...(Object.hasOwn(first, 'projectionVersion') ? ['projectionVersion'] : [])));
    check(identifier(first.entryId) && !ids.has(first.entryId) &&
      (family !== 'reply' || (identifier(first.parentEntryId!) && first.entryId !== first.parentEntryId)) &&
      (first.projectionVersion === undefined || (Number.isSafeInteger(first.projectionVersion) && first.projectionVersion > 0)));
    ids.add(first.entryId);
  }
  return result;
}
