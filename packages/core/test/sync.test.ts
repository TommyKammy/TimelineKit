import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createSchemaHarness, readFixture } from './contract-helpers.js';
import {
  applySyncFrame,
  applySyncPage,
  initializeSync,
  validateSyncFrame,
  visibleSyncRows,
} from '../src/v2/sync/index.js';
import { sha256 } from '../src/v2/sync/sha256.js';
import type { SyncEntry } from '../src/v2/sync/index.js';

const page = readFixture('v2/valid-page.json');
const initialPage = { ...page, nextCursor: 'older-1' };
const snapshot = {
  schemaVersion: 2,
  kind: 'snapshot',
  checkpoint: 'c0',
  page: initialPage,
  companions: [],
};
const syncPage = (value: unknown) => ({
  schemaVersion: 2,
  kind: 'page',
  page: value,
  companions: [],
});
const row = (id: string, text: string, version = 1) => ({
  ...page.entries[0],
  entry: {
    ...page.entries[0].entry,
    id,
    projectionVersion: version,
    content: { kind: 'comment', body: { format: 'plain', text } },
  },
});
const companion = (value: ReturnType<typeof row>) => ({
  schemaVersion: 2,
  scope: page.scope,
  accessVersion: page.accessVersion,
  entryId: value.entry.id,
  contentState: 'visible',
  writeRevision: value.writeRevision,
  audience: value.entry.audience,
  editedAt: null,
  body: value.entry.content.body,
  attachments: [],
  mentions: [],
  capabilities: {
    edit: true,
    delete: true,
    requiresDeleteReason: false,
    editableFormats: [{ format: 'plain' }],
  },
});
const delta = (base: string, next: string, changes: unknown[]) => ({
  schemaVersion: 2,
  kind: 'delta',
  scope: page.scope,
  viewId: page.viewId,
  accessVersion: page.accessVersion,
  base,
  next,
  changes,
});
function start() {
  const result = initializeSync(snapshot, 1);
  if (!result.ok) throw Error('invalid test snapshot');
  return result.value;
}
function textOf(value: SyncEntry | undefined): string | undefined {
  const entry = value?.entry;
  if (
    !entry ||
    entry.contentState !== 'visible' ||
    entry.content.kind !== 'comment' ||
    entry.content.body.format !== 'plain'
  )
    return undefined;
  return entry.content.body.text;
}

