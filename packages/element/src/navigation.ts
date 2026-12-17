import type { EntryTarget, NewerNavigation, NewerResult, TimelineNavigation } from '@timelinekit/core/controller';
import type { TimelineKitElement, TimelineInstance } from './contract.js';
import type { RestoreLayout } from './view.js';

type View = TimelineKitElement | TimelineInstance;
const controllerOf = (view: View) => 'controller' in view ? view.controller : view.submissionController;

/** Call before a host redraw and invoke the returned callback once after commit.
 * Abort the signal when superseded or when the viewer or record changes. */
export function captureEntryFocus(
  view: View, entryId: string, signal: AbortSignal,
): () => boolean {
  const row = view.findVisibleEntry(entryId);
  if (signal.aborted || !row?.matches(':focus')) return () => false;
  const doc = row.ownerDocument;
  const initial = controllerOf(view);
  const access = initial?.getState().generations.access;
  // Losing focus to an intentional action is different from a detached row.
  let used = false;
  return () => {
    if (used) return false;
    used = true;
    if (signal.aborted || row.isConnected || doc.activeElement !== doc.body ||
        !initial || controllerOf(view) !== initial || initial.getState().generations.access !== access) return false;
    const replacement = view.findVisibleEntry(entryId);
    if (!replacement?.isConnected || replacement.ownerDocument !== doc) return false;
    replacement.tabIndex = -1;
    replacement.focus({ preventScroll: true });
    return replacement.matches(':focus');
  };
}

type Mode = string | number | boolean;

export interface HostNavigationOptions<M extends Mode> {
  /** Abort before a manual tab change, viewer change or unmount. */
  signal: AbortSignal;
  getMode(): M;
  modeFor(target: EntryTarget): M;
  /** Commit presentation only. Check signal before deferred writes and resolve after rendering. */
  applyMode(mode: M, signal: AbortSignal): void | Promise<void>;
  /** Stable trigger to focus on return if the original control was removed. */
  fallbackFocus?(): HTMLElement | null;
}

function activeElement(doc: Document) {
  let el = doc.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el;
}

/** One binding for all panels sharing a view. The SDK owns filters and scroll positions. */
export function bindHostNavigation<M extends Mode>(
  view: View, host: HostNavigationOptions<M>,
): TimelineNavigation & NewerNavigation & { readonly signal: AbortSignal; resetNavigation(): void } {
  const initial = controllerOf(view);
  const access = initial?.getState().generations.access;
  const doc = ('element' in view ? view.element : view).ownerDocument;
  const lifetime = new AbortController();
  const signal = AbortSignal.any([host.signal, lifetime.signal, ...('signal' in view ? [view.signal] : [])]);
  const current = () => initial && initial === controllerOf(view) && initial.getState().generations.access === access;
  let origin: { mode: M; focus: WeakRef<Element> | undefined } | undefined;
  let active: AbortController | undefined;
  let frame = 0;
  const reset = () => {
    if (frame) cancelAnimationFrame(frame);
    origin = undefined;
    active?.abort();
    if (current()) view.resetNavigation();
  };
  if (!initial) lifetime.abort();
  else if (!signal.aborted) {
    const stop = initial.subscribe(state => {
      if (state.generations.access !== access) lifetime.abort();
    });
    signal.addEventListener('abort', () => { stop(); reset(); }, { once: true });
  }

  async function run<R extends NewerResult>(
    move: (signal: AbortSignal) => Promise<R>, caller?: AbortSignal, target?: EntryTarget, back?: RestoreLayout,
  ): Promise<R | { status: 'cancelled' }> {
    const cancelled = { status: 'cancelled' } as const;
    if (signal.aborted || caller?.aborted || !current()) return cancelled;
    if (frame) cancelAnimationFrame(frame);
    const previous = active;
    const request = active = new AbortController();
    const task = AbortSignal.any([request.signal, signal, ...(caller ? [caller] : [])]);
    previous?.abort();
    try {
      if (task.aborted) return cancelled;
      const before = host.getMode();
      const trigger = activeElement(doc);
      const result = await move(task);
      if (task.aborted || !current()) return cancelled;
      const point = origin;
      // A lost return anchor restores the original filter's first page. The
      // SDK consumes its return point even though the requested row is gone.
      if (result.status !== 'shown' && !(back && result.status === 'unavailable')) return result;
      if (back) origin = undefined;
      else origin ??= { mode: before, focus: trigger && trigger !== doc.body ? new WeakRef(trigger) : undefined };
      // Advancing within a surface does not select a different presentation.
      const mode = target ? host.modeFor(target) : back ? point?.mode : undefined;
      if (mode === undefined) return result;
      const redraw = mode !== host.getMode();
      if (!redraw && !back) return result;
      const focused = activeElement(doc);
      const row = focused?.matches('[part~="entry"]');
      const id = target?.entryId ?? (redraw && row
        ? initial?.getState().entries.find(entry => view.findVisibleEntry(entry.id) === focused)?.id
        : undefined);
      const refocus = redraw && id && captureEntryFocus(view, id, task);
      if (redraw) {
        if (task.aborted || !current()) return cancelled;
        let cancel!: () => void;
        const stopped = new Promise<void>(resolve => { cancel = resolve; });
        task.addEventListener('abort', cancel, { once: true });
        try {
          await Promise.race([host.applyMode(mode, task), stopped]);
        } finally {
          task.removeEventListener('abort', cancel);
        }
      }
      if (task.aborted || !current()) return cancelled;
      const now = activeElement(doc);
      const lost = back && point?.focus && !point.focus.deref()?.isConnected;
      const unmoved = now === focused && (row || now === trigger || now?.matches('[part~="filter-select"]'));
      const fallback = lost && (now === doc.body || unmoved) ? host.fallbackFocus?.() : null;
      if (fallback?.isConnected) fallback.focus({ preventScroll: true });
      else if (refocus) refocus();
      // The caller can still hide its return button after awaiting restorePosition.
      const align = back?.align;
      if (align && (now === focused || now === doc.body)) {
        const focus = activeElement(doc);
        frame = requestAnimationFrame(() => {
          frame = 0;
          if (!task.aborted && current() && focus === activeElement(doc)) align();
        });
      }
      return task.aborted ? cancelled : result;
    } catch (error) {
      if (task.aborted) return cancelled;
      throw error;
    } finally {
      if (back) delete back.align;
      if (active === request) active = undefined;
    }
  }
  return {
    signal,
    resetNavigation() { if (!signal.aborted) reset(); },
    revealEntry: (target, options) => run(s => view.revealEntry(target, { ...options, signal: s }), options?.signal, target),
    showNewer: options => run(s => view.showNewer({ ...options, signal: s }), options?.signal),
    restorePosition(options) {
      const restoreLayout: RestoreLayout = {};
      return run(signal => {
        const request = { signal, restoreLayout };
        return view.restorePosition(request);
      }, options?.signal, undefined, restoreLayout);
    },
  };
}
