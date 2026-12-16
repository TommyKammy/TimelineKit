/**
 * Public presentation contract for `@timelinekit/element`.
 *
 * These constants and types are the stable embedding surface fixed at G0 and
 * implemented from T2 onward. The package entry re-exports this module; the
 * browser entry also exposes `createTimeline`.
 *
 * Nothing here registers a custom element or touches the DOM. `. /define` is
 * the only module with registration side effects.
 */

import type {
  Audience,
  ReadonlyScope,
  ReadonlyTimelineEntry,
  TimelineFilter,
} from '@timelinekit/core';
import type {
  ProviderErrorCode,
  SubmissionDetachedInfo,
  SubmissionPhase,
  TimelineContext,
  TimelineController,
  TimelineNavigation, NewerNavigation,
  TimelineLoadPhase,
  TimelineProvider,
  TimelineSubmissionScheduler,
  CreateEntryUrl,
} from '@timelinekit/core/controller';

export const TIMELINE_ELEMENT_TAG = 'timeline-kit' as const;

export const TIMELINE_THEMES = Object.freeze(['light', 'dark', 'auto'] as const);
export type TimelineTheme = (typeof TIMELINE_THEMES)[number];

/** Standard slots; hosts may replace only these regions. */
export const TIMELINE_SLOTS = Object.freeze(['header-extra', 'empty-state', 'composer'] as const);
export type TimelineSlotName = (typeof TIMELINE_SLOTS)[number];

/**
 * Public CSS custom properties. All are optional; an unset property keeps the
 * built-in light/dark value. `--timeline-surface` is the card and control
 * background, `--timeline-on-accent` the text on accent-filled controls (the
 * standard submit button), and `--timeline-control-border` the border of form
 * controls and error notices. Set `--timeline-on-accent` together with a custom
 * `--timeline-accent` so the pair keeps WCAG AA contrast.
 */
export const TIMELINE_CSS_VARIABLES = Object.freeze([
  '--timeline-background',
  '--timeline-text',
  '--timeline-muted',
  '--timeline-border',
  '--timeline-accent',
  '--timeline-internal-background',
  '--timeline-font-family',
  '--timeline-radius',
  '--timeline-surface',
  '--timeline-on-accent',
  '--timeline-control-border',
  '--timeline-content-font-size',
  '--timeline-meta-font-size',
  '--timeline-composer-min-height',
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
  'entry-actions',
  'entry-action',
  'content',
  'meta',
  'composer-text',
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
  readonly scope: ReadonlyScope;
  readonly entryId: string;
}) => void;

export type TimelineDraftState = { readonly hasDraft: boolean; readonly frozen: boolean };

export type TimelineEmbedOptions = {
  density?: 'standard' | 'compact';
  controls?: { filter?: boolean; refresh?: boolean; details?: boolean };
  /** Trusted hosts only. Release listeners and pending work on abort. */
  onComposerMount?: (input: {
    textarea: HTMLTextAreaElement;
    container: HTMLElement;
    signal: AbortSignal;
  }) => void;
};

export type TimelineUiOptions = TimelineEmbedOptions & {
  dictionary?: TimelineDictionary;
  /** BCP 47 locale used for date formatting. Default: `en`. */
  locale?: string;
  /** IANA time zone used for date grouping and display. Default: `UTC`. */
  timeZone?: string;
  /** Default: `auto`. */
  theme?: TimelineTheme;
  /** When true, no submit control is enabled even if the provider supports it. */
  readonly?: boolean;
  createEntryUrl?: CreateEntryUrl;
  onOpenEntry?: TimelineOpenEntryHandler;
  /**
   * Host actions (for example Edit / Delete) shown under authorized visible
   * entries. See {@link TimelineEntryActionsResolver}.
   */
  entryActions?: TimelineEntryActionsResolver;
};

export type EntryRendererContext = {
  readonly locale: string;
  readonly timeZone: string;
  /**
   * The timeline's `readonly` state when this renderer was mounted. Rows with
   * a host renderer are re-mounted when `readonly` changes, so the value is
   * never stale for the lifetime of one mount.
   */
  readonly readonly: boolean;
  readonly onOpenEntry: () => void;
};

/**
 * One host action button on an entry row.
 *
 * TimelineKit creates and styles the native `<button>` itself inside its
 * shadow root, so the control follows the timeline theme, focus ring, touch
 * target, and forced-colors rules without host CSS, inline styles, or a
 * `<style>` element (strict CSP safe). The label is text, never HTML.
 */
