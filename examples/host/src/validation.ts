/**
 * Strict, closed-DTO validation for the reference host.
 *
 * The host must not trust the SDK, the browser, or a JSON body. Every public
 * input is re-checked here: bytes, nesting, forbidden keys, unknown properties,
 * audience / plain format, line-ending normalization, the 16 KiB limit, and
 * blank bodies. Errors never echo the offending value.
 */

import { createHash, timingSafeEqual } from 'node:crypto';

// @ts-ignore Node type stripping requires an explicit .ts specifier.
import { HostError } from './errors.ts';
// @ts-ignore Node type stripping requires an explicit .ts specifier.
import type { HostActivityContent, HostChangeView, HostDisplayValue, } from './types.ts';
import type { JsonValue, PlainBody, StructuredBody, } from '@timelinekit/core';

export const FORBIDDEN_KEYS = Object.freeze([
  '__proto__',
  'prototype',
  'constructor',
] as const);

const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]/u;

export function invalid(detail: string): never {
  throw new HostError('CONTRACT_INVALID', detail);
}

export function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

export function normalizeLf(value: string): string {
  return value.replace(/\r\n?/gu, '\n');
}

export function hasValidUnicode(value: string): boolean {
  return !LONE_SURROGATE.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Validate a closed object and reject accessors, symbol keys, and unknown
 * properties. This is intentionally stricter than JSON: it also protects
 * programmatic callers from passing prototype-polluting values.
 */
export function readClosedRecord(
  value: unknown,
  name: string,
  allowed: readonly string[],
): Record<string, unknown> {
  if (!isRecord(value)) {
    invalid(`${name} must be an object`);
  }
  const allowedSet = new Set(allowed);
  for (const key of Object.getOwnPropertyNames(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined) {
      invalid(`${name} has an unreadable property`);
    }
    if (
      !('value' in descriptor) ||
      descriptor.get !== undefined ||
      descriptor.set !== undefined
    ) {
      invalid(`${name} must not contain accessors`);
    }
    if (!allowedSet.has(key)) {
      invalid(`${name} has an unknown property`);
    }
  }
  for (const symbol of Object.getOwnPropertySymbols(value)) {
    void symbol;
    invalid(`${name} must not contain symbol properties`);
  }
  return value;
}

/** Data-only property access after `readClosedRecord`. */
export function prop(
  record: Record<string, unknown>,
  key: string,
): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  return descriptor !== undefined && 'value' in descriptor
    ? descriptor.value
    : undefined;
}

function codePointLength(value: string): number {
  let length = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      index += 1;
    }
    length += 1;
  }
  return length;
}

export function readIdentifier(value: unknown, name: string): string {
  if (typeof value !== 'string') {
    invalid(`${name} must be a string`);
  }
  // The wire/core contract counts Unicode code points, not UTF-16 code units.
  const length = codePointLength(value);
  if (length === 0 || length > 256) {
    invalid(`${name} must be 1..256 characters`);
  }
  if (!hasValidUnicode(value) || CONTROL_CHARACTERS.test(value)) {
    invalid(`${name} must not contain control characters`);
  }
  return value;
}

export function readText(
  value: unknown,
  name: string,
  maxBytes: number,
  allowEmpty = false,
): string {
  if (typeof value !== 'string') {
    invalid(`${name} must be a string`);
  }
  if (!hasValidUnicode(value)) {
    invalid(`${name} must be valid Unicode`);
  }
  if (!allowEmpty && value.length === 0) {
    invalid(`${name} must not be empty`);
  }
  if (value.includes('\u0000')) {
    invalid(`${name} must not contain NUL`);
  }
  if (utf8Bytes(value) > maxBytes) {
    invalid(`${name} exceeds its byte limit`);
  }
  return value;
}

export function readActor(value: unknown, name: string): {
  kind: 'user' | 'service' | 'system';
  id?: string;
  label: string;
} {
  const record = readClosedRecord(value, name, ['kind', 'id', 'label']);
  const kind = prop(record, 'kind');
  if (kind !== 'user' && kind !== 'service' && kind !== 'system') {
    invalid(`${name}.kind is invalid`);
  }
  const label = readText(prop(record, 'label'), `${name}.label`, 1024);
  const actor: {
    kind: 'user' | 'service' | 'system';
    id?: string;
    label: string;
  } = { kind, label };
  if (prop(record, 'id') !== undefined) {
    actor.id = readIdentifier(prop(record, 'id'), `${name}.id`);
  }
  return actor;
}

