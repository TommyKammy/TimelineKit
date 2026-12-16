import type { ReadonlyScope } from '../model.js';
import type { EntryTarget, TimelineProvider } from './types.js';

/** One user-selected position per authenticated viewer and record. No content snapshot. */
export type BookmarkTarget = EntryTarget & { readonly projectionVersion: number };
export type BookmarkRequest = {
  readonly scope: ReadonlyScope;
  readonly signal: AbortSignal;
};
export type BookmarkSnapshot = {
  readonly scope: ReadonlyScope;
  readonly accessVersion: string;
  /** Independent of the target projection. Clearing also increments this revision. */
  readonly revision: number;
  readonly target: BookmarkTarget | null;
};
export type BookmarkChange = BookmarkRequest & {
  readonly expectedRevision: number;
  readonly operationId: string;
  readonly target: BookmarkTarget | null;
};

/** The host authenticates the caller, checks visibility and owns persistence.
 * Retry the same change with the same operationId when the outcome is unknown.
 * A conflicting revision must never result in an unconditional overwrite. */
export interface BookmarkStore {
  read(request: BookmarkRequest): Promise<BookmarkSnapshot>;
  update?(request: BookmarkChange): Promise<BookmarkSnapshot>;
}

/** v1 capability check only. No probes, no reliance on editing or summary support. */
export function bookmarkFeatures(
  provider: TimelineProvider, store?: BookmarkStore, allowChanges = false,
) {
  const resume = typeof provider.listAround === 'function' && typeof store?.read === 'function';
  return { resume, save: resume && allowChanges === true && typeof store?.update === 'function' };
}
