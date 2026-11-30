import { describe, expect, it } from 'vitest';
import {
  LIMITS,
  validateSubmissionStatus,
  validateTimelineEntry,
  validateTimelinePage,
  type TimelineEntry,
  type ValidationResult,
} from '@timelinekit/core';
import {
  makeEntry,
  makePage,
  scopeA,
  scopeB,
} from './t1-helpers.js';
import { createSchemaHarness } from './contract-helpers.js';

const validEntry = (): TimelineEntry => makeEntry('evt_valid');

function entryWithStructuredData(data: unknown): TimelineEntry {
  return makeEntry('evt_structured', {
    content: {
      kind: 'comment',
      body: {
        format: 'structured',
        codec: 'test.codec',
        formatVersion: 1,
        data: data as never,
        plainText: 'plain fallback',
      },
    },
  });
}

function issueCodes(result: ValidationResult<unknown>): string[] {
  return result.ok ? [] : result.issues.map((issue) => issue.code);
}

describe('validateTimelineEntry T1 limits and hardening', () => {
  it('accepts a positive entry and returns a frozen, non-shared copy', () => {
    const input = validEntry();
    const before = JSON.stringify(input);
    const result = validateTimelineEntry(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).not.toBe(input);
    expect(Object.isFrozen(result.value)).toBe(true);
    expect(Object.isFrozen(result.value.scope)).toBe(true);
    expect(JSON.stringify(input)).toBe(before);
  });

  it('rejects unknown properties (closed DTO) instead of dropping them', () => {
    const input = { ...validEntry(), extra: true } as unknown;
    expect(issueCodes(validateTimelineEntry(input))).toContain('UNKNOWN_PROPERTY');
  });

  it('rejects accessors without invoking them', () => {
    let invoked = false;
    const input = validEntry() as unknown as Record<string, unknown>;
    Object.defineProperty(input, 'summary', {
      enumerable: true,
      get() {
        invoked = true;
        return 'read';
      },
    });
    const result = validateTimelineEntry(input);
    expect(result.ok).toBe(false);
    expect(invoked).toBe(false);
  });

  it('rejects symbols, non-plain prototypes, functions, and undefined', () => {
    const symbolInput = validEntry() as unknown as Record<PropertyKey, unknown>;
    symbolInput[Symbol('hidden')] = 'x';
    expect(issueCodes(validateTimelineEntry(symbolInput))).toContain('TYPE');

    class EntryLike {}
    const instance = Object.assign(new EntryLike(), validEntry());
    expect(issueCodes(validateTimelineEntry(instance))).toContain('TYPE');

    const withFunction = { ...validEntry(), summary: () => 'x' } as unknown;
    expect(issueCodes(validateTimelineEntry(withFunction))).toContain('TYPE');

    const withUndefined = entryWithStructuredData({ value: undefined });
    expect(issueCodes(validateTimelineEntry(withUndefined))).toContain('TYPE');
  });

  it('rejects cycles with CYCLE', () => {
    const cycle: Record<string, unknown> = {};
    cycle['self'] = cycle;
    expect(issueCodes(validateTimelineEntry(entryWithStructuredData(cycle)))).toContain(
      'CYCLE',
    );
  });

  it('rejects non-finite numbers and unsafe keys', () => {
    expect(
      issueCodes(
        validateTimelineEntry(entryWithStructuredData({ value: Number.NaN })),
      ),
    ).toContain('NON_FINITE_NUMBER');
    const unsafe = JSON.parse('{"__proto__":{"polluted":true}}') as unknown;
    expect(
      issueCodes(validateTimelineEntry(entryWithStructuredData(unsafe))),
    ).toContain('UNSAFE_KEY');
  });

  it('enforces JSON depth 16 and 10,000 elements per entry', () => {
    const wrap = (depth: number): unknown => {
      let value: unknown = { leaf: true };
      for (let index = 0; index < depth; index += 1) {
        value = { child: value };
      }
      return value;
    };
    // Container nesting is limited to 16: entry, content, body, data, and
    // 12 further wrappers fit; the 17th container is rejected.
    expect(validateTimelineEntry(entryWithStructuredData(wrap(12))).ok).toBe(true);
    expect(
      issueCodes(validateTimelineEntry(entryWithStructuredData(wrap(13)))),
    ).toContain('LIMIT');

    const tooMany = { values: Array.from({ length: 10_001 }, () => 0) };
    expect(
      issueCodes(validateTimelineEntry(entryWithStructuredData(tooMany))),
    ).toContain('LIMIT');
  });

  it('enforces the 64 KiB entry byte limit with UTF-8 bytes', () => {
    const large = makeEntry('evt_large', {
      content: {
        kind: 'comment',
        body: { format: 'plain', text: 'あ'.repeat(30_000) },
      },
    });
    expect(issueCodes(validateTimelineEntry(large))).toContain('LIMIT');
  });

  it('enforces a strict UTC calendar', () => {
    const cases: Array<[string, boolean]> = [
      ['2026-11-30T01:02:03Z', true],
      ['2024-02-29T23:59:59.999Z', true],
      ['2023-02-29T00:00:00Z', false],
      ['2026-04-31T00:00:00Z', false],
      ['2026-01-01T24:00:00Z', false],
      ['2026-01-01T00:60:00Z', false],
      ['2026-01-01T00:00:60Z', false],
      ['2026-01-01T00:00:00+09:00', false],
      ['2026-01-01t00:00:00z', false],
    ];
    for (const [recordedAt, valid] of cases) {
      const result = validateTimelineEntry({ ...validEntry(), recordedAt });
      expect(result.ok, recordedAt).toBe(valid);
    }
  });

  it('enforces identifier length in code points and rejects control characters', () => {
    const emojiId = makeEntry('😀'.repeat(256), { summary: 'emoji id' });
    expect(validateTimelineEntry(emojiId).ok).toBe(true);
    const tooLong = makeEntry('😀'.repeat(257), { summary: 'emoji id' });
    expect(issueCodes(validateTimelineEntry(tooLong))).toContain('LIMIT');
    expect(issueCodes(validateTimelineEntry(makeEntry('bad\u0001id')))).toContain(
      'FORMAT',
    );
  });

  it('rejects negative structured format versions', () => {
    const negative = makeEntry('evt_negative_format', {
      content: {
        kind: 'comment',
        body: {
          format: 'structured',
          codec: 'test.codec',
          formatVersion: -1,
          data: {},
          plainText: 'x',
        },
      },
    });
    const result = validateTimelineEntry(negative);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues.map((issue) => issue.code)).toContain('LIMIT');
  });

  it('rejects unsupported schema versions and family/content mismatches', () => {
    expect(
      issueCodes(validateTimelineEntry({ ...validEntry(), schemaVersion: 2 })),
    ).toContain('SCHEMA_VERSION_UNSUPPORTED');
    expect(
      issueCodes(
        validateTimelineEntry({
          ...validEntry(),
          family: 'change',
          content: { kind: 'comment', body: { format: 'plain', text: 'x' } },
        }),
      ),
    ).toContain('FAMILY_CONTENT_MISMATCH');
  });

  it('rejects restricted entries that still carry content', () => {
    const restricted = makeEntry('evt_restricted', {
      contentState: 'redacted',
    }) as unknown as Record<string, unknown>;
    expect(issueCodes(validateTimelineEntry(restricted))).toContain(
      'UNKNOWN_PROPERTY',
    );
  });

  it('checks expectedScope without echoing values', () => {
    const result = validateTimelineEntry(validEntry(), { expectedScope: scopeB });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.map((issue) => issue.code)).toContain('SCOPE_MISMATCH');
    expect(JSON.stringify(result.issues)).not.toContain(scopeB.subject.id);
  });

  it('returns safe TYPE failures for revoked Proxies and throwing traps', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const entryResult = validateTimelineEntry(proxy);
    expect(entryResult.ok).toBe(false);
    if (!entryResult.ok) {
      expect(entryResult.issues.length).toBeGreaterThan(0);
      expect(entryResult.issues.map((issue) => issue.code)).toContain('TYPE');
    }
    const pageResult = validateTimelinePage(proxy);
    expect(pageResult.ok).toBe(false);
    if (!pageResult.ok) {
      expect(pageResult.issues.map((issue) => issue.code)).toContain('TYPE');
    }
    const statusResult = validateSubmissionStatus(proxy);
    expect(statusResult.ok).toBe(false);

    const throwingTrap = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('proxy trap');
        },
      },
    );
    const trapResult = validateTimelineEntry(throwingTrap);
    expect(trapResult.ok).toBe(false);
    if (!trapResult.ok) {
      expect(trapResult.issues.map((issue) => issue.code)).toContain('TYPE');
    }
  });

  it('does not invoke toJSON while rejecting non-JSON structured values', () => {
    let called = false;
    const data = {
      toJSON() {
        called = true;
        return { hidden: true };
      },
    };
    const result = validateTimelineEntry(entryWithStructuredData(data));
    expect(result.ok).toBe(false);
    expect(called).toBe(false);
  });

  it('rejects invalid option objects instead of returning partial success', () => {
    expect(() =>
      validateTimelineEntry(validEntry(), { limits: { entryBytesMax: 99_999 } }),
    ).toThrow(TypeError);
    expect(() =>
      validateTimelineEntry(validEntry(), { expectedScope: { tenantId: '' } as never }),
    ).toThrow(TypeError);
  });
});

