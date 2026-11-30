/**
 * T1 pure validators.
 *
 * The validators are non-destructive: they never write to the caller's value,
 * never invoke getters, never echo offending values in issues, and return a
 * fresh, deeply frozen value on success. They enforce the byte, depth, element,
 * and calendar limits that JSON Schema cannot express (design v0.1 section 12,
 * ADR-02, ADR-03, ADR-06).
 */

import {
  ACTOR_KINDS,
  AUDIENCES,
  BODY_FORMATS,
  CONTENT_KINDS,
  CONTENT_STATES,
  DISPLAY_VALUE_STATES,
  ENTRY_FAMILIES,
  LIMITS,
  SUBMISSION_PROJECTIONS,
  SUBMISSION_STATUSES,
  SUPPORTED_SCHEMA_VERSION,
  type ActorView,
  type Body,
  type Capabilities,
  type ChangeView,
  type DisplayValue,
  type EntryBase,
  type EntryContent,
  type EntrySource,
  type EntryValidationOptions,
  type JsonValue,
  type PageValidationOptions,
  type Scope,
  type SubmissionReceipt,
  type SubmissionStatus,
  type SubmissionValidationOptions,
  type TimelineEntry,
  type TimelinePage,
  type ReadonlySubmissionStatus,
  type ReadonlyTimelineEntry,
  type ReadonlyTimelinePage,
  type ValidationIssue,
  type ValidationIssueCode,
  type ValidationResult,
  type VisibleEntry,
} from './model.js';
import {
  UNSAFE_KEYS,
  canonicalJson,
  codePointLength,
  deepFreeze,
  freezeIssues,
  hasControlCharacters,
  hasOnlyValidUnicode,
  isPlainObject,
  jsonUtf8ByteLength,
  utf8ByteLength,
} from './internal/json.js';

const MAX_ISSUES = 100;

type LimitKey = keyof typeof LIMITS;
type ResolvedLimits = Record<LimitKey, number>;

type Context = {
  readonly limits: ResolvedLimits;
  readonly issues: ValidationIssue[];
  readonly issueKeys: Set<string>;
  readonly expectedScope: Scope | undefined;
  readonly ancestors: Set<object>;
  elements: number;
  bytes: number;
  stopped: boolean;
};

const TIMESTAMP_PATTERN =
  /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,3}))?Z$/;

const IDENTIFIER_PATTERN = /^[^\u0000-\u001f\u007f]+$/;

function escapePointerSegment(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

function child(path: string, key: string | number): string {
  return `${path}/${escapePointerSegment(String(key))}`;
}

function createContext(
  limits: ResolvedLimits,
  expectedScope: Scope | undefined,
): Context {
  return {
    limits,
    issues: [],
    issueKeys: new Set(),
    expectedScope,
    ancestors: new Set(),
    elements: 0,
    bytes: 0,
    stopped: false,
  };
}

function record(
  context: Context,
  path: string,
  code: ValidationIssueCode,
  fatal = false,
): false {
  if (context.stopped) {
    return false;
  }
  const key = `${path}\u0000${code}`;
  if (!context.issueKeys.has(key)) {
    context.issueKeys.add(key);
    context.issues.push({ path, code });
  }
  if (fatal || context.issues.length >= MAX_ISSUES) {
    context.stopped = true;
  }
  return false;
}

function enter(context: Context, path: string, depth: number): boolean {
  if (context.stopped) {
    return false;
  }
  if (depth > context.limits.jsonDepthMax) {
    return record(context, path, 'LIMIT', true);
  }
  return true;
}

/**
 * Counts one JSON value node. The entry root, every container, and every
 * property value or array element (including discriminator/tag values) counts
 * once. Object keys and absent optional properties are not nodes.
 */
function countElement(context: Context, path: string): boolean {
  if (context.stopped) {
    return false;
  }
  context.elements += 1;
  if (context.elements > context.limits.jsonElementsPerEntryMax) {
    return record(context, path, 'LIMIT', true);
  }
  return true;
}

function mergeIssues(target: Context, source: Context): void {
  if (target.stopped) {
    return;
  }
  for (const issue of source.issues) {
    const key = `${issue.path}\u0000${issue.code}`;
    if (!target.issueKeys.has(key)) {
      target.issueKeys.add(key);
      target.issues.push(issue);
    }
    if (target.issues.length >= MAX_ISSUES) {
      target.stopped = true;
      break;
    }
  }
}

function failure<T>(context: Context): ValidationResult<T> {
  if (context.issues.length === 0) {
    // Defensive: every failure result must carry at least one safe code even if
    // a semantic reader returns early without recording a specific issue.
    context.issues.push({ path: '', code: 'TYPE' });
  }
  return { ok: false, issues: freezeIssues(context.issues.slice()) };
}

function success<T>(value: T): ValidationResult<T> {
  return { ok: true, value: deepFreeze(value) };
}

function readLimitOverrides(value: unknown): ResolvedLimits {
  const resolved = { ...LIMITS } as ResolvedLimits;
  if (value === undefined) {
    return resolved;
  }
  if (!isPlainObject(value)) {
    throw new TypeError('limits must be a plain object');
  }
  for (const key of Object.keys(value)) {
    if (!(key in LIMITS)) {
      throw new TypeError('limits contains an unknown key');
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor) || typeof descriptor.value !== 'number') {
      throw new TypeError('limits values must be numbers');
    }
    const override = descriptor.value;
    const limitKey = key as LimitKey;
    if (
      !Number.isSafeInteger(override) ||
      override < 1 ||
      override > LIMITS[limitKey]
    ) {
      throw new TypeError('limit overrides must tighten the default limit');
    }
    resolved[limitKey] = override;
  }
  return resolved;
}

function readOptions(value: unknown): Record<string, unknown> {
  if (value === undefined) {
    return {};
  }
  if (!isPlainObject(value)) {
    throw new TypeError('options must be a plain object');
  }
  return value;
}

/** Validates and copies an option-supplied scope without echoing values. */
function readExpectedScope(value: unknown): Scope {
  const context = createContext({ ...LIMITS } as ResolvedLimits, undefined);
  const scope = readScope(context, value, '', 1);
  if (scope === undefined || context.issues.length > 0) {
    throw new TypeError('expectedScope is not a valid Scope');
  }
  return scope;
}

