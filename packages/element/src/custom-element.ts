/**
 * `<timeline-kit>` implementation.
 *
 * The class is created inside a factory so that importing the browser entry in
 * a non-DOM environment never evaluates `extends HTMLElement`. Registration
 * itself lives only in `define.ts`.
 *
 * Lifecycle:
 * - properties assigned before `customElements.define()` upgrades the element
 *   are adopted in the constructor (the standard lazy-property pattern);
 * - `configure()` stores typed settings and starts one initial fetch once the
 *   element is connected and the required settings exist;
 * - `disconnectedCallback` tears down the controller, subscription, renderers,
 *   and DOM event emission; reconnecting is a new connection generation that
 *   starts exactly one fresh fetch;
 * - `destroy()` is permanent and idempotent.
 *
 * Display-only attributes (`theme`, `locale`, `time-zone`, `readonly`) re-render
 * without fetching. Scope/viewer changes use `setContext()`.
 */

import type {
  TimelineContext,
  TimelineSubmissionScheduler,
} from '@timelinekit/core/controller';
import type {
  EntryRendererRegistry,
  TimelineDictionary,
  TimelineElementConfig,
  TimelineOpenEntryHandler,
  TimelineTheme,
} from './contract.js';
import type { TimelineRuntimeConfig } from './runtime-config.js';
import { TimelineRuntime } from './runtime.js';

const OBSERVED_ATTRIBUTES = ['theme', 'locale', 'time-zone', 'readonly'] as const;

const ADOPTED_PROPERTIES = [
  'provider',
  'context',
  'createSubmissionId',
  'filter',
  'pageSize',
  'retentionLimit',
  'maxRetainedBytes',
  'renderers',
  'onSubmissionDetached',
  'submissionScheduler',
  'submissionPollIntervalMs',
  'dictionary',
  'theme',
  'locale',
  'timeZone',
  'readonly',
  'onOpenEntry',
] as const;

function isTheme(value: unknown): value is TimelineTheme {
  return value === 'light' || value === 'dark' || value === 'auto';
}

