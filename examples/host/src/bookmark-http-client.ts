import type { BookmarkStore } from '@timelinekit/core/controller/bookmark';
// @ts-ignore Explicit .ts specifier for source consumers.
import { bindBookmarkStore, type BookmarkEndpoint } from './bookmark-store.ts';
// @ts-ignore Explicit .ts specifier for source consumers.
import { error, readJson, writeRequest } from './browser-http.ts';

/** Scope-bound cookie transport. Pass the authenticated view's version to the controls. */
export function createBookmarkHttpStore(options: BookmarkEndpoint & { fetchImpl?: typeof fetch }): BookmarkStore {
  const { csrfToken = '' } = options;
  const call = writeRequest(options.fetchImpl ?? fetch, { csrfToken }, () => {}, async response => {
    const body = await readJson(response, 4096) as { code?: string; error?: { code?: string } };
    throw error((body?.error?.code ?? body?.code) === 'IDEMPOTENCY_CONFLICT' ? 'IDEMPOTENCY_CONFLICT' : 'VIEW_CHANGED');
  });
  return bindBookmarkStore(options, call);
}