describe('validateTimelinePage T1 limits and series checks', () => {
  it('accepts a valid page and dedupes exact same-ID/same-version rows', () => {
    const entry = makeEntry('evt_dupe');
    const page = makePage({ entries: [entry, structuredClone(entry)] });
    const result = validateTimelinePage(page);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.entries).toHaveLength(1);
    expect(Object.isFrozen(result.value.entries)).toBe(true);
  });

  it('rejects same-version conflicts and supports page scope checks', () => {
    const entry = makeEntry('evt_conflict');
    const page = makePage({
      entries: [entry, { ...structuredClone(entry), summary: 'changed' }],
    });
    const result = validateTimelinePage(page);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.map((issue) => issue.code)).toContain(
      'PROJECTION_CONFLICT',
    );

    const mismatch = validateTimelinePage(
      makePage({ entries: [makeEntry('evt_scope', { scope: scopeB })] }),
    );
    expect(mismatch.ok).toBe(false);
    if (mismatch.ok) return;
    expect(mismatch.issues.map((issue) => issue.code)).toContain('SCOPE_MISMATCH');
  });

  it('enforces page entry count, cursor bytes, empty cursor, and view expectation', () => {
    const tooMany = makePage({
      entries: Array.from({ length: LIMITS.pageSizeMax + 1 }, (_, index) =>
        makeEntry(`evt_${index}`),
      ),
    });
    expect(issueCodes(validateTimelinePage(tooMany))).toContain('LIMIT');

    expect(validateTimelinePage(makePage({ nextCursor: 'a'.repeat(8192) })).ok).toBe(
      true,
    );
    expect(
      issueCodes(validateTimelinePage(makePage({ nextCursor: 'あ'.repeat(8192) }))),
    ).toContain('CURSOR_INVALID');
    expect(issueCodes(validateTimelinePage(makePage({ nextCursor: '' })))).toContain(
      'CURSOR_INVALID',
    );

    const viewMismatch = validateTimelinePage(makePage(), {
      expectedViewId: 'other-view',
    });
    expect(viewMismatch.ok).toBe(false);
    if (viewMismatch.ok) return;
    expect(viewMismatch.issues.map((issue) => issue.code)).toContain(
      'VALUE_MISMATCH',
    );
  });

  it('rejects raw page bytes over 1 MiB before same-ID dedupe (regression)', () => {
    const entry = makeEntry('evt_raw_duplicate', {
      content: {
        kind: 'comment',
        body: { format: 'plain', text: 'x'.repeat(12_000) },
      },
    });
    const duplicates = Array.from({ length: 100 }, () =>
      structuredClone(entry),
    );
    const result = validateTimelinePage(makePage({ entries: duplicates }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.map((issue) => issue.code)).toContain('LIMIT');
    expect(result.issues.some((issue) => issue.path === '')).toBe(true);

    // The same duplicates below the byte limit are still merged to one row.
    const small = validateTimelinePage(
      makePage({ entries: [entry, structuredClone(entry)] }),
    );
    expect(small.ok).toBe(true);
    if (small.ok) {
      expect(small.value.entries).toHaveLength(1);
    }
  });

  it('enforces the 1 MiB page byte limit', () => {
    const bigText = 'b'.repeat(60 * 1024);
    const entries = Array.from({ length: 20 }, (_, index) =>
      makeEntry(`evt_page_${index}`, {
        content: {
          kind: 'comment',
          body: { format: 'plain', text: bigText },
        },
      }),
    );
    const result = validateTimelinePage(makePage({ entries }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.map((issue) => issue.code)).toContain('LIMIT');
  });

  it('rejects sparse pages and page/entry scope mismatches', () => {
    const sparse: TimelineEntry[] = new Array(2);
    sparse[0] = makeEntry('evt_sparse');
    const sparsePage = makePage() as unknown as { entries: TimelineEntry[] };
    sparsePage.entries = sparse;
    expect(validateTimelinePage(sparsePage).ok).toBe(false);

    const scopeResult = validateTimelinePage(
      makePage({ entries: [makeEntry('evt_other', { scope: scopeB })] }),
    );
    expect(scopeResult.ok).toBe(false);
  });

  it('does not expose caller options or input mutations', () => {
    const entry = makeEntry('evt_stable');
    const page = makePage({ entries: [entry] });
    const before = JSON.stringify(page);
    validateTimelinePage(page);
    expect(JSON.stringify(page)).toBe(before);
    expect(validateTimelinePage(page, { expectedScope: scopeA }).ok).toBe(true);
  });
});