/** Creates the custom element class; call from `define.ts` only. */
export function createTimelineElementClass(): CustomElementConstructor {
  return class TimelineKitElementImpl extends HTMLElement {
    static get observedAttributes(): readonly string[] {
      return OBSERVED_ATTRIBUTES;
    }

    #shadow: ShadowRoot;
    #config: TimelineRuntimeConfig = {};
    #runtime: TimelineRuntime | null = null;
    #connected = false;
    #started = false;
    #destroyed = false;

    constructor() {
      super();
      this.#shadow = this.attachShadow({ mode: 'open' });
      // Adopt properties set before the upgrade. Deleting the own data
      // property lets the prototype accessor take over and survives the
      // standardized "lazy properties" upgrade path.
      const inherited: [string, unknown][] = [];
      for (const name of ADOPTED_PROPERTIES) {
        if (Object.prototype.hasOwnProperty.call(this, name)) {
          inherited.push([
            name,
            (this as unknown as Record<string, unknown>)[name],
          ]);
          delete (this as unknown as Record<string, unknown>)[name];
        }
      }
      for (const [name, value] of inherited) {
        (this as unknown as Record<string, unknown>)[name] = value;
      }
    }

    get provider(): TimelineRuntimeConfig['provider'] {
      return this.#config.provider;
    }

    set provider(value: TimelineRuntimeConfig['provider']) {
      this.#assertSettable('provider');
      if (value === undefined) {
        delete this.#config.provider;
      } else {
        this.#config.provider = value;
      }
    }

    get context(): TimelineRuntimeConfig['context'] {
      return this.#config.context;
    }

    set context(value: TimelineRuntimeConfig['context']) {
      if (value === undefined) {
        delete this.#config.context;
      } else {
        this.#config.context = value;
        if (this.#runtime?.isStarted) {
          this.#runtime.setContext(value);
        }
      }
    }

    get createSubmissionId(): TimelineRuntimeConfig['createSubmissionId'] {
      return this.#config.createSubmissionId;
    }

    set createSubmissionId(
      value: TimelineRuntimeConfig['createSubmissionId'],
    ) {
      this.#assertSettable('createSubmissionId');
      if (value === undefined) {
        delete this.#config.createSubmissionId;
      } else {
        this.#config.createSubmissionId = value;
      }
    }

    get filter(): TimelineRuntimeConfig['filter'] {
      return this.#config.filter;
    }

    set filter(value: TimelineRuntimeConfig['filter']) {
      if (value === undefined) {
        delete this.#config.filter;
        if (this.#runtime?.isStarted) {
          this.#runtime.setFilter({});
        }
      } else {
        this.#config.filter = value;
        if (this.#runtime?.isStarted) {
          this.#runtime.setFilter(value);
        }
      }
    }

    get pageSize(): number | undefined {
      return this.#config.pageSize;
    }

    set pageSize(value: number | undefined) {
      this.#assertSettable('pageSize');
      if (value === undefined) {
        delete this.#config.pageSize;
      } else {
        this.#config.pageSize = value;
      }
    }

    get retentionLimit(): number | undefined {
      return this.#config.retentionLimit;
    }

    set retentionLimit(value: number | undefined) {
      this.#assertSettable('retentionLimit');
      if (value === undefined) {
        delete this.#config.retentionLimit;
      } else {
        this.#config.retentionLimit = value;
      }
    }

    get maxRetainedBytes(): number | undefined {
      return this.#config.maxRetainedBytes;
    }

    set maxRetainedBytes(value: number | undefined) {
      this.#assertSettable('maxRetainedBytes');
      if (value === undefined) {
        delete this.#config.maxRetainedBytes;
      } else {
        this.#config.maxRetainedBytes = value;
      }
    }

    get renderers(): TimelineRuntimeConfig['renderers'] {
      return this.#config.renderers;
    }

    set renderers(value: EntryRendererRegistry | undefined) {
      if (value === undefined) {
        delete this.#config.renderers;
      } else {
        this.#config.renderers = value;
      }
      this.#applyDisplay();
    }

    get dictionary(): TimelineDictionary | undefined {
      return this.#config.dictionary;
    }

    set dictionary(value: TimelineDictionary | undefined) {
      if (value === undefined) {
        delete this.#config.dictionary;
      } else {
        this.#config.dictionary = value;
      }
      this.#applyDisplay();
    }

    get onOpenEntry(): TimelineOpenEntryHandler | undefined {
      return this.#config.onOpenEntry;
    }

    set onOpenEntry(value: TimelineOpenEntryHandler | undefined) {
      if (value === undefined) {
        delete this.#config.onOpenEntry;
      } else {
        this.#config.onOpenEntry = value;
      }
      this.#applyDisplay();
    }

    get onSubmissionDetached():
      | TimelineRuntimeConfig['onSubmissionDetached']
      | undefined {
      return this.#config.onSubmissionDetached;
    }

    set onSubmissionDetached(
      value: TimelineRuntimeConfig['onSubmissionDetached'] | undefined,
    ) {
      this.#assertSettable('onSubmissionDetached');
      if (value === undefined) {
        delete this.#config.onSubmissionDetached;
      } else {
        this.#config.onSubmissionDetached = value;
      }
    }

    get submissionScheduler(): TimelineSubmissionScheduler | undefined {
      return this.#config.submissionScheduler;
    }

    set submissionScheduler(value: TimelineSubmissionScheduler | undefined) {
      this.#assertSettable('submissionScheduler');
      if (value === undefined) {
        delete this.#config.submissionScheduler;
      } else {
        this.#config.submissionScheduler = value;
      }
    }

    get submissionPollIntervalMs(): number | undefined {
      return this.#config.submissionPollIntervalMs;
    }

    set submissionPollIntervalMs(value: number | undefined) {
      this.#assertSettable('submissionPollIntervalMs');
      if (value === undefined) {
        delete this.#config.submissionPollIntervalMs;
      } else {
        this.#config.submissionPollIntervalMs = value;
      }
    }

    get theme(): TimelineTheme {
      // Theme is attribute-backed so the property and the CSS cascade agree
      // even if the host later removes the attribute.
      const attribute = this.getAttribute('theme');
      return isTheme(attribute) ? attribute : 'auto';
    }

    set theme(value: TimelineTheme) {
      this.setAttribute('theme', isTheme(value) ? value : 'auto');
    }

    get locale(): string {
      return this.getAttribute('locale') ?? this.#config.locale ?? '';
    }

    set locale(value: string) {
      if (typeof value === 'string' && value !== '') {
        this.setAttribute('locale', value);
      } else {
        this.removeAttribute('locale');
      }
    }

    get timeZone(): string {
      return this.getAttribute('time-zone') ?? this.#config.timeZone ?? '';
    }

    set timeZone(value: string) {
      if (typeof value === 'string' && value !== '') {
        this.setAttribute('time-zone', value);
      } else {
        this.removeAttribute('time-zone');
      }
    }

    get readonly(): boolean {
      return this.hasAttribute('readonly');
    }

    set readonly(value: boolean) {
      this.toggleAttribute('readonly', value === true);
    }

    configure(config: TimelineElementConfig): void {
      if (this.#destroyed) {
        throw new Error('This timeline element has been destroyed.');
      }
      if (this.#timelineStarted()) {
        throw new Error(
          'configure() must be called before the first fetch; use setContext() for scope or viewer changes.',
        );
      }
      if (config === null || typeof config !== 'object') {
        throw new TypeError('configure() requires a configuration object.');
      }
      this.#config = { ...this.#config, ...config };
      delete this.#config.readonly;
      if (config.theme !== undefined && !this.hasAttribute('theme')) {
        this.setAttribute('theme', isTheme(config.theme) ? config.theme : 'auto');
      }
      if (config.readonly !== undefined) {
        this.toggleAttribute('readonly', config.readonly === true);
      }
      if (this.#connected) {
        this.#startIfReady();
      }
    }

    setContext(context: TimelineContext): void {
      if (this.#destroyed) {
        return;
      }
      this.#config.context = context;
      if (!this.#runtime) {
        return;
      }
      if (this.#runtime.isStarted) {
        this.#runtime.setContext(context);
      } else {
        this.#runtime.setConfig(this.#effectiveConfig());
      }
    }

    refresh(): void {
      this.#runtime?.refresh();
    }

    destroy(): void {
      if (this.#destroyed) {
        return;
      }
      this.#destroyed = true;
      this.#connected = false;
      this.#started = false;
      this.#runtime?.destroy();
      this.#runtime = null;
      this.#shadow.replaceChildren();
    }

    connectedCallback(): void {
      if (this.#destroyed || this.#connected) {
        return;
      }
      this.#connected = true;
      this.#ensureRuntime();
      this.#startIfReady();
    }

    disconnectedCallback(): void {
      if (!this.#connected) {
        return;
      }
      this.#connected = false;
      this.#started = false;
      this.#runtime?.destroy();
      this.#runtime = null;
    }

    attributeChangedCallback(
      name: string,
      oldValue: string | null,
      newValue: string | null,
    ): void {
      if (oldValue === newValue) {
        return;
      }
      if (
        name === 'theme' ||
        name === 'locale' ||
        name === 'time-zone' ||
        name === 'readonly'
      ) {
        this.#applyDisplay();
      }
    }

    #timelineStarted(): boolean {
      return this.#runtime?.isStarted === true || this.#started;
    }

    #assertSettable(name: string): void {
      if (this.#timelineStarted()) {
        throw new Error(
          `${name} cannot be changed after the first fetch; remount the timeline instead.`,
        );
      }
    }

    #ensureRuntime(): void {
      if (this.#runtime || this.#destroyed) {
        return;
      }
      this.#runtime = new TimelineRuntime(
        this,
        this.#shadow,
        this.#effectiveConfig(),
      );
    }

    #startIfReady(): void {
      if (this.#destroyed || !this.#connected) {
        return;
      }
      this.#ensureRuntime();
      const runtime = this.#runtime;
      if (!runtime) {
        return;
      }
      runtime.setConfig(this.#effectiveConfig());
      if (runtime.isStarted) {
        this.#started = true;
        return;
      }
      if (runtime.start()) {
        this.#started = true;
      }
    }

    #applyDisplay(): void {
      if (!this.#runtime) {
        return;
      }
      this.#runtime.setConfig(this.#effectiveConfig());
    }

    #effectiveConfig(): TimelineRuntimeConfig {
      const config: TimelineRuntimeConfig = { ...this.#config };
      const locale = this.getAttribute('locale');
      if (locale) {
        config.locale = locale;
      }
      const timeZone = this.getAttribute('time-zone');
      if (timeZone) {
        config.timeZone = timeZone;
      }
      const theme = this.getAttribute('theme');
      if (isTheme(theme)) {
        config.theme = theme;
      }
      // `readonly` is attribute-backed on the element so the property getter,
      // configure() input, and effective display config cannot diverge.
      config.readonly = this.hasAttribute('readonly');
      return config;
    }
  };
}
