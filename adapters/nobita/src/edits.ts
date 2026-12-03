import {
  validateV2OperationResult,
  type V2OperationResult,
} from "@timelinekit/core/v2";
import {
  validateEditCommand,
  validateEditProjection,
  type EditCommand,
  type EditProjection,
  type EditAttachment,
} from "@timelinekit/core/v2/edits";
import type { ReadonlyScope } from "@timelinekit/core";
import { adoptRootStyles } from "./styles.js";
import {
  mountAttachmentComposer,
  mountAttachmentProjection,
  type AttachmentComposerTransport,
} from "./m3.js";

type EditRequest =
  | Omit<Extract<EditCommand, { action: "edit" }>, "schemaVersion" | "scope">
  | Omit<Extract<EditCommand, { action: "delete" }>, "schemaVersion" | "scope">;
export interface EditTransport {
  projection(entryId: string, signal?: AbortSignal): Promise<EditProjection>;
  submit(
    command: EditRequest,
    signal?: AbortSignal,
  ): Promise<V2OperationResult>;
  lookup(
    operationId: string,
    targetId: string,
    signal?: AbortSignal,
  ): Promise<V2OperationResult>;
  clear?(): void;
}
const sameScope = (a: ReadonlyScope, b: ReadonlyScope) =>
  a.tenantId === b.tenantId &&
  a.subject.type === b.subject.type &&
  a.subject.id === b.subject.id;
const accessError = (e: unknown) =>
  typeof e === "object" &&
  e !== null &&
  "code" in e &&
  [
    "SESSION_EXPIRED",
    "ACCESS_DENIED",
    "VIEW_CHANGED",
    "FORBIDDEN",
    "UNAUTHENTICATED",
  ].includes(String(e.code));
