import { actionButton, createElement } from "./dom.js";
import { codeOf, sameScope as equalScope, authError as denied } from "./access.js";
import { createEntryNavigation, resolveEntryUrl, type CreateEntryUrl, type NewerOptions, type NewerResult, type EntryTarget, type RevealOptions, type RevealResult } from "@timelinekit/core/controller";
import type { ConversationHistory } from "@timelinekit/core/controller/history";
import type { ReadonlyScope, Audience } from "@timelinekit/core";
import {
  initializeConversation,
  applyConversationFrame,
  applyConversationPage,
  visibleConversation,
  conversationUsage,
  validateConversationPage,
  validateConversationFrame,
  validateReactionCommand,
  validateReactionResult,
  validateMarkReadCommand,
  validateMarkReadResult,
  validateReadMarkerResponse,
  validateReplySubmission,
  validateReplyResult,
  type ConversationSurface,
  type ConversationSnapshot,
  type ConversationPage,
  type ConversationFrame,
  type ConversationState,
  type ReactionCommand,
  type ReactionLookup,
  type ReactionResult,
  type ReactionAggregate,
  type MarkReadCommand,
  type MarkReadLookup,
  type MarkReadResult,
  type ReadMarkerRequest,
  type ReadMarkerResponse,
  type ReplySubmission,
  type ReplyLookup,
  type ReplyResult,
  type SelfRead,
} from "@timelinekit/core/v2/conversation";
import { createRetentionBudget, type RetentionBudget } from "./retention.js";
import type { mountAttachmentComposer, AttachmentComposerTransport } from "./m3.js";
import { resolveEditor, type EditorLoader, type MountEditor } from "./editor-loader.js";
import { renderTimelineEntry } from "./entry-renderer.js";
import { adoptStyles, timeFormat } from "./styles.js";
import type { SyncFrameDecision } from "./sync.js";

export interface ConversationTransport extends ConversationHistory {
  newer?: {
    limit: number;
    load(surface: ConversationSurface, anchorId: string, checkpoint: string, signal: AbortSignal):
      Promise<{ page: ConversationPage; hasNewer: boolean }>;
  };
  snapshot(
    surface: ConversationSurface,
    anchorId: string | null,
    signal: AbortSignal,
    replyId?: string,
    stageView?: (commit: () => void) => void,
  ): Promise<ConversationSnapshot>;
  page(
    surface: ConversationSurface,
    cursor: string,
    signal: AbortSignal,
  ): Promise<ConversationPage>;
  stream(
    surface: ConversationSurface,
    checkpoint: string,
    options: {
      signal: AbortSignal;
      onOpen?(): void;
      onFrame(
        frame: ConversationFrame,
      ): SyncFrameDecision | Promise<SyncFrameDecision>;
    },
  ): Promise<void>;
  reaction(
    command: ReactionCommand,
    signal: AbortSignal,
  ): Promise<ReactionResult>;
  reactionStatus(
    lookup: ReactionLookup,
    signal: AbortSignal,
  ): Promise<ReactionResult>;
  marker(
    request: ReadMarkerRequest,
    signal: AbortSignal,
  ): Promise<ReadMarkerResponse>;
  markRead(
    command: MarkReadCommand,
    signal: AbortSignal,
  ): Promise<MarkReadResult>;
  markReadStatus(
    lookup: MarkReadLookup,
    signal: AbortSignal,
  ): Promise<MarkReadResult>;
  reply(command: ReplySubmission, signal?: AbortSignal): Promise<ReplyResult>;
  replyStatus(lookup: ReplyLookup, signal?: AbortSignal): Promise<ReplyResult>;
  /** Release the view and its streams, retaining unresolved operation identities. */
  closeThread?(surface: Extract<ConversationSurface, { kind: "thread" }>): void;
  clear?(): void;
}
type Labels = Partial<
  Record<
    | "refresh"
    | "older"
    | "latest" | "newer" | "newerEnd" | "newerFailed"
    | "draftBlocked"
    | "unread"
    | "copy" | "copied" | "copyFailed"
    | "jump"
    | "mark"
    | "replies"
    | "editorLoading"
    | "editorRetry"
    | "reply"
    | "check"
    | "retry"
    | "continue"
    | "pending"
    | "unknown"
    | "expired"
    | "rejected"
    | "live"
    | "connecting"
    | "degraded"
    | "reset"
    | "limit"
    | "deleted"
    | "thumbs"
    | "heart"
    | "celebrate"
    | "unreadFrom"
    | "firstUnread"
    | "participants"
    | "internal",
    string
  >
>;
type Handle = { destroy(): void; hasDraft?(): boolean };
type Position = EntryTarget & {
  top: number;
  focus?: WeakRef<HTMLElement>;
  threads: string[];
};
type MoveOptions = RevealOptions & { signal: AbortSignal };
type ReactionOp = {
  command: ReactionCommand;
  status: "pending" | "unknown" | "expired";
  busy: boolean;
};
type ReadOp = {
  targetId: string;
  command: MarkReadCommand;
  status: "pending" | "unknown" | "expired";
  busy: boolean;
};
type Row = {
  li: HTMLLIElement;
  body: HTMLElement;
  reaction: HTMLElement;
  readButton: HTMLButtonElement;
  details: HTMLDetailsElement | null;
  summary: HTMLElement | null;
  threadHost: HTMLElement | null;
  thread: SurfaceHandle | null;
  projection: Handle | null;
  fingerprint: import("@timelinekit/core/v2/sync").SyncEntry | null;
  companion: unknown;
  aggregate: unknown;
  reactionOp: ReactionOp | null;
};
type SurfaceHandle = Handle & {
  advance(options: NewerOptions & { signal: AbortSignal }): Promise<NewerResult>;
  position(): Position | undefined;
  move(target: EntryTarget, options: MoveOptions, restore?: Position): Promise<RevealResult>;
  openThread(rootId: string, audience: Audience, anchorId?: string): boolean;
  navigate(anchor?: string): void;
  disableReply(): void;
};
const equalSurface = (a: ConversationSurface, b: ConversationSurface) =>
  a.kind === b.kind &&
  (a.kind === "main" ||
    (b.kind === "thread" &&
      a.rootId === b.rootId &&
      a.audience === b.audience));
export { createRetentionBudget } from "./retention.js";
export type { RetentionBudget } from "./retention.js";