function readExpectedString(value: unknown, name: string): string {
  if (typeof value !== 'string' || !hasOnlyValidUnicode(value) || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
}

function readString(
  context: Context,
  value: unknown,
  path: string,
  _depth: number,
  mode: 'identifier' | 'text' | 'nonEmptyText' | 'summary' | 'timestamp',
): string | undefined {
  if (!countElement(context, path)) {
    return undefined;
  }
  if (typeof value !== 'string') {
    record(context, path, 'TYPE');
    return undefined;
  }
  if (!hasOnlyValidUnicode(value)) {
    record(context, path, 'TYPE');
    return undefined;
  }
  context.bytes += utf8ByteLength(value);
  if (context.bytes > context.limits.entryBytesMax) {
    record(context, path, 'LIMIT', true);
    return undefined;
  }
  switch (mode) {
    case 'identifier': {
      const length = codePointLength(value);
      if (length < 1 || length > context.limits.identifierCharsMax) {
        record(context, path, 'LIMIT');
        return undefined;
      }
      if (hasControlCharacters(value) || !IDENTIFIER_PATTERN.test(value)) {
        record(context, path, 'FORMAT');
        return undefined;
      }
      return value;
    }
    case 'nonEmptyText': {
      if (value.length === 0) {
        record(context, path, 'FORMAT');
        return undefined;
      }
      return value;
    }
    case 'summary': {
      if (value.length === 0) {
        record(context, path, 'FORMAT');
        return undefined;
      }
      if (utf8ByteLength(value) > context.limits.summaryBytesMax) {
        record(context, path, 'LIMIT');
        return undefined;
      }
      return value;
    }
    case 'timestamp': {
      if (!isStrictUtcTimestamp(value)) {
        record(context, path, 'FORMAT');
        return undefined;
      }
      return value;
    }
    case 'text':
      return value;
  }
}

function readNumber(
  context: Context,
  value: unknown,
  path: string,
  _depth: number,
  mode: 'jsonNumber' | 'safeInteger',
): number | undefined {
  if (!countElement(context, path)) {
    return undefined;
  }
  if (typeof value !== 'number') {
    record(context, path, 'TYPE');
    return undefined;
  }
  if (!Number.isFinite(value)) {
    record(context, path, 'NON_FINITE_NUMBER');
    return undefined;
  }
  if (mode === 'safeInteger' && !Number.isSafeInteger(value)) {
    record(context, path, 'TYPE');
    return undefined;
  }
  return value;
}

function readBoolean(
  context: Context,
  value: unknown,
  path: string,
  _depth: number,
): boolean | undefined {
  if (!countElement(context, path)) {
    return undefined;
  }
  if (typeof value !== 'boolean') {
    record(context, path, 'TYPE');
    return undefined;
  }
  return value;
}

type RecordValue = {
  readonly values: Map<string, unknown>;
  readonly valid: boolean;
};

function readRecord(
  context: Context,
  value: unknown,
  path: string,
  depth: number,
  allowed: ReadonlySet<string>,
  required: readonly string[],
): RecordValue | undefined {
  if (!enter(context, path, depth) || !countElement(context, path)) {
    return undefined;
  }
  if (!isPlainObject(value)) {
    record(context, path, 'TYPE');
    return undefined;
  }
  const values = new Map<string, unknown>();
  let valid = true;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') {
      record(context, path, 'TYPE');
      return undefined;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) {
      record(context, path, 'TYPE');
      return undefined;
    }
    if (!descriptor.enumerable || 'get' in descriptor || 'set' in descriptor) {
      record(context, child(path, key), 'TYPE');
      return undefined;
    }
    if (UNSAFE_KEYS.has(key)) {
      record(context, child(path, key), 'UNSAFE_KEY');
      valid = false;
      continue;
    }
    if (!allowed.has(key)) {
      record(context, child(path, key), 'UNKNOWN_PROPERTY');
      valid = false;
      continue;
    }
    values.set(key, descriptor.value);
  }
  for (const key of required) {
    if (!values.has(key)) {
      record(context, child(path, key), 'REQUIRED');
      valid = false;
    }
  }
  return { values, valid };
}

/** Exclusive upper bound of canonical array indexes (2^32 - 1). */
const ARRAY_INDEX_EXCLUSIVE_MAX = 0xffffffff;

/**
 * Returns the numeric value of a canonical array-index key, or undefined when
 * the key is not one. A canonical index is `0` or a decimal integer without a
 * sign or leading zeros, in 0..2^32-2.
 */
function canonicalArrayIndex(key: string): number | undefined {
  if (!/^(0|[1-9][0-9]*)$/.test(key)) {
    return undefined;
  }
  const index = Number(key);
  if (
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index >= ARRAY_INDEX_EXCLUSIVE_MAX
  ) {
    return undefined;
  }
  return index;
}

/**
 * Snapshots an array's own `length` data descriptor once. The validator never
 * re-reads `length` through a Proxy `get` trap, and later checks use only this
 * snapshot.
 */
function readArrayLength(
  context: Context,
  value: object,
  path: string,
): number | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(value, 'length');
  if (
    !descriptor ||
    !('value' in descriptor) ||
    typeof descriptor.value !== 'number' ||
    !Number.isInteger(descriptor.value) ||
    descriptor.value < 0 ||
    descriptor.value > ARRAY_INDEX_EXCLUSIVE_MAX
  ) {
    record(context, child(path, 'length'), 'TYPE');
    return undefined;
  }
  return descriptor.value;
}

function readArray(
  context: Context,
  value: unknown,
  path: string,
  depth: number,
  minItems: number,
  maxItems: number,
): { length: number; read: (index: number) => unknown } | undefined {
  if (!enter(context, path, depth) || !countElement(context, path)) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    record(context, path, 'TYPE');
    return undefined;
  }
  const length = readArrayLength(context, value, path);
  if (length === undefined) {
    return undefined;
  }
  if (length < minItems || length > maxItems) {
    record(context, path, 'LIMIT');
    return undefined;
  }
  for (const key of Reflect.ownKeys(value)) {
    if (key === 'length') {
      continue;
    }
    const indexKey =
      typeof key === 'string' ? canonicalArrayIndex(key) : undefined;
    if (indexKey === undefined || indexKey >= length) {
      record(context, path, 'UNKNOWN_PROPERTY');
      return undefined;
    }
  }
  // Snapshot every inspected element value. Nothing below re-reads the original
  // input, so a Proxy `get` trap or an accessor cannot change or observe what is
  // validated after descriptor inspection.
  const values: unknown[] = [];
  for (let index = 0; index < length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor || !descriptor.enumerable || 'get' in descriptor || 'set' in descriptor) {
      record(context, child(path, index), 'TYPE');
      return undefined;
    }
    values.push(descriptor.value);
  }
  return {
    length,
    read: (index: number): unknown => values[index],
  };
}

