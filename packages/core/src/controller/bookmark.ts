import { isIdentifier, sameScope } from '../internal/identity.js';
import { isPlainObject } from '../internal/json.js';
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
  /** Bind the write to the viewer/access context that supplied this revision. */
  readonly accessVersion: string;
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

/** Validate the wire projection before reusing an identifier or revision. */
export function readBookmark(
  value: unknown, scope: ReadonlyScope, accessVersion: string, conversation = false,
): BookmarkSnapshot {
  const snapshot = value as BookmarkSnapshot;
  const fields = (record: unknown, ...names: string[]) => isPlainObject(record) &&
    Reflect.ownKeys(record).length === names.length &&
    names.every(key => {
      const field = Object.getOwnPropertyDescriptor(record, key);
      return field?.enumerable && field.value !== undefined;
    });
  if (!fields(snapshot, 'scope', 'accessVersion', 'revision', 'target') ||
      !fields(snapshot.scope, 'tenantId', 'subject') || !fields(snapshot.scope.subject, 'type', 'id') ||
      !sameScope(scope, snapshot.scope) || !accessVersion || snapshot.accessVersion !== accessVersion)
    throw { code: 'VIEW_CHANGED' };
  const { revision, target } = snapshot;
  if (!Number.isSafeInteger(revision) || revision < 0 ||
      (target !== null && !(revision > 0 &&
        (fields(target, 'entryId', 'projectionVersion') ||
          (conversation && fields(target, 'entryId', 'parentEntryId', 'projectionVersion') &&
            isIdentifier(target.parentEntryId) && target.parentEntryId !== target.entryId)) &&
        isIdentifier(target.entryId) && Number.isSafeInteger(target.projectionVersion) && target.projectionVersion > 0)))
    throw { code: 'CONTRACT_INVALID' };
  return { scope, accessVersion, revision, target: target && { ...target } };
}
