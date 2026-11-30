/**
 * Legal-fixture checks for the T4 performance baseline.
 *
 * The browser baseline must never measure a fixture that the public contract
 * would reject: a rejected page would turn a performance number into a
 * contract-error scenario. These tests validate every planned page and entry
 * with the shipped validators and assert the byte arithmetic behind the
 * 8 MiB DTO-budget scenario.
 */

import { describe, expect, it } from 'vitest';
import {
  createTextPreview,
  LIMITS,
  validateTimelineEntry,
  validateTimelinePage,
} from '@timelinekit/core';
import {
  BYTE_BUDGET_PLAN,
  buildByteBudgetEntries,
  buildLongPreviewEntries,
  codePointLength,
  jsonBytes,
  LONG_PREVIEW_CODE_POINTS,
  makePage,
  planPages,
  SCALE_PAGE_SIZES,
  SCALE_PLAN,
  utf8Bytes,
} from './data.js';

describe('performance fixture legality', () => {
  it('validates every scale entry and page', () => {
    for (const entry of SCALE_PLAN.entries) {
      const result = validateTimelineEntry(entry);
      expect(result.ok, entry.id).toBe(true);
      expect(jsonBytes(entry)).toBeLessThanOrEqual(LIMITS.entryBytesMax);
    }
    const pages = planPages(SCALE_PLAN);
    expect(pages).toHaveLength(SCALE_PAGE_SIZES.length);
    expect(pages[0]!.entries).toHaveLength(50);
    expect(pages[1]!.entries).toHaveLength(100);
    for (const page of pages) {
      const result = validateTimelinePage(makePage(page), {
        expectedScope: SCALE_PLAN.entries[0]!.scope,
        limits: { pageSizeMax: SCALE_PLAN.pageSize },
      });
      expect(result.ok).toBe(true);
      expect(jsonBytes(makePage(page))).toBeLessThanOrEqual(
        LIMITS.pageResponseBytesMax,
      );
    }
    const ids = new Set(pages.flatMap((page) => page.entries.map((entry) => entry.id)));
    expect(ids.size).toBe(700);
  });

  it('collapses the long fixture to exactly 2,000 code points', () => {
    const entries = buildLongPreviewEntries(50);
    const first = entries[0]!;
    expect(first.contentState).toBe('visible');
    if (first.contentState !== 'visible' || first.content.kind !== 'comment') {
      throw new Error('fixture shape');
    }
    const body = first.content.body;
    expect(body.format).toBe('plain');
    if (body.format !== 'plain') {
      throw new Error('fixture shape');
    }
    expect(codePointLength(body.text)).toBe(LONG_PREVIEW_CODE_POINTS);
    expect(utf8Bytes(body.text)).toBeGreaterThan(LONG_PREVIEW_CODE_POINTS);
    const preview = createTextPreview(body.text);
    expect(preview.truncated).toBe(true);
    expect(codePointLength(preview.text)).toBe(LIMITS.previewCharsMax);
    expect(preview.text.endsWith('…')).toBe(true);
    const result = validateTimelineEntry(first);
    expect(result.ok).toBe(true);
    // The expanded body must not exceed the per-entry DTO cap.
    expect(jsonBytes(first)).toBeLessThanOrEqual(LIMITS.entryBytesMax);
  });

  it('keeps byte-budget pages legal but cumulative retention over 8 MiB', () => {
    const entries = buildByteBudgetEntries({ pageSize: 40, pages: 12 });
    expect(entries).toHaveLength(480);
    const entrySizes = entries.map((entry) => jsonBytes(entry));
    const maxEntry = Math.max(...entrySizes);
    const minEntry = Math.min(...entrySizes);
    expect(maxEntry).toBeLessThanOrEqual(LIMITS.entryBytesMax);
    // Wide margins on both sides of the 8 MiB / 10-page arithmetic.
    expect(maxEntry).toBeGreaterThan(20_000);
    expect(maxEntry).toBeLessThan(24_000);
    expect(minEntry).toBeGreaterThan(20_000);

    const pageSizeOops = entries.slice(0, 40);
    const onePageBytes = jsonBytes(
      makePage({ entries: pageSizeOops, nextCursor: 'c1' }),
    );
    expect(onePageBytes).toBeLessThanOrEqual(LIMITS.pageResponseBytesMax);
    expect(onePageBytes).toBeGreaterThan(800_000);
    // Nine pages stay under 8 MiB; ten pages would exceed it, with fewer than
    // the 500-entry retention limit. That is the byte-cap trigger the browser
    // scenario relies on.
    expect(9 * onePageBytes).toBeLessThan(LIMITS.retainedDtoBytesMax);
    expect(10 * onePageBytes).toBeGreaterThan(LIMITS.retainedDtoBytesMax);
    expect(10 * 40).toBeLessThan(LIMITS.retainedEntriesMax);

    const pages = planPages(BYTE_BUDGET_PLAN);
    expect(pages).toHaveLength(12);
    for (const page of pages) {
      const result = validateTimelinePage(makePage(page), {
        expectedScope: entries[0]!.scope,
        limits: { pageSizeMax: BYTE_BUDGET_PLAN.pageSize },
      });
      expect(result.ok).toBe(true);
      expect(page.entries).toHaveLength(40);
    }
  });
});