export type TimelineEntryAction = {
  /** Host identifier, unique within the row (for example `edit`). Not displayed. */
  readonly id: string;
  /** Visible button text. */
  readonly label: string;
  /**
   * Accessible name. Defaults to `timeline.entry.actionLabel`
   * (`{action}: {actor}, {time}`) so repeated "Edit" buttons stay distinct.
   */
  readonly accessibleLabel?: string;
  /** Renders the button disabled (for example while the host saves). */
  readonly disabled?: boolean;
  /**
   * Activation callback. Not called after the row's scope, viewer, or access
   * generation changed, after `readonly` was set, or after destroy. Exceptions
   * and rejected promises are isolated to the callback.
   */
  onSelect(input: TimelineEntryActionInput): void | PromiseLike<unknown>;
};

/** Identity-only detail passed to `TimelineEntryAction.onSelect`. */
export type TimelineEntryActionInput = {
  readonly scope: ReadonlyScope;
  readonly entryId: string;
  readonly projectionVersion: number;
  readonly actionId: string;
};

export type TimelineEntryActionContext = {
  readonly locale: string;
  readonly timeZone: string;
};

/**
 * Returns the host actions for one authorized entry, or nothing.
 *
 * TimelineKit calls the resolver only for `contentState: 'visible'` entries
 * and never while the timeline is `readonly`; deleted and redacted rows and
 * readonly timelines therefore never show mutating controls. Authorization
 * stays with the host: return an action only when the current viewer may
 * perform it, and re-check on the server. The resolver runs when a row is
 * created (an `id` + `projectionVersion` change re-creates the row) and again
 * for every row when `readonly` or the resolver itself changes. It must be
 * synchronous and must not mutate the entry. A throwing resolver or a
 * malformed action only drops that row's actions.
 */
export type TimelineEntryActionsResolver = (
  entry: ReadonlyTimelineEntry,
  context: TimelineEntryActionContext,
) => readonly TimelineEntryAction[] | null | undefined;

export type EntryRendererHandle = {
  destroy(): void;
};

/**
 * Host-registered renderer for one `eventType`. Renderers are trusted host
 * code, not a sandbox; they receive only the authorized entry. Exceptions fall
 * back to the standard row without stopping the list or composer.
 *
 * The renderer owns the row's content region only. The standard row keeps the
 * actor, audience label, exact recorded time, occurred time, and the open
 * action so that the accessibility and time contract cannot be replaced by a
 * renderer.
 */
