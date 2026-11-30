/**
 * Deterministic synthetic fixtures for the T4 performance baseline.
 *
 * This module is deliberately pure: it imports only types from
 * `@timelinekit/core`, never DOM APIs, never the real clock, never
 * `Math.random`. The same builders are used by
 *
 * - `test/performance/fixture.ts` (the browser page measured by
 *   `scripts/measure-performance.mjs`), and
 * - `test/performance/data.test.ts` (a Node test that proves every planned
 *   page and entry is legal under the public validation contract, so the
 *   baseline can never silently measure an illegal fixture).
 *
 * The data is synthetic: no host content, user text, or internal note is
 * copied into the measurements.
 */

import type {
  Audience,
  Capabilities,
  DisplayValue,
  Scope,
  TimelineEntry,
  TimelinePage,
} from '@timelinekit/core';
import { LIMITS } from '@timelinekit/core';

export const PERF_SEED = 0x5eed_1034;

export const PERF_SCOPE: Scope = Object.freeze({
  tenantId: 'tenant_perf',
  subject: Object.freeze({ type: 'incident', id: 'INC-PERF-0001' }),
});

export const PERF_VIEW_ID = 'view_perf_baseline';
export const PERF_ACCESS_VERSION = 'access_perf_baseline';

export const PERF_CAPABILITIES: Capabilities = Object.freeze({
  commentAudiences: Object.freeze(['participants', 'internal'] as const),
  maxCommentBytes: LIMITS.plainTextBytesMax,
});

/** Deterministic 32-bit PRNG (mulberry32). `seed` is recorded in the report. */
export function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** Counts Unicode code points (not UTF-16 code units). */
export function codePointLength(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      index += 1;
    }
    count += 1;
  }
  return count;
}

function pad(index: number, width: number): string {
  return String(index).padStart(width, '0');
}

const BASE_RECORDED_AT = Date.parse('2026-11-29T12:00:00.000Z');

function recordedAtFor(index: number): string {
  // Newest first; 13 minutes apart keeps the 500-entry range inside a few
  // date groups without making one group unrealistically large.
  return new Date(BASE_RECORDED_AT - index * 13 * 60 * 1000).toISOString();
}

const TEXT_ALPHABET =
  'TimelineKitの性能確認用に生成した合成テキストです。担当者が確認し、次に進みます。ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ';

/** Deterministic body text of approximately `chars` code points. */
export function syntheticText(chars: number, rng: () => number): string {
  let text = '';
  while (text.length < chars) {
    const width = 1 + Math.floor(rng() * 24);
    let word = '';
    for (let index = 0; index < width; index += 1) {
      word += TEXT_ALPHABET[Math.floor(rng() * TEXT_ALPHABET.length)];
    }
    text += word;
    if (text.length < chars) {
      text += rng() < 0.12 ? '\n' : ' ';
    }
  }
  return text.slice(0, chars);
}

function value(value: string | number | null): DisplayValue {
  return { state: 'value', value };
}

export type ScaleEntryOptions = {
  readonly total: number;
  readonly seed?: number;
  /** Body length range in code points for normal comment rows. */
  readonly bodyCharsMin?: number;
  readonly bodyCharsMax?: number;
  /** Prefix for `id` values; must be unique within the fixture scope. */
  readonly idPrefix?: string;
};

/**
 * Synthetic timeline entries in confirmed registration order (newest first),
 * mixing comments, internal notes, change rows, and activities.
 */
