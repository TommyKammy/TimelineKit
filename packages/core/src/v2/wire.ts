/** Shared checks for the optional v2 wire formats. */
import { LIMITS, type ReadonlyScope, type ValidationResult } from '../model.js';
import {
  deepFreeze,
  hasControlCharacters,
  hasOnlyValidUnicode,
  utf8ByteLength,
} from '../internal/json.js';
import { validateV2OperationLookup } from './index.js';

export const failure = (): ValidationResult<never> => ({
  ok: false,
  issues: Object.freeze([Object.freeze({ path: '', code: 'TYPE' as const })]),
});
export const token = (v: unknown): v is string =>
  typeof v === 'string' &&
  v.length > 0 &&
  hasOnlyValidUnicode(v) &&
  !hasControlCharacters(v) &&
  utf8ByteLength(v) <= LIMITS.cursorBytesMax;
export { isIdentifier as identifier, sameScope } from '../internal/identity.js';
export function parseScope(value: unknown): ReadonlyScope {
  const parsed = validateV2OperationLookup({
    schemaVersion: 2,
    scope: value,
    operationId: 'scope',
  });
  if (!parsed.ok) throw new TypeError('Invalid scope');
  return parsed.value.scope;
}
export function validated<T>(parse: () => T): ValidationResult<T> {
  try {
    return { ok: true, value: deepFreeze(parse()) };
  } catch {
    return failure();
  }
}