function isStrictUtcTimestamp(value: string): boolean {
  const match = TIMESTAMP_PATTERN.exec(value);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  const daysInMonth = [
    31,
    isLeapYear(year) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  const maxDay = daysInMonth[month - 1] ?? 0;
  return (
    day <= maxDay &&
    hour <= 23 &&
    minute <= 59 &&
    second <= 59
  );
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function scopeEquals(left: Scope, right: Scope): boolean {
  return (
    left.tenantId === right.tenantId &&
    left.subject.type === right.subject.type &&
    left.subject.id === right.subject.id
  );
}

function readScope(
  context: Context,
  value: unknown,
  path: string,
  depth: number,
): Scope | undefined {
  const recordValue = readRecord(
    context,
    value,
    path,
    depth,
    new Set(['tenantId', 'subject']),
    ['tenantId', 'subject'],
  );
  if (recordValue === undefined) {
    return undefined;
  }
  const tenantId = readString(
    context,
    recordValue.values.get('tenantId'),
    child(path, 'tenantId'),
    depth + 1,
    'identifier',
  );
  const subjectValue = recordValue.values.get('subject');
  const subject = readRecord(
    context,
    subjectValue,
    child(path, 'subject'),
    depth + 1,
    new Set(['type', 'id']),
    ['type', 'id'],
  );
  const type =
    subject === undefined
      ? undefined
      : readString(
          context,
          subject.values.get('type'),
          child(child(path, 'subject'), 'type'),
          depth + 2,
          'identifier',
        );
  const id =
    subject === undefined
      ? undefined
      : readString(
          context,
          subject.values.get('id'),
          child(child(path, 'subject'), 'id'),
          depth + 2,
          'identifier',
        );
  if (
    tenantId === undefined ||
    subject === undefined ||
    type === undefined ||
    id === undefined
  ) {
    return undefined;
  }
  if (context.expectedScope && !scopeEquals(context.expectedScope, {
    tenantId,
    subject: { type, id },
  })) {
    record(context, path, 'SCOPE_MISMATCH');
    return undefined;
  }
  return { tenantId, subject: { type, id } };
}

function readActor(
  context: Context,
  value: unknown,
  path: string,
  depth: number,
): ActorView | undefined {
  const recordValue = readRecord(
    context,
    value,
    path,
    depth,
    new Set(['kind', 'id', 'label']),
    ['kind', 'label'],
  );
  if (recordValue === undefined) {
    return undefined;
  }
  const kindValue = recordValue.values.get('kind');
  if (
    recordValue.values.has('kind') &&
    !countElement(context, child(path, 'kind'))
  ) {
    return undefined;
  }
  if (
    typeof kindValue !== 'string' ||
    !(ACTOR_KINDS as readonly string[]).includes(kindValue)
  ) {
    record(context, child(path, 'kind'), 'ENUM');
    return undefined;
  }
  const kind = kindValue as ActorView['kind'];
  const label = readString(
    context,
    recordValue.values.get('label'),
    child(path, 'label'),
    depth + 1,
    'nonEmptyText',
  );
  if (label === undefined || label.length === 0) {
    return undefined;
  }
  const idValue = recordValue.values.get('id');
  const actor: ActorView = { kind, label };
  if (recordValue.values.has('id')) {
    const id = readString(
      context,
      idValue,
      child(path, 'id'),
      depth + 1,
      'identifier',
    );
    if (id === undefined) {
      return undefined;
    }
    actor.id = id;
  }
  return actor;
}

function readDisplayValue(
  context: Context,
  value: unknown,
  path: string,
  depth: number,
): DisplayValue | undefined {
  if (!isPlainObject(value)) {
    record(context, path, 'TYPE');
    return undefined;
  }
  const stateValue = Object.getOwnPropertyDescriptor(value, 'state');
  if (!stateValue || !('value' in stateValue) || !stateValue.enumerable) {
    record(context, child(path, 'state'), 'REQUIRED');
    return undefined;
  }
  if (!countElement(context, child(path, 'state'))) {
    return undefined;
  }
  const state = stateValue.value;
  if (
    typeof state !== 'string' ||
    !(DISPLAY_VALUE_STATES as readonly string[]).includes(state)
  ) {
    record(context, child(path, 'state'), 'ENUM');
    return undefined;
  }
  if (state === 'absent' || state === 'redacted') {
    const recordValue = readRecord(
      context,
      value,
      path,
      depth,
      new Set(['state']),
      ['state'],
    );
    if (recordValue === undefined) {
      return undefined;
    }
    return { state };
  }
  const recordValue = readRecord(
    context,
    value,
    path,
    depth,
    new Set(['state', 'value']),
    ['state', 'value'],
  );
  if (recordValue === undefined) {
    return undefined;
  }
  const rawValue = recordValue.values.get('value');
  if (rawValue === null) {
    if (!countElement(context, child(path, 'value'))) {
      return undefined;
    }
    return { state: 'value', value: null };
  }
  switch (typeof rawValue) {
    case 'boolean': {
      const booleanValue = readBoolean(
        context,
        rawValue,
        child(path, 'value'),
        depth + 1,
      );
      return booleanValue === undefined
        ? undefined
        : { state: 'value', value: booleanValue };
    }
    case 'number': {
      const numberValue = readNumber(
        context,
        rawValue,
        child(path, 'value'),
        depth + 1,
        'jsonNumber',
      );
      return numberValue === undefined
        ? undefined
        : { state: 'value', value: numberValue };
    }
    case 'string': {
      const stringValue = readString(
        context,
        rawValue,
        child(path, 'value'),
        depth + 1,
        'text',
      );
      return stringValue === undefined
        ? undefined
        : { state: 'value', value: stringValue };
    }
    default:
      record(context, child(path, 'value'), 'TYPE');
      return undefined;
  }
}

function readChange(
  context: Context,
  value: unknown,
  path: string,
  depth: number,
): ChangeView | undefined {
  const recordValue = readRecord(
    context,
    value,
    path,
    depth,
    new Set(['fieldId', 'label', 'before', 'after']),
    ['fieldId', 'label', 'before', 'after'],
  );
  if (recordValue === undefined) {
    return undefined;
  }
  const fieldId = readString(
    context,
    recordValue.values.get('fieldId'),
    child(path, 'fieldId'),
    depth + 1,
    'identifier',
  );
  const label = readString(
    context,
    recordValue.values.get('label'),
    child(path, 'label'),
    depth + 1,
    'nonEmptyText',
  );
  const before = readDisplayValue(
    context,
    recordValue.values.get('before'),
    child(path, 'before'),
    depth + 1,
  );
  const after = readDisplayValue(
    context,
    recordValue.values.get('after'),
    child(path, 'after'),
    depth + 1,
  );
  if (
    fieldId === undefined ||
    label === undefined ||
    before === undefined ||
    after === undefined
  ) {
    return undefined;
  }
  return { fieldId, label, before, after };
}

function readJsonValue(
  context: Context,
  value: unknown,
  path: string,
  depth: number,
): JsonValue | undefined {
  if (!countElement(context, path)) {
    return undefined;
  }
  if (value === null) {
    return null;
  }
  switch (typeof value) {
    case 'boolean':
      return value;
    case 'number':
      if (!Number.isFinite(value)) {
        record(context, path, 'NON_FINITE_NUMBER');
        return undefined;
      }
      return value;
    case 'string': {
      if (!hasOnlyValidUnicode(value)) {
        record(context, path, 'TYPE');
        return undefined;
      }
      context.bytes += utf8ByteLength(value);
      if (context.bytes > context.limits.entryBytesMax) {
        record(context, path, 'LIMIT', true);
        return undefined;
      }
      return value;
    }
    case 'object':
      break;
    default:
      record(context, path, 'TYPE');
      return undefined;
  }
  if (!enter(context, path, depth)) {
    return undefined;
  }
  if (typeof value === 'object' && context.ancestors.has(value)) {
    record(context, path, 'CYCLE', true);
    return undefined;
  }
  context.ancestors.add(value as object);
  try {
    if (Array.isArray(value)) {
      const length = readArrayLength(context, value, path);
      if (length === undefined) {
        return undefined;
      }
      const values: JsonValue[] = [];
      for (let index = 0; index < length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (
          !descriptor ||
          !descriptor.enumerable ||
          'get' in descriptor ||
          'set' in descriptor
        ) {
          record(context, child(path, index), 'TYPE');
          return undefined;
        }
        const item = readJsonValue(
          context,
          descriptor.value,
          child(path, index),
          depth + 1,
        );
        if (item === undefined) {
          return undefined;
        }
        values.push(item);
      }
      for (const key of Reflect.ownKeys(value)) {
        if (key === 'length') {
          continue;
        }
        const indexKey =
          typeof key === 'string' ? canonicalArrayIndex(key) : undefined;
        if (indexKey === undefined || indexKey >= length) {
          record(context, path, 'UNKNOWN_PROPERTY');
          return undefined;
        }
      }
      return values;
    }
    if (!isPlainObject(value)) {
      record(context, path, 'TYPE');
      return undefined;
    }
    const output: Record<string, JsonValue> = {};
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') {
        record(context, path, 'TYPE');
        return undefined;
      }
      // Structured-data keys must be well-formed Unicode exactly like values.
      // The allowed key vocabulary itself stays open (except UNSAFE_KEYS).
      if (!hasOnlyValidUnicode(key)) {
        record(context, child(path, key), 'TYPE');
        return undefined;
      }
      if (UNSAFE_KEYS.has(key)) {
        record(context, child(path, key), 'UNSAFE_KEY');
        return undefined;
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable) {
        record(context, child(path, key), 'TYPE');
        return undefined;
      }
      if ('get' in descriptor || 'set' in descriptor) {
        record(context, child(path, key), 'TYPE');
        return undefined;
      }
      const item = readJsonValue(
        context,
        descriptor.value,
        child(path, key),
        depth + 1,
      );
      if (item === undefined) {
        return undefined;
      }
      output[key] = item;
    }
    return output;
  } finally {
    context.ancestors.delete(value as object);
  }
}

