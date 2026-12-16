/**
 * Configuration accepted by a runtime connection.
 *
 * Every field is optional so the same type can describe the unconfigured shell
 * of `<timeline-kit>` (before `configure()` or typed properties arrive) and the
 * complete options of `createTimeline`.
 */

import type { Scope, TimelineFilter } from '@timelinekit/core';
import type {
  TimelineContext,
  TimelineProvider,
  TimelineSubmissionScheduler,
  CreateEntryUrl,
} from '@timelinekit/core/controller';
import type {
  EntryRendererRegistry,
  TimelineDictionary,
  TimelineEmbedOptions,
  TimelineEntryActionsResolver,
  TimelineOpenEntryHandler,
  TimelineTheme,
} from './contract.js';

export type TimelineRuntimeConfig = TimelineEmbedOptions & {
  provider?: TimelineProvider;
  context?: TimelineContext;
  createSubmissionId?: () => string;
  filter?: TimelineFilter;
  pageSize?: number;
  retentionLimit?: number;
  maxRetainedBytes?: number;
  renderers?: EntryRendererRegistry;
  onSubmissionDetached?: (info: {
    readonly scope: Scope;
    readonly submissionId: string;
    readonly reason: 'context-change' | 'access' | 'destroy';
  }) => void;
  dictionary?: TimelineDictionary;
  locale?: string;
  timeZone?: string;
  theme?: TimelineTheme;
  readonly?: boolean;
  createEntryUrl?: CreateEntryUrl;
  onOpenEntry?: TimelineOpenEntryHandler;
  entryActions?: TimelineEntryActionsResolver;
  submissionScheduler?: TimelineSubmissionScheduler;
  submissionPollIntervalMs?: number;
};
