import { afterEach, expect, it, vi } from 'vitest';
import { resolveEntryUrl, type RevealResult, type TimelineNavigation } from '@timelinekit/core/controller';
import { bindEntryHistory, createEntryUrl } from '../examples/host/src/entry-links.js';

afterEach(() => vi.unstubAllGlobals());

it('shares only the authorized path and opaque IDs, including reserved characters', () => {
  vi.stubGlobal('location', new URL('https://example.test/t/1?viewerKey=private#token'));
  const target = { entryId: '返信/#&', parentEntryId: 'a=b?', projectionVersion: 3 };
  const url = new URL(createEntryUrl(target));
  expect(url.pathname).toBe('/t/1');
  expect(url.search).toBe('');
  expect(Object.fromEntries(new URLSearchParams(url.hash.slice(1)))).toEqual({
    entry: target.entryId, parent: target.parentEntryId,
  });
  expect(resolveEntryUrl(createEntryUrl, target)).toBe(url.href);
  for (const value of [null, undefined, '', 'invalid', 'javascript:void(0)', 'https://u:p@host/'])
    expect(resolveEntryUrl(() => value, target)).toBeUndefined();
  expect(resolveEntryUrl(() => { throw Error(); }, target)).toBeUndefined();
});

it('suppresses obsolete history writes even when navigation ignores cancellation', async () => {
  const location = new URL('https://example.test/t/1');
  const window = new EventTarget();
  const history = { state: { task: 1 }, pushState: vi.fn(), replaceState: vi.fn(), scrollRestoration: 'auto' };
  vi.stubGlobal('location', location);
  vi.stubGlobal('window', window);
  vi.stubGlobal('history', history);
  let release!: (result: RevealResult) => void;
  const shown = { status: 'shown', changed: false } as const;
  const view: TimelineNavigation = {
    revealEntry: async target => target.entryId === 'slow'
      ? new Promise(resolve => { release = resolve; })
      : target.entryId === 'blocked' ? { status: 'blocked' } : shown,
    restorePosition: async () => shown,
  };
  const report = vi.fn();
  const links = bindEntryHistory(view, report);
  expect(history.scrollRestoration).toBe('manual');
  const pending = links.revealEntry({ entryId: 'slow' });
  await links.revealEntry({ entryId: 'latest' });
  release(shown);
  expect(await pending).toEqual({ status: 'cancelled' });
  expect(report).toHaveBeenCalledTimes(1);
  await links.revealEntry({ entryId: 'blocked' });
  expect(history.pushState).toHaveBeenCalledExactlyOnceWith({ task: 1, timelinePosition: 1 }, '', location.href + '#entry=latest');
  await links.revealEntry({ entryId: 'next' }, { replace: true });
  expect(history.replaceState).toHaveBeenCalledExactlyOnceWith(history.state, '', location.href + '#entry=next');
  const lost = links.revealEntry({ entryId: 'slow' });
  links.destroy();
  release(shown);
  expect(await lost).toEqual({ status: 'cancelled' });
  expect(history.scrollRestoration).toBe('auto');
  location.hash = '#entry=latest';
  window.dispatchEvent(new Event('popstate'));
  await Promise.resolve();
  expect(report).toHaveBeenCalledTimes(3);
});

it('coalesces throttled WebKit writes and never replays them after teardown', async () => {
  vi.useFakeTimers();
  const location = new URL('https://example.test/t/1');
  const history = {
    state: { host: 3 }, scrollRestoration: 'auto',
    pushState: vi.fn(), replaceState: vi.fn(),
  };
  vi.stubGlobal('location', location);
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('history', history);
  const shown = async () => ({ status: 'shown', changed: false } as const);
  const links = bindEntryHistory({ revealEntry: shown, restorePosition: shown });
  const throttle = () => { throw new DOMException('too frequent', 'SecurityError'); };
  try {
    history.replaceState.mockImplementationOnce(throttle);
    history.pushState.mockImplementationOnce(throttle);
    await links.revealEntry({ entryId: 'first' }, { replace: true });
    expect(await links.revealEntry({ entryId: 'last' })).toEqual(await shown());
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(10_000);
    expect(history.replaceState).toHaveBeenCalledTimes(1);
    expect(history.pushState).toHaveBeenCalledTimes(2);
    expect(history.pushState).toHaveBeenLastCalledWith(
      { host: 3, timelinePosition: 1 }, '', location.href + '#entry=last',
    );
    history.pushState.mockImplementationOnce(throttle);
    await links.revealEntry({ entryId: 'cancel' });
    links.destroy();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(10_000);
    expect(history.pushState).toHaveBeenCalledTimes(3);
  } finally {
    links.destroy();
    vi.useRealTimers();
  }
});