export function readUtcTimestamp(
  value: unknown,
  name: string,
): string {
  if (typeof value !== 'string') {
    invalid(`${name} must be a UTC timestamp`);
  }
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/u.exec(
      value,
    );
  if (match === null) {
    invalid(`${name} must be a UTC timestamp`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  // Pure Gregorian arithmetic: `Date.UTC` remaps years 0..99 to 1900..1999,
  // which would reject valid `0000`..`0099` wire timestamps that core accepts.
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [
    31,
    leap ? 29 : 28,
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
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > maxDay ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    invalid(`${name} must be a valid UTC timestamp`);
  }
  return value;
}

export function readScope(value: unknown): {
  tenantId: string;
  subject: { type: string; id: string };
} {
  const record = readClosedRecord(value, 'scope', ['tenantId', 'subject']);
  const subject = readClosedRecord(prop(record, 'subject'), 'scope.subject', [
    'type',
    'id',
  ]);
  return {
    tenantId: readIdentifier(prop(record, 'tenantId'), 'scope.tenantId'),
    subject: {
      type: readIdentifier(prop(subject, 'type'), 'scope.subject.type'),
      id: readIdentifier(prop(subject, 'id'), 'scope.subject.id'),
    },
  };
}

export function normalizePlainBody(
  value: unknown,
  maxBytes: number,
): { format: 'plain'; text: string } {
  const record = readClosedRecord(value, 'body', ['format', 'text']);
  if (prop(record, 'format') !== 'plain') {
    invalid('body.format must be plain');
  }
  const raw = readText(prop(record, 'text'), 'body.text', maxBytes * 2 + 2, true);
  const normalized = normalizeLf(raw);
  if (normalized.trim().length === 0) {
    invalid('body.text must not be blank');
  }
  if (utf8Bytes(normalized) > maxBytes) {
    invalid('body.text exceeds its byte limit');
  }
  return { format: 'plain', text: normalized };
}

/** Deep JSON scan for structured bodies. Bounded by depth and element count. */
export function assertJsonValue(
  value: unknown,
  options: { depthMax: number; elementsMax: number },
): number {
  let elements = 0;

  const walk = (node: unknown, depth: number): void => {
    elements += 1;
    if (elements > options.elementsMax) {
      invalid('JSON payload has too many elements');
    }
    if (depth > options.depthMax) {
      invalid('JSON payload is too deeply nested');
    }
    if (node === null) {
      return;
    }
    switch (typeof node) {
      case 'string':
        if (!hasValidUnicode(node)) {
          invalid('JSON payload contains invalid Unicode');
        }
        return;
      case 'boolean':
        return;
      case 'number':
        if (!Number.isFinite(node)) {
          invalid('JSON payload contains a non-finite number');
        }
        return;
      case 'object':
        break;
      default:
        invalid('JSON payload contains a non-JSON value');
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item, depth + 1);
      }
      return;
    }
    if (!isRecord(node)) {
      invalid('JSON payload contains a non-JSON object');
    }
    for (const key of Object.getOwnPropertyNames(node)) {
      if ((FORBIDDEN_KEYS as readonly string[]).includes(key)) {
        invalid('JSON payload contains a forbidden key');
      }
      const descriptor = Object.getOwnPropertyDescriptor(node, key);
      if (descriptor === undefined || !('value' in descriptor)) {
        invalid('JSON payload contains an accessor');
      }
      walk(descriptor.value, depth + 1);
    }
    for (const symbol of Object.getOwnPropertySymbols(node)) {
      void symbol;
      invalid('JSON payload contains a symbol key');
    }
  };

  walk(value, 0);
  return elements;
}

