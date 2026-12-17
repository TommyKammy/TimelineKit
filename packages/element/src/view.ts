/**
 * Standard timeline view shared by `createTimeline` and `<timeline-kit>`.
 *
 * The view is deliberately framework-free and side-effect free until a
 * controller is bound. It reuses row DOM keyed by `entry.id + projectionVersion`
 * so a refresh keeps existing rows, focus, and scroll; a projection change, a
 * locale/time-zone/dictionary change, an access-generation change, or a
 * registry change destroys and re-mounts the affected renderer.
 *
 * Row-level renderer exceptions are isolated. Any re-entrant controller
 * notification (a host renderer or event listener calling `invalidate`,
 * `refresh`, `destroy`...) invalidates the in-flight render token, so an older
 * render can never resurrect rows after access was discarded.
 */

import {
  createTextPreview,
  type ChangeView,
  type DisplayValue,
  type Scope,
  type TimelineEntry,
} from '@timelinekit/core';
import { createEntryNavigation, resolveEntryUrl, type CreateEntryUrl } from '@timelinekit/core/controller';
import type {
  EntryTarget, RevealOptions, RevealResult,
  TimelineController,
  TimelineControllerState,
} from '@timelinekit/core/controller';
import type {
  EntryRenderer,
  EntryRendererContext,
  EntryRendererHandle,
  TimelineDictionary,
  TimelineEmbedOptions,
  TimelineDomEventDetail,
  TimelineDomEventName,
  TimelineEntryAction,
  TimelineEntryActionsResolver,
  TimelineOpenEntryHandler,
} from './contract.js';
import {
  dayKey,
  formatDayLabel,
  formatExactDateTime,
  resolveLocale,
  resolveTimeZone,
} from './format.js';
import { createTranslator, type Translate } from './i18n.js';
import { TimelineComposer } from './composer.js';
import { buildTimelineStatus } from './status.js';

const rowKey = (entry: Pick<TimelineEntry, 'id' | 'projectionVersion'>) => `${entry.id}\u0000${entry.projectionVersion}`;

/**
 * Event types that have a standard representation. Any other authorized
 * `eventType` (and no host renderer) falls back to the authorized `summary`
 * only; unknown types never dump raw payloads and never select code.
 */
const STANDARD_EVENT_TYPES: ReadonlySet<string> = new Set([
  'comment.created',
  'record.fieldsChanged',
  'record.created',
  'approval.decided',
  'operation.committed',
  'fulfillment.completed',
  'automation.failed',
]);

/**
 * Internal value for the native select's display-only "current multiple
 * filter" option. It is never sent to the controller: the change handler
 * ignores it, and choosing the All option (empty value) clears the filter in
 * one action. Keeping it internal avoids a new public dictionary key or type.
 */
const MULTIPLE_FILTER_VALUE = '\u0000timeline-multiple-filters\u0000';

export type TimelineDisplaySettings = TimelineEmbedOptions & {
  readonly locale: string;
  readonly timeZone: string;
  readonly dictionary: TimelineDictionary;
  readonly readonly: boolean;
  /** Posting is possible: not readonly and the provider implements both methods. */
  readonly canComment: boolean;
  /** Result lookup is possible: the provider implements both methods (even when readonly). */
  readonly canResolve: boolean;
  readonly renderers: ReadonlyMap<string, EntryRenderer>;
  readonly createEntryUrl?: CreateEntryUrl;
  readonly onOpenEntry?: TimelineOpenEntryHandler;
  readonly entryActions?: TimelineEntryActionsResolver;
};

export type TimelineDispatch = <K extends TimelineDomEventName>(
  name: K,
  detail: TimelineDomEventDetail<K>,
) => void;

let viewSerial = 0;
let bodySerial = 0;

// Internal handoff for a single host-bound restore. The public result stays
// serializable and no DOM references are kept on the saved position.
export type RestoreLayout = { align?: () => void };

type Position = Partial<EntryTarget> & {
  filter: TimelineControllerState['filter'];
  top: number;
  focus?: WeakRef<HTMLElement>;
};

type Row = {
  readonly entry: TimelineEntry;
  readonly li: HTMLLIElement;
  readonly dayKey: string;
  readonly handle: EntryRendererHandle | null;
  /** Rebuilds the host action group from the current settings. */
  syncActions(): void;
  destroy(): void;
};

/** A validated snapshot of one host action. Read once; getters never re-run on click. */
type ActionSnapshot = {
  readonly id: string;
  readonly label: string;
  readonly accessibleLabel: string | null;
  readonly disabled: boolean;
  readonly onSelect: TimelineEntryAction['onSelect'];
  readonly receiver: object;
};

function readAction(value: unknown): ActionSnapshot | null {
  if (value === null || typeof value !== 'object') {
    return null;
  }
  try {
    const { id, label, accessibleLabel, disabled, onSelect } =
      value as Record<string, unknown>;
    if (
      typeof id !== 'string' ||
      id === '' ||
      typeof label !== 'string' ||
      label.trim() === '' ||
      typeof onSelect !== 'function'
    ) {
      return null;
    }
    return {
      id,
      label,
      accessibleLabel:
        typeof accessibleLabel === 'string' && accessibleLabel.trim() !== ''
          ? accessibleLabel
          : null,
      disabled: disabled === true,
      onSelect: onSelect as TimelineEntryAction['onSelect'],
      receiver: value,
    };
  } catch {
    return null;
  }
}

function createElement<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) {
    element.className = className;
  }
  if (text !== undefined) {
    element.textContent = text;
  }
  return element;
}

function ownString(
  record: Readonly<Record<string, string>> | undefined,
  key: string,
): string | null {
  if (!record || typeof record !== 'object') {
    return null;
  }
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (!descriptor || !('value' in descriptor)) {
    return null;
  }
  return typeof descriptor.value === 'string' ? descriptor.value : null;
}

function scopeDetail(scope: Scope): Scope {
  return Object.freeze({
    tenantId: scope.tenantId,
    subject: Object.freeze({ type: scope.subject.type, id: scope.subject.id }),
  });
}

function normalizeHandle(value: unknown): EntryRendererHandle | null {
  if (value === null || typeof value !== 'object') {
    return null;
  }
  const destroy = (value as { destroy?: unknown }).destroy;
  if (typeof destroy !== 'function') {
    return null;
  }
  let destroyed = false;
  return {
    destroy() {
      if (destroyed) {
        return;
      }
      destroyed = true;
      (destroy as () => void).call(value);
    },
  };
}

export class TimelineView {
  readonly #parent: ParentNode;
  readonly #dispatch: TimelineDispatch;
  #settings: TimelineDisplaySettings;
  #translate: Translate;

