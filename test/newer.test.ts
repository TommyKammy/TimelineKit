import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { TimelinePage } from '@timelinekit/core';
import { createTimelineController, type TimelineProvider } from '@timelinekit/core/controller';
import { createHttpTimelineProvider } from '../examples/host/src/http-provider.js';

const first: TimelinePage = JSON.parse(readFileSync(new URL('../packages/core/fixtures/pages/first-page.json', import.meta.url), 'utf8'));
function page(viewId: string, ...ids: string[]): TimelinePage {
  return { ...first, viewId, nextCursor: viewId + '-cursor',
    entries: ids.map(id => ({ ...first.entries[0]!, id })) };
}
type Load = NonNullable<TimelineProvider['listNewer']>;
const ok = () => ({ page: page('new', '52', '51', '50'), hasNewer: true });

async function setup(load?: Load, limit = 3) {
  const list = vi.fn(async () => page('latest', '54'));
  const provider: TimelineProvider = {
    list, listAround: async () => page('old', ...['50', '49', '48'].slice(0, limit)),
    ...(load && { listNewer: load }),
  };
  const controller = createTimelineController({
    provider, context: { scope: first.scope, viewerKey: 'tester' }, pageSize: limit,
    createSubmissionId: () => 'test',
  });
  await controller.refresh();
  expect(controller.canShowNewer()).toBe(false);
  expect(await controller.loadAround({ entryId: '50' }, {eventTypes: ['comment.created']}, new AbortController().signal)).toBe('ready');
  return { controller, list };
}

describe('showNewer', () => {
  it('retains the current filter, changes series once, and stops at the last page', async () => {
    const load = vi.fn<Load>().mockResolvedValueOnce(ok()).mockResolvedValueOnce({
      page: page('last', '54', '53', '52'), hasNewer: false,
    });
    const { controller, list } = await setup(load);
    for (const id of ['50', '52']) {
      expect(controller.canShowNewer()).toBe(true);
      expect((await controller.showNewer()).status).toBe('shown');
      expect(load).toHaveBeenLastCalledWith({ scope: first.scope, entryId: id, limit: 3,
        filter: { eventTypes: ['comment.created'] }, signal: expect.any(AbortSignal) });
      expect(controller.getState().entries.at(-1)?.id).toBe(id);
    }
    expect(controller.getState().nextCursor).toBe('last-cursor');
    expect(controller.canShowNewer()).toBe(false);
    expect((await controller.showNewer()).status).toBe('end');
    expect(load).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenCalledOnce();
    controller.destroy();
  });

  it('does not probe an old host or a one-row provider', async () => {
    const load = vi.fn<Load>();
    expect(createHttpTimelineProvider({ baseUrl: 'https://example.test' }).listNewer).toBeUndefined();
    for (const {controller, list} of [await setup(), await setup(load, 1)]) {
      expect((await controller.showNewer()).status).toBe('unsupported');
      expect(list).toHaveBeenCalledOnce();
      controller.destroy();
    }
    expect(load).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', page('new'), false, 'unavailable'],
    ['wrong boundary', page('new', '50', '51'), true, 'unavailable'],
    ['duplicate', page('new', '51', '50', '50'), true, 'failed'],
    ['overlap', page('new', '49', '50'), true, 'failed'],
    ['no progress', page('new', '50'), true, 'failed'],
    ['old series', page('old', '51', '50'), false, 'failed'],
    ['old cursor', { ...ok().page, nextCursor: 'old-cursor' }, true, 'failed'],
    ['outside scope', { ...ok().page, scope: { ...first.scope, tenantId: 'foreign' } }, false, 'failed'],
    ['oversize', page('new', '53', '52', '51', '50'), false, 'failed'],
    ['end', page('new', '50'), false, 'end'],
  ] as const)('keeps the entire window on %s', async (_, response, hasNewer, status) => {
    const {controller} = await setup(async () => ({ page: response, hasNewer }));
    const before = controller.getState();
    expect((await controller.showNewer()).status).toBe(status);
    expect(controller.getState()).toBe(before);
    controller.destroy();
  });

  it('rejects late reads after a successor, invalidation or external cancellation', async () => {
    for (const reason of ['successor', 'data', 'abort', 'access'] as const) {
      let release!: (r: ReturnType<typeof ok>) => void;
      const load = vi.fn<Load>().mockImplementationOnce(() => new Promise(resolve => { release = resolve; })).mockResolvedValue(ok());
      const { controller } = await setup(load);
      const request = new AbortController();
      const pending = controller.showNewer({ signal: request.signal });
      if (reason === 'successor') expect((await controller.showNewer()).status).toBe('shown');
      else if (reason === 'abort') request.abort();
      else controller.invalidate({ reason });
      const state = controller.getState();
      release({ ...ok(), page: { ...ok().page, viewId: 'late' } });
      expect((await pending).status).toBe('cancelled');
      expect(controller.getState()).toBe(state);
      if (reason === 'access') expect(state.entries).toHaveLength(0);
      controller.destroy();
    }
  });

  it('clears the previous range on a new access version or a denial', async () => {
    for (const load of [
      async () => ({ ...ok(), page: { ...ok().page, accessVersion: 'changed' } }),
      async () => { throw { code: 'ACCESS_DENIED' }; },
    ]) {
      const {controller} = await setup(load);
      await controller.showNewer();
      expect(controller.getState().entries).toEqual([]);
      expect(controller.getState().nextCursor).toBeNull();
      controller.destroy();
    }
  });
});
