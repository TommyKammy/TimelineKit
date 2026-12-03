import {
  initializeSync,
  applySyncFrame,
  applySyncPage,
  visibleSyncRows,
  validateSyncFrame,
  type SyncState,
  type SyncEntry,
  type SyncFrame,
  type SyncSnapshot,
  type SyncPage,
} from "@timelinekit/core/v2/sync";
import type { ReadonlyScope } from "@timelinekit/core";
import type { RetentionBudget } from "./retention.js";
import type { EditProjection } from "@timelinekit/core/v2/edits";
import { renderTimelineEntry } from "./entry-renderer.js";
import { adoptStyles } from "./styles.js";
import { type AttachmentComposerTransport } from "./m3.js";

export type SyncFrameDecision =
  | { status: "applied" | "duplicate"; checkpoint: string }
  | { status: "stop" };
export interface SyncTransport {
  snapshot(signal?: AbortSignal): Promise<SyncSnapshot>;
  page(cursor: string, signal?: AbortSignal): Promise<SyncPage>;
  stream(
    checkpoint: string,
    options: {
      signal: AbortSignal;
      onOpen?(): void;
      onFrame(frame: SyncFrame): SyncFrameDecision | Promise<SyncFrameDecision>;
    },
  ): Promise<void>;
  clear?(): void;
}
type Disposable = { destroy(): void };
type Row = {
  element: HTMLLIElement;
  entry: SyncEntry | null;
  companion: EditProjection | undefined;
  disposable: Disposable | null;
};
const sameScope = (a: ReadonlyScope, b: ReadonlyScope) =>
  a.tenantId === b.tenantId &&
  a.subject.type === b.subject.type &&
  a.subject.id === b.subject.id;
const denied = (e: unknown) =>
  typeof e === "object" &&
  e !== null &&
  "code" in e &&
  [
    "FORBIDDEN",
    "UNAUTHENTICATED",
    "ACCESS_DENIED",
    "SESSION_EXPIRED",
    "VIEW_CHANGED",
  ].includes(String(e.code));

