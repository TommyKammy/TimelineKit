/**
 * CORE-01 (P3) regression: the page validator's internal diagnostic cap.
 *
 * The 100-diagnostic cap is an internal safety bound, not a public contract:
 * no issue code, issue path, Schema, LIMITS value, or partial page changes.
 * A finite, schema-sized page whose entries share an ordinary contract drift
 * must fail with at most the internal number of diagnostics and must not keep
 * inspecting later entries after that bound is reached.
 */

import { describe, expect, it } from 'vitest';
import {
  LIMITS,
  validateTimelinePage,
  type Scope,
  type TimelineEntry,
  type TimelinePage,
} from '@timelinekit/core';

/** Mirrors the validator's private MAX_ISSUES value. */
const INTERNAL_DIAGNOSTIC_CAP = 100;

const scope: Scope = {
  tenantId: 'tenant_review2',
  subject: { type: 'incident', id: 'INC-CORE01' },
};

function makeEntry(
  index: number,
  drift: Readonly<Record<string, unknown>> = {},
): TimelineEntry {
  const base: TimelineEntry = {
    schemaVersion: 1,
    id: `evt_core01_${index}`,
    scope,
    projectionVersion: 1,
    family: 'comment',
    eventType: 'comment.created',
    recordedAt: '2026-11-30T00:00:00.000Z',
    audience: 'participants',
    actor: { kind: 'user', label: 'Reviewer' },
    summary: `core01 entry ${index}`,
    source: { name: 'review2-fixture' },
    contentState: 'visible',
    content: {
      kind: 'comment',
      body: { format: 'plain', text: 'review2 body' },
    },
  };
  return { ...base, ...drift } as unknown as TimelineEntry;
}

function makePage(entries: readonly TimelineEntry[]): TimelinePage {
  return {
    scope,
    viewId: 'view_core01',
    accessVersion: 'access_core01',
    entries: entries.slice(),
    nextCursor: null,
    capabilities: {
      commentAudiences: ['participants'],
      maxCommentBytes: 16_384,
    },
  };
}

describe('CORE-01 page diagnostic cap', () => {
  it('caps merged diagnostics and never returns a partial page', () => {
    const entries = Array.from({ length: LIMITS.pageSizeMax }, (_, index) =>
      makeEntry(index, { legacyNote: 'drift', debugTrace: 'drift' }),
    );

    const result = validateTimelinePage(makePage(entries));

    // A page whose entries fail validation is a failure even when the only
    // reason is the internal diagnostic bound; no sanitized subset is returned.
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues).toHaveLength(INTERNAL_DIAGNOSTIC_CAP);
    expect(result.issues.length).toBeLessThanOrEqual(INTERNAL_DIAGNOSTIC_CAP);
    for (const issue of result.issues) {
      expect(issue.code).toBe('UNKNOWN_PROPERTY');
      expect(issue.path.startsWith('/entries/')).toBe(true);
    }
  });

  it('stops inspecting later entries once the cap is reached', () => {
    let inspectedEntries = 0;
    const entries = Array.from({ length: LIMITS.pageSizeMax }, (_, index) => {
      const entry = makeEntry(index, {
        legacyNote: 'drift',
        debugTrace: 'drift',
      });
      return new Proxy(entry, {
        ownKeys(target) {
          inspectedEntries += 1;
          return Reflect.ownKeys(target);
        },
      });
    });

    const result = validateTimelinePage(makePage(entries));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues).toHaveLength(INTERNAL_DIAGNOSTIC_CAP);
    // Two drifts per entry reach the cap at entry 50; inspecting the remaining
    // entries would only repeat work after the diagnostic bound was reached.
    expect(inspectedEntries).toBeLessThan(LIMITS.pageSizeMax);
    expect(inspectedEntries).toBeLessThanOrEqual(INTERNAL_DIAGNOSTIC_CAP / 2);
  });
});
