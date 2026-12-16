import type { EntryTarget, RevealOptions, RevealResult, TimelineNavigation } from '@timelinekit/core/controller';

// The host has already selected and authorized the subject identified by the pathname.
// Never inherit a bootstrap query, fragment or credentials.
function route() {
  return location.origin + location.pathname;
}

export function createEntryUrl({ entryId, parentEntryId }: EntryTarget): string {
  const params = new URLSearchParams({ entry: entryId });
  if (parentEntryId) params.set('parent', parentEntryId);
  return route() + '#' + params;
}

/** Bind once per authorized subject. Call openCurrent after mounting the view. */
export function bindEntryHistory(
  view: TimelineNavigation & { onLatest?(listener: () => void): () => void },
  report?: (result: RevealResult) => void,
) {
  const base = route();
  const scroll = history.scrollRestoration;
  history.scrollRestoration = 'manual';
  let active: AbortController | undefined;
  let disposed = false;
  let current = location.href;
  const unsubscribe = view.onLatest?.(() => {
    if (disposed || route() !== base) return;
    active?.abort();
    if (new URLSearchParams(location.hash.slice(1)).has('entry'))
      history.replaceState(history.state, '', base);
    current = location.href;
  });

  async function move(target: EntryTarget | undefined, options: RevealOptions, mode: 'push' | 'replace' | 'pop'): Promise<RevealResult> {
    const cancelled = { status: 'cancelled' } as const;
    if (disposed || options.signal?.aborted || route() !== base) return cancelled;
    const request = new AbortController();
    const previous = active;
    active = request;
    previous?.abort();
    const signal = options.signal ? AbortSignal.any([options.signal, request.signal]) : request.signal;
    const url = target ? createEntryUrl(target) : base;
    const result = target
      ? await view.revealEntry(target, { ...options, signal })
      : await view.restorePosition({ signal });
    if (signal.aborted || route() !== base) return cancelled;
    if (result.status === 'shown') {
      if (mode === 'push') history.pushState(history.state, '', url);
      if (mode === 'replace') history.replaceState(history.state, '', url);
      current = location.href;
    } else if (mode === 'pop' && result.status === 'blocked') {
      history.replaceState(history.state, '', current);
    }
    if (result.status !== 'cancelled') report?.(result);
    return result;
  }
  function openCurrent() {
    active?.abort();
    const params = new URLSearchParams(location.hash.slice(1));
    const entryId = params.get('entry');
    const parentEntryId = params.get('parent');
    if (entryId) return move({ entryId, ...(parentEntryId && { parentEntryId }) }, {}, 'pop');
    if (!location.hash && current !== location.href) return move(undefined, {}, 'pop');
    return undefined;
  }
  window.addEventListener('popstate', openCurrent);
  return {
    openCurrent,
    revealEntry: (target: EntryTarget, options: RevealOptions & { replace?: boolean } = {}) =>
      move(target, options, options.replace ? 'replace' : 'push'),
    restorePosition: (options: { signal?: AbortSignal } = {}) => move(undefined, options, 'replace'),
    destroy() {
      if (disposed) return;
      disposed = true;
      unsubscribe?.();
      active?.abort();
      window.removeEventListener('popstate', openCurrent);
      history.scrollRestoration = scroll;
    },
  };
}
