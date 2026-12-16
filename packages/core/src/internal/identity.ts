import { LIMITS, type ReadonlyScope } from '../model.js';
import { codePointLength, hasControlCharacters, hasOnlyValidUnicode } from './json.js';

export function isIdentifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    codePointLength(value) <= LIMITS.identifierCharsMax &&
    hasOnlyValidUnicode(value) &&
    !hasControlCharacters(value)
  );
}

export const sameScope = (a: ReadonlyScope, b: ReadonlyScope) =>
  a.tenantId === b.tenantId &&
  a.subject.type === b.subject.type &&
  a.subject.id === b.subject.id;