let dialogCounter = 0;
/** A single inline view, bound to one viewer, scope, target and access generation. */
export function mountEditView(
  container: HTMLElement,
  options: {
    scope: ReadonlyScope;
    accessVersion: string;
    projection: unknown;
    transport: EditTransport;
    attachments: AttachmentComposerTransport;
    newOperationId(): string;
    onAccessLost?(): void;
    onRemoved?(): void;
    labels?: Partial<
      Record<
        | "edit"
        | "delete"
        | "save"
        | "cancel"
        | "confirm"
        | "reason"
        | "check"
        | "retry"
        | "continue"
        | "reedit"
        | "current"
        | "draft"
        | "edited"
        | "conflict"
        | "unchanged"
        | "invalid"
        | "pending"
        | "unknown"
        | "expired"
        | "rejected"
        | "committed"
        | "verify"
        | "invalidOperation",
        string
      >
    >;
  },
) {
  const parsed = validateEditProjection(options.projection);
  if (
    !parsed.ok ||
    !sameScope(parsed.value.scope, options.scope) ||
    parsed.value.accessVersion !== options.accessVersion
  )
    throw Error("Invalid edit projection");
  let current: EditProjection = parsed.value,
    alive = true,
    busy = false,
    state = "idle",
    editMode = false,
    editor: ReturnType<typeof mountAttachmentComposer> | null = null,
    view: ReturnType<typeof mountAttachmentProjection> | null = null,
    pending: EditCommand | null = null,
    request: EditRequest | null = null,
    selected: EditAttachment[] = [],
    conflictCurrent: EditProjection | null = null,
    committedRevision: string | null = null,
    committedProjectionVersion = 0,
    committedDelete = false;
  const tasks = new Set<AbortController>(),
    labels = options.labels ?? {};
  const id = ++dialogCounter;
  const root = document.createElement("div"),
    display = document.createElement("div"),
    editArea = document.createElement("div"),
    controls = document.createElement("div"),
    status = document.createElement("div");
  status.setAttribute("role", "status");
  const edit = document.createElement("button");
  edit.type = "button";
  edit.textContent = labels.edit ?? "Edit";
  const del = document.createElement("button");
  del.type = "button";
  del.textContent = labels.delete ?? "Delete";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = labels.cancel ?? "Cancel";
  const check = document.createElement("button");
  check.type = "button";
  check.textContent = labels.check ?? "Check status";
  const retry = document.createElement("button");
  retry.type = "button";
  retry.textContent = labels.retry ?? "Retry";
  const resume = document.createElement("button");
  resume.type = "button";
  resume.textContent = labels.continue ?? "Continue";
  const verify = document.createElement("button");
  verify.type = "button";
  verify.textContent = labels.verify ?? "Verify saved result";
  const reedit = document.createElement("button");
  reedit.type = "button";
  reedit.textContent = labels.reedit ?? "Re-edit";
  const comparison = document.createElement("div");
  controls.append(edit, del, cancel, check, retry, resume, verify, reedit);
  root.append(display, editArea, comparison, controls, status);
  container.append(root);
  const dialog = document.createElement("dialog");
  dialog.className = "timeline-edit-delete";
  const heading = document.createElement("h1");
  heading.id = `timeline-delete-${id}`;
  heading.textContent = "Delete this comment?";
  dialog.setAttribute("aria-labelledby", heading.id);
  const form = document.createElement("form");
  form.method = "dialog";
  const reasonLabel = document.createElement("label");
  reasonLabel.textContent = labels.reason ?? "Reason";
  const reason = document.createElement("textarea");
  reasonLabel.append(reason);
  const no = document.createElement("button");
  no.value = "cancel";
  no.textContent = labels.cancel ?? "Cancel";
  no.autofocus = true;
  no.formNoValidate = true;
  const yes = document.createElement("button");
  yes.value = "delete";
  yes.textContent = labels.confirm ?? "Delete";
  form.append(reasonLabel, no, yes);
  dialog.append(heading, form);
  root.append(dialog);
  // Adopted on first open, when the dialog is connected to its final root.
  let unstyle: (() => void) | null = null;
  const ctrl = () => {
    const c = new AbortController();
    tasks.add(c);
    return c;
  };
  const release = (c: AbortController) => tasks.delete(c);
  const revoke = (notify: boolean) => {
    if (!alive) return;
    alive = false;
    for (const c of tasks) c.abort();
    tasks.clear();
    editor?.destroy();
    editor = null;
    view?.destroy();
    view = null;
    pending = null;
    request = null;
    committedRevision = null;
    committedProjectionVersion = 0;
    selected = [];
    conflictCurrent = null;
    options.transport.clear?.();
    options.attachments.clear?.();
    if (dialog.open) dialog.close();
    unstyle?.();
    root.remove();
    if (notify) options.onAccessLost?.();
  };
  const fail = (e: unknown) => {
    if (alive && accessError(e)) revoke(true);
  };
  const sameEditableFormat = (a: EditProjection, b: EditProjection) =>
    a.contentState === "visible" &&
    b.contentState === "visible" &&
    a.body.format === b.body.format &&
    (a.body.format !== "structured" ||
      (b.body.format === "structured" &&
        a.body.codec === b.body.codec &&
        a.body.formatVersion === b.body.formatVersion));
  const updateButtons = () => {
    const visible = current.contentState === "visible";
    const locked =
      busy ||
      ["pending", "unknown", "expired", "conflict", "verifying"].includes(
        state,
      );
    edit.hidden = !visible || !current.capabilities.edit || editMode || locked;
    del.hidden = !visible || !current.capabilities.delete || editMode || locked;
    cancel.hidden = !editMode || locked;
    check.hidden = state !== "pending" && state !== "unknown";
    retry.hidden = state !== "unknown";
    resume.hidden = state !== "pending";
    verify.hidden = state !== "verifying" || busy;
    reedit.hidden =
      state !== "conflict" ||
      !conflictCurrent ||
      conflictCurrent.contentState !== "visible" ||
      !(pending?.action === "delete"
        ? conflictCurrent.capabilities.delete
        : conflictCurrent.capabilities.edit &&
          sameEditableFormat(current, conflictCurrent));
    editor?.setLocked(locked);
    for (const button of existingList.querySelectorAll("button"))
      button.disabled = locked;
  };
  const render = () => {
    view?.destroy();
    view = null;
    display.replaceChildren();
    if (current.contentState !== "visible") {
      display.textContent = current.contentState;
      updateButtons();
      return;
    }
    if (current.body.format === "unsupported") {
      const text = document.createElement("p");
      text.textContent = current.body.plainText;
      display.append(text);
    } else {
      view = mountAttachmentProjection(display, {
        scope: options.scope,
        accessVersion: options.accessVersion,
        projection: {
          schemaVersion: 2,
          scope: current.scope,
          entryId: current.entryId,
          accessVersion: current.accessVersion,
          body: current.body,
          attachments: current.attachments,
          mentions: current.mentions,
        },
        transport: options.attachments,
        onAccessLost: () => revoke(true),
      });
    }
    if (current.editedAt) {
      const mark = document.createElement("time");
      mark.dateTime = current.editedAt;
      mark.textContent = `${labels.edited ?? "Edited"} ${current.editedAt}`;
      display.append(mark);
    }
    updateButtons();
  };
  const validateProjection = (value: unknown) => {
    const v = validateEditProjection(value);
    if (
      !v.ok ||
      !sameScope(v.value.scope, options.scope) ||
      v.value.entryId !== current.entryId
    )
      throw Error("Invalid projection");
    if (v.value.accessVersion !== options.accessVersion) {
      revoke(true);
      return null;
    }
    return v.value;
  };
  const refresh = async () => {
    const c = ctrl();
    try {
      const result = validateProjection(
        await options.transport.projection(current.entryId, c.signal),
      );
      return alive ? result : null;
    } catch (e) {
      fail(e);
      return null;
    } finally {
      release(c);
    }
  };
  const existingList = document.createElement("ul");
  const renderExisting = () => {
    existingList.replaceChildren();
    for (const item of selected) {
      if (item.kind !== "existing") continue;
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.textContent = item.name;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "Remove";
      remove.disabled = state !== "idle";
      remove.onclick = () => {
        if (!alive || state !== "idle") return;
        selected = selected.filter((x) => x !== item);
        renderExisting();
      };
      li.append(name, remove);
      existingList.append(li);
    }
  };
  const begin = () => {
    if (
      !alive ||
      current.contentState !== "visible" ||
      !current.capabilities.edit ||
      current.body.format === "unsupported"
    )
      return;
    editMode = true;
    selected = current.attachments.map((a) => ({ kind: "existing", ...a }));
    editArea.replaceChildren(existingList);
    renderExisting();
    editor = mountAttachmentComposer(editArea, {
      scope: options.scope,
      audience: current.audience,
      accessVersion: options.accessVersion,
      transport: options.attachments,
      newSubmissionId: options.newOperationId,
      labels: { send: labels.save ?? "Save" },
      onAccessLost: () => revoke(true),
      draft: {
        body: current.body,
        mentions: current.mentions,
        existingFiles: () => selected,
        save: (draft) => {
          if (
            !alive ||
            !editor ||
            !editMode ||
            state !== "idle" ||
            current.contentState !== "visible"
          )
            return;
          const attachments: EditAttachment[] = [
            ...selected,
            ...draft.uploads.map((upload) => ({
              kind: "upload" as const,
              ...upload,
            })),
          ];
          const result = validateEditCommand({
            schemaVersion: 2,
            scope: options.scope,
            operationId: options.newOperationId(),
            targetId: current.entryId,
            expectedWriteRevision: current.writeRevision,
            audience: current.audience,
            action: "edit",
            body: draft.body,
            attachments,
            mentions: draft.mentions,
          });
          if (!result.ok) {
            status.textContent = labels.invalid ?? "Invalid draft";
            return;
          }
          const baseline =
            current.body.format === "unsupported"
              ? null
              : JSON.stringify({
                  body: current.body,
                  attachments: current.attachments,
                  mentions: current.mentions,
                });
          const comparable = JSON.stringify({
            body: result.value.action === "edit" ? result.value.body : null,
            attachments: attachments
              .filter((x) => x.kind === "existing")
              .map(({ kind, ...a }) => a),
            mentions: draft.mentions,
          });
          if (!draft.uploads.length && baseline === comparable) {
            status.textContent = labels.unchanged ?? "No changes";
            return;
          }
          setCommand(result.value);
          void run(false);
        },
      },
    });
    updateButtons();
    editor.focus();
  };
  const setCommand = (command: EditCommand) => {
    pending = command;
    const { schemaVersion: _, scope: __, ...rest } = command;
    request = Object.freeze(rest) as EditRequest;
  };
  const verifyProjection = async () => {
    const next = await refresh();
    if (!alive) return;
    const version = next?.projectionVersion;
    const newer = version !== undefined && version > committedProjectionVersion;
    if (
      !next ||
      (version !== undefined && version < committedProjectionVersion) ||
      (next.contentState === "visible" &&
        (committedDelete || (!newer && next.writeRevision !== committedRevision)))
    ) {
      state = "verifying";
      status.textContent =
        labels.verify ?? "Saved, but current content could not be verified.";
      return;
    }
    const restoreFocus =
      document.activeElement !== null && root.contains(document.activeElement);
    current = next;
    committedRevision = null;
    committedProjectionVersion = 0;
    state = "idle";
    status.textContent = labels.committed ?? "Saved";
    render();
    if (current.contentState !== "visible") {
      if (options.onRemoved) options.onRemoved();
      else {
        root.tabIndex = -1;
        root.focus();
      }
    } else if (restoreFocus && !edit.hidden) edit.focus();
  };
  const run = async (lookup: boolean) => {
    if (!alive || busy || !pending || !request) return;
    const command = pending,
      wire = request;
    busy = true;
    state = "pending";
    status.textContent = labels.pending ?? "Saving";
    updateButtons();
    const c = ctrl();
    let rejectionCode: string | undefined;
    try {
      const raw = lookup
        ? await options.transport.lookup(
            command.operationId,
            command.targetId,
            c.signal,
          )
        : await options.transport.submit(wire, c.signal);
      if (!alive) return;
      const result = validateV2OperationResult(raw);
      if (
        !result.ok ||
        result.value.operationId !== command.operationId ||
        (result.value.status === "committed" &&
          (!sameScope(result.value.scope, options.scope) ||
            result.value.targetId !== command.targetId))
      ) {
        state = "expired";
      } else if (
        result.value.status === "rejected" &&
        result.value.code === "REVISION_CONFLICT"
      ) {
        state = "conflict";
        conflictCurrent = await refresh();
        if (!alive) return;
      } else {
        state = result.value.status;
        if (result.value.status === "rejected")
          rejectionCode = result.value.code;
        if (result.value.status === "committed") {
          committedRevision = result.value.writeRevision;
          committedProjectionVersion = result.value.projectionVersion;
        }
      }
    } catch (e) {
      if (!alive) return;
      fail(e);
      if (!alive) return;
      state = "unknown";
    } finally {
      release(c);
    }
    if (!alive) return;
    status.textContent =
      state === "rejected" && rejectionCode === "INVALID_OPERATION"
        ? (labels.invalidOperation ??
          "Mention or attachment details changed. Review and select them again.")
        : (labels[state as keyof typeof labels] ?? state);
    comparison.replaceChildren();
    if (
      state === "conflict" &&
      conflictCurrent &&
      conflictCurrent.contentState !== "visible"
    ) {
      editor?.destroy();
      editor = null;
      editArea.replaceChildren();
      editMode = false;
      view?.destroy();
      view = null;
      display.replaceChildren();
      comparison.replaceChildren();
      pending = null;
      request = null;
      selected = [];
      current = conflictCurrent;
      conflictCurrent = null;
      state = "idle";
      busy = false;
      render();
      if (options.onRemoved) options.onRemoved();
      else {
        root.tabIndex = -1;
        root.focus();
      }
      return;
    }
    if (state === "conflict") {
      status.textContent =
        labels.conflict ??
        "This comment changed. Compare the current comment and your draft before re-editing.";
      if (conflictCurrent?.contentState === "visible") {
        const currentHeading = document.createElement("h3");
        currentHeading.textContent = labels.current ?? "Current";
        const currentText = document.createElement("p");
        currentText.textContent =
          conflictCurrent.body.format === "plain"
            ? conflictCurrent.body.text
            : conflictCurrent.body.plainText;
        const draftHeading = document.createElement("h3");
        draftHeading.textContent = labels.draft ?? "Your draft";
        const draftText = document.createElement("p");
        draftText.textContent =
          command.action === "edit"
            ? command.body.format === "plain"
              ? command.body.text
              : command.body.plainText
            : "";
        const files = document.createElement("p");
        const oldNames =
          current.contentState === "visible"
            ? current.attachments.map((a) => a.name).join(", ")
            : "";
        const latestNames = conflictCurrent.attachments
          .map((a) => a.name)
          .join(", ");
        files.textContent = `Attachments: previous ${oldNames || "none"}; current ${latestNames || "none"}. Re-edit keeps newly added current files, removes files no longer present, and preserves your removals.`;
        if (
          command.action === "edit" &&
          !sameEditableFormat(current, conflictCurrent)
        )
          files.textContent +=
            " The current format changed; this draft cannot be applied automatically.";
        comparison.append(
          currentHeading,
          currentText,
          draftHeading,
          draftText,
          files,
        );
      }
    }
    if (state === "committed") {
      committedDelete = command.action === "delete";
      editor?.destroy();
      editor = null;
      editArea.replaceChildren();
      editMode = false;
      selected = [];
      comparison.replaceChildren();
      view?.destroy();
      view = null;
      display.replaceChildren();
      display.textContent = committedDelete
        ? "deleted"
        : "Saved. Verifying current content.";
      current = {
        schemaVersion: 2,
        scope: options.scope,
        accessVersion: options.accessVersion,
        entryId: command.targetId,
        contentState: committedDelete ? "deleted" : "redacted",
        writeRevision: null,
        capabilities: {
          edit: false,
          delete: false,
          requiresDeleteReason: false,
          editableFormats: [],
        },
      };
      pending = null;
      request = null;
      state = "verifying";
      if (committedDelete) {
        root.tabIndex = -1;
        root.focus();
      }
      await verifyProjection();
      if (!alive) return;
    } else if (state === "rejected") {
      pending = null;
      request = null;
      editor?.setLocked(false);
      state = "idle";
    }
    busy = false;
    updateButtons();
  };
  edit.onclick = begin;
  cancel.onclick = () => {
    if (!alive || state !== "idle") return;
    editor?.destroy();
    editor = null;
    editArea.replaceChildren();
    editMode = false;
    selected = [];
    updateButtons();
    edit.focus();
  };
  del.onclick = () => {
    if (
      !alive ||
      current.contentState !== "visible" ||
      !current.capabilities.delete
    )
      return;
    reason.value = "";
    reason.required = current.capabilities.requiresDeleteReason;
    reasonLabel.hidden = !reason.required;
    dialog.returnValue = "";
    unstyle ??= adoptRootStyles(
      dialog,
      ".timeline-edit-delete:modal{overscroll-behavior:contain}.timeline-edit-delete::backdrop{overflow:hidden;overscroll-behavior:contain}",
    );
    dialog.showModal();
  };
  dialog.addEventListener("close", () => {
    const chosen = dialog.returnValue;
    dialog.returnValue = "";
    if (!alive || chosen !== "delete" || current.contentState !== "visible")
      return;
    const command = validateEditCommand({
      schemaVersion: 2,
      scope: options.scope,
      operationId: options.newOperationId(),
      targetId: current.entryId,
      expectedWriteRevision: current.writeRevision,
      audience: current.audience,
      action: "delete",
      ...(reason.required ? { reason: reason.value } : {}),
    });
    reason.value = "";
    if (!command.ok) {
      status.textContent = labels.invalid ?? "Invalid request";
      return;
    }
    setCommand(command.value);
    void run(false);
  });
  check.onclick = () => void run(true);
  verify.onclick = () => {
    if (!alive || busy || state !== "verifying") return;
    busy = true;
    updateButtons();
    void verifyProjection().finally(() => {
      busy = false;
      if (alive) updateButtons();
    });
  };
  resume.onclick = () => {
    if (state === "pending") void run(false);
  };
  retry.onclick = () => {
    if (state !== "unknown" || busy) return;
    void (async () => {
      await run(true);
      if (alive && state === "unknown") await run(false);
    })();
  };
  reedit.onclick = () => {
    if (
      !conflictCurrent ||
      conflictCurrent.contentState !== "visible" ||
      !(pending?.action === "delete"
        ? conflictCurrent.capabilities.delete
        : conflictCurrent.capabilities.edit &&
          sameEditableFormat(current, conflictCurrent))
    )
      return;
    if (current.contentState === "visible" && pending?.action === "edit") {
      const previousIds = new Set(
        current.attachments.map((a) => a.attachmentId),
      );
      const desiredIds = new Set(
        selected
          .filter((a) => a.kind === "existing")
          .map((a) => a.attachmentId),
      );
      selected = conflictCurrent.attachments
        .filter(
          (a) =>
            !previousIds.has(a.attachmentId) || desiredIds.has(a.attachmentId),
        )
        .map((a) => ({ kind: "existing", ...a }));
      renderExisting();
    }
    current = conflictCurrent;
    conflictCurrent = null;
    pending = null;
    request = null;
    state = "idle";
    comparison.replaceChildren();
    status.textContent = "";
    render();
    editor?.setLocked(false);
    updateButtons();
    editor?.focus();
  };
  render();
  return Object.freeze({
    destroy: () => revoke(false),
    updateAccessVersion: (version: string) => {
      if (version !== options.accessVersion) revoke(true);
    },
  });
}