describe('M5 sync reducer', () => {
  it('compiles closed wire schema and rejects metadata on access reset', () => {
    const schema = createSchemaHarness().validators.sync;
    expect(schema(snapshot), JSON.stringify(schema.errors)).toBe(true);
    expect(schema(syncPage(initialPage))).toBe(true);
    expect(schema(delta('c0', 'c1', [{ type: 'remove', entryId: 'x' }]))).toBe(
      true,
    );
    expect(
      schema({
        schemaVersion: 2,
        kind: 'reset',
        reason: 'access_changed',
        entryId: 'private',
      }),
    ).toBe(false);
  });
  it('uses SHA-256 test vectors and hashes UTF-8 correctly', () => {
    expect(sha256('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(sha256('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256('a'.repeat(1000000))).toBe(
      'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0',
    );
    for (const text of ['😀日本語', ...[55, 56, 63, 64, 65, 1000].map(n => 'a'.repeat(n))])
      expect(sha256(text)).toBe(
        createHash('sha256').update(text).digest('hex'),
      );
  });
  it('updates fixed positions and buffers new rows without retaining old bodies', () => {
    const original = page.entries[0].entry.id;
    const state = applySyncFrame(
      start(),
      delta('c0', 'c1', [
        {
          type: 'upsert',
          placement: 'existing',
          entry: row(original, 'edited', 2),
        },
        { type: 'upsert', placement: 'new', entry: row('new', 'fresh') },
      ]),
      1,
    );
    expect(state.phase).toBe('live');
    expect(textOf(visibleSyncRows(state)?.entries[0])).toBe('edited');
    expect(visibleSyncRows(state)?.newEntries[0]?.entry.id).toBe('new');
    expect(JSON.stringify(state)).not.toContain('画面が固まります');
  });
  it('tombstones late rows and updates unseen existing entries while preserving paging', () => {
    const updated = applySyncFrame(
      start(),
      delta('c0', 'c1', [
        { type: 'remove', entryId: 'older-deleted' },
        {
          type: 'upsert',
          placement: 'existing',
          entry: row('older-edited', 'current', 2),
        },
      ]),
      1,
    );
    const late = {
      ...page,
      entries: [
        row('older-deleted', 'secret'),
        row('older-edited', 'stale'),
        row('older-ok', 'ok'),
      ],
      nextCursor: 'older-2',
    };
    const next = applySyncPage(updated, syncPage(late), 1, 'older-1');
    expect(visibleSyncRows(next)?.entries.map((x) => x.entry.id)).toEqual([
      page.entries[0].entry.id,
      'older-edited',
      'older-ok',
    ]);
    expect(textOf(visibleSyncRows(next)?.entries[1])).toBe('current');
    expect(JSON.stringify(next)).not.toContain('secret');
    expect(JSON.stringify(next)).not.toContain('stale');
    expect(applySyncPage(next, syncPage(late), 1, 'older-1')).toBe(next);
    expect(
      applySyncPage(
        next,
        syncPage({ ...page, entries: [row('last', 'last')], nextCursor: null }),
        1,
        'older-2',
      ).phase,
    ).toBe('live');
  });
  it('ignores exact replay but resets on same-token altered payload or gap', () => {
    const frame = delta('c0', 'c1', [
      { type: 'upsert', placement: 'new', entry: row('n1', 'one') },
    ]);
    const once = applySyncFrame(start(), frame, 1);
    expect(applySyncFrame(once, frame, 1)).toBe(once);
    const altered = delta('c0', 'c1', [
      { type: 'upsert', placement: 'new', entry: row('n1', 'other') },
    ]);
    expect(applySyncFrame(once, altered, 1)).toMatchObject({
      phase: 'reset_required',
      reason: 'gap',
    });
    expect(
      applySyncFrame(
        once,
        delta('missing', 'c2', [{ type: 'remove', entryId: 'n1' }]),
        1,
      ),
    ).toMatchObject({ phase: 'reset_required', reason: 'gap' });
  });
  it('never rolls back or replaces a projection at an equal version', () => {
    const id = page.entries[0].entry.id;
    expect(
      applySyncFrame(
        start(),
        delta('c0', 'c1', [
          {
            type: 'upsert',
            placement: 'existing',
            entry: row(id, 'different', 1),
          },
        ]),
        1,
      ),
    ).toMatchObject({ phase: 'reset_required', reason: 'gap' });
    const updated = applySyncFrame(
      start(),
      delta('c0', 'c1', [
        { type: 'upsert', placement: 'existing', entry: row(id, 'new', 3) },
      ]),
      1,
    );
    expect(
      applySyncFrame(
        updated,
        delta('c1', 'c2', [
          { type: 'upsert', placement: 'existing', entry: row(id, 'old', 2) },
        ]),
        1,
      ),
    ).toMatchObject({ phase: 'reset_required', reason: 'gap' });
    const late = { ...page, entries: [row(id, 'newer', 4)], nextCursor: null };
    const ahead = applySyncPage(updated, syncPage(late), 1, 'older-1');
    expect(textOf(visibleSyncRows(ahead)?.entries[0])).toBe('newer');
    expect(ahead).toMatchObject({
      phase: 'live',
      checkpoint: 'c1',
      fences: [{ entryId: id, version: 4 }],
    });
    const intermediate = applySyncFrame(
      ahead,
      delta('c1', 'c2', [
        { type: 'upsert', placement: 'existing', entry: row(id, 'new', 3) },
      ]),
      1,
    );
    expect(textOf(visibleSyncRows(intermediate)?.entries[0])).toBe('newer');
    expect(intermediate).toMatchObject({ phase: 'live', checkpoint: 'c2' });
    const caught = applySyncFrame(
      intermediate,
      delta('c2', 'c3', [
        { type: 'upsert', placement: 'existing', entry: row(id, 'newer', 4) },
      ]),
      1,
    );
    expect(caught).toMatchObject({
      phase: 'live',
      checkpoint: 'c3',
      fences: [],
    });
    expect(JSON.stringify(caught)).not.toContain('"text":"new"');
  });
  it('fences a newer-page anchor ahead of the stream without an overlay', () => {
    const id = page.entries[0].entry.id;
    const anchor = row(id, 'v3', 3);
    const next = applySyncPage(
      start(),
      {
        ...syncPage({ ...page, entries: [row('next', 'next'), anchor], nextCursor: 'older-2' }),
        companions: [companion(anchor)],
      },
      1,
      { newerFrom: id },
    );
    expect(next).toMatchObject({
      phase: 'live', checkpoint: 'c0', overlay: [], fences: [{ entryId: id, version: 3 }],
    });
    const delayed = delta('c0', 'c1', [
      { type: 'upsert', placement: 'existing', entry: row(id, 'v2', 2) },
      { type: 'upsert', placement: 'existing', entry: row('next', 'updated', 2) },
    ]);
    const advanced = applySyncFrame(next, delayed, 1);
    expect(advanced).toMatchObject({ phase: 'live', checkpoint: 'c1' });
    expect(visibleSyncRows(advanced)?.entries.map(textOf)).toEqual(['updated', 'v3']);
    expect(visibleSyncRows(advanced)?.companions).toEqual([companion(anchor)]);
    expect(applySyncFrame(advanced, delayed, 1)).toBe(advanced);
    const caught = applySyncFrame(advanced, delta('c1', 'c2', [
      { type: 'upsert', placement: 'existing', entry: anchor, companion: companion(anchor) },
    ]), 1);
    expect(caught).toMatchObject({ phase: 'live', checkpoint: 'c2', fences: [] });
    expect(applySyncFrame(caught, delta('c2', 'c3', delayed.changes), 1)).toMatchObject({
      phase: 'reset_required', reason: 'gap',
    });
    expect(applySyncFrame(next, delta('c0', 'c1', [
      { type: 'remove', entryId: id },
    ]), 1)).toMatchObject({ phase: 'reset_required', reason: 'gap' });
    expect(applySyncFrame(next, { ...delayed, accessVersion: 'other' }, 1)).toMatchObject({
      phase: 'revoked',
    });
  });
  it('protects a newly encountered forward row until its first stream catch-up', () => {
    const anchor = page.entries[0];
    const id = anchor.entry.id;
    const entry = row('first-seen', 'v3', 3);
    const next = applySyncPage(start(), syncPage({
      ...page, entries: [entry, anchor], nextCursor: 'older-2',
    }), 1, { newerFrom: id });
    const delayed = row('first-seen', 'v2', 2);
    const update = { type: 'upsert', placement: 'existing', entry: delayed };
    const advanced = applySyncFrame(next, delta('c0', 'c1', [update]), 1);
    expect(advanced).toMatchObject({ phase: 'live', checkpoint: 'c1' });
    expect(visibleSyncRows(advanced)?.entries[0]).toEqual(entry);
    const caught = applySyncFrame(advanced, delta('c1', 'c2', [{ ...update, entry }]), 1);
    expect(caught).toMatchObject({ phase: 'live', fences: [] });
    expect(applySyncFrame(caught, delta('c2', 'c3', [update]), 1)).toMatchObject({
      phase: 'reset_required', reason: 'gap',
    });
    const { content: _, ...base } = delayed.entry;
    const deleted = { entry: { ...base, contentState: 'deleted' }, writeRevision: null,
      capabilities: { edit: false, delete: false } };
    expect(applySyncFrame(next, delta('c0', 'c1', [{ ...update, entry: deleted }]), 1))
      .toMatchObject({ phase: 'reset_required', reason: 'gap' });
    const moved = applySyncPage(next, syncPage({
      ...page, entries: [row('third', 'another'), entry], nextCursor: 'older-3',
    }), 1, { newerFrom: 'first-seen' });
    expect(applySyncPage(moved, syncPage({
      ...page, entries: [row('fourth', 'next'), row('third', 'another')], nextCursor: 'older-4',
    }), 1, { newerFrom: 'third' })).toMatchObject({ phase: 'live', fences: [] });
  });
  it('does not fence an unchanged anchor or accept conflicting newer-page versions', () => {
    const anchor = page.entries[0];
    const id = anchor.entry.id;
    const replace = (value: unknown) => applySyncPage(
      start(), syncPage({ ...page, entries: [row('next', 'next'), value], nextCursor: null }),
      1, { newerFrom: id },
    );
    expect(replace(anchor)).toMatchObject({ phase: 'live', fences: [] });
    expect(replace(row(id, 'different', 1))).toMatchObject({ phase: 'reset_required', reason: 'gap' });
    const ahead = replace(row(id, 'v3', 3));
    expect(applySyncPage(
      ahead, syncPage({ ...page, entries: [row(id, 'v2', 2)], nextCursor: 'older-3' }),
      1, { newerFrom: id },
    )).toMatchObject({ phase: 'reset_required', reason: 'gap' });
  });
  it('prevents stale visible content after a deleted marker', () => {
    const id = page.entries[0].entry.id;
    const current = row(id, 'old');
    const { content: _, ...base } = current.entry;
    const deleted = {
      ...current,
      writeRevision: null,
      capabilities: { edit: false, delete: false },
      entry: { ...base, contentState: 'deleted', projectionVersion: 2 },
    };
    const state = applySyncFrame(
      start(),
      delta('c0', 'c1', [
        { type: 'upsert', placement: 'existing', entry: deleted },
      ]),
      1,
    );
    expect(state.phase).toBe('live');
    expect(
      applySyncFrame(
        state,
        delta('c1', 'c2', [
          { type: 'upsert', placement: 'existing', entry: row(id, 'old', 1) },
        ]),
        1,
      ),
    ).toMatchObject({ phase: 'reset_required', reason: 'gap' });
  });
  it('adopts a newer unseen older-page row and fences intermediate stream updates', () => {
    const state = applySyncFrame(
      start(),
      delta('c0', 'c1', [
        {
          type: 'upsert',
          placement: 'existing',
          entry: row('unloaded', 'v2', 2),
        },
      ]),
      1,
    );
    const ahead = applySyncPage(
      state,
      syncPage({
        ...page,
        entries: [row('unloaded', 'v3', 3)],
        nextCursor: 'older-2',
      }),
      1,
      'older-1',
    );
    expect(textOf(visibleSyncRows(ahead)?.entries[1])).toBe('v3');
    expect(ahead).toMatchObject({
      phase: 'live',
      checkpoint: 'c1',
      nextCursor: 'older-2',
      fences: [{ entryId: 'unloaded', version: 3 }],
    });
    const skipped = applySyncFrame(
      ahead,
      delta('c1', 'c2', [
        {
          type: 'upsert',
          placement: 'existing',
          entry: row('unloaded', 'v2', 2),
        },
      ]),
      1,
    );
    expect(textOf(visibleSyncRows(skipped)?.entries[1])).toBe('v3');
    const caught = applySyncFrame(
      skipped,
      delta('c2', 'c3', [
        {
          type: 'upsert',
          placement: 'existing',
          entry: row('unloaded', 'v3', 3),
        },
      ]),
      1,
    );
    expect(caught).toMatchObject({
      phase: 'live',
      checkpoint: 'c3',
      fences: [],
    });
    expect(JSON.stringify(caught)).not.toContain('"text":"v2"');
  });
  it('rejects duplicate IDs, hidden metadata and malformed closed frames', () => {
    expect(
      validateSyncFrame(
        delta('c0', 'c1', [
          { type: 'remove', entryId: 'a' },
          { type: 'remove', entryId: 'a' },
        ]),
      ).ok,
    ).toBe(false);
    expect(
      validateSyncFrame({
        schemaVersion: 2,
        kind: 'reset',
        reason: 'access_changed',
        entryId: 'private',
      }).ok,
    ).toBe(false);
    expect(
      validateSyncFrame(delta('c0', 'c0', [{ type: 'remove', entryId: 'a' }]))
        .ok,
    ).toBe(false);
    const cross = {
      ...delta('c0', 'c1', [{ type: 'remove', entryId: 'a' }]),
      scope: { ...page.scope, tenantId: 'other' },
    };
    expect(applySyncFrame(start(), cross, 1)).toMatchObject({
      phase: 'reset_required',
    });
  });
  it('purges managed content on access change and ignores old generations', () => {
    const state = start();
    expect(
      applySyncFrame(
        state,
        { schemaVersion: 2, kind: 'reset', reason: 'access_changed' },
        0,
      ),
    ).toBe(state);
    const revoked = applySyncFrame(
      state,
      { schemaVersion: 2, kind: 'reset', reason: 'access_changed' },
      1,
    );
    expect(revoked).toEqual({ phase: 'revoked', generation: 1 });
    expect(visibleSyncRows(revoked)).toBeNull();
    expect(
      applySyncFrame(
        state,
        {
          ...delta('c0', 'c1', [{ type: 'remove', entryId: 'a' }]),
          accessVersion: 'changed',
        },
        1,
      ),
    ).toEqual({ phase: 'revoked', generation: 1 });
    expect(
      applySyncFrame(
        state,
        { schemaVersion: 2, kind: 'reset', reason: 'expired' },
        1,
      ),
    ).toEqual({ phase: 'reset_required', generation: 1, reason: 'expired' });
  });
  it('resets atomically at overlay cap and rejects resurrection after removal', () => {
    const state = applySyncFrame(
      start(),
      delta(
        'c0',
        'c1',
        Array.from({ length: 100 }, (_, i) => ({
          type: 'remove',
          entryId: `r${i}`,
        })),
      ),
      1,
    );
    expect(state.phase).toBe('live');
    expect(
      applySyncFrame(
        state,
        delta('c1', 'c2', [{ type: 'remove', entryId: 'overflow' }]),
        1,
      ),
    ).toEqual({ phase: 'reset_required', generation: 1, reason: 'overflow' });
    expect(
      applySyncFrame(
        state,
        delta('c1', 'c2', [
          { type: 'upsert', placement: 'existing', entry: row('r0', 'old') },
        ]),
        1,
      ),
    ).toEqual({ phase: 'reset_required', generation: 1, reason: 'gap' });
  });
  it('bounds history and keeps only digests, never past edited body content', () => {
    const id = page.entries[0].entry.id;
    let state = start();
    for (let i = 1; i <= 40; i++) {
      state = applySyncFrame(
        state,
        delta(`c${i - 1}`, `c${i}`, [
          {
            type: 'upsert',
            placement: 'existing',
            entry: row(id, `version-${i}`, i + 1),
          },
        ]),
        1,
      );
      expect(state.phase).toBe('live');
    }
    if (state.phase !== 'live') throw Error('expected live');
    expect(state.seen).toHaveLength(32);
    expect(state.seen.every((x) => /^[0-9a-f]{64}$/.test(x.fingerprint))).toBe(
      true,
    );
    expect(JSON.stringify(state)).not.toContain('version-39');
  });
  it('binds companions to the same scope, revision, body and entry, and clears on omission', () => {
    const initial = row(page.entries[0].entry.id, 'initial');
    const snap = {
      ...snapshot,
      page: { ...initialPage, entries: [initial] },
      companions: [companion(initial)],
    };
    const parsed = initializeSync(snap, 1);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(visibleSyncRows(parsed.value)?.companions).toHaveLength(1);
    const current = row(initial.entry.id, 'changed', 2);
    const next = applySyncFrame(
      parsed.value,
      delta('c0', 'c1', [
        {
          type: 'upsert',
          placement: 'existing',
          entry: current,
          companion: companion(current),
        },
      ]),
      1,
    );
    expect(visibleSyncRows(next)?.companions[0]?.entryId).toBe(
      initial.entry.id,
    );
    const mismatch = delta('c1', 'c2', [
      {
        type: 'upsert',
        placement: 'existing',
        entry: row(initial.entry.id, 'changed again', 3),
        companion: { ...companion(current), writeRevision: 'other' },
      },
    ]);
    expect(applySyncFrame(next, mismatch, 1)).toMatchObject({
      phase: 'reset_required',
      reason: 'invalid',
    });
    const cleared = applySyncFrame(
      next,
      delta('c1', 'c2', [
        {
          type: 'upsert',
          placement: 'existing',
          entry: row(initial.entry.id, 'final', 3),
        },
      ]),
      1,
    );
    expect(visibleSyncRows(cleared)?.companions).toEqual([]);
    const removed = applySyncFrame(
      next,
      delta('c1', 'c2', [{ type: 'remove', entryId: initial.entry.id }]),
      1,
    );
    expect(visibleSyncRows(removed)?.companions).toEqual([]);
    expect(
      initializeSync(
        {
          ...snap,
          companions: [
            {
              ...companion(initial),
              scope: { ...page.scope, tenantId: 'wrong' },
            },
          ],
        },
        1,
      ).ok,
    ).toBe(false);
  });
  it('never revives an older companion through a late fixed-snapshot page', () => {
    const newer = row('older', 'new', 2);
    const state = applySyncFrame(
      start(),
      delta('c0', 'c1', [
        { type: 'upsert', placement: 'existing', entry: newer },
      ]),
      1,
    );
    const old = row('older', 'old', 1);
    const late = {
      schemaVersion: 2,
      kind: 'page',
      page: { ...page, entries: [old], nextCursor: null },
      companions: [companion(old)],
    };
    const next = applySyncPage(state, late, 1, 'older-1');
    expect(textOf(visibleSyncRows(next)?.entries[1])).toBe('new');
    expect(visibleSyncRows(next)?.companions).toEqual([]);
  });
  it('enforces aggregate overlay bytes and retained row count', () => {
    let state = start();
    for (let batch = 0; batch < 2; batch++) {
      state = applySyncFrame(
        state,
        delta(
          `c${batch}`,
          `c${batch + 1}`,
          Array.from({ length: 50 }, (_, i) => ({
            type: 'upsert',
            placement: 'new',
            entry: row(`new-${batch}-${i}`, 'x'.repeat(11000)),
          })),
        ),
        1,
      );
    }
    expect(state).toMatchObject({
      phase: 'reset_required',
      reason: 'overflow',
    });
    state = start();
    for (let batch = 0; batch < 5; batch++) {
      const nextCursor = `older-${batch + 2}`;
      state = applySyncPage(
        state,
        syncPage({
          ...page,
          entries: Array.from({ length: 100 }, (_, i) =>
            row(`older-${batch}-${i}`, 'x'),
          ),
          nextCursor,
        }),
        1,
        `older-${batch + 1}`,
      );
    }
    expect(state).toMatchObject({
      phase: 'reset_required',
      reason: 'overflow',
    });
  });
});