/** One authorized timeline generation. Call destroy on scope or viewer changes. */
export function mountSyncView(
  container: HTMLElement,
  options: {
    scope: ReadonlyScope;
    transport: SyncTransport;
    attachments?: AttachmentComposerTransport;
    budget?: RetentionBudget;
    onAccessLost?(): void;
    onContentChange?(change: {
      entryId: string;
      projectionVersion: number | null;
      contentState: "visible" | "deleted" | "redacted" | "removed";
    }): void;
    labels?: Partial<
      Record<
        | "refresh"
        | "older"
        | "latest"
        | "live"
        | "connecting"
        | "reconnecting"
        | "degraded"
        | "revoked"
        | "loading"
        | "empty",
        string
      >
    >;
  },
) {
  let alive = true,
    generation = 0,
    state: SyncState | null = null,
    streamAbort: AbortController | null = null,
    snapshotAbort: AbortController | null = null,
    pageAbort: AbortController | null = null,
    timer: ReturnType<typeof setTimeout> | null = null,
    attempts = 0,
    resets = 0,
    refreshing = false,
    loadingPage = false,
    resumeSnapshot = false,
    accessVersion: string | null = null;
  const rows = new Map<string, Row>(),
    sensitive = new Map<Disposable, string | undefined>();
  const lease = options.budget?.lease();
  const labels = options.labels ?? {};
  const wrapper = document.createElement("div"),
    controls = document.createElement("div"),
    list = document.createElement("ol"),
    status = document.createElement("div");
  wrapper.className = "tkc";
  controls.className = "tkc-bar";
  status.className = "tkc-st";
  list.className = "tkc-list";
  status.setAttribute("role", "status");
  const refresh = document.createElement("button");
  refresh.type = "button";
  refresh.textContent = labels.refresh ?? "Refresh";
  const older = document.createElement("button");
  older.type = "button";
  older.textContent = labels.older ?? "Load older";
  const latest = document.createElement("button");
  latest.type = "button";
  latest.textContent = labels.latest ?? "Show new content";
  older.hidden = latest.hidden = true;
  controls.append(refresh, latest, older);
  wrapper.append(controls, status, list);
  container.append(wrapper);
  adoptStyles(wrapper);
  const cancelStream = () => {
    streamAbort?.abort();
    streamAbort = null;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const destroyRows = () => {
    for (const row of rows.values()) {
      try {
        row.disposable?.destroy();
      } catch {
        /* Continue revoking other rows. */
      }
      row.element.remove();
    }
    rows.clear();
    list.replaceChildren();
  };
  const clearSensitive = () => {
    for (const item of sensitive.keys()) {
      try {
        item.destroy();
      } catch {
        /* Continue revoking other handles. */
      }
    }
    sensitive.clear();
  };
  const clearEntry = (entryId: string) => {
    for (const [item, id] of sensitive)
      if (id === entryId) {
        sensitive.delete(item);
        try {
          item.destroy();
        } catch {
          /* Continue revoking other handles. */
        }
      }
  };
  const reconcileSensitive = (value: SyncState) => {
    if (value.phase !== "live") return;
    for (const item of value.baseline)
      if (item.entry.contentState !== "visible") clearEntry(item.entry.id);
    for (const change of value.overlay)
      if (
        change.type === "remove" ||
        (change.type === "upsert" &&
          change.entry.entry.contentState !== "visible")
      )
        clearEntry(change.entryId);
  };
  const notifyObserved = (entries: readonly SyncEntry[]): boolean => {
    if (!options.onContentChange) return true;
    try {
      for (const item of entries) {
        const e = item.entry;
        if (e.projectionVersion > 1 || e.contentState !== "visible")
          options.onContentChange({
            entryId: e.id,
            projectionVersion: e.projectionVersion,
            contentState: e.contentState,
          });
      }
      return true;
    } catch {
      return false;
    }
  };
  const revoke = () => {
    if (!alive) return;
    alive = false;
    generation++;
    cancelStream();
    snapshotAbort?.abort();
    pageAbort?.abort();
    snapshotAbort = pageAbort = null;
    state = null;
    accessVersion = null;
    lease?.release();
    destroyRows();
    clearSensitive();
    options.transport.clear?.();
    options.attachments?.clear?.();
    status.textContent = labels.revoked ?? "Access changed";
    refresh.hidden = older.hidden = latest.hidden = true;
    document.removeEventListener("visibilitychange", visibility);
    options.onAccessLost?.();
  };
  const renderEntry = (
    row: Row,
    item: SyncEntry,
    companion: EditProjection | undefined,
  ) => {
    row.disposable?.destroy();
    row.element.replaceChildren();
    row.element.dataset.family = item.entry.family;
    row.element.dataset.audience = item.entry.audience;
    row.disposable = renderTimelineEntry(
      row.element,
      item,
      companion,
      options.scope,
      options.attachments,
      revoke,
    );
  };
  const render = () => {
    if (!alive || !state) return;
    const current = visibleSyncRows(state);
    if (!current) return;
    const wanted = new Set(current.entries.map((x) => x.entry.id));
    for (const [id, row] of rows) {
      if (!wanted.has(id)) {
        const focus = row.element.contains(document.activeElement);
        row.disposable?.destroy();
        row.element.remove();
        rows.delete(id);
        if (focus) {
          wrapper.tabIndex = -1;
          wrapper.focus();
        }
      }
    }
    let previous: ChildNode | null = null;
    for (const item of current.entries) {
      const id = item.entry.id,
        companion = current.companions.find((x) => x.entryId === id);
      let row = rows.get(id);
      if (!row) {
        row = {
          element: document.createElement("li"),
          entry: null,
          companion: undefined,
          disposable: null,
        };
        row.element.dataset.entryId = id;
        rows.set(id, row);
      }
      if (row.entry !== item || row.companion !== companion) {
        const focus = row.element.contains(document.activeElement);
        renderEntry(row, item, companion);
        row.entry = item;
        row.companion = companion;
        if (focus) {
          row.element.tabIndex = -1;
          row.element.focus();
        }
      }
      const expected: ChildNode | null = previous
        ? previous.nextSibling
        : list.firstChild;
      if (expected !== row.element) list.insertBefore(row.element, expected);
      previous = row.element;
    }
    older.hidden = current.nextCursor === null;
    older.disabled = loadingPage;
    latest.hidden = current.newEntries.length === 0;
    latest.textContent = current.newEntries.length
      ? `${labels.latest ?? "Show new content"} (${current.newEntries.length})`
      : (labels.latest ?? "Show new content");
    if (!current.entries.length && !current.newEntries.length)
      status.textContent = labels.empty ?? "No activity";
  };
  const reserveState = (value: SyncState) => {
    if (!lease || value.phase !== "live") return true;
    const ids = [
      ...new Set([
        ...value.baseline.map((item) => item.entry.id),
        ...value.overlay.map((item) => item.entryId),
      ]),
    ];
    return lease.replace(
      ids,
      new TextEncoder().encode(JSON.stringify(value)).byteLength,
    );
  };
  const budgetStop = () => {
    generation++;
    cancelStream();
    snapshotAbort?.abort();
    pageAbort?.abort();
    snapshotAbort = pageAbort = null;
    refreshing = false;
    loadingPage = false;
    refresh.disabled = false;
    destroyRows();
    clearSensitive();
    state = null;
    lease?.replace([], 0);
    older.hidden = latest.hidden = true;
    status.textContent =
      "Display limit reached. Close another view or refresh.";
  };
  const recover = () => {
    if (!alive) return;
    cancelStream();
    destroyRows();
    clearSensitive();
    state = null;
    lease?.replace([], 0);
    if (resets++ >= 3) {
      status.textContent =
        labels.degraded ?? "Live updates unavailable. Refresh manually.";
      return;
    }
    void reload(false);
  };
  const retryStream = () => {
    if (!alive || !state || state.phase !== "live" || document.hidden) return;
    if (attempts >= 6) {
      status.textContent =
        labels.degraded ?? "Live updates unavailable. Refresh manually.";
      return;
    }
    status.textContent = labels.reconnecting ?? "Reconnecting";
    const delay =
      Math.min(30000, 500 * 2 ** attempts++) * (0.8 + Math.random() * 0.4);
    timer = setTimeout(() => {
      timer = null;
      connect();
    }, delay);
  };
  const connect = () => {
    if (
      !alive ||
      document.hidden ||
      !state ||
      state.phase !== "live" ||
      streamAbort
    )
      return;
    const localGeneration = generation,
      controller = new AbortController();
    status.textContent = labels.connecting ?? "Connecting";
    streamAbort = controller;
    const checkpoint = state.checkpoint;
    void options.transport
      .stream(checkpoint, {
        signal: controller.signal,
        onOpen: () => {
          if (
            alive &&
            !controller.signal.aborted &&
            localGeneration === generation
          )
            status.textContent = labels.live ?? "Live";
        },
        onFrame: (frame) => {
          if (
            !alive ||
            controller.signal.aborted ||
            localGeneration !== generation ||
            !state
          )
            return { status: "stop" };
          const previous = state;
          state = applySyncFrame(state, frame, localGeneration);
          if (state.phase === "revoked") {
            revoke();
            return { status: "stop" };
          }
          if (state.phase === "reset_required") {
            recover();
            return { status: "stop" };
          }
          if (!reserveState(state)) {
            budgetStop();
            return { status: "stop" };
          }
          reconcileSensitive(state);
          if (state !== previous && options.onContentChange) {
            const parsed = validateSyncFrame(frame);
            if (parsed.ok && parsed.value.kind === "delta") {
              try {
                for (const change of parsed.value.changes) {
                  if (change.type === "remove")
                    options.onContentChange({
                      entryId: change.entryId,
                      projectionVersion: null,
                      contentState: "removed",
                    });
                  else if (
                    change.entry.entry.projectionVersion > 1 ||
                    change.entry.entry.contentState !== "visible"
                  )
                    options.onContentChange({
                      entryId: change.entry.entry.id,
                      projectionVersion: change.entry.entry.projectionVersion,
                      contentState: change.entry.entry.contentState,
                    });
                }
              } catch {
                recover();
                return { status: "stop" };
              }
              if (!alive) return { status: "stop" };
            }
          }
          attempts = 0;
          resets = 0;
          status.textContent = labels.live ?? "Live";
          render();
          return {
            status: state === previous ? "duplicate" : "applied",
            checkpoint: state.checkpoint,
          };
        },
      })
      .then(() => {
        if (alive && streamAbort === controller) {
          streamAbort = null;
          retryStream();
        }
      })
      .catch((error) => {
        if (!alive || streamAbort !== controller) return;
        streamAbort = null;
        if (denied(error)) {
          revoke();
          return;
        }
        const code =
          typeof error === "object" && error !== null && "code" in error
            ? error.code
            : undefined;
        if (code === "CONTRACT_INVALID" || code === "CURSOR_EXPIRED") {
          recover();
          return;
        }
        retryStream();
      });
  };
  const reload = async (manual: boolean) => {
    if (!alive) return;
    if (manual) resets = 0;
    const epoch = ++generation;
    cancelStream();
    snapshotAbort?.abort();
    pageAbort?.abort();
    pageAbort = null;
    loadingPage = false;
    refreshing = true;
    refresh.disabled = true;
    older.hidden = latest.hidden = true;
    if (!state) status.textContent = labels.loading ?? "Loading";
    const c = new AbortController();
    snapshotAbort = c;
    try {
      const raw = await options.transport.snapshot(c.signal);
      if (!alive || c.signal.aborted || epoch !== generation) return;
      const result = initializeSync(raw, epoch);
      if (
        !result.ok ||
        result.value.phase !== "live" ||
        !sameScope(result.value.scope, options.scope)
      )
        throw Error("Invalid snapshot");
      if (
        accessVersion !== null &&
        accessVersion !== result.value.accessVersion
      ) {
        revoke();
        return;
      }
      accessVersion = result.value.accessVersion;
      state = result.value;
      if (!reserveState(state)) {
        budgetStop();
        return;
      }
      reconcileSensitive(state);
      if (!notifyObserved(state.baseline)) {
        recover();
        return;
      }
      if (!alive) return;
      attempts = 0;
      render();
      connect();
    } catch (error) {
      if (!alive || c.signal.aborted || epoch !== generation) return;
      if (denied(error)) {
        revoke();
        return;
      }
      status.textContent =
        labels.degraded ?? "Live updates unavailable. Refresh manually.";
      if (manual || !state) destroyRows();
      state = null;
      lease?.replace([], 0);
    } finally {
      if (epoch === generation) {
        refreshing = false;
        refresh.disabled = false;
        if (snapshotAbort === c) snapshotAbort = null;
      }
    }
  };
  const loadOlder = async () => {
    if (
      !alive ||
      refreshing ||
      loadingPage ||
      !state ||
      state.phase !== "live" ||
      !state.nextCursor
    )
      return;
    const cursor = state.nextCursor,
      epoch = generation,
      c = new AbortController();
    pageAbort = c;
    loadingPage = true;
    older.disabled = true;
    try {
      const page = await options.transport.page(cursor, c.signal);
      if (!alive || c.signal.aborted || epoch !== generation || !state) return;
      const previous = state;
      state = applySyncPage(state, page, epoch, cursor);
      if (state.phase === "revoked") {
        revoke();
        return;
      }
      if (state.phase === "reset_required") {
        recover();
        return;
      }
      if (!reserveState(state)) {
        budgetStop();
        return;
      }
      reconcileSensitive(state);
      const priorIds = new Set(
        previous.phase === "live"
          ? previous.baseline.map((item) => item.entry.id)
          : [],
      );
      if (
        !notifyObserved(
          state.baseline.filter((item) => !priorIds.has(item.entry.id)),
        )
      ) {
        recover();
        return;
      }
      if (!alive) return;
      render();
    } catch (error) {
      if (!alive || c.signal.aborted || epoch !== generation) return;
      if (denied(error)) {
        revoke();
        return;
      }
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? error.code
          : undefined;
      if (code === "CURSOR_EXPIRED") {
        recover();
        return;
      }
      status.textContent =
        labels.degraded ?? "Live updates unavailable. Refresh manually.";
    } finally {
      if (epoch === generation && pageAbort === c) {
        loadingPage = false;
        older.disabled = false;
        pageAbort = null;
      }
    }
  };
  refresh.onclick = () => void reload(true);
  latest.onclick = () => void reload(true);
  older.onclick = () => void loadOlder();
  const visibility = () => {
    if (!alive) return;
    if (document.hidden) {
      resumeSnapshot =
        refreshing ||
        !state ||
        state.phase !== "live" ||
        state.generation !== generation;
      cancelStream();
      snapshotAbort?.abort();
      pageAbort?.abort();
      snapshotAbort = null;
      pageAbort = null;
      refreshing = false;
      loadingPage = false;
      older.disabled = false;
      refresh.disabled = false;
    } else if (resumeSnapshot) {
      resumeSnapshot = false;
      void reload(false);
    } else connect();
  };
  document.addEventListener("visibilitychange", visibility);
  void reload(false);
  return Object.freeze({
    refresh: () => {
      if (alive) void reload(true);
    },
    registerSensitive: (item: Disposable, entryId?: string) => {
      if (!alive) {
        item.destroy();
        return () => {};
      }
      sensitive.set(item, entryId);
      return () => sensitive.delete(item);
    },
    destroy: () => {
      if (!alive) {
        wrapper.remove();
        return;
      }
      alive = false;
      generation++;
      cancelStream();
      snapshotAbort?.abort();
      pageAbort?.abort();
      destroyRows();
      clearSensitive();
      state = null;
      accessVersion = null;
      lease?.release();
      options.transport.clear?.();
      options.attachments?.clear?.();
      document.removeEventListener("visibilitychange", visibility);
      wrapper.remove();
    },
  });
}
