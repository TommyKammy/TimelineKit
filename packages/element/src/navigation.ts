import type { TimelineKitElement, TimelineInstance } from './contract.js';

/** Call before a host redraw and invoke the returned callback once after commit.
 * Abort the signal when superseded or when the viewer or record changes. */
export function captureEntryFocus(
  view: TimelineKitElement | TimelineInstance, entryId: string, signal: AbortSignal,
): () => boolean {
  const row = view.findVisibleEntry(entryId);
  if (signal.aborted || !row?.matches(':focus')) return () => false;
  const doc = row.ownerDocument;
  const handle = () => 'controller' in view ? view.controller : view.submissionController;
  const initial = handle();
  const access = initial?.getState().generations.access;
  // Losing focus to an intentional action is different from a detached row.
  let used = false;
  return () => {
    if (used) return false;
    used = true;
    if (signal.aborted || row.isConnected || doc.activeElement !== doc.body ||
        !initial || handle() !== initial || initial.getState().generations.access !== access) return false;
    const replacement = view.findVisibleEntry(entryId);
    if (!replacement?.isConnected || replacement.ownerDocument !== doc) return false;
    replacement.tabIndex = -1;
    replacement.focus({ preventScroll: true });
    return replacement.matches(':focus');
  };
}