export interface EntryRenderer {
  mount(
    target: HTMLElement,
    entry: ReadonlyTimelineEntry,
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
  /**
   * Optional scheduler for automatic submission status follow-up. When omitted
   * the browser element supplies one; pass a deterministic scheduler to test or
   * host the automatic polling behavior.
   */
  submissionScheduler?: TimelineSubmissionScheduler;
  /** Minimum automatic status polling interval in milliseconds (default 2000). */
  submissionPollIntervalMs?: number;
};

/** Same shape passed to `element.configure()`; the container is supplied separately. */
export type TimelineElementConfig = CreateTimelineOptions;

export type TimelineDomEventDetailMap = {
  'timeline-ready': {
    readonly scope: ReadonlyScope;
  };
  'timeline-state-change': {
    readonly scope: ReadonlyScope;
    readonly phase: TimelineLoadPhase;
    readonly submissionPhase: SubmissionPhase;
  };
  'timeline-entry-open': {
    readonly scope: ReadonlyScope;
    readonly entryId: string;
  };
  'timeline-draft-state': {
    readonly scope: ReadonlyScope;
    readonly audience: Audience;
    /** True when the audience-specific draft contains any text. Never the text itself. */
    readonly hasDraft: boolean;
    /** True while submission input is frozen (sending / pending / unknown). */
    readonly frozen: boolean;
    /** Current submission phase; never a body, receipt, or raw error. */
    readonly phase: SubmissionPhase;
  };
  'timeline-error': {
    readonly scope: ReadonlyScope;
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
 * Posting-only view of the connection's own controller.
 *
 * It exists so a host composer in the `composer` slot can submit through the
 * same controller, and therefore the same draft/result state machine, as the
 * standard composer. The surface is deliberately five operations: read state,
 * subscribe, submit, resolve, and retry. Teardown, paging, scope changes, and
 * access invalidation stay with the element.
 *
 * This is a responsibility limit, not a security sandbox: the wrapper delegates
 * to the element's real controller. The wrapper is frozen and calls each
 * operation with the controller receiver, so a detached method still works.
 * One connection returns the same handle object for the same controller;
 * `null` means the element is disconnected, unstarted, unconfigured, or
 * permanently destroyed. A scope/viewer change through the same connection
 * updates the same controller in place, so the same handle reports and posts
 * against the latest context. Only a handle captured before an earlier
 * disconnect stays bound to that earlier (destroyed) controller; it never
 * follows a later connection.
 */
export type TimelineSubmissionHandle = Readonly<
  Pick<
    TimelineController,
    | 'getState'
    | 'subscribe'
    | 'submit'
    | 'resolveSubmission'
    | 'retrySubmission'
  >
>;

/**
 * Element handle. `configure()` starts the first fetch only after all required
 * settings exist; later scope/viewer changes use `setContext()`. Display-only
 * attributes (`theme`, `locale`, `time-zone`, `readonly`) re-render without a
 * fetch.
 *
 * Settings assigned individually after connection are coalesced: once the
 * element is connected and `provider`, `context`, and `createSubmissionId`
 * are all present, it starts one initial fetch on a microtask, so settings
 * assigned in the same synchronous block (for example `pageSize` or
 * `renderers`) are part of that first fetch.
 */
export type TimelineKitElement = HTMLElement & TimelineNavigation & NewerNavigation & {
  /** Forget the return point and cancel navigation when the host starts a new sequence. */
  resetNavigation(): void;
  provider: TimelineProvider | undefined;
  context: TimelineContext | undefined;
  createSubmissionId: (() => string) | undefined;
  filter: TimelineFilter | undefined;
  pageSize: number | undefined;
  retentionLimit: number | undefined;
  maxRetainedBytes: number | undefined;
  renderers: EntryRendererRegistry | undefined;
  dictionary: TimelineDictionary | undefined;
  density: TimelineEmbedOptions['density'];
  controls: TimelineEmbedOptions['controls'];
  onComposerMount: TimelineEmbedOptions['onComposerMount'];
  createEntryUrl: CreateEntryUrl | undefined;
  onOpenEntry: TimelineOpenEntryHandler | undefined;
  entryActions: TimelineEntryActionsResolver | undefined;
  onSubmissionDetached:
    | ((info: SubmissionDetachedInfo) => void)
    | undefined;
  submissionScheduler: TimelineSubmissionScheduler | undefined;
  submissionPollIntervalMs: number | undefined;
  theme: TimelineTheme;
  locale: string;
  timeZone: string;
  readonly: boolean;
  /**
   * Posting-only controller view for this connection, or `null` while the
   * element is disconnected, unstarted, or destroyed. Identity is stable while
   * the same controller is connected; reconnecting yields a new handle.
   */
  readonly submissionController: TimelineSubmissionHandle | null;
  configure(config: TimelineElementConfig): void;
  setContext(context: TimelineContext): void;
  /** Currently mounted, visible-content row only. No fetch or exposure of restricted entries. */
  findVisibleEntry(entryId: string): HTMLElement | null;
  getDraftState(): TimelineDraftState;
  refresh(): void;
  destroy(): void;
};

/**
 * Handle returned by the functional API.
 *
 * `element` is the native `div` the timeline rendered into. The function API
 * never registers `timeline-kit`; hosts that want the custom element import
 * `@timelinekit/element/define` explicitly.
 */
export type TimelineInstance = TimelineNavigation & NewerNavigation & {
  /** Forget the return point and cancel navigation when the host starts a new sequence. */
  resetNavigation(): void;
  /** Aborted synchronously when this mount is destroyed. */
  readonly signal: AbortSignal;
  readonly controller: TimelineController;
  readonly element: HTMLElement;
  getDraftState(): TimelineDraftState;
  findVisibleEntry(entryId: string): HTMLElement | null;
  destroy(): void;
};

/** Functional API that mounts the shared view into a host container. */
export type CreateTimeline = (
  container: HTMLElement,
  options: CreateTimelineOptions,
) => TimelineInstance;

declare global {
  // Typed lookup for the tag that `define.ts` registers. Available after the
  // package types are loaded; it does not register or upgrade anything itself.
  interface HTMLElementTagNameMap {
    'timeline-kit': TimelineKitElement;
  }
}

export type { EntryTarget, RevealOptions, RevealResult, TimelineNavigation } from '@timelinekit/core/controller';
