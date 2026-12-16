/**
 * Connection-scoped runtime shared by `createTimeline` and `<timeline-kit>`.
 *
 * One runtime owns one controller, one view, and one subscription. The host
 * element (or the function API mount) is only an event target; no custom
 * element registration is involved.
 *
 * Lifecycle rules:
 * - `start()` creates a controller at most once per runtime and starts exactly
 *   one initial fetch.
 * - display-only updates never call the provider.
 * - `destroy()` is idempotent, aborts in-flight reads through the controller,
 *   removes the view, and stops emitting DOM events.
 */

import {
  createTimelineController,
  type TimelineController,
  type TimelineControllerOptions,
  type TimelineControllerState,
  type TimelineProvider,
  type TimelineSubmissionScheduler,
} from '@timelinekit/core/controller';
import type { Scope, TimelineFilter } from '@timelinekit/core';
import { resolveLocale, resolveTimeZone } from './format.js';
import type { TimelineRuntimeConfig } from './runtime-config.js';
import type {
  EntryRenderer,
  TimelineDictionary,
  TimelineDomEventName,
  TimelineOpenEntryHandler,
  TimelineTheme,
} from './contract.js';
import { adoptTimelineStyles, type TimelineStyleHandle } from './stylesheet.js';
import {
  browserTimerHost,
  clearScheduledLongTimer,
  scheduleLongTimer,
} from './timers.js';
import {
  TimelineView,
  type TimelineDisplaySettings,
  type TimelineDispatch,
} from './view.js';

export type { TimelineRuntimeConfig } from './runtime-config.js';

/**
 * Browser timing source for automatic submission-status follow-up. It lives in
 * the element layer, never in the headless controller; a deterministic host or
 * test can inject its own scheduler instead.
 *
 * `retryAfterMs` is a non-negative safe integer, but a native timer only
 * accepts a 32-bit delay. The scheduler therefore arms clamped chunks through
 * the internal helper while still exposing the controller's one-callback,
 * one-handle contract.
 */
const browserSubmissionScheduler: TimelineSubmissionScheduler = {
  now: () => browserTimerHost.now(),
  setTimeout: (callback, delayMs) =>
    scheduleLongTimer(browserTimerHost, delayMs, callback),
  clearTimeout: (handle) => {
    clearScheduledLongTimer(handle);
  },
};

function copyScope(scope: Scope): Scope {
  return Object.freeze({
    tenantId: scope.tenantId,
    subject: Object.freeze({ type: scope.subject.type, id: scope.subject.id }),
  });
}

function rendererMap(
  registry: Readonly<Record<string, EntryRenderer>> | undefined,
): ReadonlyMap<string, EntryRenderer> {
  const map = new Map<string, EntryRenderer>();
  if (!registry || typeof registry !== 'object') {
    return map;
  }
  for (const key of Object.keys(registry)) {
    const descriptor = Object.getOwnPropertyDescriptor(registry, key);
    if (!descriptor || !('value' in descriptor)) {
      continue;
    }
    const candidate = descriptor.value as unknown;
    if (
      candidate !== null &&
      typeof candidate === 'object' &&
      typeof (candidate as EntryRenderer).mount === 'function'
    ) {
      map.set(key, candidate as EntryRenderer);
    }
  }
  return map;
}

function isProvider(value: unknown): value is TimelineProvider {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as TimelineProvider).list === 'function'
  );
}

function isContext(value: unknown): value is { scope: Scope; viewerKey: string } {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const candidate = value as {
    scope?: { tenantId?: unknown; subject?: { type?: unknown; id?: unknown } };
    viewerKey?: unknown;
  };
  return (
    typeof candidate.viewerKey === 'string' &&
    candidate.viewerKey.length > 0 &&
    typeof candidate.scope?.tenantId === 'string' &&
    candidate.scope.tenantId.length > 0 &&
    typeof candidate.scope.subject?.type === 'string' &&
    candidate.scope.subject.type.length > 0 &&
    typeof candidate.scope.subject?.id === 'string' &&
    candidate.scope.subject.id.length > 0
  );
}

