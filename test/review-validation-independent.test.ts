/**
 * Independent regression tests for the external-review V1-V4 findings.
 *
 * Owned by the independent verifier (not the validator owner). These tests use
 * only the public `@timelinekit/core` entry point and self-contained fixtures;
 * they do not import validator internals or the owner's regression file.
 *
 * V1: after an array's descriptors are inspected, validation must use those
 *     snapshotted values. It must not re-read elements through [[Get]], which
 *     would execute a Proxy-substituted getter.
 * V2: an own key `4294967295` is not an array index (2^32-1 is not a valid
 *     array index) and must not be silently dropped.
 * V3: `jsonElementsPerEntryMax` counts every JSON value node exactly once,
 *     including the root and discriminator/tag values: 10,000 accepted,
 *     10,001 rejected, and the reviewed 10,007-node entry rejected.
 * V4: structured-data object keys must obey the same well-formed Unicode rule
 *     as values; lone surrogates are rejected, surrogate pairs are accepted.
 */

import { describe, expect, it } from 'vitest';

import {
  validateTimelineEntry,
  type JsonValue,
  type TimelineEntry,
} from '@timelinekit/core';

const scope = {
  tenantId: 'tenant_review_validation',
  subject: { type: 'incident', id: 'INC-REVIEW-VALIDATION' },
} as const;

function baseEntry(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: 'evt_review_validation',
    scope,
    projectionVersion: 1,
    family: 'activity',
    eventType: 'record.created',
    recordedAt: '2026-01-01T00:00:00Z',
    audience: 'participants',
    actor: { kind: 'user', label: 'Independent Reviewer' },
    summary: 'review validation fixture',
    source: { name: 'review-validation-independent' },
    contentState: 'visible',
    content: { kind: 'activity' },
    ...overrides,
  };
}

function validChange(label: string): Record<string, unknown> {
  return {
    fieldId: 'status',
    label,
    before: { state: 'value', value: 'old' },
    after: { state: 'value', value: 'new' },
  };
}

function changeEntry(changes: unknown): Record<string, unknown> {
  return baseEntry({
    family: 'change',
    eventType: 'record.fieldsChanged',
    content: { kind: 'change', changes },
  });
}

function structuredEntry(data: unknown): Record<string, unknown> {
  return baseEntry({
    content: {
      kind: 'activity',
      body: {
        format: 'structured',
        codec: 'review.codec',
        formatVersion: 1,
        data,
        plainText: 'structured fallback',
      },
    },
  });
}

function issueCodes(
  result: ReturnType<typeof validateTimelineEntry>,
): string[] {
  return result.ok ? [] : result.issues.map((issue) => issue.code);
}

/** Independent JSON value-node count: root plus every object/array value. */
function countJsonNodes(value: unknown): number {
  if (value === null || typeof value !== 'object') {
    return 1;
  }
  if (Array.isArray(value)) {
    let total = 1;
    for (const item of value as unknown[]) {
      total += countJsonNodes(item);
    }
    return total;
  }
  let total = 1;
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    total += countJsonNodes(record[key]);
  }
  return total;
}

function entryWithNodeCount(total: number): Record<string, unknown> {
  const empty = structuredEntry([]);
  const baseNodes = countJsonNodes(empty);
  if (total < baseNodes) {
    throw new Error(`requested node count ${total} is below fixture base ${baseNodes}`);
  }
  const data = Array.from({ length: total - baseNodes }, () => 0);
  const entry = structuredEntry(data);
  const actual = countJsonNodes(entry);
  if (actual !== total) {
    throw new Error(`fixture node count is ${actual}, expected ${total}`);
  }
  return entry;
}

// ---------------------------------------------------------------------------
// V1: descriptor snapshot, never a post-inspection [[Get]]
// ---------------------------------------------------------------------------