export function buildScaleEntries(options: ScaleEntryOptions): TimelineEntry[] {
  const {
    total,
    seed = PERF_SEED,
    bodyCharsMin = 120,
    bodyCharsMax = 360,
    idPrefix = 'evt_perf_scale',
  } = options;
  const rng = makeRng(seed);
  const entries: TimelineEntry[] = [];

  for (let index = 0; index < total; index += 1) {
    const id = `${idPrefix}_${pad(index, 4)}`;
    const recordedAt = recordedAtFor(index);
    const summary = `合成イベント ${pad(index, 4)} が記録されました`;
    const base = {
      schemaVersion: 1 as const,
      id,
      scope: PERF_SCOPE,
      projectionVersion: 1,
      recordedAt,
      audience: 'participants' as Audience,
      actor: { kind: 'user' as const, id: 'user_perf_a', label: '担当者A' },
      summary,
      source: { name: 'perf-fixture', eventId: `src_${id}` },
    };

    if (index % 9 === 4) {
      entries.push({
        ...base,
        family: 'change',
        eventType: 'record.fieldsChanged',
        occurredAt: new Date(Date.parse(recordedAt) - 2_000).toISOString(),
        contentState: 'visible',
        content: {
          kind: 'change',
          changes: [
            {
              fieldId: 'status',
              label: '状態',
              before: value('対応中'),
              after: value('解決済み'),
            },
            {
              fieldId: 'due',
              label: '期限',
              before: { state: 'absent' },
              after: value('2026-12-05'),
            },
            {
              fieldId: 'note',
              label: 'メモ',
              before: { state: 'redacted' },
              after: value(`合成変更メモ ${pad(index, 4)}`),
            },
          ],
        },
      });
      continue;
    }

    if (index % 13 === 7) {
      const chars =
        bodyCharsMin + Math.floor(rng() * (bodyCharsMax - bodyCharsMin + 1));
      entries.push({
        ...base,
        family: 'activity',
        eventType: 'operation.committed',
        contentState: 'visible',
        content: {
          kind: 'activity',
          body: { format: 'plain', text: syntheticText(chars, rng) },
        },
      });
      continue;
    }

    const internal = index % 11 === 6;
    const chars =
      bodyCharsMin + Math.floor(rng() * (bodyCharsMax - bodyCharsMin + 1));
    entries.push({
      ...base,
      audience: internal ? 'internal' : 'participants',
      ...(internal
        ? { initiatedBy: { kind: 'service' as const, label: '取込サービス' } }
        : {}),
      family: 'comment',
      eventType: 'comment.created',
      contentState: 'visible',
      content: {
        kind: 'comment',
        body: { format: 'plain', text: syntheticText(chars, rng) },
      },
    });
  }

  return entries;
}

/**
 * Pseudo-text of exactly `codePoints` code points that includes astral
 * (surrogate pair) characters, so preview truncation must count code points
 * rather than UTF-16 code units.
 */
export function longAstralText(codePoints: number): string {
  const pattern = ['あ', 'い', 'う', 'え', 'お', '😀'];
  let text = '';
  let produced = 0;
  while (produced < codePoints) {
    text += pattern[produced % pattern.length];
    produced += 1;
  }
  return text;
}

export const LONG_PREVIEW_CODE_POINTS = 4_000;

/** 50 entries; the first (newest) row has a long astral comment body. */
export function buildLongPreviewEntries(total = 50): TimelineEntry[] {
  const entries = buildScaleEntries({ total, idPrefix: 'evt_perf_preview' });
  const first = entries[0]!;
  if (first.contentState !== 'visible' || first.family !== 'comment') {
    throw new Error('long preview fixture expected a comment at index 0');
  }
  const longText = longAstralText(LONG_PREVIEW_CODE_POINTS);
  const longEntry: TimelineEntry = {
    ...first,
    id: 'evt_perf_preview_long',
    summary: '長文プレビュー確認用の合成コメントが追加されました',
    content: {
      kind: 'comment',
      body: { format: 'plain', text: longText },
    },
  };
  return [longEntry, ...entries.slice(1)];
}

export type ByteBudgetOptions = {
  /** Entries per page; must stay within `LIMITS.pageSizeMax`. */
  readonly pageSize?: number;
  /** Number of scripted pages the provider can serve. */
  readonly pages?: number;
  /** Approximate UTF-8 body bytes per entry (ASCII). */
  readonly bodyBytes?: number;
};

/**
 * Entries sized so that one legal page stays under the 1 MiB page byte limit
 * while ten pages exceed the 8 MiB retained-DTO budget with fewer than 500
 * entries. Tests assert the exact byte math instead of trusting the comment.
 */
