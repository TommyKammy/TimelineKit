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
  const position = () => history.state?.timelinePosition ?? 0;
  let index = position();
  let current = location.href;
  let retry: ReturnType<typeof setTimeout> | undefined;
  function cancelWrite() {
    clearTimeout(retry);
    retry = undefined;
  }
  // WebKit can reject a burst of history changes after the view has moved.
  // Retry only the last destination, once, while still on the same entry.
  function write(url: string, push: boolean, canRetry = true) {
    cancelWrite();
    if (!push && location.href === url) return;
    const before = location.href;
    try {
      if (push) history.pushState({ ...history.state, timelinePosition: index + 1 }, '', url);
      else history.replaceState(history.state, '', url);
      index = position();
      current = location.href;
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'SecurityError')) throw error;
      if (canRetry) retry = setTimeout(() => {
        if (location.href === before && position() === index) write(url, push, false);
      }, 10_000);
    }
  }
  const unsubscribe = view.onLatest?.(() => {
    if (disposed || route() !== base) return;
    active?.abort();
    cancelWrite();
    if (new URLSearchParams(location.hash.slice(1)).has('entry')) write(base, false);
    current = location.href;
  });

  async function move(target: EntryTarget | undefined, options: RevealOptions, mode: 'push' | 'replace' | 'pop'): Promise<RevealResult> {
    const cancelled = { status: 'cancelled' } as const;
    if (disposed || options.signal?.aborted || route() !== base) return cancelled;
    cancelWrite();
    const destination = position();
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
    if (result.status === 'shown' || (!target && result.status === 'unavailable')) {
      index = destination;
      if (mode !== 'pop') write(url, mode === 'push');
      current = location.href;
    } else if (mode === 'pop' && result.status === 'blocked' && index !== destination) {
      // The browser already traversed. Undo the traversal without overwriting
      // the entry the user will return to after resolving their draft.
      history.go(index - destination);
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
  function pop() {
    cancelWrite();
    // Ignore the compensating pop, including when a draft still blocks moves.
    if (position() === index && location.href === current) active?.abort();
    else void openCurrent();
  }
  window.addEventListener('popstate', pop);
  return {
    openCurrent,
    revealEntry: (target: EntryTarget, options: RevealOptions & { replace?: boolean } = {}) =>
      move(target, options, options.replace ? 'replace' : 'push'),
    restorePosition: (options: { signal?: AbortSignal } = {}) => move(undefined, options, 'replace'),
    destroy() {
      if (disposed) return;
      disposed = true;
      cancelWrite();
      unsubscribe?.();
      active?.abort();
      window.removeEventListener('popstate', pop);
      history.scrollRestoration = scroll;
    },
  };
}
