/** Bounded immutable snapshots for the v2 rich, attachment and edit parsers. */
import { LIMITS, type ReadonlyScope, type ValidationResult } from '../model.js';
import {
  UNSAFE_KEYS, deepFreeze, hasControlCharacters, hasOnlyValidUnicode,
  jsonUtf8ByteLength, utf8ByteLength,
} from '../internal/json.js';

const invalidInput = Symbol('invalid entry input');
const failure = (): ValidationResult<never> => ({
  ok: false,
  issues: Object.freeze([Object.freeze({ path: '', code: 'TYPE' as const })]),
});
type Obj = Record<string, unknown>;
/** The operation/page contract has larger ceilings than an individual rich entry. */
export function copyInput(value: unknown, page = false): unknown {
  return copy(value, 0, page
    ? { nodes: 100000, bytes: LIMITS.pageResponseBytesMax, depth: 20, array: 10000 }
    : { nodes: 10000, bytes: LIMITS.entryBytesMax, depth: 16, array: 4096 });
}

function copy(
  value: unknown,
  depth: number,
  budget: { nodes: number; bytes: number; depth: number; array: number },
): unknown {
  if (--budget.nodes < 0 || --budget.bytes < 0 || depth > budget.depth)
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
      size > budget.array ||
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
export function fields(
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
export const id = (v: unknown): v is string =>
  typeof v === 'string' &&
  v.length > 0 &&
  [...v].length <= LIMITS.identifierCharsMax &&
  !hasControlCharacters(v);
export const scope = (v: unknown): v is ReadonlyScope =>
  fields(v, ['tenantId', 'subject']) &&
  id(v.tenantId) &&
  fields(v.subject, ['type', 'id']) &&
  id(v.subject.type) &&
  id(v.subject.id);
export function run<T>(input: unknown, parse: (v: unknown) => T): ValidationResult<T> {
  try {
    const snapshot = copyInput(input);
    if (jsonUtf8ByteLength(snapshot) > LIMITS.entryBytesMax) throw invalidInput;
    return { ok: true, value: deepFreeze(parse(snapshot)) };
  } catch {
    return failure();
  }
}