function isValidTheme(value: unknown): value is TimelineTheme {
  return value === 'light' || value === 'dark' || value === 'auto';
}

export class TimelineRuntime {
  readonly #host: HTMLElement;
  readonly #shadow: ShadowRoot;
  readonly #view: TimelineView;
  readonly #styles: TimelineStyleHandle;
  readonly #dispatch: TimelineDispatch;
  #config: TimelineRuntimeConfig;
  #settings: TimelineDisplaySettings;
  #controller: TimelineController | null = null;
  #unsubscribe: (() => void) | null = null;
  #rendererRegistry: TimelineRuntimeConfig['renderers'] = undefined;
  #rendererSnapshot: ReadonlyMap<string, EntryRenderer> = new Map();
  /**
   * Stable fallback for an omitted dictionary. `config.dictionary ?? {}` used
   * to allocate a new object on every `setConfig` call, so every theme or
   * readonly change looked like a dictionary change and remounted all rows.
   */
  readonly #fallbackDictionary: TimelineDictionary = Object.freeze({});
  #lastErrorKey: string | null = null;
  #destroyed = false;
  #started = false;
  #startError: unknown = null;
  #lastRefreshedSubmissionId: string | null = null;

  constructor(host: HTMLElement, shadow: ShadowRoot, config: TimelineRuntimeConfig) {
    this.#host = host;
    this.#shadow = shadow;
    this.#config = config;
    this.#settings = this.#buildSettings(config);
    this.#dispatch = (name, detail) => {
      this.#emit(name, detail);
    };
    // Constructed stylesheet (strict-CSP safe); see stylesheet.ts.
    this.#shadow.replaceChildren();
    this.#styles = adoptTimelineStyles(this.#shadow);
    this.#view = new TimelineView(this.#shadow, this.#settings, this.#dispatch);
  }

  get isStarted(): boolean {
    return this.#started;
  }

  get isDestroyed(): boolean {
    return this.#destroyed;
  }

  getController(): TimelineController | null {
    return this.#controller;
  }

  /** The error thrown while creating the controller, if any. */
  getStartError(): unknown {
    return this.#startError;
  }

  /** Stores newer configuration. Display-only changes re-render without I/O. */
  setConfig(config: TimelineRuntimeConfig): void {
    if (this.#destroyed) {
      return;
    }
    const previous = this.#settings;
    this.#config = config;
    const next = this.#buildSettings(config);
    this.#settings = next;
    const localeChanged =
      previous.locale !== next.locale || previous.timeZone !== next.timeZone;
    const dictionaryChanged = previous.dictionary !== next.dictionary;
    const renderersChanged = previous.renderers !== next.renderers;
    if (localeChanged || dictionaryChanged || renderersChanged) {
      this.#view.setDisplay(next);
    } else {
      this.#view.replaceSettings(next);
    }
    if (this.#host.hasAttribute('theme') || config.theme !== undefined) {
      const theme: unknown = this.#host.getAttribute('theme') ?? config.theme;
      if (isValidTheme(theme)) {
        this.#host.setAttribute('theme', theme);
      }
    }
  }

  /**
   * Creates the controller and starts the single initial fetch. Returns false
   * when required configuration is missing or invalid; the shell then explains
   * that state instead of throwing inside a lifecycle callback.
   */
  start(): boolean {
    if (this.#destroyed || this.#started) {
      return false;
    }
    const { provider, context, createSubmissionId } = this.#config;
    if (
      !isProvider(provider) ||
      !isContext(context) ||
      typeof createSubmissionId !== 'function'
    ) {
      this.#view.showUnconfigured();
      return false;
    }
    const options: TimelineControllerOptions = {
      provider,
      context,
      createSubmissionId,
    };
    const {
      filter,
      pageSize,
      retentionLimit,
      maxRetainedBytes,
      onSubmissionDetached,
    } = this.#config;
    if (filter !== undefined) {
      options.filter = filter;
    }
    if (pageSize !== undefined) {
      options.pageSize = pageSize;
    }
    if (retentionLimit !== undefined) {
      options.retentionLimit = retentionLimit;
    }
    if (maxRetainedBytes !== undefined) {
      options.maxRetainedBytes = maxRetainedBytes;
    }
    if (onSubmissionDetached !== undefined) {
      options.onSubmissionDetached = onSubmissionDetached;
    }
    options.submissionScheduler =
      this.#config.submissionScheduler ?? browserSubmissionScheduler;
    if (this.#config.submissionPollIntervalMs !== undefined) {
      options.submissionPollIntervalMs = this.#config.submissionPollIntervalMs;
    }
    let controller: TimelineController;
    try {
      controller = createTimelineController(options);
    } catch (error) {
      this.#startError = error;
      this.#view.showConfigurationProblem();
      return false;
    }
    this.#controller = controller;
    this.#started = true;
    this.#view.attach(controller);
    this.#unsubscribe = controller.subscribe((state) => {
      this.#handleState(state);
    });
    const initial = controller.getState();
    this.#view.render(initial);
    this.#lastErrorKey = this.#errorKey(initial);
    this.#emit('timeline-ready', Object.freeze({ scope: copyScope(options.context.scope) }));
    // A ready listener may synchronously refresh, switch context, invalidate
    // access, or destroy. In that case the host's operation owns the session;
    // do not add a second initial fetch that would overwrite it.
    if (
      this.#destroyed ||
      this.#controller !== controller ||
      controller.getState() !== initial
    ) {
      return true;
    }
    this.#run(() => controller.refresh());
    return true;
  }

  getDraftState() {
    return this.#view.getDraftState();
  }

  get navigation() {
    return this.#view.navigation;
  }

  findVisibleEntry(entryId: string): HTMLElement | null {
    return this.#destroyed ? null : this.#view.findVisibleEntry(entryId);
  }

  refresh(): void {
    if (this.#destroyed || !this.#controller) {
      return;
    }
    this.#run(() => this.#controller?.refresh());
  }

  setContext(context: { scope: Scope; viewerKey: string }): void {
    if (this.#destroyed) {
      return;
    }
    this.#config = { ...this.#config, context };
    if (this.#controller) {
      this.#run(() => this.#controller?.setContext(context));
    }
  }

  setFilter(filter: TimelineFilter): void {
    if (this.#destroyed) {
      return;
    }
    this.#config = { ...this.#config, filter };
    if (this.#controller) {
      this.#run(() => this.#controller?.setFilter(filter));
    }
  }

  destroy(): void {
    if (this.#destroyed) {
      return;
    }
    this.#destroyed = true;
    if (this.#unsubscribe) {
      this.#unsubscribe();
      this.#unsubscribe = null;
    }
    const controller = this.#controller;
    this.#controller = null;
    if (controller) {
      try {
        controller.destroy();
      } catch {
        // Controller destroy is idempotent; ignore host defects.
      }
    }
    this.#view.destroy();
    this.#styles.release();
  }

  #run(operation: () => Promise<unknown> | undefined): void {
    try {
      const result = operation();
      if (result && typeof result.catch === 'function') {
        void result.catch(() => {
          // Provider failures surface through controller state.
        });
      }
    } catch {
      // Invalid host configuration is shown by the controller state instead.
    }
  }

  #handleState(state: TimelineControllerState): void {
    if (this.#destroyed) {
      return;
    }
    this.#view.render(state);
    if (this.#destroyed) {
      return;
    }
    // A renderer, event listener, or host callback may have re-entered the
    // controller. The nested notification owns the newer state; do not emit
    // stale events from this one.
    if (this.#controller?.getState() !== state) {
      return;
    }
    this.#emit(
      'timeline-state-change',
      Object.freeze({
        scope: copyScope(state.context.scope),
        phase: state.phase,
        submissionPhase: state.submission.phase,
      }),
    );
    // A state-change listener may have changed context, invalidated access, or
    // destroyed the runtime. Never report an error from the superseded state.
    if (this.#destroyed || this.#controller?.getState() !== state) {
      return;
    }
    const key = this.#errorKey(state);
    if (key !== null && key !== this.#lastErrorKey) {
      this.#lastErrorKey = key;
      const code =
        state.error?.code ??
        state.submission.error?.code ??
        ('CONTRACT_INVALID' as const);
      const detail: { scope: Scope; code: typeof code; diagnosticId?: string } = {
        scope: copyScope(state.context.scope),
        code,
      };
      const diagnosticId =
        state.error?.diagnosticId ?? state.submission.error?.diagnosticId;
      if (diagnosticId !== undefined) {
        detail.diagnosticId = diagnosticId;
      }
      this.#emit('timeline-error', Object.freeze(detail));
    } else if (key === null) {
      this.#lastErrorKey = null;
    }
    if (this.#destroyed || this.#controller?.getState() !== state) {
      return;
    }
    this.#maybeRefreshAfterCommit(state);
  }

  /**
   * A committed receipt triggers the standard list refresh, never a direct
   * insertion. The composer keeps showing the saved result even if the refresh
   * fails or the current filter excludes the new comment.
   */
  #maybeRefreshAfterCommit(state: TimelineControllerState): void {
    const submission = state.submission;
    if (
      submission.phase !== 'committed' ||
      submission.submissionId === null ||
      submission.submissionId === this.#lastRefreshedSubmissionId
    ) {
      return;
    }
    this.#lastRefreshedSubmissionId = submission.submissionId;
    const filterTypes = state.filter.eventTypes ?? [];
    if (filterTypes.length > 0 && !filterTypes.includes('comment.created')) {
      return;
    }
    this.#run(() => this.#controller?.refresh());
  }

  #errorKey(state: TimelineControllerState): string | null {
    if (state.contractViolation) {
      return `CONTRACT_INVALID:${state.contractViolation}`;
    }
    if (state.error) {
      return `${state.error.code}:${state.error.diagnosticId ?? ''}`;
    }
    if (state.submission.error) {
      return `SUBMISSION:${state.submission.error.code}:${state.submission.error.diagnosticId ?? ''}`;
    }
    return null;
  }

  #emit<K extends TimelineDomEventName>(
    name: K,
    detail: Record<string, unknown>,
  ): void {
    if (this.#destroyed) {
      return;
    }
    const event = new CustomEvent(name, {
      detail,
      bubbles: true,
      composed: true,
    });
    this.#host.dispatchEvent(event);
  }

  #buildSettings(config: TimelineRuntimeConfig): TimelineDisplaySettings {
    const dictionary: TimelineDictionary =
      config.dictionary ?? this.#fallbackDictionary;
    // Reuse the renderer snapshot while the host keeps the same registry object.
    // Otherwise every theme/readonly attribute change would remount every row.
    if (config.renderers !== this.#rendererRegistry) {
      this.#rendererRegistry = config.renderers;
      this.#rendererSnapshot = rendererMap(config.renderers);
    }
    const provider = config.provider;
    const supportsCommenting =
      provider !== undefined &&
      typeof provider.submitComment === 'function' &&
      typeof provider.getSubmissionStatus === 'function';
    const canComment = config.readonly !== true && supportsCommenting;
    const canResolve = supportsCommenting;
    const base = {
      locale: resolveLocale(config.locale),
      timeZone: resolveTimeZone(config.timeZone),
      dictionary,
      readonly: config.readonly === true,
      canComment,
      canResolve,
      renderers: this.#rendererSnapshot,
    };
    const onOpenEntry: TimelineOpenEntryHandler | undefined =
      config.onOpenEntry;
    const entryActions =
      typeof config.entryActions === 'function' ? config.entryActions : undefined;
    return {
      ...base,
      ...(config.density && { density: config.density }),
      ...(config.controls && { controls: config.controls }),
      ...(config.onComposerMount && { onComposerMount: config.onComposerMount }),
      ...(config.createEntryUrl && { createEntryUrl: config.createEntryUrl }),
      ...(onOpenEntry === undefined ? {} : { onOpenEntry }),
      ...(entryActions === undefined ? {} : { entryActions }),
    };
  }
}
