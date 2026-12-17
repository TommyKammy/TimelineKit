import type { ReadonlyScope } from '@timelinekit/core';
import type { BookmarkSnapshot, BookmarkStore } from '@timelinekit/core/controller/bookmark';
// @ts-ignore Explicit .ts specifier for source consumers.
import { error, sameScope, scopedRoutes } from './browser-http.ts';

export interface BookmarkEndpoint {
  scope: ReadonlyScope;
  csrfToken?: string;
  baseUrl?: string;
  conversation?: boolean;
}

/** Reuse a host's existing bounded JSON transport instead of bundling a second reader. */
export function bindBookmarkStore(options: BookmarkEndpoint, call: (
  url: string, method: 'GET' | 'POST', body: string | undefined, signal: AbortSignal,
) => Promise<unknown>): BookmarkStore {
  const { scope, url, query } = scopedRoutes(options, true);
  const path = options.conversation ? 'api/v2/timeline/bookmark' : 'api/timeline/bookmark';
  const store: BookmarkStore = {
    async read(request) {
      if (!sameScope(request.scope, scope)) throw error('VIEW_CHANGED');
      return await call(url(path, query()), 'GET', undefined, request.signal) as BookmarkSnapshot;
    },
  };
  if (options.csrfToken) store.update = async ({ signal, ...change }) => {
    if (!sameScope(change.scope, scope)) throw error('VIEW_CHANGED');
    return await call(url(path), 'POST', JSON.stringify(change), signal) as BookmarkSnapshot;
  };
  return store;
}