function readStructuredBody(
  value: unknown,
  maxBytes: number,
): StructuredBody {
  const record = readClosedRecord(value, 'body', [
    'format',
    'codec',
    'formatVersion',
    'data',
    'plainText',
  ]);
  if (prop(record, 'format') !== 'structured') {
    invalid('body.format must be structured');
  }
  const formatVersion = prop(record, 'formatVersion');
  if (
    typeof formatVersion !== 'number' ||
    !Number.isSafeInteger(formatVersion) ||
    formatVersion < 0
  ) {
    invalid('body.formatVersion must be a non-negative safe integer');
  }
  const plainText = normalizeLf(
    readText(prop(record, 'plainText'), 'body.plainText', maxBytes * 2 + 2, true),
  );
  if (utf8Bytes(plainText) > maxBytes) {
    invalid('body.plainText exceeds its byte limit');
  }
  assertJsonValue(prop(record, 'data'), {
    depthMax: 16,
    elementsMax: 10_000,
  });
  return {
    format: 'structured',
    codec: readIdentifier(prop(record, 'codec'), 'body.codec'),
    formatVersion,
    data: prop(record, 'data') as JsonValue,
    plainText,
  };
}

export function readDisplayValue(
  value: unknown,
  name: string,
): HostDisplayValue {
  const record = readClosedRecord(value, name, ['state', 'value']);
  const state = prop(record, 'state');
  if (state === 'absent' || state === 'redacted') {
    return { state };
  }
  if (state !== 'value') {
    invalid(`${name}.state is invalid`);
  }
  const raw = prop(record, 'value');
  if (
    raw !== null &&
    typeof raw !== 'boolean' &&
    typeof raw !== 'number' &&
    typeof raw !== 'string'
  ) {
    invalid(`${name}.value is invalid`);
  }
  if (typeof raw === 'number' && !Number.isFinite(raw)) {
    invalid(`${name}.value must be finite`);
  }
  if (typeof raw === 'string') {
    readText(raw, `${name}.value`, 16 * 1024, true);
  }
  return {
    state: 'value',
    value: raw as null | boolean | number | string,
  };
}

export function readChangeView(value: unknown, name: string): HostChangeView {
  const record = readClosedRecord(value, name, [
    'fieldId',
    'label',
    'before',
    'after',
  ]);
  return {
    fieldId: readIdentifier(prop(record, 'fieldId'), `${name}.fieldId`),
    label: readText(prop(record, 'label'), `${name}.label`, 1024),
    before: readDisplayValue(prop(record, 'before'), `${name}.before`),
    after: readDisplayValue(prop(record, 'after'), `${name}.after`),
  };
}

function readBody(
  value: unknown,
  maxBytes: number,
): PlainBody | StructuredBody {
  const record = readClosedRecord(value, 'body', [
    'format',
    'text',
    'codec',
    'formatVersion',
    'data',
    'plainText',
  ]);
  const format = prop(record, 'format');
  if (format === 'plain') {
    return normalizePlainBody(value, maxBytes);
  }
  if (format === 'structured') {
    return readStructuredBody(value, maxBytes);
  }
  invalid('body.format is invalid');
}

/** Validate source activity content and normalize plain line endings. */
export function readActivityContent(
  value: unknown,
  maxTextBytes: number,
): HostActivityContent {
  const outer = readClosedRecord(value, 'content', ['kind', 'body', 'changes']);
  const kind = prop(outer, 'kind');
  if (kind === 'comment') {
    readClosedRecord(value, 'content', ['kind', 'body']);
    if (prop(outer, 'body') === undefined) {
      invalid('content.body is required');
    }
    return { kind, body: readBody(prop(outer, 'body'), maxTextBytes) };
  }
  if (kind === 'activity') {
    readClosedRecord(value, 'content', ['kind', 'body']);
    if (prop(outer, 'body') === undefined) {
      return { kind };
    }
    return { kind, body: readBody(prop(outer, 'body'), maxTextBytes) };
  }
  if (kind === 'change') {
    readClosedRecord(value, 'content', ['kind', 'changes']);
    const changes = prop(outer, 'changes');
    if (!Array.isArray(changes) || changes.length < 1) {
      invalid('content.changes must be a non-empty array');
    }
    if (changes.length > 50) {
      invalid('content.changes exceeds the item limit');
    }
    return {
      kind,
      changes: changes.map((change, index) =>
        readChangeView(change, `content.changes[${index}]`),
      ),
    };
  }
  invalid('content.kind is invalid');
}

export function safeEqualString(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

export function sha256Hex(parts: readonly string[]): string {
  return createHash('sha256')
    .update(JSON.stringify(parts), 'utf8')
    .digest('hex');
}

export function sha256Text(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
