/**
 * Review regressions for the pure validators (P2 / P3), owned by
 * flash-review-validation.
 *
 * These tests use only the public core entry point and self-contained minimal
 * fixtures. They record the reviewed contracts:
 *
 * - P2: after `readArray` inspects an array, validation must use the inspected
 *   descriptor snapshots. It must not re-read elements or `length` through
 *   getters / Proxy `get` traps. Proxy introspection itself is unavoidable;
 *   the contract is limited to not starting user getters or `toJSON`.
 * - P3(a): only canonical array indexes in 0..2^32-2 and below the inspected
 *   length are elements. Extraneous/hole keys are closed-contract failures,
 *   never silently dropped.
 * - P3(b): `jsonElementsPerEntryMax` counts every JSON value node exactly once,
 *   including the root and discriminator/tag values. 10,000 is accepted and
 *   10,001 is rejected.
 * - P3(c): structured-data object keys follow the same well-formed Unicode
 *   rule as values, without widening or narrowing the allowed key set.
 */

import { describe, expect, it } from 'vitest';
import {
  LIMITS,
  validateTimelineEntry,
  validateTimelinePage,
  type JsonValue,
  type Scope,
  type TimelineEntry,
  type TimelinePage,
  type ValidationResult,
} from '@timelinekit/core';

const scope: Scope = {
  tenantId: 'tenant_review',
  subject: { type: 'incident', id: 'INC-REVIEW-1' },
};

function makeEntry(
  id = 'evt_review',
  overrides: Partial<TimelineEntry> = {},
): TimelineEntry {
  const base: TimelineEntry = {
    schemaVersion: 1,
    id,
    scope,
    projectionVersion: 1,
    family: 'comment',
    eventType: 'comment.created',
    recordedAt: '2026-11-30T00:00:00.000Z',
    audience: 'participants',
    actor: { kind: 'user', label: 'Reviewer' },
    summary: 'review entry',
    source: { name: 'review-fixture' },
    contentState: 'visible',
    content: {
      kind: 'comment',
      body: { format: 'plain', text: 'review body' },
    },
  };
  return { ...base, ...overrides, id } as TimelineEntry;
}

function makePage(overrides: Partial<TimelinePage> = {}): TimelinePage {
  const base: TimelinePage = {
    scope,
    viewId: 'view_review',
    accessVersion: 'access_review',
    entries: [],
    nextCursor: null,
    capabilities: {
      commentAudiences: ['participants'],
      maxCommentBytes: 16_384,
    },
  };
  return { ...base, ...overrides } as TimelinePage;
}