function readBody(
  context: Context,
  value: unknown,
  path: string,
  depth: number,
): Body | undefined {
  const base = isPlainObject(value) ? value : undefined;
  if (!base) {
    record(context, path, 'TYPE');
    return undefined;
  }
  const formatDescriptor = Object.getOwnPropertyDescriptor(base, 'format');
  if (
    formatDescriptor !== undefined &&
    'value' in formatDescriptor &&
    !countElement(context, child(path, 'format'))
  ) {
    return undefined;
  }
  const format = formatDescriptor && 'value' in formatDescriptor
    ? formatDescriptor.value
    : undefined;
  if (
    typeof format !== 'string' ||
    !(BODY_FORMATS as readonly string[]).includes(format)
  ) {
    record(context, child(path, 'format'), 'ENUM');
    return undefined;
  }
  if (format === 'plain') {
    const recordValue = readRecord(
      context,
      value,
      path,
      depth,
      new Set(['format', 'text']),
      ['format', 'text'],
    );
    if (recordValue === undefined) {
      return undefined;
    }
    const text = readString(
      context,
      recordValue.values.get('text'),
      child(path, 'text'),
      depth + 1,
      'text',
    );
    return text === undefined ? undefined : { format: 'plain', text };
  }
  const recordValue = readRecord(
    context,
    value,
    path,
    depth,
    new Set(['format', 'codec', 'formatVersion', 'data', 'plainText']),
    ['format', 'codec', 'formatVersion', 'data', 'plainText'],
  );
  if (recordValue === undefined) {
    return undefined;
  }
  const codec = readString(
    context,
    recordValue.values.get('codec'),
    child(path, 'codec'),
    depth + 1,
    'identifier',
  );
  const formatVersion = readNumber(
    context,
    recordValue.values.get('formatVersion'),
    child(path, 'formatVersion'),
    depth + 1,
    'safeInteger',
  );
  const data = readJsonValue(
    context,
    recordValue.values.get('data'),
    child(path, 'data'),
    depth + 1,
  );
  const plainText = readString(
    context,
    recordValue.values.get('plainText'),
    child(path, 'plainText'),
    depth + 1,
    'text',
  );
  if (formatVersion !== undefined && formatVersion < 0) {
    record(context, child(path, 'formatVersion'), 'LIMIT');
    return undefined;
  }
  if (
    codec === undefined ||
    formatVersion === undefined ||
    data === undefined ||
    plainText === undefined
  ) {
    return undefined;
  }
  return {
    format: 'structured',
    codec,
    formatVersion,
    data,
    plainText,
  };
}

