import { readdirSync } from 'node:fs';
import { sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { VALIDATION_ISSUE_CODES } from '@timelinekit/core';
import {
  createSchemaHarness,
  readFixture,
  type SchemaName,
} from './contract-helpers.js';

type Semantics = 'valid' | 'reject' | 'dedupe';

type FixtureExpectation = {
  schema: 'valid' | 'invalid';
  semantics?: Semantics;
  t1Codes?: string[];
};

type FixtureEntry = {
  path: string;
  kind: SchemaName;
  note?: string;
  expect: FixtureExpectation;
};

type FixtureManifest = {
  fixturesVersion: number;
  fixtures: FixtureEntry[];
};

const manifest = readFixture('manifest.json') as unknown as FixtureManifest;
const { ajv, validators } = createSchemaHarness();

const fixtureRoot = new URL('../fixtures/', import.meta.url);
const diskPaths = (
  readdirSync(fixtureRoot, { recursive: true, encoding: 'utf8' }) as string[]
)
  .filter((path) => path.endsWith('.json') && path !== 'manifest.json')
  .map((path) => path.split(sep).join('/'))
  .sort();

describe('fixture manifest', () => {
  it('lists every fixture exactly once', () => {
    expect(manifest.fixturesVersion).toBe(1);
    const manifestPaths = manifest.fixtures.map((fixture) => fixture.path);
    expect(new Set(manifestPaths).size).toBe(manifestPaths.length);
    expect([...manifestPaths].sort()).toEqual(diskPaths);
  });

  it('covers every schema and both outcomes', () => {
    const kinds: SchemaName[] = ['entry', 'page', 'submission-status', 'v2', 'rich', 'attachments', 'edits', 'sync', 'search', 'conversation'];
    for (const kind of kinds) {
      expect(
        manifest.fixtures.some(
          (fixture) =>
            fixture.kind === kind && fixture.expect.schema === 'valid',
        ),
        `${kind}: valid fixture`,
      ).toBe(true);
      expect(
        manifest.fixtures.some(
          (fixture) =>
            fixture.kind === kind && fixture.expect.schema === 'invalid',
        ),
        `${kind}: invalid fixture`,
      ).toBe(true);
    }
  });

  it.each(manifest.fixtures.map((fixture) => [fixture.path, fixture] as const))(
    '%s matches its declared schema outcome',
    (path, fixture) => {
      const data = readFixture(path);
      const validator = validators[fixture.kind];
      const valid = validator(data);
      const diagnostics = ajv.errorsText(validator.errors);
      expect(valid, `${path}: ${diagnostics}`).toBe(
        fixture.expect.schema === 'valid',
      );
    },
  );

  it.each(
    manifest.fixtures
      .filter((fixture) => fixture.expect.schema === 'valid')
      .map((fixture) => [fixture.path, fixture] as const),
  )('%s records a coherent T1 semantic expectation', (path, fixture) => {
    const semantics = fixture.expect.semantics;
    expect(semantics, `${path}: semantics is required for schema-valid fixtures`).toBeDefined();

    if (semantics === 'reject') {
      expect(fixture.expect.t1Codes?.length ?? 0).toBeGreaterThan(0);
      for (const code of fixture.expect.t1Codes ?? []) {
        expect(VALIDATION_ISSUE_CODES, `${path}: ${code}`).toContain(code);
      }
    } else {
      expect(fixture.expect.t1Codes ?? []).toEqual([]);
    }
  });
});