describe('validateSubmissionStatus T3 groundwork', () => {
  it('accepts committed, pending, rejected, unknown, and expired', () => {
    const receipt = {
      submissionId: 'sub_1',
      scope: scopeA,
      entryId: 'evt_1',
      committedAt: '2026-11-30T00:00:00.000Z',
      projection: 'ready' as const,
    };
    for (const status of [
      { status: 'committed' as const, receipt },
      { status: 'pending' as const, retryAfterMs: 1000 },
      { status: 'rejected' as const, code: 'INVALID', message: 'No.' },
      { status: 'unknown' as const },
      { status: 'expired' as const },
    ]) {
      expect(validateSubmissionStatus(status).ok).toBe(true);
    }
  });

  it('enforces receipt shape, scope expectation, message limits, and closed keys', () => {
    const committed = {
      status: 'committed' as const,
      receipt: {
        submissionId: 'sub_1',
        scope: scopeA,
        entryId: 'evt_1',
        committedAt: '2026-11-30T00:00:00.000Z',
        projection: 'ready' as const,
      },
    };
    expect(validateSubmissionStatus(committed).ok).toBe(true);
    expect(
      validateSubmissionStatus(committed, { expectedScope: scopeB }).ok,
    ).toBe(false);
    expect(
      validateSubmissionStatus(committed, { expectedSubmissionId: 'sub_other' })
        .ok,
    ).toBe(false);
    expect(
      validateSubmissionStatus({
        status: 'rejected',
        code: 'X',
        message: 'a'.repeat(5000),
      }).ok,
    ).toBe(false);
    expect(
      validateSubmissionStatus({ status: 'unknown', extra: true }).ok,
    ).toBe(false);
    expect(
      validateSubmissionStatus({
        status: 'committed',
        receipt: { ...committed.receipt, committedAt: '2026-02-30T00:00:00Z' },
      }).ok,
    ).toBe(false);
  });
});


