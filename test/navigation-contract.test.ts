import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { TimelinePage } from '@timelinekit/core';
import type { TimelineProvider, TimelineNavigation, EntryTarget } from '@timelinekit/core/controller';
import { createNavigationLookup } from '../packages/core/src/controller/navigation.js';
import { initializeConversation, type ConversationSnapshot } from '../packages/core/src/v2/conversation/index.js';

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL('../packages/core/fixtures/' + name + '.json', import.meta.url), 'utf8'));
}
const first = fixture<TimelinePage>('pages/first-page');
const older = { ...fixture<TimelinePage>('pages/last-page'), viewId: 'around' };
const request = { scope: first.scope, filter: {}, limit: 10 };
const target: EntryTarget = { entryId: older.entries[0]!.id, projectionVersion: 1 };
const access = first.accessVersion;
const list = vi.fn(async () => first);
const load = (page: TimelinePage) => createNavigationLookup({ list, listAround: async () => page });

describe('navigation contract before UI integration', () => {
  it('keeps list-only providers and blocks a dirty exit without scanning history', async () => {
    const legacy: TimelineProvider = { list };
    const around = vi.fn(async () => older);
    expect(await createNavigationLookup(legacy).around(request, target, access)).toEqual({ status: 'unsupported' });
    expect(await createNavigationLookup({ list, listAround: around }).around(request, target, access,
      { blocked: true })).toEqual({ status: 'blocked' });
    expect(around).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it('requires the requested head, filter, scope, access generation and version', async () => {
    expect(first.entries.some(row => row.id === target.entryId)).toBe(false);
    const lookup = load(older);
    expect(await lookup.around(request, target, access)).toMatchObject({
      status: 'ready', changed: true, page: { viewId: 'around' },
    });
    expect(await load(first).around(request, target, access)).toEqual({ status: 'unavailable' });
    expect(await lookup.around(request, target, 'other')).toEqual({ status: 'unavailable' });
    expect(await lookup.around({ ...request, scope: { ...first.scope, tenantId: 'other' } }, target, access)).toEqual({ status: 'failed' });
    expect(await lookup.around({ ...request, filter: { eventTypes: ['comment.created'] } }, target, access)).toEqual({ status: 'failed' });
    expect(await lookup.around(request, { ...target, projectionVersion: 3 }, access)).toEqual({ status: 'failed' });
  });

  it('discards an out-of-order result and invalidates restoration on access loss', async () => {
    let resolve!: (page: TimelinePage) => void;
    const promise = new Promise<TimelinePage>(done => { resolve = done; });
    const signals: AbortSignal[] = [];
    const lookup = createNavigationLookup({ list, listAround: async r => {
      signals.push(r.signal);
      return r.entryId === target.entryId ? promise : first;
    } });
    const a = lookup.around(request, target, access);
    expect((await lookup.around(request, { entryId: first.entries[0]!.id }, access)).status).toBe('ready');
    expect(signals[0]?.aborted).toBe(true);
    const restore = lookup.around(request, target, access);
    lookup.invalidate();
    resolve(older);
    for (const result of await Promise.all([a, restore])) expect(result).toEqual({ status: 'cancelled' });
    const denied = createNavigationLookup({ list, listAround: async () => { throw { code: 'ACCESS_DENIED', message: 'private' }; } });
    expect(await denied.around(request, target, access)).toEqual({ status: 'unavailable' });
  });

  it('forwards host cancellation and never returns stale private data', async () => {
    const abort = new AbortController();
    const cancelled = vi.fn();
    const lookup = createNavigationLookup({ list, listAround: async ({ signal }) => {
      signal.addEventListener('abort', cancelled);
      abort.abort();
      return older;
    } });
    expect(await lookup.around(request, target, access, { signal: abort.signal }))
      .toEqual({ status: 'cancelled' });
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it('binds offscreen replies to their parent, including deleted roots without reply rights', () => {
    const main = fixture<ConversationSnapshot>('conversation/main');
    const thread = fixture<ConversationSnapshot>('conversation/thread');
    // Start before either the parent or its reply has been fetched.
    const before = { ...main, sync: { ...main.sync, page: { ...main.sync.page, entries: [] } },
      parents: [], summaries: [], reactions: [] };
    if (thread.surface.kind !== 'thread') throw Error();
    const entry: Parameters<TimelineNavigation['revealEntry']>[0] = {
      entryId: thread.anchorId!, parentEntryId: thread.surface.rootId,
    };
    expect(initializeConversation(before, 1).ok).toBe(true);
    expect(before.sync.page.entries).toHaveLength(0);
    const rootId = thread.surface.rootId;
    const parent = {
      ...main, anchorId: rootId,
      sync: { ...main.sync, page: { ...main.sync.page, entries: main.sync.page.entries.map(item =>
        ({ ...item, entry: { ...item.entry, id: rootId } })) } },
      parents: [{ entryId: rootId, parentId: null }],
      reactions: main.reactions.map(item => ({ ...item, targetId: rootId })),
      summaries: [{ rootId, revision: 1, replyCount: 1 }],
    };
    expect(initializeConversation(parent, 2).ok).toBe(true);
    expect(initializeConversation({ ...parent, anchorId: entry.entryId }, 2).ok).toBe(false);
    expect(initializeConversation(thread, 1).ok).toBe(true);
    const deleted = { ...thread, threadCapability: { revision: 2, rootContentState: 'deleted', reply: false } };
    expect(initializeConversation(deleted, 2).ok).toBe(true);
    expect(initializeConversation({ ...deleted, threadCapability: { ...deleted.threadCapability, reply: true } }, 2).ok).toBe(false);
    expect(initializeConversation({ ...thread, parents: [{ entryId: entry.entryId, parentId: 'other' }] }, 3).ok).toBe(false);
  });
});