export function buildByteBudgetEntries(
  options: ByteBudgetOptions = {},
): TimelineEntry[] {
  const { pageSize = 40, pages = 12, bodyBytes = 21_500 } = options;
  const total = pageSize * pages;
  const entries: TimelineEntry[] = [];
  for (let index = 0; index < total; index += 1) {
    const id = `evt_perf_bytes_${pad(index, 4)}`;
    const recordedAt = recordedAtFor(index);
    // ASCII 'x' runs keep the byte size predictable; newlines keep the body a
    // realistic multi-line plain text.
    const lines: string[] = [];
    let written = 0;
    while (written < bodyBytes) {
      const chunk = 'x'.repeat(Math.min(120, bodyBytes - written));
      lines.push(chunk);
      written += chunk.length;
    }
    const body = lines.join('\n');
    entries.push({
      schemaVersion: 1,
      id,
      scope: PERF_SCOPE,
      projectionVersion: 1,
      family: 'comment',
      eventType: 'comment.created',
      recordedAt,
      audience: index % 10 === 0 ? 'internal' : 'participants',
      actor: { kind: 'user', id: 'user_perf_b', label: '利用者B' },
      summary: `合成の長い本文 ${pad(index, 4)}`,
      source: { name: 'perf-fixture', eventId: `src_${id}` },
      contentState: 'visible',
      content: {
        kind: 'comment',
        body: { format: 'plain', text: body },
      },
    });
  }
  return entries;
}

export type ScriptedPage = {
  readonly entries: readonly TimelineEntry[];
  readonly nextCursor: string | null;
};

/**
 * A scripted page plan: one page per step, sliced from the ordered entry list.
 * Page sizes are the provider's observed page sizes; every size must be at
 * most the controller's request limit (the tests assert this).
 */
export function buildScriptedPages(
  entries: readonly TimelineEntry[],
  pageSizes: readonly number[],
): ScriptedPage[] {
  let offset = 0;
  const pages: ScriptedPage[] = [];
  for (const size of pageSizes) {
    const slice = entries.slice(offset, offset + size);
    if (slice.length !== size) {
      throw new Error(
        `scripted page needs ${size} entries at offset ${offset}, only ${slice.length} available`,
      );
    }
    offset += size;
    pages.push({ entries: slice, nextCursor: null });
  }
  return pages.map((page, index) => ({
    entries: page.entries,
    nextCursor: index + 1 < pages.length ? `perf-cursor-${index + 1}` : null,
  }));
}

/** Builds a legal `TimelinePage` for one scripted page. */
export function makePage(page: ScriptedPage): TimelinePage {
  return {
    scope: PERF_SCOPE,
    viewId: PERF_VIEW_ID,
    accessVersion: PERF_ACCESS_VERSION,
    entries: page.entries as TimelineEntry[],
    nextCursor: page.nextCursor,
    capabilities: PERF_CAPABILITIES,
  };
}

export type ScenarioPlan = {
  readonly name: string;
  readonly pageSize: number;
  readonly retentionLimit?: number;
  readonly maxRetainedBytes?: number;
  readonly pageSizes: readonly number[];
  readonly entries: readonly TimelineEntry[];
};

export const SCALE_PAGE_SIZES = Object.freeze([
  50, 100, 100, 100, 100, 50, 100, 100,
]);

/** 700 entries let the 500-entry and replacement steps share one fixture. */
export const SCALE_PLAN: ScenarioPlan = Object.freeze({
  name: 'scale',
  pageSize: LIMITS.pageSizeMax,
  pageSizes: SCALE_PAGE_SIZES,
  entries: Object.freeze(buildScaleEntries({ total: 700 })),
});

export const LONG_PREVIEW_PLAN: ScenarioPlan = Object.freeze({
  name: 'long-preview',
  pageSize: LIMITS.pageSizeMax,
  pageSizes: Object.freeze([50]),
  entries: Object.freeze(buildLongPreviewEntries(50)),
});

export const BYTE_BUDGET_PLAN: ScenarioPlan = Object.freeze({
  name: 'byte-budget',
  pageSize: 40,
  pageSizes: Object.freeze(new Array(12).fill(40)),
  entries: Object.freeze(buildByteBudgetEntries({ pageSize: 40, pages: 12 })),
});

export function planPages(plan: ScenarioPlan): ScriptedPage[] {
  return buildScriptedPages(plan.entries, plan.pageSizes);
}

/** JSON UTF-8 bytes of one value, matching the DTO accounting basis. */
export function jsonBytes(value: unknown): number {
  return utf8Bytes(JSON.stringify(value));
}