function readContent(
  context: Context,
  value: unknown,
  path: string,
  depth: number,
  family: TimelineEntry['family'],
): EntryContent | undefined {
  const recordValue = readRecord(
    context,
    value,
    path,
    depth,
    new Set(['kind', 'body', 'changes']),
    ['kind'],
  );
  if (recordValue === undefined) {
    return undefined;
  }
  const kindValue = recordValue.values.get('kind');
  if (
    recordValue.values.has('kind') &&
    !countElement(context, child(path, 'kind'))
  ) {
    return undefined;
  }
  if (
    typeof kindValue !== 'string' ||
    !(CONTENT_KINDS as readonly string[]).includes(kindValue)
  ) {
    record(context, child(path, 'kind'), 'ENUM');
    return undefined;
  }
  const kind = kindValue as EntryContent['kind'];
  if (kind !== family) {
    record(context, child(path, 'kind'), 'FAMILY_CONTENT_MISMATCH');
    return undefined;
  }
  if (kind === 'comment') {
    if (recordValue.values.has('changes')) {
      record(context, child(path, 'changes'), 'UNKNOWN_PROPERTY');
      return undefined;
    }
    if (!recordValue.values.has('body')) {
      record(context, child(path, 'body'), 'REQUIRED');
      return undefined;
    }
    const body = readBody(
      context,
      recordValue.values.get('body'),
      child(path, 'body'),
      depth + 1,
    );
    return body === undefined ? undefined : { kind, body };
  }
  if (kind === 'change') {
    if (recordValue.values.has('body')) {
      record(context, child(path, 'body'), 'UNKNOWN_PROPERTY');
      return undefined;
    }
    if (!recordValue.values.has('changes')) {
      record(context, child(path, 'changes'), 'REQUIRED');
      return undefined;
    }
    const changes = readArray(
      context,
      recordValue.values.get('changes'),
      child(path, 'changes'),
      depth + 1,
      1,
      context.limits.changesPerEntryMax,
    );
    if (changes === undefined) {
      return undefined;
    }
    const output: ChangeView[] = [];
    for (let index = 0; index < changes.length; index += 1) {
      const change = readChange(
        context,
        changes.read(index),
        child(child(path, 'changes'), index),
        depth + 2,
      );
      if (change === undefined) {
        return undefined;
      }
      output.push(change);
    }
    return { kind, changes: output };
  }
  if (recordValue.values.has('changes')) {
    record(context, child(path, 'changes'), 'UNKNOWN_PROPERTY');
    return undefined;
  }
  let body: Body | undefined;
  if (recordValue.values.has('body')) {
    body = readBody(
      context,
      recordValue.values.get('body'),
      child(path, 'body'),
      depth + 1,
    );
    if (body === undefined) {
      return undefined;
    }
  }
  return body === undefined ? { kind } : { kind, body };
}

/**
 * Builds a visible entry whose `family` and `content.kind` are correlated by
 * construction. `readContent` has already rejected a mismatch, so setting the
 * family from the content kind is equivalent to the wire family and avoids a
 * cast across the union.
 */
function makeVisibleEntry(
  base: EntryBase,
  content: EntryContent,
): VisibleEntry {
  switch (content.kind) {
    case 'comment':
      return { ...base, family: 'comment', contentState: 'visible', content };
    case 'change':
      return { ...base, family: 'change', contentState: 'visible', content };
    case 'activity':
      return { ...base, family: 'activity', contentState: 'visible', content };
  }
}

