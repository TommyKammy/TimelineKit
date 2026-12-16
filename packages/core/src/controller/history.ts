/** Optional v1 history contracts. Existing pages and cursors are unchanged. */
import type { EntryFamily, ReadonlyScope } from '../model.js';
import type { EntryTarget, TimelineProvider } from './types.js';

export type HistoryPeriod = 24 | 168;

export type SummaryRequest = {
  readonly scope: ReadonlyScope;
  readonly periodHours: HistoryPeriod;
  readonly signal: AbortSignal;
};

export type ActivitySummary<Family extends string = EntryFamily> = {
  readonly scope: ReadonlyScope;
  readonly accessVersion: string;
  /** UTC recordedAt interval, inclusive start and exclusive snapshot time. */
  readonly from: string;
  readonly until: string;
  readonly buckets: readonly ({
    readonly family: Family;
  } & (
    | { readonly count: 0; readonly first: null }
    | { readonly count: number; readonly first: EntryTarget }
  ))[];
};

export interface HistoryProvider extends TimelineProvider {
  getActivitySummary?(request: SummaryRequest): Promise<ActivitySummary>;
}

export type ConversationSummary = ActivitySummary<EntryFamily | 'reply'>;

export interface ConversationHistory {
  getActivitySummary?(request: SummaryRequest): Promise<ConversationSummary>;
}

/** Inspect the authenticated host's advertised methods without issuing probes.
 * Availability is not authorization. Recompute when changing providers or access.
 */
export function historyFeatures(provider: HistoryProvider, limit: number) {
  const reveal = typeof provider.listAround === 'function';
  const newer = reveal && Number.isSafeInteger(limit) && limit >= 2 &&
    typeof provider.listNewer === 'function';
  return {
    reveal,
    newer,
    summary: newer && typeof provider.getActivitySummary === 'function',
  } as const;
}