describe('V1 array descriptor snapshot', () => {
  it('does not execute a getter re-read after descriptor inspection', () => {
    // Positive control: the same fixture shape is accepted when the element is
    // an ordinary data property.
    expect(validateTimelineEntry(changeEntry([validChange('CONTROL')])).ok).toBe(
      true,
    );

    const descriptorChange = validChange('DESCRIPTOR');
    const getterChange = validChange('GETTER');
    let getterCalls = 0;

    const target: unknown[] = [];
    Object.defineProperty(target, '0', {
      enumerable: true,
      configurable: true,
      get() {
        getterCalls += 1;
        return getterChange;
      },
    });
    const proxy = new Proxy(target, {
      getOwnPropertyDescriptor(arrayTarget, property) {
        if (property === '0') {
          // Report the accessor as a plain data descriptor. The validator may
          // trust this snapshot, but it must not then re-read proxy['0'].
          return {
            configurable: true,
            enumerable: true,
            writable: false,
            value: descriptorChange,
          };
        }
        return Reflect.getOwnPropertyDescriptor(arrayTarget, property);
      },
    });

    const result = validateTimelineEntry(changeEntry(proxy));

    expect(
      getterCalls,
      'validator re-read an array element through [[Get]] after inspecting its descriptor',
    ).toBe(0);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const value: TimelineEntry = result.value;
      expect(value.contentState).toBe('visible');
      if (value.contentState === 'visible') {
        expect(value.content.kind).toBe('change');
        if (value.content.kind === 'change') {
          expect(
            value.content.changes[0]?.label,
            'validator used a value substituted after descriptor inspection',
          ).toBe('DESCRIPTOR');
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// V2: 4294967295 is not an array index and must not be dropped
// ---------------------------------------------------------------------------

describe('V2 array own-key boundary', () => {
  it('rejects own key 4294967295 on the changes array', () => {
    const control = changeEntry([validChange('CONTROL')]);
    expect(validateTimelineEntry(control).ok).toBe(true);

    const changes = [validChange('KEPT')];
    Object.defineProperty(changes, '4294967295', {
      value: 'MUST-NOT-BE-SILENTLY-DROPPED',
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const result = validateTimelineEntry(changeEntry(changes));
    expect(
      result.ok,
      'own key 4294967295 was accepted and its value silently dropped',
    ).toBe(false);
    expect(issueCodes(result)).toContain('UNKNOWN_PROPERTY');
  });
});

// ---------------------------------------------------------------------------
// V3: exact JSON node counting boundary
// ---------------------------------------------------------------------------

describe('V3 JSON node limit', () => {
  it('accepts exactly 10000 nodes and rejects 10001 and the reviewed 10007', () => {
    const atLimit = entryWithNodeCount(10_000);
    expect(countJsonNodes(atLimit)).toBe(10_000);
    const atLimitResult = validateTimelineEntry(atLimit);
    expect(
      atLimitResult.ok,
      'a 10000-node entry must be accepted',
    ).toBe(true);

    for (const total of [10_001, 10_007]) {
      const overLimit = entryWithNodeCount(total);
      expect(countJsonNodes(overLimit)).toBe(total);
      const result = validateTimelineEntry(overLimit);
      expect(
        result.ok,
        `a ${total}-node entry was accepted above the 10000-node limit`,
      ).toBe(false);
      expect(issueCodes(result)).toContain('LIMIT');
    }
  });
});

// ---------------------------------------------------------------------------
// V4: structured-data object keys and well-formed Unicode
// ---------------------------------------------------------------------------

describe('V4 structured-data object keys', () => {
  it('rejects lone-surrogate keys but accepts well-formed surrogate pairs', () => {
    // Positive control: non-BMP and multilingual keys are well-formed.
    const wellFormed = {
      '😀': 1,
      '件名': '値',
      'ключ': 2,
    } as unknown as JsonValue;
    expect(
      validateTimelineEntry(structuredEntry(wellFormed)).ok,
      'well-formed surrogate-pair/multilingual keys must remain accepted',
    ).toBe(true);

    const loneHigh = { ['\uD800']: 1 } as unknown as JsonValue;
    const loneLow = { ['\uDC00']: 1 } as unknown as JsonValue;
    const nested = {
      outer: [{ ['\uD800']: 2 }],
    } as unknown as JsonValue;

    for (const data of [loneHigh, loneLow, nested]) {
      const result = validateTimelineEntry(structuredEntry(data));
      expect(
        result.ok,
        'structured-data object key with a lone surrogate was accepted',
      ).toBe(false);
      expect(issueCodes(result)).toContain('TYPE');
    }
  });
});
