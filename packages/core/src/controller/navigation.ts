import { validateTimelinePage } from '../validate.js';
import type { ReadonlyTimelinePage } from '../model.js';
import type { EntryTarget, RevealResult, TimelineAroundRequest, TimelineProvider } from './types.js';

type LookupResult =
  | { status: 'ready'; page: ReadonlyTimelinePage; changed: boolean }
  | Exclude<RevealResult, { status: 'shown' }>;

/** One instance per viewer/scope. Invalidate before switching access or disposing the view. */
export function createNavigationLookup(provider: TimelineProvider, revoke?: () => void) {
  let pending: AbortController | undefined;
  function invalidate() {
    const previous = pending;
    pending = undefined;
    previous?.abort();
  }
  async function around(
    request: Omit<TimelineAroundRequest, 'signal' | 'entryId'>,
    target: EntryTarget,
    accessVersion: string,
    options: { signal?: AbortSignal; blocked?: boolean } = {},
  ): Promise<LookupResult> {
    const previous = pending;
    const controller = new AbortController();
    pending = controller;
    previous?.abort();
    const cancel = () => controller.abort();
    const stale = () => pending !== controller || controller.signal.aborted || options.signal?.aborted;
    options.signal?.addEventListener('abort', cancel, { once: true });
    try {
      if (stale()) return { status: 'cancelled' };
      if (options.blocked) return { status: 'blocked' };
      if (!provider.listAround || target.parentEntryId !== undefined) return { status: 'unsupported' };
      const { entryId, projectionVersion } = target;
      const { scope, filter, limit } = request;
      const raw = await provider.listAround({ scope, filter, limit, entryId, signal: controller.signal });
      if (stale()) return { status: 'cancelled' };
      const result = validateTimelinePage(raw, { expectedScope: scope });
      if (!result.ok) return { status: 'failed' };
      const page = result.value;
      const first = page.entries[0];
      if (page.accessVersion !== accessVersion) {
        revoke?.();
        return { status: 'unavailable' };
      }
      if (first?.id !== entryId ||
          first.contentState !== 'visible') return { status: 'unavailable' };
      const types = filter.eventTypes;
      if (page.entries.length > limit ||
          (types?.length && page.entries.some(row => !types.includes(row.eventType))) ||
          (projectionVersion !== undefined && first.projectionVersion < projectionVersion))
        return { status: 'failed' };
      return { status: 'ready', page, changed: projectionVersion !== undefined &&
        first.projectionVersion > projectionVersion };
    } catch (error) {
      if (stale()) return { status: 'cancelled' };
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (code === 'ACCESS_DENIED' || code === 'SESSION_EXPIRED' || code === 'VIEW_CHANGED') {
        revoke?.();
        return { status: 'unavailable' };
      }
      return { status: 'failed' };
    } finally {
      options.signal?.removeEventListener('abort', cancel);
      if (pending === controller) pending = undefined;
    }
  }
  return { around, invalidate };
}