describe('schema/validator differential for family-specific content keys', () => {
  const { validators } = createSchemaHarness();
  const change = [
    {
      fieldId: 'status',
      label: 'Status',
      before: { state: 'value' as const, value: 'open' },
      after: { state: 'value' as const, value: 'closed' },
    },
  ];
  const body = { format: 'plain' as const, text: 'hello' };
  const cases: Array<[string, unknown]> = [
    [
      'comment valid',
      makeEntry('diff_comment', {
        content: { kind: 'comment', body },
      }),
    ],
    [
      'comment with changes',
      makeEntry('diff_comment_changes', {
        content: { kind: 'comment', body, changes: change } as never,
      }),
    ],
    [
      'comment missing body',
      makeEntry('diff_comment_missing', {
        content: { kind: 'comment' } as never,
      }),
    ],
    [
      'change valid',
      makeEntry('diff_change', {
        family: 'change',
        eventType: 'record.fieldsChanged',
        content: { kind: 'change', changes: change },
      }),
    ],
    [
      'change with body',
      makeEntry('diff_change_body', {
        family: 'change',
        eventType: 'record.fieldsChanged',
        content: { kind: 'change', changes: change, body } as never,
      }),
    ],
    [
      'change missing changes',
      makeEntry('diff_change_missing', {
        family: 'change',
        eventType: 'record.fieldsChanged',
        content: { kind: 'change' } as never,
      }),
    ],
    [
      'activity valid',
      makeEntry('diff_activity', {
        family: 'activity',
        eventType: 'record.created',
        content: { kind: 'activity' },
      }),
    ],
    [
      'activity with body',
      makeEntry('diff_activity_body', {
        family: 'activity',
        eventType: 'record.created',
        content: { kind: 'activity', body },
      }),
    ],
    [
      'activity with changes',
      makeEntry('diff_activity_changes', {
        family: 'activity',
        eventType: 'record.created',
        content: { kind: 'activity', changes: change } as never,
      }),
    ],
  ];

  it.each(cases)('%s', (_name, entry) => {
    const schemaEntryValid = validators.entry(entry);
    const t1Entry = validateTimelineEntry(entry);
    expect(t1Entry.ok).toBe(schemaEntryValid);
    if (!t1Entry.ok) {
      expect(t1Entry.issues.length).toBeGreaterThan(0);
    }

    const page = makePage({ entries: [entry as never] });
    const schemaPageValid = validators.page(page);
    const t1Page = validateTimelinePage(page);
    expect(t1Page.ok).toBe(schemaPageValid);
  });
});
