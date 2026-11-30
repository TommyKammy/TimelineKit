import { describe, expect, it } from 'vitest';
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
} from '@timelinekit/core';
import {
  createSchemaHarness,
  readFixture,
  SCHEMA_IDS,
  type JsonObject,
} from './contract-helpers.js';

const { schemas, validators } = createSchemaHarness();
const entrySchema = schemas.entry;
const pageSchema = schemas.page;
const submissionSchema = schemas['submission-status'];

const def = (schema: JsonObject, name: string): JsonObject =>
  (schema.$defs as Record<string, JsonObject>)[name] as JsonObject;

const refName = (ref: string): string => ref.split('/').pop()!;

describe('JSON Schema documents', () => {
  it('uses draft 2020-12 and stable URN identifiers', () => {
    for (const [kind, schema] of Object.entries(schemas)) {
      expect(schema.$schema, kind).toBe(
        'https://json-schema.org/draft/2020-12/schema',
      );
      expect(schema.$id, kind).toBe(SCHEMA_IDS[kind as keyof typeof SCHEMA_IDS]);
    }
  });

  it('compiles under Ajv strict mode', () => {
    for (const validator of Object.values(validators)) {
      expect(typeof validator).toBe('function');
    }
  });

  it('keeps canonical UTC timestamps strict', () => {
    expect(def(entrySchema, 'timestamp').format).toBe('date-time');
    expect(def(entrySchema, 'timestamp').pattern).toMatch(/Z\$$/);
  });
});

describe('schema enums match runtime contract constants', () => {
  it('entry base fields', () => {
    expect(def(entrySchema, 'entryBase').properties.schemaVersion.const).toBe(
      SUPPORTED_SCHEMA_VERSION,
    );
    expect(def(entrySchema, 'entryBase').properties.family.enum).toEqual([
      ...ENTRY_FAMILIES,
    ]);
    expect(def(entrySchema, 'entryBase').properties.audience.enum).toEqual([
      ...AUDIENCES,
    ]);
    expect(def(entrySchema, 'entryBase').properties.contentState.enum).toEqual([
      ...CONTENT_STATES,
    ]);
    expect(def(entrySchema, 'actor').properties.kind.enum).toEqual([
      ...ACTOR_KINDS,
    ]);
  });

  it('body and display value variants', () => {
    const bodyFormats = def(entrySchema, 'body').oneOf.map(
      (branch: JsonObject) =>
        def(entrySchema, refName(branch.$ref)).properties.format.const,
    );
    expect(bodyFormats).toEqual([...BODY_FORMATS]);

    const displayStates = def(entrySchema, 'displayValue').oneOf.map(
      (branch: JsonObject) => branch.properties.state.const,
    );
    expect(displayStates).toEqual([...DISPLAY_VALUE_STATES]);
  });

  it('content kinds', () => {
    const kinds = ['commentContent', 'changeContent', 'activityContent'].map(
      (name) => def(entrySchema, name).properties.kind.const,
    );
    expect(kinds).toEqual([...CONTENT_KINDS]);
  });

  it('submission status and projection variants', () => {
    const statuses = submissionSchema.oneOf.map(
      (branch: JsonObject) => branch.properties.status.const,
    );
    expect(statuses).toEqual([...SUBMISSION_STATUSES]);
    expect(def(submissionSchema, 'receipt').properties.projection.enum).toEqual(
      [...SUBMISSION_PROJECTIONS],
    );
  });
});

describe('UTC timestamp canonical form', () => {
  const base = readFixture('entries/activity-approval.json');
  const cases: Array<[string, boolean]> = [
    ['2026-11-30T01:02:03Z', true],
    ['2026-11-30T01:02:03.1Z', true],
    ['2026-11-30T01:02:03.12Z', true],
    ['2026-11-30T01:02:03.123Z', true],
    ['2026-11-30T01:02:03.1234Z', false],
    ['2026-11-30T01:02:03+09:00', false],
    ['2026-11-30T01:02:03', false],
    ['2026-02-30T01:02:03Z', false],
  ];

  it.each(cases)('%s -> %s', (recordedAt, valid) => {
    const entry = { ...base, recordedAt };
    expect(validators.entry(entry)).toBe(valid);
  });
});

describe('schema limits match LIMITS', () => {
  it('identifiers and changes', () => {
    expect(def(entrySchema, 'identifier').maxLength).toBe(
      LIMITS.identifierCharsMax,
    );
    expect(
      def(entrySchema, 'changeContent').properties.changes.maxItems,
    ).toBe(LIMITS.changesPerEntryMax);
    expect(
      def(entrySchema, 'changeContent').properties.changes.minItems,
    ).toBe(1);
  });

  it('page and cursor structural bounds (maxLength is characters, not bytes)', () => {
    expect(pageSchema.properties.entries.maxItems).toBe(LIMITS.pageSizeMax);
    // `maxLength` is a necessary structural bound only: 8192 non-ASCII
    // characters can exceed 8192 UTF-8 bytes. T1 must enforce the byte limit.
    expect(pageSchema.properties.nextCursor.maxLength).toBe(
      LIMITS.cursorBytesMax,
    );
    expect(pageSchema.properties.nextCursor.minLength).toBe(1);
    expect(pageSchema.properties.nextCursor.type).toEqual(['string', 'null']);
    expect(
      pageSchema.properties.capabilities.properties.commentAudiences.maxItems,
    ).toBe(AUDIENCES.length);
    expect(
      pageSchema.properties.capabilities.properties.maxCommentBytes.maximum,
    ).toBe(LIMITS.plainTextBytesMax);
    expect(
      pageSchema.properties.capabilities.properties.maxCommentBytes.minimum,
    ).toBe(0);
  });

  it('safe integer and format version bounds', () => {
    expect(
      def(entrySchema, 'entryBase').properties.projectionVersion.maximum,
    ).toBe(Number.MAX_SAFE_INTEGER);
    expect(def(entrySchema, 'entryBase').properties.projectionVersion.minimum).toBe(
      1,
    );
    expect(def(entrySchema, 'structuredBody').properties.formatVersion.maximum).toBe(
      Number.MAX_SAFE_INTEGER,
    );
    expect(def(submissionSchema, 'rejectionCode').maxLength).toBe(
      LIMITS.identifierCharsMax,
    );
    const rejectedBranch = (submissionSchema.oneOf as JsonObject[]).find(
      (branch) => branch.properties.status.const === 'rejected',
    )!;
    // Structural character bound only; T1/T3 enforce UTF-8 bytes.
    expect(rejectedBranch.properties.message.maxLength).toBe(
      LIMITS.errorMessageBytesMax,
    );
  });
});