function readEntry(
  context: Context,
  value: unknown,
  path: string,
  depth: number,
): TimelineEntry | undefined {
  const commonKeys = [
    'schemaVersion',
    'id',
    'scope',
    'projectionVersion',
    'family',
    'eventType',
    'recordedAt',
    'occurredAt',
    'audience',
    'actor',
    'initiatedBy',
    'summary',
    'source',
    'contentState',
  ] as const;
  const allowed = new Set<string>([...commonKeys, 'content']);
  const requiredKeys = [
    'schemaVersion',
    'id',
    'scope',
    'projectionVersion',
    'family',
    'eventType',
    'recordedAt',
    'audience',
    'actor',
    'summary',
    'source',
    'contentState',
  ] as const;
  const recordValue = readRecord(
    context,
    value,
    path,
    depth,
    allowed,
    requiredKeys,
  );
  if (recordValue === undefined) {
    return undefined;
  }

  const schemaVersion = recordValue.values.get('schemaVersion');
  if (
    recordValue.values.has('schemaVersion') &&
    !countElement(context, child(path, 'schemaVersion'))
  ) {
    return undefined;
  }
  if (schemaVersion !== SUPPORTED_SCHEMA_VERSION) {
    record(
      context,
      child(path, 'schemaVersion'),
      schemaVersion === undefined ? 'REQUIRED' : 'SCHEMA_VERSION_UNSUPPORTED',
    );
    return undefined;
  }

  const id = readString(
    context,
    recordValue.values.get('id'),
    child(path, 'id'),
    depth + 1,
    'identifier',
  );
  const scope = readScope(
    context,
    recordValue.values.get('scope'),
    child(path, 'scope'),
    depth + 1,
  );
  const projectionVersion = readNumber(
    context,
    recordValue.values.get('projectionVersion'),
    child(path, 'projectionVersion'),
    depth + 1,
    'safeInteger',
  );
  if (projectionVersion !== undefined && projectionVersion < 1) {
    record(context, child(path, 'projectionVersion'), 'LIMIT');
  }
  const familyValue = recordValue.values.get('family');
  if (
    recordValue.values.has('family') &&
    !countElement(context, child(path, 'family'))
  ) {
    return undefined;
  }
  if (
    typeof familyValue !== 'string' ||
    !(ENTRY_FAMILIES as readonly string[]).includes(familyValue)
  ) {
    record(context, child(path, 'family'), 'ENUM');
    return undefined;
  }
  const family = familyValue as TimelineEntry['family'];
  const eventType = readString(
    context,
    recordValue.values.get('eventType'),
    child(path, 'eventType'),
    depth + 1,
    'identifier',
  );
  const recordedAt = readString(
    context,
    recordValue.values.get('recordedAt'),
    child(path, 'recordedAt'),
    depth + 1,
    'timestamp',
  );
  const occurredAt = recordValue.values.has('occurredAt')
    ? readString(
        context,
        recordValue.values.get('occurredAt'),
        child(path, 'occurredAt'),
        depth + 1,
        'timestamp',
      )
    : undefined;
  if (recordValue.values.has('occurredAt') && occurredAt === undefined) {
    return undefined;
  }
  const audienceValue = recordValue.values.get('audience');
  if (
    recordValue.values.has('audience') &&
    !countElement(context, child(path, 'audience'))
  ) {
    return undefined;
  }
  if (
    typeof audienceValue !== 'string' ||
    !(AUDIENCES as readonly string[]).includes(audienceValue)
  ) {
    record(context, child(path, 'audience'), 'ENUM');
    return undefined;
  }
  const actor = readActor(
    context,
    recordValue.values.get('actor'),
    child(path, 'actor'),
    depth + 1,
  );
  const initiatedBy = recordValue.values.has('initiatedBy')
    ? readActor(
        context,
        recordValue.values.get('initiatedBy'),
        child(path, 'initiatedBy'),
        depth + 1,
      )
    : undefined;
  if (recordValue.values.has('initiatedBy') && initiatedBy === undefined) {
    return undefined;
  }
  const summary = readString(
    context,
    recordValue.values.get('summary'),
    child(path, 'summary'),
    depth + 1,
    'summary',
  );
  const source = readSource(
    context,
    recordValue.values.get('source'),
    child(path, 'source'),
    depth + 1,
  );
  const contentStateValue = recordValue.values.get('contentState');
  if (
    recordValue.values.has('contentState') &&
    !countElement(context, child(path, 'contentState'))
  ) {
    return undefined;
  }
  if (
    typeof contentStateValue !== 'string' ||
    !(CONTENT_STATES as readonly string[]).includes(contentStateValue)
  ) {
    record(context, child(path, 'contentState'), 'ENUM');
    return undefined;
  }
  const contentState = contentStateValue as TimelineEntry['contentState'];

  if (
    id === undefined ||
    scope === undefined ||
    projectionVersion === undefined ||
    projectionVersion < 1 ||
    eventType === undefined ||
    recordedAt === undefined ||
    actor === undefined ||
    summary === undefined ||
    source === undefined
  ) {
    return undefined;
  }

  const base = {
    schemaVersion: SUPPORTED_SCHEMA_VERSION,
    id,
    scope,
    projectionVersion,
    family,
    eventType,
    recordedAt,
    ...(occurredAt === undefined ? {} : { occurredAt }),
    audience: audienceValue as TimelineEntry['audience'],
    actor,
    ...(initiatedBy === undefined ? {} : { initiatedBy }),
    summary,
    source,
  } as const;

  if (contentState === 'visible') {
    if (!recordValue.values.has('content')) {
      record(context, child(path, 'content'), 'REQUIRED');
      return undefined;
    }
    const content = readContent(
      context,
      recordValue.values.get('content'),
      child(path, 'content'),
      depth + 1,
      family,
    );
    if (content === undefined) {
      return undefined;
    }
    return makeVisibleEntry(base, content);
  }

  if (recordValue.values.has('content')) {
    record(context, child(path, 'content'), 'UNKNOWN_PROPERTY');
    return undefined;
  }
  return {
    ...base,
    contentState,
  };
}

function readSource(
  context: Context,
  value: unknown,
  path: string,
  depth: number,
): EntrySource | undefined {
  const recordValue = readRecord(
    context,
    value,
    path,
    depth,
    new Set(['name', 'eventId']),
    ['name'],
  );
  if (recordValue === undefined) {
    return undefined;
  }
  const name = readString(
    context,
    recordValue.values.get('name'),
    child(path, 'name'),
    depth + 1,
    'identifier',
  );
  if (name === undefined) {
    return undefined;
  }
  const source: EntrySource = { name };
  if (recordValue.values.has('eventId')) {
    const eventId = readString(
      context,
      recordValue.values.get('eventId'),
      child(path, 'eventId'),
      depth + 1,
      'identifier',
    );
    if (eventId === undefined) {
      return undefined;
    }
    source.eventId = eventId;
  }
  return source;
}

function readCapabilities(
  context: Context,
  value: unknown,
  path: string,
  depth: number,
): Capabilities | undefined {
  const recordValue = readRecord(
    context,
    value,
    path,
    depth,
    new Set(['commentAudiences', 'maxCommentBytes']),
    ['commentAudiences', 'maxCommentBytes'],
  );
  if (recordValue === undefined) {
    return undefined;
  }
  const audiencesValue = readArray(
    context,
    recordValue.values.get('commentAudiences'),
    child(path, 'commentAudiences'),
    depth + 1,
    0,
    2,
  );
  if (audiencesValue === undefined) {
    return undefined;
  }
  const commentAudiences: Array<(typeof AUDIENCES)[number]> = [];
  for (let index = 0; index < audiencesValue.length; index += 1) {
    const raw = audiencesValue.read(index);
    if (
      typeof raw !== 'string' ||
      !(AUDIENCES as readonly string[]).includes(raw)
    ) {
      record(
        context,
        child(child(path, 'commentAudiences'), index),
        'ENUM',
      );
      return undefined;
    }
    if (commentAudiences.includes(raw as (typeof AUDIENCES)[number])) {
      record(
        context,
        child(child(path, 'commentAudiences'), index),
        'ENUM',
      );
      return undefined;
    }
    commentAudiences.push(raw as (typeof AUDIENCES)[number]);
  }
  const maxCommentBytes = readNumber(
    context,
    recordValue.values.get('maxCommentBytes'),
    child(path, 'maxCommentBytes'),
    depth + 1,
    'safeInteger',
  );
  if (
    maxCommentBytes === undefined ||
    maxCommentBytes < 0 ||
    maxCommentBytes > context.limits.plainTextBytesMax
  ) {
    if (maxCommentBytes !== undefined) {
      record(context, child(path, 'maxCommentBytes'), 'LIMIT');
    }
    return undefined;
  }
  return { commentAudiences, maxCommentBytes };
}