  readonly #root: HTMLDivElement;
  readonly #heading: HTMLHeadingElement;
  readonly #filterLabel: HTMLLabelElement;
  readonly #filterSelect: HTMLSelectElement;
  readonly #filterHint: HTMLParagraphElement;
  readonly #refreshButton: HTMLButtonElement;
  readonly #statusEl: HTMLParagraphElement;
  readonly #announcer: HTMLParagraphElement;
  readonly #listEl: HTMLDivElement;
  readonly #emptyEl: HTMLDivElement;
  readonly #emptyFallback: HTMLParagraphElement;
  readonly #paginationEl: HTMLDivElement;
  readonly #loadOlderButton: HTMLButtonElement;
  readonly #latestButton: HTMLButtonElement;
  readonly #composerRegion: HTMLDivElement;
  readonly #composerSlot: HTMLSlotElement;
  readonly #composerHost: HTMLDivElement;
  readonly #composer: TimelineComposer;
  readonly #filterField: HTMLDivElement;
  readonly #extraSlot: HTMLSlotElement;

  #controller: TimelineController | null = null;
  readonly #rows = new Map<string, Row>();
  readonly #expand = new WeakMap<HTMLElement, () => void>();
  readonly #newer = createElement('button', 'load-newer');
  // Only the last scroll operation may still adjust the viewport.
  #pendingScroll: { scroller: HTMLElement; top: number; restore?: RestoreLayout } | undefined;
  readonly navigation = createEntryNavigation<Position>(
    () => this.#position(),
    (target, options, restore) => this.#move(target, options, restore),
    async options => {
      this.#pendingScroll = undefined;
      const controller = this.#controller;
      if (!controller) return { status: 'cancelled' };
      const canFocus = this.#trackFocus();
      const anchor = controller.getState().entries[0]?.id;
      const result = await controller.showNewer(options);
      if (this.#destroyed || options.signal.aborted || this.#controller !== controller)
        return { status: 'cancelled' };
      if ((result.status === 'shown' || result.status === 'end') && anchor) {
        const row = this.findVisibleEntry(anchor);
        if (row && canFocus()) {
          row.tabIndex = -1;
          row.scrollIntoView({ block: 'nearest' });
          if (!this.#composerHost.contains(this.#deepActiveElement())) row.focus({ preventScroll: true });
        }
      }
      if (result.status === 'end' || (result.status === 'shown' && !controller.canShowNewer())) {
        this.#newer.hidden = true;
        this.#announcer.textContent = this.#statusEl.textContent = this.#lastStatusText = this.#translate('timeline.newerEnd');
      } else if (result.status === 'unavailable' || result.status === 'failed') {
        this.#announcer.textContent = this.#statusEl.textContent = this.#lastStatusText = this.#translate('timeline.newerFailed');
      }
      return result;
    },
  );
  #groups: HTMLElement[] = [];
  #contextKey = '';
  #knownTypes = new Set<string>();
  #filterSignature = '';
  #renderSerial = 0;
  #suspended = false;
  #resumePending = false;
  #destroyed = false;
  #lastStatusText: string | null = null;
  #lastAnnounceKey: string | null = null;

  constructor(
    parent: ParentNode,
    settings: TimelineDisplaySettings,
    dispatch: TimelineDispatch,
  ) {
    this.#parent = parent;
    this.#settings = settings;
    this.#translate = createTranslator(settings.dictionary);
    this.#dispatch = dispatch;
    viewSerial += 1;
    const filterId = `timeline-filter-${viewSerial}`;
    const filterHintId = `timeline-filter-hint-${viewSerial}`;

    this.#root = createElement('div', 'root');
    this.#root.setAttribute('part', 'root');

    const header = createElement('div', 'header');
    header.setAttribute('part', 'header');
    const headerTop = createElement('div', 'header-top');
    this.#heading = createElement('h2', 'heading');
    this.#heading.id = `timeline-heading-${viewSerial}`;

    const controls = createElement('div', 'controls');
    this.#filterField = createElement('div', 'field');
    this.#filterLabel = createElement('label', 'field-label');
    this.#filterLabel.htmlFor = filterId;
    this.#filterSelect = createElement('select', 'filter-select');
    this.#filterSelect.id = filterId;
    this.#filterSelect.setAttribute('aria-describedby', filterHintId);
    this.#filterHint = createElement('p', 'field-hint');
    this.#filterHint.id = filterHintId;
    this.#refreshButton = createElement('button', 'refresh');
    this.#refreshButton.type = 'button';
    this.#filterField.append(this.#filterLabel, this.#filterSelect);
    controls.append(this.#filterField, this.#refreshButton);

    headerTop.append(this.#heading, controls);
    const extra = createElement('div', 'header-extra');
    this.#extraSlot = createElement('slot');
    this.#extraSlot.name = 'header-extra';
    extra.append(this.#extraSlot);
    header.append(headerTop, extra, this.#filterHint);

    this.#statusEl = createElement('p', 'status');
    this.#statusEl.setAttribute('part', 'status');
    this.#announcer = createElement('p', 'visually-hidden');
    this.#announcer.setAttribute('role', 'status');
    this.#announcer.setAttribute('aria-live', 'polite');
    this.#announcer.setAttribute('aria-atomic', 'true');

    this.#listEl = createElement('div', 'list');
    this.#listEl.setAttribute('part', 'list');
    this.#listEl.onkeydown = event => {
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
      if (!step) return;
      const rows = [...this.#listEl.querySelectorAll<HTMLElement>('li.entry')];
      const index = rows.indexOf(event.target as HTMLElement);
      const row = rows[index + step];
      if (index < 0 || !row) return;
      event.preventDefault();
      row.tabIndex = -1;
      row.focus();
    };

    this.#emptyEl = createElement('div', 'empty');
    this.#emptyEl.hidden = true;
    const emptySlot = createElement('slot');
    emptySlot.name = 'empty-state';
    this.#emptyFallback = createElement('p', 'empty-title');
    emptySlot.append(this.#emptyFallback);
    this.#emptyEl.append(emptySlot);

    this.#paginationEl = createElement('div', 'pagination');
    this.#paginationEl.setAttribute('part', 'pagination');
    this.#loadOlderButton = createElement('button', 'load-older');
    this.#loadOlderButton.type = 'button';
    this.#latestButton = createElement('button', 'latest');
    this.#latestButton.type = 'button';
    this.#newer.type = 'button';
    this.#newer.hidden = true;
    this.#newer.onclick = () => this.#run(() => this.navigation.showNewer());
    this.#paginationEl.append(this.#loadOlderButton, this.#newer, this.#latestButton);

    this.#composerRegion = createElement('div', 'composer');
    this.#composerRegion.setAttribute('part', 'composer');
    this.#composerRegion.hidden = true;
    this.#composerSlot = createElement('slot');
    this.#composerSlot.name = 'composer';
    this.#composerHost = createElement('div', 'composer-standard');
    this.#composerRegion.append(this.#composerSlot, this.#composerHost);
    this.#composer = new TimelineComposer(
      this.#composerHost,
      {
        canComment: settings.canComment,
        canResolve: settings.canResolve,
      },
      this.#translate,
      dispatch,
    );
    this.#composerSlot.addEventListener('slotchange', () => {
      this.#updateComposerVisibility();
    });

    this.#root.append(
      header,
      this.#statusEl,
      this.#announcer,
      this.#listEl,
      this.#emptyEl,
      this.#paginationEl,
      this.#composerRegion,
    );
    this.#parent.append(this.#root);

    this.#refreshButton.addEventListener('click', () => {
      this.#run(() => this.#controller?.refresh());
    });
    this.#loadOlderButton.addEventListener('click', () => {
      this.#run(() => this.#controller?.loadMore());
    });
    const reset = this.navigation.reset;
    this.navigation.reset = () => {
      this.#pendingScroll = undefined;
      reset();
    };
    this.#latestButton.onclick = () => this.#run(() => this.#showLatest());
    this.#filterSelect.addEventListener('change', () => {
      const value = this.#filterSelect.value;
      if (value === MULTIPLE_FILTER_VALUE) {
        // The synthetic option only reflects the current multi-type filter.
        // It has no target state of its own.
        return;
      }
      const active = this.#controller?.getState().filter.eventTypes ?? [];
      const next = value ? [value] : [];
      if (
        active.length === next.length &&
        active.every((type, index) => type === next[index])
      ) {
        return;
      }
      this.#run(() =>
        this.#controller?.setFilter(value ? { eventTypes: [value] } : {}),
      );
    });

    this.#applyStaticCopy();
    this.#renderShell();
    this.#updateComposerVisibility();
  }

  /** Runs an async controller operation without unhandled rejections. */
  #run(operation: () => Promise<unknown> | undefined): void {
    if (this.#destroyed) {
      return;
    }
    try {
      const result = operation();
      if (result && typeof (result as Promise<unknown>).catch === 'function') {
        void (result as Promise<unknown>).catch(() => {
          // The controller reports failures through state; nothing to surface
          // here. A rejected promise must not become an unhandled rejection.
        });
      }
    } catch {
      // Controller methods validate arguments synchronously; ignore invalid
      // host input rather than breaking the event handler.
    }
  }

  /** Attaches the controller for action wiring; the runtime owns the subscription. */
  attach(controller: TimelineController): void {
    if (this.#destroyed) {
      return;
    }
    this.#controller = controller;
    this.#composer.attach(controller);
  }

  /**
   * Replaces display settings without refetching. Rows are kept; a `readonly`
   * or `entryActions` change only rebuilds the row action groups, and a
   * `readonly` change re-mounts host-rendered rows so their context is current.
   */
  replaceSettings(settings: TimelineDisplaySettings): void {
    if (this.#destroyed) {
      return;
    }
    const previous = this.#settings;
    this.#settings = settings;
    this.#translate = createTranslator(settings.dictionary);
    this.#applyStaticCopy();
    this.#updateComposerVisibility();
    const readonlyChanged = previous.readonly !== settings.readonly;
    if (readonlyChanged || previous.entryActions !== settings.entryActions ||
        previous.createEntryUrl !== settings.createEntryUrl) {
      this.#refreshRowControls(readonlyChanged);
    }
  }

  #refreshRowControls(remountRendered: boolean): void {
    // Invalidate every affected row before any host code runs. Renderer
    // teardown and action resolvers may re-enter the controller; a nested
    // render then re-creates each invalidated row with the current settings
    // instead of reusing it under its unchanged projection key.
    const remount: Row[] = [];
    if (remountRendered) {
      for (const [key, row] of [...this.#rows.entries()]) {
        if (row.handle !== null) {
          this.#rows.delete(key);
          remount.push(row);
        }
      }
    }
    const kept = [...this.#rows.entries()];
    // Any render already in progress belongs to the previous settings.
    this.#renderSerial += 1;
    for (const row of remount) {
      if (this.#destroyed) {
        return;
      }
      row.destroy();
    }
    for (const [key, row] of kept) {
      if (this.#destroyed) {
        return;
      }
      // A nested context/access change may have discarded the row.
      if (this.#rows.get(key) === row) {
        row.syncActions();
      }
    }
    if (this.#destroyed || remount.length === 0) {
      return;
    }
    // Re-create invalidated rows that no nested render already replaced.
    const state = this.#controller?.getState();
    if (state) {
      this.render(state);
    }
  }

  /** Shows the unconfigured shell (no provider/context yet, or invalid). */
  showUnconfigured(): void {
    if (this.#destroyed) {
      return;
    }
    this.#controller = null;
    this.#composer.clear();
    this.#resetRows();
    this.#lastStatusText = null;
    this.#lastAnnounceKey = null;
    this.#announcer.textContent = '';
    this.#renderShell();
    this.#updateComposerVisibility();
  }

  showConfigurationProblem(): void {
    this.showUnconfigured();
  }

  /**
   * Updates formatting/copy/renderers without touching the controller or
   * fetching. Rows are re-mounted so time text, date groups, and renderer
   * contexts are recomputed.
   */
  setDisplay(settings: TimelineDisplaySettings): void {
    if (this.#destroyed) {
      return;
    }
    // WebKit can clamp scrollTop while a focused row is detached. Treat
    // only the synchronous rebuild as layout drift, never a scroll made
    // before it starts or while awaiting the host's next frame.
    const pending = this.#pendingScroll;
    const restoring = pending?.restore?.align;
    if (restoring) void this.#root.offsetHeight;
    const held = restoring && pending.scroller.scrollTop === pending.top;
    this.#settings = settings;
    this.#translate = createTranslator(settings.dictionary);
    this.#suspended = true;
    this.#renderSerial += 1;
    try {
      this.#resetRows();
    } finally {
      this.#suspended = false;
    }
    this.#applyStaticCopy();
    this.#filterSignature = '';
    const state = this.#controller?.getState();
    if (state) {
      this.render(state);
    } else {
      this.#renderShell();
    }
    if (this.#resumePending) {
      this.#resumePending = false;
      const latest = this.#controller?.getState();
      if (latest) {
        this.render(latest);
      }
    }
    if (restoring) {
      // Reading scrollTop alone may return the old value until WebKit
      // lays out the replacement rows.
      void this.#root.offsetHeight;
      if (held) pending.top = pending.scroller.scrollTop;
    }
  }

  destroy(): void {
    if (this.#destroyed) {
      return;
    }
    this.#destroyed = true;
    this.#renderSerial += 1;
    this.#controller = null;
    this.navigation.reset();
    this.#composer.destroy();
    this.#resetRows();
    this.#root.remove();
  }

  #applyStaticCopy(): void {
    const { density, controls } = this.#settings;
    this.#root.classList.toggle('compact', density === 'compact');
    this.#root.classList.toggle('no-details', controls?.details === false);
    this.#filterField.hidden = this.#filterHint.hidden = controls?.filter === false;
    this.#refreshButton.hidden = controls?.refresh === false;
    const t = this.#translate;
    this.#heading.textContent = t('timeline.label');
    this.#filterLabel.textContent = t('timeline.filterLabel');
    this.#filterHint.textContent = t('timeline.filterHint');
    this.#refreshButton.textContent = t('timeline.refresh');
    this.#loadOlderButton.textContent = t('timeline.loadOlder');
    this.#newer.textContent = t('timeline.newer');
    this.#latestButton.textContent = t('timeline.latest');
    this.#emptyFallback.textContent = t('timeline.empty.title');
    const allOption = this.#filterSelect.querySelector('option[data-all]');
    if (allOption) {
      allOption.textContent = t('timeline.filterAll');
    }
    this.#composer.setSettings(
      {
        canComment: this.#settings.canComment,
        canResolve: this.#settings.canResolve,
      },
      this.#translate,
    );
  }

  #eventTypeLabel(eventType: string): string {
    const label = ownString(
      this.#settings.dictionary,
      `eventType.${eventType}`,
    );
    return label ?? eventType;
  }

  #renderShell(): void {
    this.#heading.textContent = this.#translate('timeline.label');
    if (this.#lastStatusText === null) {
      this.#statusEl.textContent = this.#translate(
        'timeline.status.unconfigured',
      );
      this.#lastStatusText = this.#statusEl.textContent;
    }
    this.#refreshButton.disabled = true;
    this.#filterSelect.disabled = true;
    this.#paginationEl.hidden = true;
    this.#emptyEl.hidden = true;
    this.#listEl.setAttribute('aria-busy', 'false');
  }

  render(state: TimelineControllerState): void {
    if (this.#destroyed) {
      return;
    }
    if (this.#suspended) {
      this.#resumePending = true;
      return;
    }
    // Check before reconciliation: replacing a window can itself change scrollTop.
    const pending = this.#pendingScroll;
    if (pending && !pending.restore && pending.scroller.scrollTop !== pending.top) this.#pendingScroll = undefined;
    const serial = (this.#renderSerial += 1);
    // Group reconciliation may move a focused row between date sections. Keep
    // the legal, still-connected focus target; never restore focus to a row
    // that an access/context change removed.
    const previousFocus = this.#deepActiveElement();
    const focusInside =
      previousFocus !== null && this.#root.contains(previousFocus);
    const contextKey = [
      state.generations.access,
      state.context.viewerKey,
      state.context.scope.tenantId,
      state.context.scope.subject.type,
      state.context.scope.subject.id,
    ].join('\u0000');
    if (contextKey !== this.#contextKey) {
      this.#contextKey = contextKey;
      this.navigation.reset();
      if (serial !== this.#renderSerial) return;
      // A new scope/viewer/access generation is a boundary: the previous live
      // announcement and its duplicate-suppression key belong to the old
      // generation. Clear both so stale copy is not left in the polite region
      // and an identical-count ready state in the new generation still
      // announces. Ordinary same-generation loading keeps its previous text
      // (buildTimelineStatus returns announce:null there).
      //
      // Clear before row teardown: a renderer `destroy()` is host code and may
      // synchronously re-enter the controller. A nested render then owns the
      // newer announcement, and this outer render returns below without
      // erasing it.
      this.#lastAnnounceKey = null;
      this.#announcer.textContent = '';
      this.#resetRows();
      if (serial !== this.#renderSerial) {
        return;
      }
    }

    // The filter option list is rebuilt from the current retained range plus
    // the active filter on every render. It never carries event types learned
    // in another scope/access generation, and it cannot grow without bound as
    // older windows replace the display range.
    const types = new Set<string>();
    for (const entry of state.entries) {
      types.add(entry.eventType);
    }
    for (const eventType of state.filter.eventTypes ?? []) {
      types.add(eventType);
    }
    this.#knownTypes = types;

    const desired: Row[] = [];
    const seen = new Set<string>();
    for (const entry of state.entries) {
      const key = rowKey(entry);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      let row = this.#rows.get(key);
      if (!row) {
        row = this.#createRow(entry);
        if (this.#destroyed || serial !== this.#renderSerial) {
          row.destroy();
          return;
        }
        this.#rows.set(key, row);
      }
      desired.push(row);
    }

    for (const [key, row] of [...this.#rows.entries()]) {
      if (!seen.has(key)) {
        this.#rows.delete(key);
        row.destroy();
        if (this.#destroyed || serial !== this.#renderSerial) {
          return;
        }
      }
    }

    this.#placeGroups(desired);
    if (this.#destroyed || serial !== this.#renderSerial) {
      return;
    }
    this.#restoreFocus(previousFocus, focusInside);
    // focus() is synchronous host-observable behavior: a `focusin` listener may
    // have re-entered the controller (context/access switch, refresh, destroy).
    // A nested render then owns the DOM; do not repaint this superseded state's
    // filter, controls, busy flag, or status over it.
    if (this.#destroyed || serial !== this.#renderSerial) {
      return;
    }

    this.#renderFilter(state);
    this.#renderControls(state);
    this.#renderEmpty(state);
    this.#renderListBusy(state);
    this.#renderStatus(state);
    if (this.#destroyed || serial !== this.#renderSerial) {
      return;
    }
    this.#composer.render(state);
    if (this.#destroyed || this.#controller?.getState() !== state) {
      return;
    }
    const announcement = this.#composer.takeAnnouncement();
    if (announcement !== null) {
      this.#announcer.textContent = announcement;
    }
    this.#updateComposerVisibility();
  }

  findVisibleEntry(entryId: string): HTMLElement | null {
    const entry = this.#controller?.getState().entries.find(item => item.id === entryId);
    if (entry?.contentState !== 'visible') return null;
    const row = this.#rows.get(rowKey(entry))?.li;
    return row && this.#listEl.contains(row) ? row : null;
  }

  /** Only explicit latest navigation moves the viewport. An ordinary refresh
   * has the same data semantics but must leave the reader where they are. */
  async #showLatest(): Promise<void> {
    const controller = this.#controller;
    if (!controller) return;
    const { list } = controller.getState().generations;
    const scroller = this.#scrollParent();
    const focused = this.#deepActiveElement() === this.#latestButton;
    const request = { scroller, top: scroller.scrollTop };
    this.#pendingScroll = request;
    // Loading can collapse host panels. Let native scroll anchoring settle
    // before measuring whether the user scrolled while the response was pending.
    const refresh = controller.refresh();
    request.top = scroller.scrollTop;
    await refresh;
    if (this.#pendingScroll !== request) return;
    this.#pendingScroll = undefined;

    // refresh also resolves on failure and supersession. The view subscribes
    // synchronously, so the matching ready page has already been rendered.
    const state = controller.getState();
    if (this.#controller !== controller || state.generations.list !== list + 1 ||
        state.phase !== 'ready' || state.stale || state.error) return;
    const entry = state.entries.find(item => item.contentState === 'visible');
    const row = entry && this.#rows.get(rowKey(entry))?.li;
    const active = this.#deepActiveElement();
    if (!row?.isConnected || (active && active !== document.body && active !== this.#latestButton)) return;
    const style = getComputedStyle(scroller);
    const height = Math.min(scroller.clientHeight, innerHeight) -
      (parseFloat(style.scrollPaddingTop) || 0) - (parseFloat(style.scrollPaddingBottom) || 0);
    row.scrollIntoView({ block: row.offsetHeight > height ? 'start' : 'nearest', behavior: 'instant' });
    if (focused) {
      row.tabIndex = -1;
      row.focus({ preventScroll: true });
    }
  }

  #scrollParent(): HTMLElement {
    let node: HTMLElement | null = this.#root;
    while (node) {
      if (/(auto|scroll)/.test(getComputedStyle(node).overflowY) &&
          node.scrollHeight > node.clientHeight) return node;
      node = node.parentElement ?? ((node.getRootNode() as ShadowRoot).host as HTMLElement | null);
    }
    return document.documentElement;
  }

  #position(): Position | undefined {
    const state = this.#controller?.getState();
    if (!state) return;
    const scroller = this.#scrollParent();
    const edge = scroller === document.documentElement ? 0 : scroller.getBoundingClientRect().top;
    const focus = this.#deepActiveElement();
    let first: Position | undefined;
    for (const entry of state.entries) {
      const row = this.#rows.get(rowKey(entry));
      if (!row || entry.contentState !== 'visible') continue;
      const { top, bottom } = row.li.getBoundingClientRect();
      const point = { entryId: entry.id, top: top - edge, filter: state.filter,
        ...(focus instanceof HTMLElement && focus !== document.body ? { focus: new WeakRef(focus) } : {}) };
      first ??= point;
      if (bottom > edge) return point;
    }
    return first ?? (state.phase === 'ready' ? { filter: state.filter, top: 0 } : undefined);
  }

  // A removed trigger may leave focus on body. A newly focused control
  // belongs to the user, including an input inside another shadow tree.
  #trackFocus() {
    const before = this.#deepActiveElement();
    return () => {
      const now = this.#deepActiveElement();
      return !now || now === document.body || now === before;
    };
  }

  async #move(
    target: EntryTarget | Position,
    options: RevealOptions & { signal: AbortSignal; restoreLayout?: RestoreLayout },
    restore?: Position,
  ): Promise<RevealResult> {
    const controller = this.#controller;
    this.#pendingScroll = undefined;
    const { entryId, projectionVersion } = target;
    if (!controller || this.#destroyed || options.signal.aborted) return { status: 'cancelled' };
    const canFocus = this.#trackFocus();
    const firstPage = async (restore: Position): Promise<RevealResult> => {
      // The original window may be empty or its first visible row gone.
      const status = await controller.loadAround(null, restore.filter, options.signal);
      if (options.signal.aborted || this.#destroyed) return { status: 'cancelled' };
      if (status !== 'ready') return { status };
      const focus = restore.focus?.deref();
      if (canFocus()) (focus?.isConnected ? focus : this.#filterSelect).focus({ preventScroll: true });
      return entryId === undefined ? { status: 'shown', changed: false } : { status: 'unavailable' };
    };
    if (entryId === undefined) return restore ? firstPage(restore) : { status: 'unavailable' };
    if (target.parentEntryId !== undefined) return { status: 'unsupported' };
    const current = controller.getState();
    const find = () => controller.getState().entries.find(e => e.id === entryId);
    let entry = find();
    if (entry && entry.contentState !== 'visible') return restore ? firstPage(restore) : { status: 'unavailable' };
    if (options.revalidate || !entry || current.stale || (projectionVersion && entry.projectionVersion < projectionVersion) ||
        restore || (options.clearFilter && current.filter.eventTypes?.length)) {
      const filter = restore?.filter ?? (options.clearFilter ? {} : current.filter);
      const status = await controller.loadAround({ ...target, entryId }, filter, options.signal);
      if (options.signal.aborted || this.#destroyed) return { status: 'cancelled' };
      if (status !== 'ready' && !(status === 'unsupported' && restore && entry)) {
        if (restore && status === 'unavailable') return firstPage(restore);
        return { status };
      }
      entry = find();
    }
    const row = this.findVisibleEntry(entryId);
    if (!row || !entry || !row.isConnected) return { status: 'unavailable' };
    if (!restore) for (const button of row.querySelectorAll<HTMLElement>('.body-toggle'))
      this.#expand.get(button)?.();
    this.#root.querySelector('.navigation-target')?.classList.remove('navigation-target');
    if (options.highlight !== false && !restore) row.classList.add('navigation-target');
    const shown = { status: 'shown', changed: !!projectionVersion && entry.projectionVersion > projectionVersion } as const;
    if (!canFocus()) return shown;
    row.tabIndex = -1;
    row.scrollIntoView({ block: 'nearest', behavior: 'instant' });
    if (restore) {
      const scroller = this.#scrollParent();
      const align = (anchor: HTMLElement) => {
        const edge = scroller === document.documentElement ? 0 : scroller.getBoundingClientRect().top;
        const top = anchor.getBoundingClientRect().top - edge - restore.top;
        if (Math.abs(top) >= 1) scroller.scrollBy({ top, behavior: 'instant' });
      };
      align(row);
      const layout = options.restoreLayout;
      if (layout) {
        const pending = this.#pendingScroll = { scroller, top: scroller.scrollTop, restore: layout };
        layout.align = () => {
          if (this.#pendingScroll !== pending) return;
          this.#pendingScroll = undefined;
          const anchor = this.findVisibleEntry(entryId);
          if (anchor?.isConnected && scroller.scrollTop === pending.top && scroller === this.#scrollParent()) align(anchor);
        };
      }
    }
    const focus = restore?.focus?.deref();
    if (options.focus !== false && !options.signal.aborted)
      (focus?.isConnected ? focus : row).focus({ preventScroll: true });
    return shown;
  }

  #renderFilter(state: TimelineControllerState): void {
    const t = this.#translate;
    const types = [...this.#knownTypes].sort();
    const active = state.filter.eventTypes ?? [];
    const multiple = active.length > 1;
    // The option set depends on the active filter as well: with two or more
    // active types the native select needs a display-only current-state option,
    // otherwise it would show "All types" while the provider is filtered.
    const signature = [
      t('timeline.filterAll'),
      types.join('\u0000'),
      multiple ? active.join('\u0000') : '',
    ].join('\u0000');
    if (signature !== this.#filterSignature) {
      this.#filterSignature = signature;
      const all = createElement('option', undefined, t('timeline.filterAll'));
      all.value = '';
      all.setAttribute('data-all', '');
      const options: HTMLOptionElement[] = [all];
      if (multiple) {
        const current = createElement(
          'option',
          undefined,
          active.map((type) => this.#eventTypeLabel(type)).join(', '),
        );
        current.value = MULTIPLE_FILTER_VALUE;
        current.setAttribute('data-multiple', '');
        current.disabled = true;
        options.push(current);
      }
      for (const type of types) {
        const option = createElement(
          'option',
          undefined,
          this.#eventTypeLabel(type),
        );
        option.value = type;
        options.push(option);
      }
      this.#filterSelect.replaceChildren(...options);
    }
    if (multiple) {
      this.#filterSelect.value = MULTIPLE_FILTER_VALUE;
    } else {
      this.#filterSelect.value = active.length === 1 ? (active[0] ?? '') : '';
    }
    this.#filterSelect.disabled = this.#controller === null;
  }

  #renderControls(state: TimelineControllerState): void {
    const loading = state.phase === 'loading';
    this.#refreshButton.disabled = loading || this.#controller === null;
    this.#filterSelect.disabled = this.#controller === null;
    const hasCursor = state.nextCursor !== null;
    this.#loadOlderButton.hidden = !hasCursor;
    this.#loadOlderButton.disabled =
      loading || state.pagination.loadingMore || !hasCursor;
    const cursorExpired = state.error?.code === 'CURSOR_EXPIRED';
    const showLatest =
      state.pagination.displayWindow === 'older' || cursorExpired;
    this.#newer.hidden = !this.#controller?.canShowNewer();
    this.#newer.disabled = loading || state.pagination.loadingMore;
    this.#latestButton.hidden = !showLatest;
    this.#latestButton.disabled = loading;
    this.#paginationEl.hidden = !hasCursor && !showLatest;
  }

  #renderEmpty(state: TimelineControllerState): void {
    this.#emptyEl.hidden = !(
      state.phase === 'ready' && state.entries.length === 0
    );
  }

  #renderListBusy(state: TimelineControllerState): void {
    this.#listEl.setAttribute(
      'aria-busy',
      state.phase === 'loading' || state.pagination.loadingMore
        ? 'true'
        : 'false',
    );
  }

  #renderStatus(state: TimelineControllerState): void {
    const status = buildTimelineStatus(
      state,
      this.#translate,
      (eventType) => this.#eventTypeLabel(eventType),
    );
    if (status.visible !== this.#lastStatusText) {
      this.#statusEl.textContent = status.visible;
      this.#lastStatusText = status.visible;
    }
    if (
      status.announce &&
      status.announceKey !== null &&
      status.announceKey !== this.#lastAnnounceKey
    ) {
      this.#lastAnnounceKey = status.announceKey;
      this.#announcer.textContent = status.announce;
    }
  }

  #updateComposerVisibility(): void {
    if (this.#destroyed) {
      return;
    }
    const assigned = this.#composerSlot.assignedNodes({ flatten: true });
    const hasContent = assigned.some(
      (node) =>
        node.nodeType === Node.ELEMENT_NODE ||
        (node.nodeType === Node.TEXT_NODE &&
          (node.textContent ?? '').trim() !== ''),
    );
    this.#composer.setHostReplaced(hasContent);
    this.#composerRegion.hidden = !hasContent && !this.#composer.isVisible();
    this.#composer.syncMount(this.#settings.onComposerMount, this.#composerRegion);
  }

  getDraftState() {
    return this.#composer.getDraftState();
  }

  #placeGroups(desired: readonly Row[]): void {
    const runs: { key: string; label: string; rows: Row[] }[] = [];
    for (const row of desired) {
      const last = runs[runs.length - 1];
      if (last && last.key === row.dayKey) {
        last.rows.push(row);
      } else {
        runs.push({
          key: row.dayKey,
          label: formatDayLabel(
            row.entry.recordedAt,
            resolveLocale(this.#settings.locale),
            resolveTimeZone(this.#settings.timeZone),
          ),
          rows: [row],
        });
      }
    }

    runs.forEach((run, index) => {
      const existing = this.#groups[index];
      let group: HTMLElement;
      if (existing) {
        group = existing;
      } else {
        group = createElement('section', 'group');
        const heading = createElement('h3', 'group-heading');
        const list = createElement('ol', 'group-list');
        list.setAttribute('role', 'list');
        group.append(heading, list);
        this.#groups[index] = group;
      }
      const heading = group.querySelector<HTMLHeadingElement>('.group-heading');
      if (heading && heading.textContent !== run.label) {
        heading.textContent = run.label;
      }
      const list = group.querySelector<HTMLOListElement>('.group-list');
      if (!list) {
        return;
      }
      let cursor: Node | null = list.firstChild;
      for (const row of run.rows) {
        if (row.li === cursor) {
          cursor = cursor.nextSibling;
          continue;
        }
        list.insertBefore(row.li, cursor);
      }
      while (cursor) {
        const next: Node | null = cursor.nextSibling;
        const element = cursor as ChildNode;
        element.remove();
        cursor = next;
      }
    });

    for (let index = runs.length; index < this.#groups.length; index += 1) {
      this.#groups[index]?.remove();
    }
    this.#groups.length = runs.length;

    let groupCursor: Node | null = this.#listEl.firstChild;
    for (const group of this.#groups) {
      if (group === groupCursor) {
        groupCursor = groupCursor.nextSibling;
        continue;
      }
      this.#listEl.insertBefore(group, groupCursor);
    }
    while (groupCursor) {
      const next: Node | null = groupCursor.nextSibling;
      (groupCursor as ChildNode).remove();
      groupCursor = next;
    }
  }

  #resetRows(): void {
    const rows = [...this.#rows.values()];
    this.#rows.clear();
    for (const row of rows) {
      row.destroy();
    }
    for (const group of this.#groups) {
      group.remove();
    }
    this.#groups = [];
  }

  #createRow(entry: TimelineEntry): Row {
    const li = createElement('li');
    li.className = `entry family-${entry.family}`;
    li.setAttribute(
      'part',
      entry.family === 'comment' ? 'entry comment' : 'entry activity',
    );
    if (entry.contentState === 'visible' && entry.audience === 'internal') {
      li.classList.add('internal');
    }

    let handle: EntryRendererHandle | null = null;
    if (entry.contentState !== 'visible') {
      li.append(this.#buildMeta(entry, false, false));
      const restricted = createElement(
        'p',
        'restricted',
        this.#translate(
          entry.contentState === 'deleted'
            ? 'timeline.entry.restricted.deleted'
            : 'timeline.entry.restricted.redacted',
        ),
      );
      li.append(restricted);
    } else {
      li.append(this.#buildMeta(entry, true, true));
      const content = createElement('div', 'content');
      content.setAttribute('part', 'content');
      const renderer = this.#settings.renderers.get(entry.eventType);
      let mounted = false;
      if (renderer) {
        const context: EntryRendererContext = Object.freeze({
          locale: this.#settings.locale,
          timeZone: this.#settings.timeZone,
          readonly: this.#settings.readonly,
          onOpenEntry: () => {
            this.#openEntry(entry);
          },
        });
        try {
          handle = normalizeHandle(renderer.mount(content, entry, context));
          mounted = handle !== null;
        } catch {
          handle = null;
          mounted = false;
        }
      }
      if (!mounted) {
        if (handle) {
          const failed = handle;
          handle = null;
          try {
            failed.destroy();
          } catch {
            // Isolated row teardown.
          }
        }
        content.replaceChildren();
        this.#renderStandard(entry, content);
      }
      li.append(content);
      if (entry.occurredAt) {
        const occurred = createElement('p', 'occurred');
        occurred.append(
          createElement(
            'span',
            'occurred-label',
            `${this.#translate('timeline.entry.occurredLabel')} `,
          ),
        );
        const time = createElement(
          'time',
          'time',
          formatExactDateTime(
            entry.occurredAt,
            resolveLocale(this.#settings.locale),
            resolveTimeZone(this.#settings.timeZone),
          ),
        );
        time.dateTime = entry.occurredAt;
        occurred.append(time);
        li.append(occurred);
      }
    }

    const share = () => {
      const url = entry.contentState === 'visible' &&
        resolveEntryUrl(this.#settings.createEntryUrl, { entryId: entry.id });
      if (!url) return;
      const button = createElement('button', 'entry-action', this.#translate('timeline.entry.copy'));
      button.type = 'button';
      button.setAttribute('aria-live', 'polite');
      button.onclick = async () => {
        if (this.#destroyed || !button.isConnected || !li.contains(button)) return;
        try {
          await navigator.clipboard.writeText(url);
          button.textContent = this.#translate('timeline.entry.copied');
        } catch {
          button.textContent = this.#translate('timeline.entry.copyFailed');
        }
      };
      return button;
    };
    let link = share();
    if (link) li.append(link);
    let actions = this.#buildActions(entry);
    if (actions) {
      li.append(actions);
    }

    const capturedHandle = handle;
    let destroyed = false;
    let actionRevision = 0;
    return {
      entry,
      li,
      dayKey: dayKey(
        entry.recordedAt,
        resolveTimeZone(this.#settings.timeZone),
      ),
      handle: capturedHandle,
      syncActions: () => {
        if (destroyed) {
          return;
        }
        const revision = ++actionRevision;
        const nextLink = share();
        const next = this.#buildActions(entry);
        // A resolver can synchronously change readonly or replace itself.
        // If that re-renders this row's actions, keep the newer result.
        if (destroyed || revision !== actionRevision) {
          return;
        }
        link?.remove();
        link = nextLink;
        if (link) li.append(link);
        actions?.remove();
        actions = next;
        if (next) {
          li.append(next);
        }
      },
      destroy() {
        if (destroyed) {
          return;
        }
        destroyed = true;
        if (capturedHandle) {
          try {
            capturedHandle.destroy();
          } catch {
            // A renderer destroy failure stays inside this row.
          }
        }
        li.remove();
      },
    };
  }

  #buildMeta(
    entry: TimelineEntry,
    includeActor: boolean,
    includeDetails: boolean,
  ): HTMLDivElement {
    const meta = createElement('div', 'meta');
    meta.setAttribute('part', 'meta');
    if (includeActor) {
      meta.append(createElement('span', 'actor', entry.actor.label));
      const showAudience =
        entry.audience === 'internal' || entry.family === 'comment';
      if (showAudience) {
        meta.append(
          createElement(
            'span',
            'audience',
            this.#translate(`timeline.entry.audience.${entry.audience}`),
          ),
        );
      }
      if (entry.initiatedBy) {
        meta.append(
          createElement(
            'span',
            'initiated-by',
            this.#translate('timeline.entry.initiatedBy', {
              name: entry.initiatedBy.label,
            }),
          ),
        );
      }
    }
    const recorded = createElement('span', 'recorded');
    recorded.append(
      createElement(
        'span',
        'visually-hidden',
        `${this.#translate('timeline.entry.recorded')} `,
      ),
    );
    const time = createElement(
      'time',
      'time',
      formatExactDateTime(
        entry.recordedAt,
        resolveLocale(this.#settings.locale),
        resolveTimeZone(this.#settings.timeZone),
      ),
    );
    time.dateTime = entry.recordedAt;
    recorded.append(time);
    meta.append(recorded);
    if (includeDetails) {
      const details = createElement(
        'button',
        'details',
        this.#translate('timeline.entry.details'),
      );
      details.type = 'button';
      details.setAttribute(
        'aria-label',
        `${this.#translate('timeline.entry.details')}: ${entry.summary}`,
      );
      details.addEventListener('click', () => {
        this.#openEntry(entry);
      });
      meta.append(details);
    }
    return meta;
  }

  /**
   * Host actions for one row. Never for readonly timelines or non-visible
   * entries; the resolver is host code and its failures drop only this row's
   * actions. Labels are text, and the buttons are styled by TIMELINE_CSS.
   */
  #buildActions(entry: TimelineEntry): HTMLDivElement | null {
    const resolve = this.#settings.entryActions;
    if (!resolve || this.#settings.readonly || entry.contentState !== 'visible') {
      return null;
    }
    let result: unknown;
    try {
      result = resolve(
        entry,
        Object.freeze({
          locale: this.#settings.locale,
          timeZone: this.#settings.timeZone,
        }),
      );
    } catch {
      return null;
    }
    if (this.#destroyed || !Array.isArray(result) || result.length === 0) {
      return null;
    }
    const contextKey = this.#contextKey;
    const time = formatExactDateTime(
      entry.recordedAt,
      resolveLocale(this.#settings.locale),
      resolveTimeZone(this.#settings.timeZone),
    );
    const group = createElement('div', 'entry-actions');
    group.setAttribute('part', 'entry-actions');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', this.#translate('timeline.entry.actions'));
    const seen = new Set<string>();
    for (const candidate of result as readonly unknown[]) {
      const action = readAction(candidate);
      if (!action || seen.has(action.id)) {
        continue;
      }
      seen.add(action.id);
      const button = createElement('button', 'entry-action', action.label);
      button.type = 'button';
      button.setAttribute('part', 'entry-action');
      button.setAttribute(
        'aria-label',
        action.accessibleLabel ??
          this.#translate('timeline.entry.actionLabel', {
            action: action.label,
            actor: entry.actor.label,
            time,
          }),
      );
      button.disabled = action.disabled;
      button.addEventListener('click', () => {
        this.#selectAction(entry, action, contextKey);
      });
      group.append(button);
    }
    return seen.size > 0 ? group : null;
  }

  #selectAction(
    entry: TimelineEntry,
    action: ActionSnapshot,
    contextKey: string,
  ): void {
    if (
      this.#destroyed ||
      this.#settings.readonly ||
      this.#contextKey !== contextKey
    ) {
      return;
    }
    const input = Object.freeze({
      scope: scopeDetail(entry.scope),
      entryId: entry.id,
      projectionVersion: entry.projectionVersion,
      actionId: action.id,
    });
    try {
      const result: unknown = action.onSelect.call(action.receiver, input);
      if (
        result !== null &&
        typeof result === 'object' &&
        typeof (result as PromiseLike<unknown>).then === 'function'
      ) {
        // An async callback (for example an awaited delete request) must not
        // surface as an unhandled rejection either.
        (result as PromiseLike<unknown>).then(undefined, () => {});
      }
    } catch {
      // Host action failures stay inside the callback.
    }
  }

  #renderStandard(entry: TimelineEntry, target: HTMLElement): void {
    if (entry.contentState !== 'visible') {
      return;
    }
    if (!STANDARD_EVENT_TYPES.has(entry.eventType)) {
      target.append(createElement('p', 'summary', entry.summary));
      return;
    }
    const content = entry.content;
    if (content.kind === 'comment') {
      this.#appendBodyText(
        target,
        content.body.format === 'plain'
          ? content.body.text
          : content.body.plainText,
      );
      return;
    }
    if (content.kind === 'change') {
      target.append(createElement('p', 'summary', entry.summary));
      target.append(this.#buildChanges(content.changes));
      return;
    }
    target.append(createElement('p', 'summary', entry.summary));
    if (content.body) {
      this.#appendBodyText(
        target,
        content.body.format === 'plain'
          ? content.body.text
          : content.body.plainText,
      );
    }
  }

  /**
   * Long bodies start as a bounded preview (2,000 code points) with a native
   * button to expand. The full text stays in this closure only; it is never
   * duplicated into an attribute or a DOM event. A refresh that keeps the same
   * id+projectionVersion reuses the row, so the expanded state is preserved.
   */
  #appendBodyText(target: HTMLElement, text: string): void {
    const preview = createTextPreview(text);
    const body = createElement(
      'p',
      'body',
      preview.truncated ? preview.text : text,
    );
    if (!preview.truncated) {
      target.append(body);
      return;
    }
    bodySerial += 1;
    body.id = `timeline-body-${bodySerial}`;
    let expanded = false;
    const toggle = createElement(
      'button',
      'body-toggle',
      this.#translate('timeline.body.showMore'),
    );
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-controls', body.id);
    const toggleBody = () => {
      expanded = !expanded;
      body.textContent = expanded ? text : preview.text;
      toggle.textContent = this.#translate(
        expanded ? 'timeline.body.showLess' : 'timeline.body.showMore',
      );
      toggle.setAttribute('aria-expanded', String(expanded));
    };
    this.#expand.set(toggle, () => { if (!expanded) toggleBody(); });
    toggle.addEventListener('click', toggleBody);
    // Keep the disclosure control above the text, like a native <details>
    // summary. Placing it after the body pushed the focused button thousands of
    // pixels down when a long text expanded. The control must stay where the
    // person activated it; never scrollIntoView or move the reading position.
    target.append(toggle, body);
  }

  #deepActiveElement(): Element | null {
    let active: Element | null = document.activeElement;
    for (;;) {
      const shadow = active?.shadowRoot;
      if (!shadow?.activeElement) {
        return active;
      }
      active = shadow.activeElement;
    }
  }

  #restoreFocus(
    previousFocus: Element | null,
    focusInside: boolean,
  ): void {
    if (!focusInside || previousFocus === null || !previousFocus.isConnected) {
      return;
    }
    if (this.#deepActiveElement() === previousFocus) {
      return;
    }
    const documentActive = document.activeElement;
    const rootNode = this.#root.getRootNode();
    const shadowHost = rootNode instanceof ShadowRoot ? rootNode.host : null;
    if (
      documentActive !== null &&
      documentActive !== document.body &&
      documentActive !== shadowHost
    ) {
      return;
    }
    if (typeof (previousFocus as HTMLElement).focus === 'function') {
      (previousFocus as HTMLElement).focus({ preventScroll: true });
    }
  }

  #buildChanges(changes: readonly ChangeView[]): HTMLDListElement {
    const list = createElement('dl', 'changes');
    for (const change of changes) {
      const wrapper = createElement('div', 'change');
      wrapper.append(createElement('dt', undefined, change.label));
      const value = createElement('dd');
      const before = createElement('span', 'value-wrap');
      before.append(
        createElement(
          'span',
          'visually-hidden',
          `${this.#translate('timeline.change.before')} `,
        ),
        this.#valueNode(change.before),
      );
      const arrow = createElement('span', 'arrow', '→');
      arrow.setAttribute('aria-hidden', 'true');
      const after = createElement('span', 'value-wrap');
      after.append(
        createElement(
          'span',
          'visually-hidden',
          `${this.#translate('timeline.change.after')} `,
        ),
        this.#valueNode(change.after),
      );
      value.append(before, arrow, after);
      wrapper.append(value);
      list.append(wrapper);
    }
    return list;
  }

  #valueNode(value: DisplayValue): HTMLSpanElement {
    const span = createElement('span', 'value');
    if (value.state === 'value') {
      if (value.value === null) {
        span.classList.add('state-value');
        span.textContent = this.#translate('timeline.value.null');
      } else if (typeof value.value === 'string' && value.value === '') {
        span.classList.add('state-empty');
        span.textContent = this.#translate('timeline.value.empty');
      } else {
        span.classList.add('state-value');
        span.textContent = String(value.value);
      }
      return span;
    }
    span.classList.add(`state-${value.state}`);
    span.textContent = this.#translate(`timeline.value.${value.state}`);
    return span;
  }

  #openEntry(entry: TimelineEntry): void {
    if (this.#destroyed) {
      return;
    }
    const contextKey = this.#contextKey;
    const scope = scopeDetail(entry.scope);
    const detail = Object.freeze({ scope, entryId: entry.id });
    this.#dispatch('timeline-entry-open', detail);
    // The DOM event is synchronous host code. A listener may have destroyed the
    // view or switched scope/viewer/access. The entry belongs to the previous
    // boundary, so its host callback must not run; an ordinary same-generation
    // refresh or display change keeps this context key and still routes.
    if (this.#destroyed || this.#contextKey !== contextKey) {
      return;
    }
    const handler = this.#settings.onOpenEntry;
    if (handler) {
      try {
        handler(detail);
      } catch {
        // Host details routing is isolated from the timeline view.
      }
    }
  }
}
