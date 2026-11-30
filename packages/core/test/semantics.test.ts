import { describe, expect, it } from 'vitest';
import {
  validateSubmissionStatus,
  validateTimelineEntry,
  validateTimelinePage,
  type TimelinePage,
  type ValidationIssueCode,
} from '@timelinekit/core';
import { readFixture } from './contract-helpers.js';

type Semantics = 'valid' | 'reject' | 'dedupe';

type FixtureExpectation = {
  schema: 'valid' | 'invalid';
  semantics?: Semantics;
  t1Codes?: ValidationIssueCode[];
};

type FixtureEntry = {
  path: string;
  kind: 'entry' | 'page' | 'submission-status';
  expect: FixtureExpectation;
};

type FixtureManifest = {
  fixtures: FixtureEntry[];
};

const manifest = readFixture('manifest.json') as unknown as FixtureManifest;

const entriesAndPages = manifest.fixtures.filter(
  (fixture) => fixture.kind === 'entry' || fixture.kind === 'page',
);

describe('T1 validators match the fixture manifest expectations', () => {
  it.each(
    entriesAndPages.map((fixture) => [fixture.path, fixture] as const),
  )('%s', (path, fixture) => {
    const data = readFixture(path);
    const result =
      fixture.kind === 'entry'
        ? validateTimelineEntry(data)
        : validateTimelinePage(data);

    if (fixture.expect.schema === 'invalid') {
      expect(result.ok, `${path} must be rejected`).toBe(false);
      return;
    }

    const semantics = fixture.expect.semantics;
    expect(semantics).toBeDefined();
    if (semantics === 'valid') {
      expect(result.ok, `${path}: ${result.ok ? '' : JSON.stringify(result.issues)}`).toBe(
        true,
      );
      return;
    }
    if (semantics === 'dedupe') {
      expect(result.ok).toBe(true);
      if (result.ok && fixture.kind === 'page') {
        const inputEntries = (data as { entries: unknown[] }).entries;
        expect((result.value as TimelinePage).entries.length).toBeLessThan(
          inputEntries.length,
        );
      }
      return;
    }
    expect(result.ok).toBe(false);
    if (result.ok) return;
    for (const code of fixture.expect.t1Codes ?? []) {
      expect(result.issues.map((issue) => issue.code)).toContain(code);
    }
  });
});

describe('T1 submission status validator matches submission fixtures', () => {
  const submissions = manifest.fixtures.filter(
    (fixture) => fixture.kind === 'submission-status',
  );

  it.each(submissions.map((fixture) => [fixture.path, fixture] as const))(
    '%s',
    (path, fixture) => {
      const result = validateSubmissionStatus(readFixture(path));
      expect(result.ok, path).toBe(fixture.expect.schema === 'valid');
    },
  );
});