export function validateTimelineEntry(
  input: unknown,
  options?: EntryValidationOptions,
): ValidationResult<ReadonlyTimelineEntry> {
  const optionRecord = readOptions(options);
  const limits = readLimitOverrides(optionRecord.limits);
  const expectedScope =
    optionRecord.expectedScope === undefined
      ? undefined
      : readExpectedScope(optionRecord.expectedScope);
  const context = createContext(limits, expectedScope);
  try {
    return validateEntryWithContext(context, input);
  } catch {
    record(context, '', 'TYPE');
    return failure(context);
  }
}

function validateEntryWithContext(
  context: Context,
  input: unknown,
): ValidationResult<ReadonlyTimelineEntry> {
  const value = readEntry(context, input, '', 1);
  if (value === undefined || context.issues.length > 0) {
    return failure(context);
  }
  if (jsonUtf8ByteLength(value) > context.limits.entryBytesMax) {
    record(context, '', 'LIMIT');
    return failure(context);
  }
  return success<ReadonlyTimelineEntry>(value);
}

export function validateTimelinePage(
  input: unknown,
  options?: PageValidationOptions,
): ValidationResult<ReadonlyTimelinePage> {
  const optionRecord = readOptions(options);
  const limits = readLimitOverrides(optionRecord.limits);
  const expectedScope =
    optionRecord.expectedScope === undefined
      ? undefined
      : readExpectedScope(optionRecord.expectedScope);
  const expectedViewId =
    optionRecord.expectedViewId === undefined
      ? undefined
      : readExpectedString(optionRecord.expectedViewId, 'expectedViewId');
  const context = createContext(limits, expectedScope);
  try {
    return validatePageWithContext(context, limits, input, expectedViewId);
  } catch {
    record(context, '', 'TYPE');
    return failure(context);
  }
}

function validatePageWithContext(
  context: Context,
  limits: ResolvedLimits,
  input: unknown,
  expectedViewId: string | undefined,
): ValidationResult<ReadonlyTimelinePage> {
  const recordValue = readRecord(
    context,
    input,
    '',
    1,
    new Set(['scope', 'viewId', 'accessVersion', 'entries', 'nextCursor', 'capabilities']),
    ['scope', 'viewId', 'accessVersion', 'entries', 'nextCursor', 'capabilities'],
  );
  if (recordValue === undefined) {
    return failure(context);
  }
  const scope = readScope(
    context,
    recordValue.values.get('scope'),
    '/scope',
    2,
  );
  const viewId = readString(
    context,
    recordValue.values.get('viewId'),
    '/viewId',
    2,
    'identifier',
  );
  const accessVersion = readString(
    context,
    recordValue.values.get('accessVersion'),
    '/accessVersion',
    2,
    'identifier',
  );
  if (expectedViewId !== undefined && viewId !== undefined && viewId !== expectedViewId) {
    record(context, '/viewId', 'VALUE_MISMATCH');
  }
  const entriesValue = recordValue.values.get('entries');
  const entries = readArray(
    context,
    entriesValue,
    '/entries',
    2,
    0,
    limits.pageSizeMax,
  );
  const capabilities = readCapabilities(
    context,
    recordValue.values.get('capabilities'),
    '/capabilities',
    2,
  );
  const nextCursorValue = recordValue.values.get('nextCursor');
  let nextCursor: string | null = null;
  if (nextCursorValue !== null) {
    if (typeof nextCursorValue !== 'string') {
      record(context, '/nextCursor', 'CURSOR_INVALID');
    } else if (
      nextCursorValue.length === 0 ||
      !hasOnlyValidUnicode(nextCursorValue) ||
      nextCursorValue.length > limits.cursorBytesMax ||
      utf8ByteLength(nextCursorValue) > limits.cursorBytesMax
    ) {
      record(context, '/nextCursor', 'CURSOR_INVALID');
    } else {
      nextCursor = nextCursorValue;
    }
  }

  if (
    scope === undefined ||
    viewId === undefined ||
    accessVersion === undefined ||
    entries === undefined ||
    capabilities === undefined
  ) {
    return failure(context);
  }
  if (nextCursorValue !== null && nextCursor === null) {
    return failure(context);
  }

  const rawEntries: TimelineEntry[] = [];
  const deduped: TimelineEntry[] = [];
  const seen = new Map<string, { version: number; canonical: string }>();
  for (let index = 0; index < entries.length; index += 1) {
    if (context.stopped) {
      break;
    }
    const entryContext = createContext(limits, scope);
    const entry = readEntry(
      entryContext,
      entries.read(index),
      child('/entries', index),
      1,
    );
    mergeIssues(context, entryContext);
    if (context.stopped) {
      break;
    }
    if (entry === undefined || entryContext.issues.length > 0) {
      continue;
    }
    if (jsonUtf8ByteLength(entry) > limits.entryBytesMax) {
      record(context, child('/entries', index), 'LIMIT');
      continue;
    }
    // Keep every sanitized row, including exact duplicates, so the page byte
    // limit is checked against the original response size rather than the
    // deduplicated output. Raw input is never stringified (getters/toJSON).
    rawEntries.push(entry);
    const previous = seen.get(entry.id);
    const canonical = canonicalJson(entry);
    if (previous) {
      if (
        previous.version !== entry.projectionVersion ||
        previous.canonical !== canonical
      ) {
        record(
          context,
          child('/entries', index),
          'PROJECTION_CONFLICT',
        );
      }
      continue;
    }
    seen.set(entry.id, {
      version: entry.projectionVersion,
      canonical,
    });
    deduped.push(entry);
  }
  if (context.stopped) {
    return failure(context);
  }
  // Check the size of the sanitized original rows (duplicates included) plus
  // the page envelope before deduplication. Otherwise a response made of many
  // duplicate rows could exceed the 1 MiB limit and still pass after merging.
  const rawPage: TimelinePage = {
    scope,
    viewId,
    accessVersion,
    entries: rawEntries,
    nextCursor,
    capabilities,
  };
  if (jsonUtf8ByteLength(rawPage) > limits.pageResponseBytesMax) {
    record(context, '', 'LIMIT');
    return failure(context);
  }
  if (context.issues.length > 0) {
    return failure(context);
  }
  const page: TimelinePage = {
    scope,
    viewId,
    accessVersion,
    entries: deduped,
    nextCursor,
    capabilities,
  };
  if (jsonUtf8ByteLength(page) > limits.pageResponseBytesMax) {
    record(context, '', 'LIMIT');
    return failure(context);
  }
  return success<ReadonlyTimelinePage>(page);
}

