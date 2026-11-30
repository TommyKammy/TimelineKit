/**
 * `@timelinekit/element` — G0 browser boundary.
 *
 * G0 fixes the embedding options, DOM event details, slots, CSS variables,
 * parts, and the renderer port. The custom element, `createTimeline`, and the
 * standard renderers are implemented in T2 (TK-05..TK-08). No module in this
 * package is imported by `@timelinekit/core`; the dependency direction is
 * element -> core/controller only.
 *
 * This entry is browser-only. `@timelinekit/element/define` and
 * `@timelinekit/element/locales/ja` are intentionally not published at G0:
 * their side effects and dictionary key set belong to T2.
 */

import type {
  Audience,
  Scope,
  TimelineEntry,
  TimelineFilter,
} from '@timelinekit/core';
import type {
  ProviderErrorCode,
  SubmissionDetachedInfo,
  SubmissionPhase,
  TimelineContext,
  TimelineController,
  TimelineLoadPhase,
  TimelineProvider,
} from '@timelinekit/core/controller';

export const TIMELINE_ELEMENT_TAG = 'timeline-kit' as const;

export const TIMELINE_THEMES = Object.freeze(['light', 'dark', 'auto'] as const);
export type TimelineTheme = (typeof TIMELINE_THEMES)[number];

/** Standard slots; hosts may replace only these regions. */
export const TIMELINE_SLOTS = Object.freeze(['header-extra', 'empty-state', 'composer'] as const);
export type TimelineSlotName = (typeof TIMELINE_SLOTS)[number];

/** Public CSS custom properties. All are optional. */
export const TIMELINE_CSS_VARIABLES = Object.freeze([
  '--timeline-background',
  '--timeline-text',
  '--timeline-muted',
  '--timeline-border',
  '--timeline-accent',
  '--timeline-internal-background',
  '--timeline-font-family',
  '--timeline-radius',
] as const);
export type TimelineCssVariable = (typeof TIMELINE_CSS_VARIABLES)[number];

/** Public `::part()` names. Internal DOM is not part of the contract. */
export const TIMELINE_PARTS = Object.freeze([
  'root',
  'header',
  'status',
  'list',
  'entry',
  'comment',
  'activity',
  'composer',
  'submit-button',
  'pagination',
] as const);
export type TimelinePart = (typeof TIMELINE_PARTS)[number];

/**
 * Outbound DOM events. `detail` carries only scope identity, operation state,
 * and diagnostic codes; it never carries bodies, change values, drafts, or raw
 * errors.
 */
export const TIMELINE_DOM_EVENTS = Object.freeze([
  'timeline-ready',
  'timeline-state-change',
  'timeline-entry-open',
  'timeline-draft-state',
  'timeline-error',
] as const);
export type TimelineDomEventName = (typeof TIMELINE_DOM_EVENTS)[number];

/** Fallback dictionary. Lookup is own-property only; missing keys fall back to English; values are text, never HTML. */
export type TimelineDictionary = Readonly<Record<string, string>>;

export type TimelineOpenEntryHandler = (input: {
  readonly scope: Scope;
  readonly entryId: string;
}) => void;

export type TimelineUiOptions = {
  dictionary?: TimelineDictionary;
  /** BCP 47 locale used for date formatting. Default: `en`. */
  locale?: string;
  /** IANA time zone used for date grouping and display. Default: `UTC`. */
  timeZone?: string;
  /** Default: `auto`. */
  theme?: TimelineTheme;
  /** When true, no submit control is enabled even if the provider supports it. */
  readonly?: boolean;
  onOpenEntry?: TimelineOpenEntryHandler;
};

export type EntryRendererContext = {
  readonly locale: string;
  readonly timeZone: string;
  readonly onOpenEntry: () => void;
};

export type EntryRendererHandle = {
  destroy(): void;
};

/**
 * Host-registered renderer for one `eventType`. Renderers are trusted host
 * code, not a sandbox; they receive only the authorized entry. Exceptions fall
 * back to the standard row without stopping the list or composer.
 */
export interface EntryRenderer {
  mount(
    target: HTMLElement,
    entry: TimelineEntry,
    context: EntryRendererContext,
  ): EntryRendererHandle;
}

/** Renderer registry keyed by exact `eventType`. Lookup is own-property only; JSON never selects code. */
export type EntryRendererRegistry = Readonly<Record<string, EntryRenderer>>;

export type CreateTimelineOptions = TimelineUiOptions & {
  context: TimelineContext;
  provider: TimelineProvider;
  /** Synchronous, host-owned ID generator; never derived from time or randomness here. */
  createSubmissionId: () => string;
  filter?: TimelineFilter;
  pageSize?: number;
  retentionLimit?: number;
  maxRetainedBytes?: number;
  renderers?: EntryRendererRegistry;
  onSubmissionDetached?: (info: SubmissionDetachedInfo) => void;
};

/** Same shape passed to `element.configure()`; the container is supplied separately. */
export type TimelineElementConfig = CreateTimelineOptions;

export type TimelineDomEventDetailMap = {
  'timeline-ready': {
    readonly scope: Scope;
  };
  'timeline-state-change': {
    readonly scope: Scope;
    readonly phase: TimelineLoadPhase;
    readonly submissionPhase: SubmissionPhase;
  };
  'timeline-entry-open': {
    readonly scope: Scope;
    readonly entryId: string;
  };
  'timeline-draft-state': {
    readonly scope: Scope;
    readonly audience: Audience;
    readonly hasDraft: boolean;
    readonly frozen: boolean;
  };
  'timeline-error': {
    readonly scope: Scope;
    readonly code: ProviderErrorCode;
    readonly diagnosticId?: string;
  };
};

export type TimelineDomEventDetail<K extends TimelineDomEventName> =
  TimelineDomEventDetailMap[K];

export type TimelineCustomEvent<K extends TimelineDomEventName> = CustomEvent<
  TimelineDomEventDetail<K>
>;

/**
 * Element handle. `configure()` starts the first fetch only after all required
 * settings exist; later scope/viewer changes use `setContext()`.
 */
export type TimelineKitElement = HTMLElement & {
  configure(config: TimelineElementConfig): void;
  setContext(context: TimelineContext): void;
  refresh(): void;
  destroy(): void;
};

export type TimelineInstance = {
  readonly controller: TimelineController;
  readonly element: TimelineKitElement;
  destroy(): void;
};

/** Contract for the T2 functional API. Not implemented at G0. */
export type CreateTimeline = (
  container: HTMLElement,
  options: CreateTimelineOptions,
) => TimelineInstance;
