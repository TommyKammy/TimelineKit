/**
 * Internal, dependency-free helpers shared by the pure validators, the display
 * projections, and the controller.
 *
 * Nothing in this module touches the clock, randomness, the DOM, or the
 * network. It only reads values that the validators have already sanitized, or
 * primitive strings supplied by the caller.
 */

/** Unsafe object keys that are rejected everywhere in user-supplied JSON. */
export const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'prototype',
  'constructor',
]);

/** True when `value` is a plain JSON-shaped object (prototype Object or null). */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * True when every surrogate code unit appears in a well-formed pair. Lone
 * surrogates are not valid Unicode scalar text; accepting them would make the
 * UTF-8 byte count implementation-dependent.
 */
export function hasOnlyValidUnicode(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        return false;
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** Number of Unicode code points (the unit JSON Schema's `maxLength` uses). */
export function codePointLength(text: string): number {
  let length = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      index += 1;
    }
    length += 1;
  }
  return length;
}

/** True when `text` contains C0 controls or DEL. */
export function hasControlCharacters(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * UTF-8 byte length for a string with well-formed Unicode. Well-formed input
 * makes the result deterministic across hosts.
 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      index += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** UTF-8 byte length of the JSON representation of a sanitized value. */
export function jsonUtf8ByteLength(value: unknown): number {
  return utf8ByteLength(JSON.stringify(value));
}

/**
 * Canonical JSON used only for equality checks: object keys are sorted at every
 * level and values follow `JSON.stringify` escaping. Inputs must be sanitized
 * JSON values without cycles.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      return JSON.stringify(value);
    case 'string':
      return JSON.stringify(value);
    case 'object':
      break;
    default:
      throw new TypeError('canonicalJson received a non-JSON value');
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

/**
 * Recursively freezes an already-private sanitized value. Validators call this
 * before returning a value so controller state and display snapshots can never
 * be mutated through an exposed reference.
 */
export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreeze(item);
    }
    return Object.freeze(value);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    deepFreeze(record[key]);
  }
  return Object.freeze(value);
}

/** Freezes a validation issue array without exposing the mutable source. */
export function freezeIssues<T extends object>(items: T[]): readonly T[] {
  for (const item of items) {
    Object.freeze(item);
  }
  return Object.freeze(items);
}