function readReceipt(
  context: Context,
  value: unknown,
  path: string,
  depth: number,
): SubmissionReceipt | undefined {
  const recordValue = readRecord(
    context,
    value,
    path,
    depth,
    new Set(['submissionId', 'scope', 'entryId', 'committedAt', 'projection']),
    ['submissionId', 'scope', 'entryId', 'committedAt', 'projection'],
  );
  if (recordValue === undefined) {
    return undefined;
  }
  const submissionId = readString(
    context,
    recordValue.values.get('submissionId'),
    child(path, 'submissionId'),
    depth + 1,
    'identifier',
  );
  const receiptScope = readScope(
    context,
    recordValue.values.get('scope'),
    child(path, 'scope'),
    depth + 1,
  );
  const entryId = readString(
    context,
    recordValue.values.get('entryId'),
    child(path, 'entryId'),
    depth + 1,
    'identifier',
  );
  const committedAt = readString(
    context,
    recordValue.values.get('committedAt'),
    child(path, 'committedAt'),
    depth + 1,
    'timestamp',
  );
  const projectionValue = recordValue.values.get('projection');
  if (
    typeof projectionValue !== 'string' ||
    !(SUBMISSION_PROJECTIONS as readonly string[]).includes(projectionValue)
  ) {
    record(context, child(path, 'projection'), 'ENUM');
    return undefined;
  }
  if (
    submissionId === undefined ||
    receiptScope === undefined ||
    entryId === undefined ||
    committedAt === undefined
  ) {
    return undefined;
  }
  return {
    submissionId,
    scope: receiptScope,
    entryId,
    committedAt,
    projection: projectionValue as SubmissionReceipt['projection'],
  };
}

export function validateSubmissionStatus(
  input: unknown,
  options?: SubmissionValidationOptions,
): ValidationResult<ReadonlySubmissionStatus> {
  const optionRecord = readOptions(options);
  const expectedScope =
    optionRecord.expectedScope === undefined
      ? undefined
      : readExpectedScope(optionRecord.expectedScope);
  const expectedSubmissionId =
    optionRecord.expectedSubmissionId === undefined
      ? undefined
      : readExpectedString(
          optionRecord.expectedSubmissionId,
          'expectedSubmissionId',
        );
  const context = createContext({ ...LIMITS } as ResolvedLimits, expectedScope);
  try {
    return validateSubmissionWithContext(
      context,
      input,
      expectedSubmissionId,
    );
  } catch {
    record(context, '', 'TYPE');
    return failure(context);
  }
}

function validateSubmissionWithContext(
  context: Context,
  input: unknown,
  expectedSubmissionId: string | undefined,
): ValidationResult<ReadonlySubmissionStatus> {
  const statusRecord = isPlainObject(input) ? input : undefined;
  if (!statusRecord) {
    record(context, '', 'TYPE');
    return failure(context);
  }
  const statusDescriptor = Object.getOwnPropertyDescriptor(statusRecord, 'status');
  const statusValue =
    statusDescriptor && 'value' in statusDescriptor
      ? statusDescriptor.value
      : undefined;
  if (
    typeof statusValue !== 'string' ||
    !(SUBMISSION_STATUSES as readonly string[]).includes(statusValue)
  ) {
    record(context, '/status', 'ENUM');
    return failure(context);
  }
  let result: SubmissionStatus;
  if (statusValue === 'committed') {
    const recordValue = readRecord(
      context,
      input,
      '',
      1,
      new Set(['status', 'receipt']),
      ['status', 'receipt'],
    );
    if (recordValue === undefined) {
      return failure(context);
    }
    const receipt = readReceipt(
      context,
      recordValue.values.get('receipt'),
      '/receipt',
      2,
    );
    if (receipt === undefined) {
      return failure(context);
    }
    result = { status: 'committed', receipt };
  } else if (statusValue === 'pending') {
    const recordValue = readRecord(
      context,
      input,
      '',
      1,
      new Set(['status', 'retryAfterMs']),
      ['status'],
    );
    if (recordValue === undefined) {
      return failure(context);
    }
    if (recordValue.values.has('retryAfterMs')) {
      const retryAfterMs = readNumber(
        context,
        recordValue.values.get('retryAfterMs'),
        '/retryAfterMs',
        2,
        'safeInteger',
      );
      if (retryAfterMs === undefined || retryAfterMs < 0) {
        if (retryAfterMs !== undefined) {
          record(context, '/retryAfterMs', 'LIMIT');
        }
        return failure(context);
      }
      result = { status: 'pending', retryAfterMs };
    } else {
      result = { status: 'pending' };
    }
  } else if (statusValue === 'rejected') {
    const recordValue = readRecord(
      context,
      input,
      '',
      1,
      new Set(['status', 'code', 'message']),
      ['status', 'code', 'message'],
    );
    if (recordValue === undefined) {
      return failure(context);
    }
    const code = readString(
      context,
      recordValue.values.get('code'),
      '/code',
      2,
      'identifier',
    );
    const message = readString(
      context,
      recordValue.values.get('message'),
      '/message',
      2,
      'text',
    );
    if (
      code === undefined ||
      message === undefined ||
      message.length === 0 ||
      utf8ByteLength(message) > LIMITS.errorMessageBytesMax
    ) {
      if (message !== undefined && utf8ByteLength(message) > LIMITS.errorMessageBytesMax) {
        record(context, '/message', 'LIMIT');
      }
      if (message !== undefined && message.length === 0) {
        record(context, '/message', 'FORMAT');
      }
      return failure(context);
    }
    result = { status: 'rejected', code, message };
  } else {
    const recordValue = readRecord(
      context,
      input,
      '',
      1,
      new Set(['status']),
      ['status'],
    );
    if (recordValue === undefined) {
      return failure(context);
    }
    result = {
      status: statusValue as Exclude<SubmissionStatus['status'], 'committed' | 'pending' | 'rejected'>,
    };
  }
  if (
    statusValue === 'committed' &&
    result.status === 'committed' &&
    expectedSubmissionId !== undefined &&
    result.receipt.submissionId !== expectedSubmissionId
  ) {
    record(context, '/receipt/submissionId', 'VALUE_MISMATCH');
  }
  if (context.issues.length > 0) {
    return failure(context);
  }
  return success<ReadonlySubmissionStatus>(result);
}

export { isStrictUtcTimestamp };