/** Mount one negotiated main conversation; the returned budget can be shared with search. */
export function mountConversationView(
  container: HTMLElement,
  options: {
    loadEditor?: EditorLoader;
    scope: ReadonlyScope;
    accessVersion: string;
    transport: ConversationTransport;
    attachments(surface: ConversationSurface): AttachmentComposerTransport;
    newOperationId(): string;
    budget?: RetentionBudget;
    labels?: Labels;
    composerLabels?: Parameters<typeof mountAttachmentComposer>[1]["labels"];
    onAccessLost?(): void;
    onContentChange?(change: import("./search.js").SearchChange): void;
    createEntryUrl?: CreateEntryUrl;
    onNavigate?(target: { entryId: string; parentEntryId?: string }): void;
    locale?: string;
    timeZone?: string;
  },
  eager?: MountEditor,
) {
  const entryView = {
    format: timeFormat(options.locale, options.timeZone),
    labels: options.labels,
  };
  const budget = options.budget ?? createRetentionBudget(),
    sensitive = new Map<Handle, string | undefined>();
  let alive = true;
  const labels = options.labels ?? {};
  const disposeSensitive = () => {
    for (const item of sensitive.keys()) {
      try {
        item.destroy();
      } catch {}
    }
    sensitive.clear();
  };
  const disposeEntry = (id: string) => {
    for (const [item, entryId] of sensitive)
      if (entryId === id) {
        sensitive.delete(item);
        try {
          item.destroy();
        } catch {}
      }
  };
  const app = createElement("div", "tkc");
  container.append(app);
  adoptStyles(app);
  let main: SurfaceHandle;
  const historyListeners = new Set<() => void>();
  const historyChanged = () => historyListeners.forEach(listener => listener());
  const latestListeners = new Set<() => void>();
  const navigation = createEntryNavigation<Position>(
    () => main.position(),
    (target, opts, restore) => main.move(target, opts, restore),
    opts => main.advance(opts),
  );
  const revoke = () => {
    if (!alive) return;
    alive = false;
    navigation.reset();
    historyListeners.clear();
    latestListeners.clear();
    main.destroy();
    disposeSensitive();
    options.transport.clear?.();
    app.replaceChildren();
    options.onAccessLost?.();
  };
  const makeSurface = (
    host: HTMLElement,
    surface: ConversationSurface,
    anchorId: string | null,
    defer = false,
  ): SurfaceHandle => {
    let active = true,
      generation = 0,
      surfaceAccess: string | null = null,
      state: ConversationState | null = null,
      streamAbort: AbortController | null = null,
      loadAbort: AbortController | null = null,
      pageAbort: AbortController | null = null,
      timer: ReturnType<typeof setTimeout> | null = null,
      attempts = 0,
      replyEditor: ReturnType<typeof mountAttachmentComposer> | null = null,
      readOp: ReadOp | null = null,
      readBusy = false,
      readOverride: SelfRead | null = null,
      replyDisabled = false,
      threadOrder: string[] = [];
    const lease = budget.lease(),
      rows = new Map<string, Row>(),
      tasks = new Set<AbortController>(),
      reactionOverrides = new Map<string, ReactionAggregate>();
    const shell = createElement("div"),
      controls = createElement("div", "tkc-bar"),
      status = createElement("div", "tkc-st"),
      list = createElement("ol", "tkc-list"),
      composer = createElement("div", "tkc-c");
    status.setAttribute("role", "status");
    const refresh = actionButton(labels.refresh ?? "Refresh");
    const older = actionButton(labels.older ?? "Load older");
    const forward = options.transport.newer;
    const newer = actionButton(labels.newer ?? "Show newer activity");
    newer.hidden = true;
    let atEnd = false;
    const latest = actionButton(labels.latest ?? "Show new content");
    const unread = createElement("span", "tkc-n");
    const jump = actionButton(labels.jump ?? "Jump to unread");
    const readStatus = createElement("span");
    readStatus.setAttribute("role", "status");
    const readCheck = actionButton(labels.check ?? "Check status");
    const readRetry = actionButton(labels.retry ?? "Retry");
    const readContinue = actionButton(labels.continue ?? "Continue");
    controls.append(
      refresh,
      latest,
      older,
      newer,
      unread,
      jump,
      readStatus,
      readCheck,
      readRetry,
      readContinue,
    );
    shell.append(controls, status, list, composer);
    host.append(shell);
    const ctrl = () => {
      const c = new AbortController();
      tasks.add(c);
      return c;
    };
    const release = (c: AbortController) => tasks.delete(c);
    const cancelStream = () => {
      streamAbort?.abort();
      streamAbort = null;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const destroyRow = (row: Row) => {
      row.reactionOp = null;
      if (row.li.dataset.entryId) disposeEntry(row.li.dataset.entryId);
      if (readOp?.targetId === row.li.dataset.entryId) readOp = null;
      row.thread?.destroy();
      row.thread = null;
      row.projection?.destroy();
      row.projection = null;
      row.li.remove();
    };
    const clearRows = () => {
      for (const row of rows.values()) destroyRow(row);
      rows.clear();
      list.replaceChildren();
      threadOrder = [];
    };
    const destroy = () => {
      if (!active) return;
      active = false;
      generation++;
      cancelStream();
      loadAbort?.abort();
      pageAbort?.abort();
      for (const c of tasks) c.abort();
      tasks.clear();
      replyEditor?.destroy();
      replyEditor = null;
      composer.replaceChildren();
      clearRows();
      reactionOverrides.clear();
      readOverride = null;
      readOp = null;
      state = null;
      lease.release();
      shell.remove();
      if (surface.kind === "thread") options.transport.closeThread?.(surface);
    };
    const hardReset = (purgeSensitive = true) => {
      if (!active) return;
      historyChanged();
      if (purgeSensitive) disposeSensitive();
      generation++;
      cancelStream();
      loadAbort?.abort();
      pageAbort?.abort();
      for (const c of tasks) c.abort();
      tasks.clear();
      replyEditor?.destroy();
      replyEditor = null;
      composer.replaceChildren();
      clearRows();
      reactionOverrides.clear();
      readBusy = false;
      readOverride = null;
      readOp = null;
      state = null;
      lease.replace([], 0);
      status.textContent = labels.reset ?? "Updates need a refresh";
      newer.hidden = older.hidden = latest.hidden = true;
    };
    const fail = (error: unknown) => {
      if (active && denied(error)) revoke();
    };
    const reserve = (value: ConversationState) => {
      const usage = conversationUsage(value);
      return lease.replace(
        usage.entryIds,
        usage.bytes +
          new TextEncoder().encode(
            JSON.stringify({
              reactions: [...reactionOverrides.values()],
              read: readOverride,
              readOp,
            }),
          ).byteLength,
      );
    };
    const notifyEntries = (
      entries: readonly import("@timelinekit/core/v2/sync").SyncEntry[],
      snapshot = true,
    ) => {
      for (const item of entries) {
        const e = item.entry;
        if (e.projectionVersion > 1 || e.contentState !== "visible")
          options.onContentChange?.({
            entryId: e.id,
            ...(snapshot && { snapshot: true }),
            projectionVersion: e.projectionVersion,
            contentState: e.contentState,
          });
      }
    };
    const disabled = () => {
      replyDisabled = true;
      replyEditor?.destroy();
      replyEditor = null;
      composer.replaceChildren();
    };
    const statusText = (value: keyof Labels) =>
      labels[value] ?? (value === "expired" ? "Result expired. Refresh to check the current state." : value);
    const ensureReply = (mount = eager) => {
      if (
        !active ||
        surface.kind !== "thread" ||
        !state ||
        state.phase !== "live"
      )
        return;
      const capability = state.threadCapability;
      if (!capability?.reply || replyDisabled) {
        replyEditor?.destroy();
        replyEditor = null;
        composer.replaceChildren();
        if (capability?.rootContentState === "deleted")
          composer.textContent = labels.deleted ?? "This comment was deleted";
        return;
      }
      if (replyEditor) return;
      if (!mount) {
        const load = options.loadEditor;
        if (!load || composer.firstChild) return;
        const button = actionButton(labels.reply ?? "Reply");
        composer.append(button);
        button.onclick = async () => {
          if (button.disabled || !active || button.parentNode !== composer) return;
          const epoch = generation;
          button.disabled = true;
          button.textContent = labels.editorLoading ?? "Loading editor…";
          let start: MountEditor;
          try {
            start = await resolveEditor(load);
          } catch {
            button.disabled = false;
            button.textContent = labels.editorRetry ?? "Retry loading editor";
            return;
          }
          // A reset, closed thread or capability loss detaches the start button.
          if (!active || !alive || button.parentNode !== composer) return;
          const focus = button.matches(":focus") || document.activeElement === document.body;
          button.remove();
          if (generation !== epoch || !composer.closest("details")?.open) {
            ensureReply();
            return;
          }
          ensureReply(start);
          if (focus) replyEditor?.focus();
        };
        return;
      }
      const base = options.attachments(surface);
      const submission = (
        input: Parameters<AttachmentComposerTransport["submit"]>[0],
      ) => {
        const parsed = validateReplySubmission({
          schemaVersion: 2,
          scope: options.scope,
          rootId: surface.rootId,
          ...input,
        });
        if (!parsed.ok) throw Error("Invalid reply");
        return parsed.value;
      };
      const checked = (raw: unknown, id: string) => {
        const result = validateReplyResult(raw);
        if (!result.ok || result.value.submissionId !== id)
          throw Object.assign(Error("Invalid reply result"), {
            code: "VIEW_CHANGED",
          });
        if (
          result.value.status.status === "committed" &&
          (!("scope" in result.value) ||
            !equalScope(result.value.scope, options.scope) ||
            result.value.rootId !== surface.rootId ||
            result.value.audience !== surface.audience ||
            result.value.accessVersion !== surfaceAccess)
        )
          throw Object.assign(Error("Stale reply result"), {
            code: "VIEW_CHANGED",
          });
        return result.value.status;
      };
      replyEditor = mount(composer, {
        scope: options.scope,
        audience: surface.audience,
        accessVersion: options.accessVersion,
        newSubmissionId: options.newOperationId,
        onAccessLost: revoke,
        labels: { ...options.composerLabels, send: labels.reply ?? "Reply" },
        transport: {
          ...base,
          submit: async (input, signal) =>
            checked(
              await options.transport.reply(submission(input), signal),
              input.submissionId,
            ),
          lookup: async (id, signal) =>
            checked(
              await options.transport.replyStatus(
                {
                  schemaVersion: 2,
                  scope: options.scope,
                  rootId: surface.rootId,
                  audience: surface.audience,
                  submissionId: id,
                },
                signal,
              ),
              id,
            ),
        },
      });
    };
    const reactionValue = (id: string) => {
      if (!state || state.phase !== "live") return undefined;
      const current = state.reactions.find((x) => x.targetId === id),
        override = reactionOverrides.get(id);
      return override && (!current || override.revision > current.revision)
        ? override
        : current;
    };
    const readValue = () => {
      if (!state || state.phase !== "live") return undefined;
      return readOverride && readOverride.revision > state.read.revision
        ? readOverride
        : state.read;
    };
    const adopt = (value: ReactionAggregate | SelfRead) => {
      const current = "targetId" in value ? reactionValue(value.targetId) : readValue();
      if (current && value.revision < current.revision) return;
      if (current && value.revision === current.revision &&
          JSON.stringify(current) !== JSON.stringify(value)) {
        hardReset();
        return;
      }
      if ("targetId" in value) reactionOverrides.set(value.targetId, value);
      else readOverride = value;
      if (state?.phase === "live" && !reserve(state)) {
        hardReset();
        status.textContent = labels.limit ?? "Display limit reached";
      }
    };
    // One in-flight command per reaction row, one read marker per surface.
    // A lookup and its retry must retain the same operation and target.
    const runOperation = async (row: Row | null, lookup: boolean) => {
      const op = row ? row.reactionOp : readOp;
      if (!active || !op || op.busy) return;
      op.busy = true;
      op.status = "pending";
      render();
      const c = ctrl();
      try {
        const { command } = op;
        const { operationId } = command;
        const request = { schemaVersion: 2, scope: options.scope, surface, operationId } as const;
        const transport = options.transport;
        let raw: unknown;
        if ("targetId" in command) {
          raw = lookup
            ? await transport.reactionStatus({ ...request, targetId: command.targetId }, c.signal)
            : await transport.reaction(command, c.signal);
        } else {
          raw = lookup
            ? await transport.markReadStatus(request, c.signal)
            : await transport.markRead(command, c.signal);
        }
        if (!active || c.signal.aborted || (row ? row.reactionOp : readOp) !== op) return;
        const parsed = row ? validateReactionResult(raw) : validateMarkReadResult(raw);
        if (!parsed.ok || parsed.value.operationId !== operationId) return revoke();
        const result = parsed.value;
        if (result.status === "committed") {
          if (!equalScope(result.scope, options.scope) || !equalSurface(result.surface, surface) ||
              result.accessVersion !== surfaceAccess ||
              ("targetId" in command && (!("targetId" in result) || result.targetId !== command.targetId)))
            return revoke();
          adopt("aggregate" in result ? result.aggregate : result.read);
        } else if (result.status === "rejected") {
          (row ? status : readStatus).textContent = statusText("rejected");
        } else {
          op.status = result.status;
          return;
        }
        if (row) row.reactionOp = null;
        else readOp = null;
      } catch (e) {
        if (!active || c.signal.aborted) return;
        fail(e);
        if (active) op.status = "unknown";
      } finally {
        release(c);
        if (!c.signal.aborted) op.busy = false;
        if (active && !c.signal.aborted) render();
      }
    };
    const mark = async (targetId: string) => {
      if (!active || readBusy || readOp ||
          rows.get(targetId)?.readButton.hidden !== false)
        return;
      readBusy = true;
      render();
      const c = ctrl();
      try {
        const raw = await options.transport.marker(
          { schemaVersion: 2, scope: options.scope, surface, targetId },
          c.signal,
        );
        if (!active || c.signal.aborted) return;
        const result = validateReadMarkerResponse(raw);
        if (
          !result.ok ||
          !equalScope(result.value.scope, options.scope) ||
          !equalSurface(result.value.surface, surface) ||
          result.value.accessVersion !== surfaceAccess ||
          result.value.targetId !== targetId
        )
          throw Object.assign(Error("Invalid marker"), {
            code: "VIEW_CHANGED",
          });
        if (rows.get(targetId)?.readButton.hidden !== false) return;
        const command = validateMarkReadCommand({
          schemaVersion: 2,
          scope: options.scope,
          surface,
          operationId: options.newOperationId(),
          marker: result.value.marker,
        });
        if (!command.ok) throw Error("Invalid read command");
        readOp = {
          targetId,
          command: command.value,
          status: "pending",
          busy: false,
        };
        void runOperation(null, false);
      } catch (e) {
        if (active && !c.signal.aborted) {
          fail(e);
          readStatus.textContent = statusText("rejected");
        }
      } finally {
        release(c);
        if (!c.signal.aborted) {
          readBusy = false;
          if (active) render();
        }
      }
    };
    const buildReaction = (row: Row, id: string) => {
      const hadFocus = row.reaction.contains(document.activeElement);
      const focused = hadFocus
        ? Array.from(row.reaction.querySelectorAll("button")).indexOf(
            document.activeElement as HTMLButtonElement,
          )
        : -1;
      const aggregate = reactionValue(id);
      row.reaction.replaceChildren();
      if (!aggregate) return;
      for (const value of aggregate.values) {
        const b = actionButton();
        b.textContent = value.count
          ? `${value.emoji} ${value.count}`
          : value.emoji;
        const name =
          value.emoji === "👍"
            ? (labels.thumbs ?? "Thumbs up")
            : value.emoji === "❤️"
              ? (labels.heart ?? "Heart")
              : (labels.celebrate ?? "Celebrate");
        b.setAttribute("aria-label", `${name} ${value.count}`);
        b.setAttribute("aria-pressed", String(value.self));
        b.disabled = !!row.reactionOp;
        b.onclick = () => {
          if (!active || row.reactionOp) return;
          const parsed = validateReactionCommand({
            schemaVersion: 2,
            scope: options.scope,
            surface,
            operationId: options.newOperationId(),
            targetId: id,
            emoji: value.emoji,
            active: !value.self,
          });
          if (!parsed.ok) return;
          row.reactionOp = {
            command: parsed.value,
            status: "pending",
            busy: false,
          };
          void runOperation(row, false);
        };
        row.reaction.append(b);
      }
      if (row.reactionOp) {
        const op = row.reactionOp;
        const span = createElement("span");
        span.setAttribute("role", "status");
        span.textContent = statusText(op.status);
        row.reaction.append(span);
        const add = (name: string, fn: () => void) => {
          const b = actionButton(name);
          b.disabled = op.busy;
          b.onclick = fn;
          row.reaction.append(b);
        };
        if (op.status === "pending" || op.status === "unknown")
          add(labels.check ?? "Check status", () => void runOperation(row, true));
        if (op.status === "unknown")
          add(
            labels.retry ?? "Retry",
            () =>
              void (async () => {
                await runOperation(row, true);
                if (active && row.reactionOp === op && op.status === "unknown")
                  await runOperation(row, false);
              })(),
          );
        if (op.status === "pending")
          add(labels.continue ?? "Continue", () => void runOperation(row, false));
      }
      if (hadFocus) {
        const target =
          row.reaction.querySelectorAll("button")[Math.max(0, focused)];
        if (target && !target.disabled) target.focus();
        else {
          const announcement =
            row.reaction.querySelector<HTMLElement>("[role=status]");
          if (announcement) {
            announcement.tabIndex = -1;
            announcement.focus();
          }
        }
      }
    };
    const targetFor = (entryId: string) => surface.kind === "thread"
      ? { entryId, parentEntryId: surface.rootId }
      : { entryId };
    const renderRow = (
      row: Row,
      item: import("@timelinekit/core/v2/sync").SyncEntry,
      companion:
        | import("@timelinekit/core/v2/edits").EditProjection
        | undefined,
    ) => {
      const e = item.entry;
      row.projection?.destroy();
      row.projection = null;
      row.body.replaceChildren();
      if (
        row.details &&
        (row.li.dataset.audience !== e.audience ||
          row.li.dataset.family !== e.family)
      ) {
        row.thread?.destroy();
        row.thread = null;
        row.details.remove();
        row.details = null;
        row.summary = null;
        row.threadHost = null;
      }
      row.li.dataset.family = e.family;
      row.li.dataset.contentState = e.contentState;
      row.li.dataset.audience = e.audience;
      row.projection = renderTimelineEntry(
        row.body,
        item,
        companion,
        options.scope,
        e.contentState === "visible" &&
          companion?.contentState === "visible" &&
          companion.body.format !== "unsupported"
          ? options.attachments(surface)
          : undefined,
        revoke,
        entryView,
      );
      const url = e.contentState === "visible" && resolveEntryUrl(options.createEntryUrl, targetFor(e.id));
      if (url) {
        const copy = actionButton(labels.copy ?? "Copy link");
        copy.setAttribute("aria-live", "polite");
        copy.onclick = async () => {
          if (!active || !copy.isConnected || !row.body.contains(copy)) return;
          try {
            await navigator.clipboard.writeText(url);
            copy.textContent = labels.copied ?? "Link copied";
          } catch {
            copy.textContent = labels.copyFailed ?? "Copy failed. Retry";
          }
        };
        row.body.append(copy);
      }
      if (e.contentState !== "visible") {
        disposeEntry(e.id);
        row.reactionOp = null;
        if (readOp?.targetId === e.id) readOp = null;
        reactionOverrides.delete(e.id);
        if (row.thread && e.contentState === "deleted")
          row.thread.disableReply();
        else if (row.thread) {
          row.thread.destroy();
          row.thread = null;
        }
        if (e.contentState === "redacted") {
          row.details?.remove();
          row.details = null;
          row.summary = null;
          row.threadHost = null;
        }
      }
    };
    const render = () => {
      if (!active || !state || state.phase !== "live") return;
      const current = visibleConversation(state);
      if (!current) return;
      for (const [id, override] of reactionOverrides) {
        const authoritative = state.reactions.find(
          (value) => value.targetId === id,
        );
        if (
          authoritative &&
          authoritative.revision === override.revision &&
          JSON.stringify(authoritative) !== JSON.stringify(override)
        ) {
          hardReset();
          return;
        }
        if (authoritative && authoritative.revision >= override.revision)
          reactionOverrides.delete(id);
      }
      if (
        readOverride &&
        state.read.revision === readOverride.revision &&
        JSON.stringify(state.read) !== JSON.stringify(readOverride)
      ) {
        hardReset();
        return;
      }
      if (readOverride && state.read.revision >= readOverride.revision)
        readOverride = null;
      const currentRead = readValue() ?? current.read;
      unread.textContent = `${labels.unread ?? "Unread"}: ${currentRead.unread}`;
      unread.dataset.n = String(currentRead.unread);
      jump.hidden = !currentRead.firstUnreadEntryId;
      readCheck.hidden =
        !readOp || !["pending", "unknown"].includes(readOp.status);
      readRetry.hidden = readOp?.status !== "unknown";
      readContinue.hidden = readOp?.status !== "pending";
      if (readOp) readStatus.textContent = statusText(readOp.status);
      older.hidden = current.nextCursor === null;
      newer.hidden = !forward || !Number.isSafeInteger(forward.limit) || forward.limit < 2 || !current.anchorId || atEnd;
      latest.hidden = current.anchorId === null && current.newEntries.length === 0;
      const latestLabel = labels.latest ?? "Show new content";
      latest.textContent = current.newEntries.length
        ? `${latestLabel} (${current.newEntries.length})`
        : latestLabel;
      const byId = new Map(
        current.entries.map((item) => [item.entry.id, item]),
      );
      const order =
        surface.kind === "thread"
          ? [
              ...threadOrder.filter((id) => byId.has(id)),
              ...current.entries
                .map((x) => x.entry.id)
                .filter((id) => !threadOrder.includes(id)),
            ]
          : current.entries.map((x) => x.entry.id);
      // A thread has one read position and lists oldest first, so its unread
      // rows run from the first unread entry on; an unloaded one is older than
      // every row of an unanchored window. Main read positions differ per
      // audience, so only the first unread entry itself is known to be unread.
      const wanted = new Set(order),
        first = currentRead.firstUnreadEntryId,
        at = first ? order.indexOf(first) : -1,
        range = surface.kind === "thread",
        past =
          range &&
          !!first &&
          at < 0 &&
          !current.anchorId &&
          !current.newEntries.some((x) => x.entry.id === first);
      for (const [id, row] of rows)
        if (!wanted.has(id)) {
          const focus = row.li.contains(document.activeElement);
          destroyRow(row);
          rows.delete(id);
          if (focus) {
            shell.tabIndex = -1;
            shell.focus();
          }
        }
      let previous: ChildNode | null = null;
      for (const [index, id] of order.entries()) {
        const item = byId.get(id)!;
        const companion = current.companions.find((x) => x.entryId === id);
        let row = rows.get(id);
        if (!row) {
          const li = createElement("li"),
            body = createElement("div"),
            reaction = createElement("div", "tkc-rx"),
            markButton = actionButton(labels.mark ?? "Mark through here");
          li.dataset.entryId = id;
          markButton.className = "tkc-k";
          markButton.onclick = () => void mark(id);
          li.append(body, reaction, markButton);
          row = {
            li,
            body,
            reaction,
            readButton: markButton,
            details: null,
            summary: null,
            threadHost: null,
            thread: null,
            projection: null,
            fingerprint: null,
            companion: null,
            aggregate: null,
            reactionOp: null,
          };
          rows.set(id, row);
        }
        if (row.fingerprint !== item || row.companion !== companion) {
          renderRow(row, item, companion);
          row.fingerprint = item;
          row.companion = companion;
        }
        const aggregate = reactionValue(id);
        if (row.aggregate !== aggregate || row.reactionOp) {
          buildReaction(row, id);
          // A pending/expired action also changes the buttons without a
          // change to the server aggregate. Rebuild once when it clears.
          row.aggregate = row.reactionOp ? null : aggregate;
        }
        row.readButton.hidden =
          item.entry.family !== "comment" || item.entry.contentState !== "visible";
        row.readButton.disabled = readBusy || !!readOp;
        row.li.toggleAttribute(
          "data-unread",
          // Only visible comments count as unread, as in the host's unread count.
          !row.readButton.hidden &&
            (past || (at >= 0 && (range ? index >= at : index === at))),
        );
        if (index === at)
          row.li.dataset.edge = range
            ? (labels.unreadFrom ?? "Unread from here")
            : (labels.firstUnread ?? "First unread");
        else delete row.li.dataset.edge;
        if (surface.kind === "main" && item.entry.family === "comment") {
          const replySummary = current.summaries.find((x) => x.rootId === id);
          if (
            (replySummary || item.entry.contentState === "visible") &&
            !row.details
          ) {
            const details = createElement("details"),
              summary = createElement("summary"),
              threadHost = createElement("div");
            details.append(summary, threadHost);
            row.li.append(details);
            row.details = details;
            row.summary = summary;
            row.threadHost = threadHost;
            details.addEventListener("toggle", () => {
              if (row!.details !== details || !details.isConnected) return;
              if (!details.open && row!.thread) {
                row!.thread.destroy();
                row!.thread = null;
              }
              if (details.open && !row!.thread) open(row!, id);
            });
          }
          if (row.summary)
            row.summary.textContent = `${labels.replies ?? "Replies"} (${replySummary?.replyCount ?? 0})`;
        }
        const expected: ChildNode | null = previous
          ? previous.nextSibling
          : list.firstChild;
        if (expected !== row.li) list.insertBefore(row.li, expected);
        previous = row.li;
      }
      ensureReply();
    };
    const focusEntry = (entryId: string) => {
      const target = rows.get(entryId)?.li;
      if (!target) return false;
      target.tabIndex = -1;
      target.scrollIntoView({ block: "nearest" });
      target.focus({ preventScroll: true });
      return true;
    };
    list.onkeydown = event => {
      const row = event.target as HTMLElement;
      if (row.parentElement !== list || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const adjacent = event.key === "ArrowUp" ? row.previousElementSibling :
        event.key === "ArrowDown" ? row.nextElementSibling : null;
      if (adjacent && focusEntry((adjacent as HTMLElement).dataset.entryId!)) event.preventDefault();
    };
    const dirty = (except?: string, retained?: readonly import("@timelinekit/core/v2/sync").SyncEntry[]) =>
      [...rows].some(([id, row]) => id !== except && row.thread?.hasDraft?.() &&
        !retained?.some(item => item.entry.id === id)) ||
      [...sensitive.keys()].some(handle => handle.hasDraft?.());
    const start = async (
      anchor: string | null = anchorId, signal?: AbortSignal, replyId?: string, minimum?: number,
    ) => {
      if (!active || !alive) return;
      const epoch = ++generation;
      if (!replyEditor) composer.replaceChildren();
      // Reconcile only receipts already expired when this request started.
      // A late snapshot must not unlock an operation that expired in flight.
      const expiredRead = readOp?.status === "expired" ? readOp : null;
      const expiredRows = [...rows.values()].filter(
        row => row.reactionOp?.status === "expired",
      );
      cancelStream();
      loadAbort?.abort();
      pageAbort?.abort();
      pageAbort = null;
      older.disabled = false;
      const c = new AbortController();
      loadAbort = c;
      const abort = () => {
        c.abort();
        if (alive && active && loadAbort === c) {
          loadAbort = null;
          ensureReply();
          connect();
        }
      };
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort, { once: true });
      status.textContent = labels.connecting ?? "Connecting";
      try {
        // Keep the current stream and paging identity if editing starts during the read.
        let commitView: (() => void) | undefined;
        const snapshot = await options.transport.snapshot(
          surface, anchor, c.signal, replyId, commit => { commitView = commit; },
        );
        if (!active || c.signal.aborted || epoch !== generation) return;
        const result = initializeConversation(snapshot, epoch);
        if (
          !result.ok ||
          result.value.phase !== "live" ||
          !equalScope(result.value.sync.scope, options.scope) ||
          !equalSurface(result.value.surface, surface) ||
          result.value.anchorId !== anchor
        ) {
          hardReset();
          return;
        }
        if (
          (surface.kind === "main" &&
            result.value.sync.accessVersion !== options.accessVersion) ||
          (surface.kind === "thread" &&
            surfaceAccess !== null &&
            result.value.sync.accessVersion !== surfaceAccess)
        ) {
          revoke();
          return;
        }
        if (minimum && !result.value.sync.baseline.some(item =>
          item.entry.id === anchor && item.entry.projectionVersion >= minimum)) {
          hardReset();
          return;
        }
        // A refresh can safely reuse a mounted thread when its root is retained.
        // Direct navigation also checks drafts before fetching.
        if (surface.kind === "main" && state && dirty(undefined, signal ? undefined : result.value.sync.baseline)) {
          connect();
          status.textContent = labels.draftBlocked ?? "Finish your draft before leaving.";
          return "blocked" as const;
        }
        surfaceAccess = result.value.sync.accessVersion;
        if (!reserve(result.value)) {
          // The transport has not committed the replacement cursor yet.
          if (state) connect();
          notifyEntries(result.value.sync.baseline);
          if (active)
            status.textContent = labels.limit ?? "Display limit reached";
          return;
        }
        commitView?.();
        atEnd = false;
        state = result.value;
        if (expiredRead && readOp === expiredRead) {
          readOp = null;
          readStatus.textContent = "";
        }
        for (const row of expiredRows) row.reactionOp = null;
        notifyEntries(result.value.sync.baseline);
        if (
          !active ||
          c.signal.aborted ||
          epoch !== generation ||
          state !== result.value
        )
          return;
        threadOrder =
          surface.kind === "thread"
            ? result.value.sync.baseline.map((x) => x.entry.id)
            : [];
        attempts = 0;
        render();
        if (
          !active ||
          c.signal.aborted ||
          epoch !== generation ||
          state !== result.value
        )
          return;
        if (!signal && result.value.anchorId) focusEntry(result.value.anchorId);
        connect();
        return "ready" as const;
      } catch (e) {
        if (!active || c.signal.aborted || epoch !== generation) return;
        if (anchor && typeof e === "object" && e && "targetUnavailable" in e && e.targetUnavailable === true) {
          connect();
          return "unavailable" as const;
        }
        fail(e);
        if (active && codeOf(e) === "CONTRACT_INVALID") {
          hardReset();
          return;
        }
        if (active) {
          status.textContent =
            labels.degraded ?? "Live updates unavailable. Refresh manually.";
          if (state?.phase === "live") connect();
        }
      } finally {
        signal?.removeEventListener("abort", abort);
        if (loadAbort === c) loadAbort = null;
      }
    };
    const connect = () => {
      if (
        !active ||
        document.hidden ||
        !state ||
        state.phase !== "live" ||
        streamAbort
      )
        return;
      const epoch = generation,
        c = new AbortController();
      streamAbort = c;
      status.textContent = labels.connecting ?? "Connecting";
      void options.transport
        .stream(surface, state.sync.checkpoint, {
          signal: c.signal,
          onOpen: () => {
            if (active && !c.signal.aborted && epoch === generation &&
                status.textContent === (labels.connecting ?? "Connecting"))
              status.textContent = labels.live ?? "Live";
          },
          onFrame: (frame) => {
            if (!active || c.signal.aborted || epoch !== generation || !state)
              return { status: "stop" };
            const before = state;
            const next = applyConversationFrame(state, frame, state.generation);
            if (next.phase === "revoked") {
              revoke();
              return { status: "stop" };
            }
            if (next.phase !== "live") {
              hardReset();
              return { status: "stop" };
            }
            const retained = reserve(next);
            const parsed = (options.onContentChange || historyListeners.size) && (!retained || before !== next)
              ? validateConversationFrame(frame) : undefined;
            if (retained) state = next;
            else hardReset();
            if (parsed?.ok && parsed.value.kind === "conversation_delta") {
              if (parsed.value.changes.length || parsed.value.summaries.length) historyChanged();
              for (const change of parsed.value.changes) {
                if (change.type === "remove")
                  options.onContentChange?.({
                    entryId: change.entryId,
                    projectionVersion: null,
                    contentState: "removed",
                  });
                else if (retained || change.entry.entry.contentState !== "visible")
                  notifyEntries([change.entry], false);
              }
            }
            if (!retained) {
              if (active) status.textContent = labels.limit ?? "Display limit reached";
              return { status: "stop" };
            }
            if (
              !active ||
              c.signal.aborted ||
              epoch !== generation ||
              state !== next
            )
              return { status: "stop" };
            for (const change of next.sync.overlay)
              if (change.type === "remove") {
                const row = rows.get(change.entryId);
                if (row) {
                  destroyRow(row);
                  rows.delete(change.entryId);
                }
              }
            attempts = 0;
            render();
            return {
              status: before === next ? "duplicate" : "applied",
              checkpoint: next.sync.checkpoint,
            };
          },
        })
        .then(() => {
          if (active && streamAbort === c) {
            streamAbort = null;
            reconnect();
          }
        })
        .catch((e) => {
          if (!active || streamAbort !== c) return;
          streamAbort = null;
          if (denied(e)) {
            revoke();
            return;
          }
          if (codeOf(e) === "CONTRACT_INVALID") {
            hardReset();
            return;
          }
          reconnect();
        });
    };
    const reconnect = () => {
      if (!active || document.hidden || !state || state.phase !== "live")
        return;
      if (attempts >= 6) {
        status.textContent =
          labels.degraded ?? "Live updates unavailable. Refresh manually.";
        return;
      }
      const delay =
        Math.min(30000, 500 * 2 ** attempts++) * (0.8 + Math.random() * 0.4);
      timer = setTimeout(() => {
        timer = null;
        connect();
      }, delay);
    };
    const olderPage = async () => {
      if (
        !active ||
        !state ||
        state.phase !== "live" ||
        !state.sync.nextCursor ||
        pageAbort ||
        loadAbort
      )
        return;
      const cursor = state.sync.nextCursor,
        epoch = generation,
        c = new AbortController();
      pageAbort = c;
      older.disabled = true;
      try {
        const raw = await options.transport.page(surface, cursor, c.signal);
        if (!active || c.signal.aborted || epoch !== generation || !state)
          return;
        const parsed = validateConversationPage(raw);
        if (!parsed.ok) throw Error("Invalid page");
        const before = new Set(
          visibleConversation(state)?.entries.map((x) => x.entry.id) ?? [],
        );
        const next = applyConversationPage(
          state,
          parsed.value,
          state.generation,
          cursor,
        );
        if (next.phase === "revoked") {
          revoke();
          return;
        }
        if (next.phase !== "live" && next.reason !== "overflow") {
          hardReset();
          return;
        }
        // Paging is speculative. A local limit must not evict the accepted
        // window, its draft, or a command awaiting reconciliation.
        if (next.phase !== "live" || !reserve(next)) {
          notifyEntries(
            parsed.value.page.page.entries.filter(
              (item) => item.entry.contentState !== "visible",
            ),
          );
          if (active)
            status.textContent = labels.limit ?? "Display limit reached";
          return;
        }
        state = next;
        notifyEntries(
          parsed.value.page.page.entries.filter(
            (item) => !before.has(item.entry.id),
          ),
        );
        if (surface.kind === "thread") {
          const added = parsed.value.page.page.entries
            .map((x) => x.entry.id)
            .filter((id) => !before.has(id));
          threadOrder = [...added, ...threadOrder];
        }
        render();
      } catch (e) {
        if (active && !c.signal.aborted) {
          fail(e);
          if (active && codeOf(e) === "CURSOR_EXPIRED") {
            hardReset();
            void start(null);
          } else if (active)
            status.textContent =
              labels.degraded ?? "Unable to load older items";
        }
      } finally {
        if (pageAbort === c) {
          pageAbort = null;
          older.disabled = false;
        }
      }
    };
    refresh.onclick = latest.onclick = async () => {
      historyChanged();
      if (await start(null) !== "ready" || !active || surface.kind !== "main") return;
      navigation.reset();
      for (const listener of latestListeners) listener();
    };
    older.onclick = () => void olderPage();
    jump.onclick = () => {
      const entryId = readValue()?.firstUnreadEntryId;
      if (!entryId) return;
      if (options.onNavigate) options.onNavigate(targetFor(entryId));
      else if (!focusEntry(entryId)) void start(entryId);
    };
    readCheck.onclick = () => void runOperation(null, true);
    readContinue.onclick = () => void runOperation(null, false);
    readRetry.onclick = () => {
      const op = readOp;
      if (!op || op.status !== "unknown") return;
      void (async () => {
        await runOperation(null, true);
        if (active && readOp === op && op.status === "unknown")
          await runOperation(null, false);
      })();
    };
    const visibility = () => {
      if (document.hidden) {
        cancelStream();
        loadAbort?.abort();
        pageAbort?.abort();
        pageAbort = null;
        older.disabled = false;
        for (const task of tasks) task.abort();
        tasks.clear();
        readBusy = false;
        if (readOp?.busy) {
          readOp.busy = false;
          readOp.status = "unknown";
        }
        for (const row of rows.values())
          if (row.reactionOp?.busy) {
            row.reactionOp.busy = false;
            row.reactionOp.status = "unknown";
          }
        render();
      } else if (state?.phase === "live") connect();
      else void start();
    };
    document.addEventListener("visibilitychange", visibility);
    // Native disclosure, legacy openThread and direct navigation share one limit.
    const open = (row: Row, id: string, anchor?: string, defer = false) => {
      if (!row.details || !row.threadHost || row.li.dataset.contentState === "redacted")
        return null;
      if (!row.thread && [...rows.values()].filter(item => item.thread).length >= 3) {
        row.details.open = false;
        status.textContent = labels.limit ?? "Close a thread before opening another";
        return null;
      }
      row.details.open = true;
      if (!row.thread) {
        row.thread = makeSurface(row.threadHost, {
          kind: "thread", rootId: id, audience: row.li.dataset.audience as Audience,
        }, anchor ?? null, defer);
        if (row.li.dataset.contentState === "deleted") row.thread.disableReply();
      } else if (!defer) row.thread.navigate(anchor);
      return row.thread;
    };
    const scroller = () => {
      for (let node: HTMLElement | null = app; node; node = node.parentElement ??
        ((node.getRootNode() as ShadowRoot).host as HTMLElement | null)) {
        if (/(auto|scroll)/.test(getComputedStyle(node).overflowY) && node.scrollHeight > node.clientHeight)
          return node;
      }
      return document.documentElement;
    };
    const edge = (node: HTMLElement) =>
      node === document.documentElement ? 0 : node.getBoundingClientRect().top;
    const position = (): Position | undefined => {
      const threads = [...rows].filter(([, row]) => row.thread).map(([id]) => id);
      const focus = (app.getRootNode() as Document | ShadowRoot).activeElement;
      const offset = edge(scroller());
      let first: Position | undefined;
      for (const li of list.children) {
        const entryId = (li as HTMLElement).dataset.entryId!;
        const row = rows.get(entryId);
        if (!row || row.li.dataset.contentState !== "visible") continue;
        const { top, bottom } = li.getBoundingClientRect();
        const point = { entryId, top: top - offset, threads,
          ...(focus instanceof HTMLElement && focus !== document.body ? { focus: new WeakRef(focus) } : {}) };
        first ??= point;
        if (bottom > offset) return point;
      }
      return first;
    };
    const restoreThreads = (position: Position) => {
      for (const [id, row] of rows) {
        if (!row.details) continue;
        if (position.threads.includes(id)) {
          if (!row.thread) open(row, id);
        } else {
          row.details.open = false;
          row.thread?.destroy();
          row.thread = null;
        }
      }
    };
    const move = async (
      target: EntryTarget, opts: MoveOptions, restore?: Position,
    ): Promise<RevealResult> => {
      const { entryId, parentEntryId, projectionVersion } = target;
      const parent = surface.kind === "main" && parentEntryId;
      const id = parent || entryId;
      if (!active || opts.signal.aborted) return { status: "cancelled" };
      const version = () => rows.get(id)?.fingerprint?.entry.projectionVersion ?? 0;
      let row = rows.get(id);
      if (!restore && row && row.li.dataset.contentState !== "visible" &&
          !(parent && row.li.dataset.contentState === "deleted")) return { status: "unavailable" };
      const needsPage = opts.revalidate || !row || !!restore || (!parent && version() < (projectionVersion ?? 0));
      if (surface.kind === "main" && dirty(needsPage ? undefined : parentEntryId))
        return { status: "blocked" };
      if (needsPage) {
        const epoch = generation + 1;
        const result = await start(id, opts.signal, parent ? entryId : undefined, parent ? undefined : projectionVersion);
        if (!alive) return { status: "unavailable" };
        if (!active || opts.signal.aborted || generation !== epoch) return { status: "cancelled" };
        if (result === "unavailable" && surface.kind === "main") {
          // An initial deep link may have superseded the first page. A lost
          // return point also needs a fresh, authorized unanchored list.
          if (restore) {
            const latest = await start(null, opts.signal);
            if (opts.signal.aborted || !active || generation !== epoch + 1) return { status: "cancelled" };
            if (latest !== "ready") return { status: latest ?? "failed" };
            restoreThreads(restore);
            app.querySelector(".tkc-target")?.classList.remove("tkc-target");
            shell.tabIndex = -1;
            shell.focus();
          } else if (!state) void start(null);
        }
        if (result !== "ready") return { status: result ?? "failed" };
        row = rows.get(id);
      }
      if (!row || !row.li.isConnected || row.li.dataset.contentState === "redacted")
        return { status: "unavailable" };
      if (parent) {
        if (!row.details || !row.threadHost) return { status: "unavailable" };
        const existing = row.thread;
        const thread = open(row, parent, entryId, true);
        if (!thread) return { status: "blocked" };
        if (existing) return thread.move(target, opts);
        // Cancel synchronously before a successor can adopt this provisional
        // thread. A thread opened by the user is never rolled back here.
        const rollback = () => {
          if (row.thread !== thread) return;
          row.thread = null;
          row.details!.open = false;
          thread.destroy();
        };
        opts.signal.addEventListener("abort", rollback, { once: true });
        try {
          const result = await thread.move(target, opts);
          if (result.status !== "shown") rollback();
          return result;
        } finally {
          opts.signal.removeEventListener("abort", rollback);
        }
      }
      if (row.li.dataset.contentState !== "visible") return { status: "unavailable" };
      if (projectionVersion && version() < projectionVersion) return { status: "failed" };
      if (restore) restoreThreads(restore);
      const li = row.li;
      app.querySelector(".tkc-target")?.classList.remove("tkc-target");
      if (!restore && opts.highlight !== false) li.classList.add("tkc-target");
      li.tabIndex = -1;
      li.scrollIntoView({ block: "nearest", behavior: "instant" });
      if (restore) {
        const node = scroller();
        node.scrollBy({ top: li.getBoundingClientRect().top - edge(node) - restore.top, behavior: "instant" });
      }
      const focus = restore?.focus?.deref();
      if (opts.focus !== false && !replyEditor?.hasDraft() && !opts.signal.aborted)
        (focus?.isConnected ? focus : li).focus({ preventScroll: true });
      return { status: "shown", changed: !!projectionVersion && version() > projectionVersion };
    };
    const advance: SurfaceHandle["advance"] = async ({ signal, parentEntryId }) => {
      if (!active || signal.aborted) return { status: "cancelled" };
      if (parentEntryId && surface.kind === "main") {
        const child = rows.get(parentEntryId)?.thread;
        return child ? child.advance({ signal }) : { status: "unavailable" };
      }
      if (!forward || !Number.isSafeInteger(forward.limit) || forward.limit < 2) return { status: "unsupported" };
      if (atEnd) return { status: "end" };
      if (pageAbort || loadAbort || readOp || readBusy) return { status: "blocked" };
      if (state?.phase !== "live" || !state.anchorId) return { status: "unavailable" };
      const base = state;
      const thread = surface.kind === "thread";
      const id = (thread ? list.lastElementChild : list.firstElementChild)?.getAttribute("data-entry-id");
      if (!id || rows.get(id)?.li.dataset.contentState !== "visible") return { status: "unavailable" };
      const blocked = () => dirty(id) || readOp || readBusy || [...rows.values()].some(row => row.reactionOp);
      if (blocked()) {
        status.textContent = labels.draftBlocked ?? "Finish your draft before leaving.";
        return { status: "blocked" };
      }
      const c = new AbortController();
      pageAbort = c;
      newer.disabled = true;
      const cancel = () => {
        c.abort();
        if (pageAbort === c) {
          pageAbort = null;
          newer.disabled = false;
        }
      };
      signal.addEventListener("abort", cancel, { once: true });
      const stale = () => !active || c.signal.aborted || state !== base;
      try {
        const reply = await forward.load(surface, id, base.sync.checkpoint, c.signal);
        if (stale()) return { status: "cancelled" };
        const next = applyConversationPage(base, reply.page, base.generation,
          { newerFrom: id, limit: forward.limit, hasNewer: reply.hasNewer });
        if (next.phase === "revoked") {
          revoke();
          return { status: "unavailable" };
        }
        if (next.phase !== "live") throw Error();
        if (blocked()) return { status: "blocked" };
        if (next === base) {
          if (!replyEditor?.hasDraft()) focusEntry(id);
          atEnd = newer.hidden = true;
          status.textContent = labels.newerEnd ?? "No newer activity.";
          return { status: "end" };
        }
        if (!reserve(next)) {
          status.textContent = labels.limit ?? "Display limit reached";
          return { status: "blocked" };
        }
        state = next;
        atEnd = !reply.hasNewer;
        if (thread) threadOrder = next.sync.baseline.map(item => item.entry.id);
        render();
        notifyEntries(next.sync.baseline);
        if (!active || c.signal.aborted || state !== next) return { status: "cancelled" };
        if (!replyEditor?.hasDraft() && !rows.get(id)?.thread?.hasDraft?.()) focusEntry(id);
        status.textContent = atEnd ? labels.newerEnd ?? "No newer activity." : "";
        return { status: "shown", changed: false };
      } catch (error) {
        if (stale()) return { status: "cancelled" };
        fail(error);
        if (active) status.textContent = labels.newerFailed ?? "Unable to continue. Refresh the timeline.";
        return { status: !active || (error as {targetUnavailable?: boolean})?.targetUnavailable ? "unavailable" : "failed" };
      } finally {
        signal.removeEventListener("abort", cancel);
        if (pageAbort === c) pageAbort = null;
        if (!pageAbort) newer.disabled = false;
      }
    };
    newer.onclick = () => void navigation.showNewer(surface.kind === "thread" ? { parentEntryId: surface.rootId } : {});
    const originalDestroy = destroy;
    if (!defer) void start();
    return Object.freeze({
      position, move, advance,
      hasDraft: () => !!replyEditor?.hasDraft(),
      destroy: () => {
        document.removeEventListener("visibilitychange", visibility);
        originalDestroy();
      },
      disableReply: disabled,
      navigate: (anchor) => {
        if (anchor && !loadAbort && focusEntry(anchor)) return;
        void start(anchor ?? null);
      },
      openThread: (rootId: string, audience: Audience, anchor?: string) => {
        const row = rows.get(rootId);
        return row?.li.dataset.audience === audience && !!open(row, rootId, anchor);
      },
    });
  };
  main = makeSurface(app, { kind: "main" }, null);
  return Object.freeze({
    budget,
    onHistoryChange(listener: () => void) {
      if (alive) historyListeners.add(listener);
      return () => historyListeners.delete(listener);
    },
    onLatest(listener: () => void) {
      if (alive) latestListeners.add(listener);
      return () => latestListeners.delete(listener);
    },
    revealEntry: navigation.revealEntry,
    showNewer: navigation.showNewer,
    restorePosition: navigation.restorePosition,
    openThread: (rootId: string, audience: Audience, anchorId?: string) =>
      alive && main.openThread(rootId, audience, anchorId),
    registerSensitive: (handle: Handle, entryId?: string) => {
      if (!alive) {
        handle.destroy();
        return () => {};
      }
      sensitive.set(handle, entryId);
      return () => sensitive.delete(handle);
    },
    revokeAccess: revoke,
    updateAccessVersion: (version: string) => {
      if (version !== options.accessVersion) revoke();
    },
    destroy: () => {
      if (!alive) {
        app.remove();
        return;
      }
      alive = false;
      navigation.reset();
      historyListeners.clear();
      latestListeners.clear();
      main.destroy();
      disposeSensitive();
      options.transport.clear?.();
      app.remove();
    },
  });
}
