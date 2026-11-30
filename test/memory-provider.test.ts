import { describe, expect, it } from 'vitest';
import {
  createTimelineController,
  type TimelineProvider,
} from '@timelinekit/core/controller';
import { createMemoryTimelineProvider } from '../examples/memory-provider/index.js';
import { makeEntry, scopeA } from '../packages/core/test/t1-helpers.js';

const baseEntries = [
  makeEntry('evt_mem_1', { eventType: 'comment.created' }),
  makeEntry('evt_mem_2', {
    eventType: 'record.fieldsChanged',
    family: 'change',
    content: {
      kind: 'change',
      changes: [
        {
          fieldId: 'status',
          label: 'Status',
          before: { state: 'value', value: 'open' },
          after: { state: 'value', value: 'closed' },
        },
      ],
    },
  }),
  makeEntry('evt_mem_3', { eventType: 'approval.decided' }),
];

describe('memory Provider example (demo only)', () => {
  it('pages newest-first without sorting, filters event types, and is read-only', async () => {
    const provider = createMemoryTimelineProvider({ entries: baseEntries });
    expect(provider.kind).toBe('memory-demo');
    expect(provider.submitComment).toBeUndefined();
    expect(provider.getSubmissionStatus).toBeUndefined();

    const controller = createTimelineController({
      provider,
      context: { scope: scopeA, viewerKey: 'viewer_memory' },
      createSubmissionId: () => 'submission_memory',
      pageSize: 2,
    });
    await controller.refresh();
    let state = controller.getState();
    expect(state.entries.map((entry) => entry.id)).toEqual([
      'evt_mem_1',
      'evt_mem_2',
    ]);
    expect(state.nextCursor).not.toBeNull();
    expect(state.capabilities).toEqual({
      commentAudiences: [],
      maxCommentBytes: 0,
    });

    await controller.loadMore();
    state = controller.getState();
    expect(state.entries.map((entry) => entry.id)).toEqual([
      'evt_mem_1',
      'evt_mem_2',
      'evt_mem_3',
    ]);
    expect(state.nextCursor).toBeNull();
  });

  it('filters on the server side of the example Provider', async () => {
    const provider = createMemoryTimelineProvider({ entries: baseEntries });
    const controller = createTimelineController({
      provider,
      context: { scope: scopeA, viewerKey: 'viewer_memory' },
      createSubmissionId: () => 'submission_memory',
      filter: { eventTypes: ['comment.created'] },
    });
    await controller.refresh();
    expect(controller.getState().entries.map((entry) => entry.id)).toEqual([
      'evt_mem_1',
    ]);
  });

  it('rejects invalid entries, cursors, limits and aborted requests', async () => {
    expect(() =>
      createMemoryTimelineProvider({
        entries: [{ id: 'invalid' } as never],
      }),
    ).toThrow(TypeError);

    const provider: TimelineProvider = createMemoryTimelineProvider({
      entries: baseEntries,
    });
    await expect(
      provider.list({
        scope: scopeA,
        filter: {},
        limit: 101,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'CONTRACT_INVALID' });

    const first = await provider.list({
      scope: scopeA,
      filter: {},
      limit: 2,
      signal: new AbortController().signal,
    });
    await expect(
      provider.list({
        scope: scopeA,
        filter: {},
        cursor: 'forged-cursor',
        limit: 2,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: 'CONTRACT_INVALID' });
    expect(first.nextCursor).not.toBeNull();

    const abortController = new AbortController();
    abortController.abort();
    await expect(
      provider.list({
        scope: scopeA,
        filter: {},
        limit: 2,
        signal: abortController.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
