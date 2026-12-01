/**
 * Read-only regression checks for the canonical bundle measurement record.
 *
 * `pnpm measure:bundles` regenerates `docs/measurements/bundle.{json,md}` on the required
 * toolchain, and `node scripts/measure-bundles.mjs --check` is the gate that compares the record
 * field by field and also verifies the documented rows. These tests are the cheap half of the same
 * contract: they run in the unit job without building anything, and they guard the record shape,
 * the budget map, and the two archived history files whose bytes must never move.
 *
 * They deliberately do not pin the current gzip numbers or the zlib/Brotli versions: the exact
 * comparison belongs to `--check`, which owns the toolchain assertion and the documented rows in
 * README.md and docs/. Pinning them here as well would only duplicate a value that a deliberate
 * baseline migration is allowed to change.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const JSON_PATH = new URL('../docs/measurements/bundle.json', import.meta.url);
const ARCHIVED_JSON_PATH = new URL(
  '../docs/measurements/bundle-homebrew-node26-2026-11-30.json',
  import.meta.url,
);
const ARCHIVED_MARKDOWN_PATH = new URL(
  '../docs/measurements/bundle-homebrew-node26-2026-11-30.md',
  import.meta.url,
);

/**
 * Frozen history: the macOS Homebrew-Node record archived by the 2026-12-02 baseline migration.
 * These digests are recorded on purpose; changing them would rewrite approved measurement history.
 */
const ARCHIVED_SHA256 = Object.freeze({
  json: '98df4d529f4a55a893985b2a39ca5f2fc070dfdc9cf9f6b4e20e55b4385930c3',
  markdown: '588f88809f066a0cff987739f5cd5485629054976b3e28790cf30fd5e689144f',
});

/** The budgets are a product decision rather than a measurement result, so they are pinned here. */
const EXPECTED_BUDGETS = Object.freeze({
  aGzipBytes: 10 * 1024,
  bGzipBytes: 20 * 1024,
  cGzipBytes: 45 * 1024,
});

type FixtureRecord = {
  id: string;
  budgetBytes: number;
  withinBudget: boolean;
  sizes: { combined: { gzipBytes: number; rawBytes: number } };
};

type BundleRecord = {
  schemaVersion: number;
  toolchain: Record<string, string | undefined>;
  budgets: Record<string, number>;
  fixtures: FixtureRecord[];
};

const sha256 = (path: URL): string =>
  createHash('sha256').update(readFileSync(path)).digest('hex');

const readRecord = (): BundleRecord =>
  JSON.parse(readFileSync(JSON_PATH, 'utf8')) as BundleRecord;

describe('bundle measurement records', () => {
  it('keeps the archived JSON record byte-identical to the approved migration archive', () => {
    expect(sha256(ARCHIVED_JSON_PATH)).toBe(ARCHIVED_SHA256.json);
  });

  it('keeps the archived Markdown record byte-identical to the approved migration archive', () => {
    expect(sha256(ARCHIVED_MARKDOWN_PATH)).toBe(ARCHIVED_SHA256.markdown);
  });

  it('records the schema version and the compression toolchain the comparison depends on', () => {
    const record = readRecord();
    expect(record.schemaVersion).toBe(2);
    const zlib = record.toolchain['zlib'];
    const brotli = record.toolchain['brotli'];
    // A JSON number or a whitespace-only string must not look like a recorded version.
    expect(zlib).toBeTypeOf('string');
    expect(zlib).toMatch(/\S/);
    expect(brotli).toBeTypeOf('string');
    expect(brotli).toMatch(/\S/);
  });

  it('keeps the gzip budget map and every fixture within its budget', () => {
    const record = readRecord();
    expect(record.budgets).toEqual(EXPECTED_BUDGETS);
    // Exactly the three measured fixtures: an empty or partial list must not pass vacuously.
    expect(record.fixtures.length).toBe(3);
    expect(record.fixtures.map((fixture) => fixture.id).sort()).toEqual(['a', 'b', 'c']);
    for (const fixture of record.fixtures) {
      const budget = EXPECTED_BUDGETS[`${fixture.id}GzipBytes` as keyof typeof EXPECTED_BUDGETS];
      expect(budget).toBeTypeOf('number');
      expect(fixture.budgetBytes).toBe(budget);
      expect(fixture.withinBudget).toBe(true);
      expect(fixture.sizes.combined.gzipBytes).toBeLessThanOrEqual(fixture.budgetBytes);
    }
  });
});
