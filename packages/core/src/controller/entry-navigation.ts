import type { NewerOptions, NewerResult, NewerNavigation, EntryTarget, RevealOptions, RevealResult, TimelineNavigation } from './types.js';
import { codePointLength, hasControlCharacters, hasOnlyValidUnicode } from '../internal/json.js';
import { LIMITS } from '../model.js';

function validId(id: string): boolean {
  return typeof id === 'string' && !!id && codePointLength(id) <= LIMITS.identifierCharsMax &&
    hasOnlyValidUnicode(id) && !hasControlCharacters(id);
}

/** One return point per navigation sequence. Store identifiers and offsets only. */
export function createEntryNavigation<P extends Partial<EntryTarget>>(
  capture: () => P | undefined,
  move: (target: EntryTarget | P, options: RevealOptions & { signal: AbortSignal }, restore?: P) => Promise<RevealResult>,
  advance?: (options: NewerOptions & { signal: AbortSignal }) => Promise<NewerResult>,
): TimelineNavigation & NewerNavigation & { reset(): void } {
  let origin: P | undefined;
  let active: AbortController | undefined;
  const cancelled = { status: 'cancelled' } as const;
  function run(target: EntryTarget | P | undefined, options?: RevealOptions, restore?: P): Promise<RevealResult>;
  function run(target: undefined, options: NewerOptions, restore: undefined, newer: true): Promise<NewerResult>;
  async function run(target: EntryTarget | P | undefined, options: RevealOptions & NewerOptions = {}, restore?: P, newer = false): Promise<NewerResult> {
    const previous = active;
    const request = new AbortController();
    active = request;
    previous?.abort();
    const abort = () => request.abort();
    const { signal } = request;
    try {
      if (signal.aborted || options.signal?.aborted) return cancelled;
      // Only an internally captured position can represent an empty window.
      if (newer && (!advance || (options.parentEntryId !== undefined && !validId(options.parentEntryId))))
        return { status: 'unsupported' };
      if (!newer && (!target || (target.entryId === undefined ? !restore : !validId(target.entryId)) ||
          (target.parentEntryId !== undefined && !validId(target.parentEntryId)) ||
          (target.projectionVersion !== undefined &&
            (!Number.isSafeInteger(target.projectionVersion) || target.projectionVersion < 1))))
        return { status: 'unavailable' };
      const point = origin ?? capture();
      options.signal?.addEventListener('abort', abort, { once: true });
      const stopped = new Promise<RevealResult>(resolve =>
        signal.addEventListener('abort', () => resolve(cancelled), { once: true }));
      const result = await Promise.race([
        newer ? advance!({ ...options, signal }) : move({ ...target! }, { ...options, signal }, restore), stopped,
      ]);
      if (signal.aborted) return cancelled;
      if (result.status === 'shown') origin = restore ? undefined : point;
      else if (restore && result.status === 'unavailable') origin = undefined;
      return result;
    } catch {
      return signal.aborted ? cancelled : { status: 'failed' };
    } finally {
      options.signal?.removeEventListener('abort', abort);
      if (active === request) active = undefined;
    }
  }
  return {
    revealEntry: (target, options) => run(target, options),
    showNewer: options => run(undefined, options ?? {}, undefined, true),
    restorePosition: options => run(origin, options, origin),
    reset() {
      origin = undefined;
      active?.abort();
    },
  };
}

/** The host alone decides which canonical URLs are shareable. */
export type CreateEntryUrl = (target: EntryTarget) => string | null | undefined;

export function resolveEntryUrl(create: CreateEntryUrl | undefined, target: EntryTarget): string | undefined {
  try {
    const value = create?.(target);
    if (typeof value !== 'string') return;
    const url = new URL(value);
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password) return url.href;
  } catch {
    // A missing route or invalid host result disables sharing for this row.
  }
}