function entryWithStructuredData(data: JsonValue): TimelineEntry {
  return makeEntry('evt_structured', {
    content: {
      kind: 'comment',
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

/** Independent JSON value-node counter: root + every object/array value. */
function countJsonNodes(value: unknown): number {
  if (value === null || typeof value !== 'object') {
    return 1;
  }
  if (Array.isArray(value)) {
    return (
      1 +
      (value as unknown[]).reduce<number>(
        (total, item) => total + countJsonNodes(item),
        0,
      )
    );
  }
  const record = value as Record<string, unknown>;
  return (
    1 +
    Object.keys(record).reduce<number>(
      (total, key) => total + countJsonNodes(record[key]),
      0,
    )
  );
}

function issueCodes(result: ValidationResult<unknown>): string[] {
  return result.ok ? [] : result.issues.map((issue) => issue.code);
}

/**
 * Smallest tightened `jsonElementsPerEntryMax` for which the entry passes.
 * For a valid entry this equals the number of elements the implementation
 * actually counted.
 */
function minimumPassingElementLimit(entry: TimelineEntry): number {
  const totalNodes = countJsonNodes(entry);
  const upper = Math.min(totalNodes, LIMITS.jsonElementsPerEntryMax);
  let low = 1;
  let high = upper;
  let answer = Number.POSITIVE_INFINITY;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const result = validateTimelineEntry(entry, {
      limits: { jsonElementsPerEntryMax: mid },
    });
    if (result.ok) {
      answer = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return answer;
}

describe('P2 array snapshot contract', () => {
  it('never invokes an element getter after inspecting its data descriptor', () => {
    const entry = makeEntry('evt_snapshot');
    let getterCalls = 0;
    const target: TimelineEntry[] = [];
    Object.defineProperty(target, '0', {
      enumerable: true,
      configurable: true,
      get() {
        getterCalls += 1;
        return entry;
      },
    });
    const proxy = new Proxy(target, {
      getOwnPropertyDescriptor(arrayTarget, property) {
        if (property === '0') {
          // The trap reports a plain data descriptor for an accessor element.
          return {
            configurable: true,
            enumerable: true,
            writable: false,
            value: entry,
          };
        }
        return Reflect.getOwnPropertyDescriptor(arrayTarget, property);
      },
    });

    const result = validateTimelinePage(
      makePage({ entries: proxy as unknown as TimelineEntry[] }),
    );

    expect(getterCalls).toBe(0);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.entries[0]?.id).toBe('evt_snapshot');
    }
  });

  it('does not read array length through the get trap after inspection', () => {
    const entry = makeEntry('evt_length_snapshot');
    let lengthReads = 0;
    let elementReads = 0;
    const target: TimelineEntry[] = [];
    Object.defineProperty(target, '0', {
      enumerable: true,
      configurable: true,
      get() {
        elementReads += 1;
        return entry;
      },
    });
    const proxy = new Proxy(target, {
      getOwnPropertyDescriptor(arrayTarget, property) {
        if (property === '0') {
          return {
            configurable: true,
            enumerable: true,
            writable: false,
            value: entry,
          };
        }
        return Reflect.getOwnPropertyDescriptor(arrayTarget, property);
      },
      get(arrayTarget, property, receiver) {
        if (property === 'length') {
          lengthReads += 1;
        }
        return Reflect.get(arrayTarget, property, receiver);
      },
    });

    const result = validateTimelinePage(
      makePage({ entries: proxy as unknown as TimelineEntry[] }),
    );

    expect(lengthReads).toBe(0);
    expect(elementReads).toBe(0);
    expect(result.ok).toBe(true);
  });

  it('validates the inspected snapshot, not an element substituted by a later trap', () => {
    const inspected = makeEntry('evt_inspected');
    const substituted = makeEntry('evt_substituted');
    let substitutions = 0;
    const target: TimelineEntry[] = [];
    Object.defineProperty(target, '0', {
      enumerable: true,
      configurable: true,
      get() {
        substitutions += 1;
        return substituted;
      },
    });
    const proxy = new Proxy(target, {
      getOwnPropertyDescriptor(arrayTarget, property) {
        if (property === '0') {
          return {
            configurable: true,
            enumerable: true,
            writable: false,
            value: inspected,
          };
        }
        return Reflect.getOwnPropertyDescriptor(arrayTarget, property);
      },
    });

    const result = validateTimelinePage(
      makePage({ entries: proxy as unknown as TimelineEntry[] }),
    );

    expect(substitutions).toBe(0);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.entries[0]?.id).toBe('evt_inspected');
    }
  });

  it('uses the snapshot or a typed failure when the element get trap throws', () => {
    const entry = makeEntry('evt_throwing_trap');
    let trapCalls = 0;
    const target: TimelineEntry[] = [];
    Object.defineProperty(target, '0', {
      enumerable: true,
      configurable: true,
      get() {
        trapCalls += 1;
        return entry;
      },
    });
    const proxy = new Proxy(target, {
      getOwnPropertyDescriptor(arrayTarget, property) {
        if (property === '0') {
          return {
            configurable: true,
            enumerable: true,
            writable: false,
            value: entry,
          };
        }
        return Reflect.getOwnPropertyDescriptor(arrayTarget, property);
      },
      get(arrayTarget, property, receiver) {
        if (property === '0') {
          trapCalls += 1;
          throw new Error('element get trap');
        }
        return Reflect.get(arrayTarget, property, receiver);
      },
    });

    const result = validateTimelinePage(
      makePage({ entries: proxy as unknown as TimelineEntry[] }),
    );

    expect(trapCalls).toBe(0);
    // The contract permits either the inspected snapshot or a typed failure.
    expect(result.ok || issueCodes(result).includes('TYPE')).toBe(true);
    if (result.ok) {
      expect(result.value.entries[0]?.id).toBe('evt_throwing_trap');
    }
  });
});

describe('P3(a) array index boundary', () => {
  it('rejects an extraneous own key 4294967295 on page entries', () => {
    const entries = [makeEntry('evt_ok')];
    Object.defineProperty(entries, '4294967295', {
      value: 'must not be dropped',
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const result = validateTimelinePage(makePage({ entries }));

    expect(result.ok).toBe(false);
    expect(issueCodes(result)).toContain('UNKNOWN_PROPERTY');
    // Positive control: a normal page array stays accepted.
    expect(
      validateTimelinePage(makePage({ entries: [makeEntry('evt_ok')] })).ok,
    ).toBe(true);
  });

  it('rejects an own index key at or above the inspected length', () => {
    const entry = makeEntry('evt_out_of_range');
    const target = [entry];
    const proxy = new Proxy(target, {
      ownKeys(arrayTarget) {
        // A Proxy can report an in-range-looking index that the snapshotted
        // length does not cover.
        return [...Reflect.ownKeys(arrayTarget), '1'];
      },
      getOwnPropertyDescriptor(arrayTarget, property) {
        if (property === '1') {
          return {
            configurable: true,
            enumerable: true,
            writable: true,
            value: entry,
          };
        }
        return Reflect.getOwnPropertyDescriptor(arrayTarget, property);
      },
    });

    const result = validateTimelinePage(
      makePage({ entries: proxy as unknown as TimelineEntry[] }),
    );

    expect(result.ok).toBe(false);
    expect(issueCodes(result)).toContain('UNKNOWN_PROPERTY');
  });

  it('rejects an extraneous own key 4294967295 on structured data arrays', () => {
    const data: JsonValue[] = [null];
    Object.defineProperty(data, '4294967295', {
      value: 'must not be dropped',
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const result = validateTimelineEntry(entryWithStructuredData(data));

    expect(result.ok).toBe(false);
    expect(issueCodes(result)).toContain('UNKNOWN_PROPERTY');
  });
});

describe('P3(b) JSON element counting', () => {
  it('counts every value node once, including root and discriminators', () => {
    const changeEntry = makeEntry('evt_change_counted', {
      family: 'change',
      eventType: 'record.fieldsChanged',
      content: {
        kind: 'change',
        changes: [
          {
            fieldId: 'status',
            label: 'Status',
            before: { state: 'value', value: null },
            after: { state: 'redacted' },
          },
        ],
      },
    });
    for (const entry of [
      makeEntry('evt_counted'),
      changeEntry,
      entryWithStructuredData([]),
    ]) {
      const nodes = countJsonNodes(entry);

      expect(validateTimelineEntry(entry).ok).toBe(true);
      expect(nodes).toBeGreaterThan(0);
      expect(minimumPassingElementLimit(entry)).toBe(nodes);
      expect(
        validateTimelineEntry(entry, {
          limits: { jsonElementsPerEntryMax: nodes },
        }).ok,
      ).toBe(true);
      const tooTight = validateTimelineEntry(entry, {
        limits: { jsonElementsPerEntryMax: nodes - 1 },
      });
      expect(tooTight.ok).toBe(false);
      expect(issueCodes(tooTight)).toContain('LIMIT');
    }
  });

  it('accepts exactly 10,000 value nodes', () => {
    expect(LIMITS.jsonElementsPerEntryMax).toBe(10_000);
    const emptyNodes = countJsonNodes(entryWithStructuredData([]));
    const exact = entryWithStructuredData(
      Array.from({ length: 10_000 - emptyNodes }, () => null) as JsonValue,
    );

    expect(countJsonNodes(exact)).toBe(10_000);
    expect(validateTimelineEntry(exact).ok).toBe(true);
    expect(minimumPassingElementLimit(exact)).toBe(10_000);
  });

  it('rejects 10,001 value nodes', () => {
    const emptyNodes = countJsonNodes(entryWithStructuredData([]));
    const over = entryWithStructuredData(
      Array.from({ length: 10_001 - emptyNodes }, () => null) as JsonValue,
    );

    expect(countJsonNodes(over)).toBe(10_001);
    expect(minimumPassingElementLimit(over)).toBe(
      Number.POSITIVE_INFINITY,
    );
    const overResult = validateTimelineEntry(over);
    expect(overResult.ok).toBe(false);
    expect(issueCodes(overResult)).toContain('LIMIT');
  });

  it('rejects the reviewed 10,007-node entry that was previously accepted', () => {
    const emptyNodes = countJsonNodes(entryWithStructuredData([]));
    const reviewed = entryWithStructuredData(
      Array.from({ length: 10_007 - emptyNodes }, () => null) as JsonValue,
    );

    expect(countJsonNodes(reviewed)).toBe(10_007);
    expect(minimumPassingElementLimit(reviewed)).toBe(
      Number.POSITIVE_INFINITY,
    );
    const result = validateTimelineEntry(reviewed);
    expect(result.ok).toBe(false);
    expect(issueCodes(result)).toContain('LIMIT');
  });
});

describe('P3(c) structured data object keys', () => {
  it('rejects lone-surrogate object keys at any depth, like values', () => {
    const loneHigh = JSON.parse('{"\\ud800": 1}') as JsonValue;
    const loneLow = JSON.parse('{"\\udc00": 1}') as JsonValue;
    const nested = JSON.parse('{"outer": [{"\\ud800": 1}]}') as JsonValue;

    for (const data of [loneHigh, loneLow, nested]) {
      const result = validateTimelineEntry(entryWithStructuredData(data));
      expect(result.ok).toBe(false);
      expect(issueCodes(result)).toContain('TYPE');
    }
  });

  it('keeps well-formed surrogate pairs and multilingual keys accepted', () => {
    const surrogatePair = JSON.parse('{"\\ud83d\\ude00": 1}') as JsonValue;
    const multilingual = { '件名': '値', 'ключ': 2 } as JsonValue;

    for (const data of [surrogatePair, multilingual]) {
      const result = validateTimelineEntry(entryWithStructuredData(data));
      expect(result.ok).toBe(true);
    }
  });
});
