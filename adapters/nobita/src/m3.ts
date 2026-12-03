import { richDataFromDoc } from "./rich-doc.js";
import { allowEditorTab } from "./editor-keyboard.js";
import { installRetargetedTextInput } from "./editor-input.js";
import { adoptRootStyles } from "./styles.js";
import { createEditor } from "@nobita/element";
import {
  findBlock,
  setBlockText,
  sliceRuns,
  type Doc,
  type Block,
  type InlineRun,
} from "@nobita/core";
import {
  validateSubmissionStatus,
  type Audience,
  type ReadonlyScope,
  type ReadonlySubmissionStatus,
} from "@timelinekit/core";
import { normalizeRichData, type RichInline } from "@timelinekit/core/v2/rich";
import {
  ATTACHMENT_MIME_TYPES,
  ATTACHMENT_POLICY,
  validateAttachmentSubmission,
  validateAttachmentProjection,
  validateMentionCandidateResponse,
  validateUploadState,
  type AnnotatedBody,
  type AttachmentMime,
  type AttachmentRef,
  type AttachmentSubmission,
  type AttachmentView,
  type FileMetadata,
  type Mention,
  type MentionCandidateResponse,
  type UploadState,
} from "@timelinekit/core/v2/attachments";

export interface AttachmentComposerTransport {
  clear?(): void;
  create(
    file: FileMetadata,
    audience: Audience,
    signal?: AbortSignal,
  ): Promise<UploadState>;
  upload(
    uploadId: string,
    file: File,
    audience: Audience,
    signal?: AbortSignal,
    onProgress?: (loaded: number, total: number) => void,
  ): Promise<UploadState>;
  state(
    uploadId: string,
    audience: Audience,
    signal?: AbortSignal,
  ): Promise<UploadState>;
  cancel(
    uploadId: string,
    audience: Audience,
    signal?: AbortSignal,
  ): Promise<UploadState>;
  candidates(
    audience: Audience,
    query: string,
    signal?: AbortSignal,
  ): Promise<MentionCandidateResponse>;
  submit(
    request: Omit<AttachmentSubmission, "schemaVersion" | "scope">,
    signal?: AbortSignal,
  ): Promise<ReadonlySubmissionStatus>;
  lookup(
    submissionId: string,
    signal?: AbortSignal,
  ): Promise<ReadonlySubmissionStatus>;
  download(
    entryId: string,
    attachmentId: string,
    signal?: AbortSignal,
  ): Promise<Blob>;
}
let nextPickerId = 0;
type Item = {
  file: File;
  uploadId?: string;
  state: string;
  loaded: number;
  total: number;
  abort: AbortController;
  ref?: AttachmentRef;
};
type Candidate = MentionCandidateResponse["candidates"][number];
type Saved = { blockId: string; start: number; end: number; text: string };
const sameScope = (a: ReadonlyScope, b: ReadonlyScope) =>
  a.tenantId === b.tenantId &&
  a.subject.type === b.subject.type &&
  a.subject.id === b.subject.id;
function plain(doc: Doc): string {
  return doc.blocks.map((b) => b.text.map((r) => r.text).join("")).join("\n");
}
function collectMentions(doc: Doc): Mention[] {
  const result: Mention[] = [];
  let offset = 0;
  for (let bi = 0; bi < doc.blocks.length; bi++) {
    if (bi) offset++;
    let group: {
      id: string;
      label: string;
      start: number;
      text: string;
    } | null = null;
    const flush = () => {
      if (group && group.text === `@${group.label}`)
        result.push({
          userId: group.id,
          label: group.label,
          start: group.start,
          end: offset,
        });
      group = null;
    };
    for (const run of doc.blocks[bi]!.text) {
      const mark = run.marks?.mention;
      if (
        !mark ||
        !group ||
        group.id !== mark.id ||
        group.label !== mark.label
      ) {
        flush();
        if (mark)
          group = { id: mark.id, label: mark.label, start: offset, text: "" };
      }
      if (group) group.text += run.text;
      offset += [...run.text].length;
    }
    flush();
  }
  return result;
}
function draftDoc(body: AnnotatedBody, mentions: readonly Mention[]): Doc {
  let offset = 0,
    count = 0;
  const split = (text: string, marks: InlineRun["marks"]): InlineRun[] => {
    const points = [...text],
      runs: InlineRun[] = [];
    let i = 0;
    while (i < points.length) {
      const mention = mentions.find((m) => m.start <= offset && offset < m.end);
      let end = i + 1;
      while (
        end < points.length &&
        mentions.find(
          (m) => m.start <= offset + end - i && offset + end - i < m.end,
        ) === mention
      )
        end++;
      const nextMarks: NonNullable<InlineRun["marks"]> = { ...marks };
      if (mention)
        nextMarks.mention = { id: mention.userId, label: mention.label };
      runs.push({ text: points.slice(i, end).join(""), marks: nextMarks });
      offset += end - i;
      i = end;
    }
    return runs;
  };
  const make = (
    type: "paragraph" | "bulleted",
    children: readonly RichInline[],
  ): Block => ({
    id: `draft-${++count}`,
    type,
    props: {},
    children: [],
    text: children.flatMap((node) => {
      if (node.type === "break") {
        offset++;
        return [{ text: "\n" }];
      }
      const marks: NonNullable<InlineRun["marks"]> = {};
      for (const mark of node.marks) {
        if (mark.type === "bold") marks.bold = true;
        else if (mark.type === "italic") marks.italic = true;
        else if (mark.type === "link") marks.link = mark.href;
      }
      return split(node.text, marks);
    }),
  });
  let blocks: Block[];
  if (body.format === "plain")
    blocks = [
      {
        id: "draft-1",
        type: "paragraph",
        props: {},
        children: [],
        text: split(body.text, {}),
      },
    ];
  else {
    blocks = [];
    body.data.blocks.forEach((block, index) => {
      if (index) offset++;
      if (block.type === "paragraph")
        blocks.push(make("paragraph", block.children));
      else
        block.items.forEach((item, i) => {
          if (i) offset++;
          blocks.push(make("bulleted", item.children));
        });
    });
  }
  return { version: 1, id: "timeline-edit-draft", title: "", blocks };
}
function authError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    [
      "FORBIDDEN",
      "UNAUTHENTICATED",
      "SESSION_EXPIRED",
      "ACCESS_DENIED",
      "VIEW_CHANGED",
    ].includes(String(error.code))
  );
}

/** Isolated M3 composer. The caller supplies an authorized scope and negotiated access generation. */
export function mountAttachmentComposer(
  container: HTMLElement,
  options: {
    scope: ReadonlyScope;
    audience: Audience;
    accessVersion: string;
    newSubmissionId(): string;
    transport: AttachmentComposerTransport;
    onAccessLost?(): void;
    draft?: {
      body: AnnotatedBody;
      mentions: readonly Mention[];
      existingFiles(): readonly FileMetadata[];
      save(draft: {
        body: AnnotatedBody;
        uploads: readonly AttachmentRef[];
        mentions: readonly Mention[];
      }): void;
    };
    labels?: Partial<
      Record<
        | "send"
        | "files"
        | "mention"
        | "query"
        | "remove"
        | "retry"
        | "check"
        | "download"
        | "continue"
        | "mentionChanged"
        | "rejected",
        string
      >
    >;
  },
) {
  let alive = true,
    locked = false,
    composing = false,
    busy = false,
    state = "idle",
    pending: AttachmentSubmission | null = null,
    pendingRequest: Omit<
      AttachmentSubmission,
      "schemaVersion" | "scope"
    > | null = null,
    saved: Saved | null = null,
    candidates: readonly Candidate[] = [],
    active = -1,
    candidateSerial = 0,
    inlineSerial = 0;
  let inlineRequest: AbortController | null = null;
  let candidateRequest: AbortController | null = null;
  const aborts = new Set<AbortController>();
  const items: Item[] = [];
  const labels = options.labels ?? {};
  const wrapper = document.createElement("div");
  const surface = document.createElement("div");
  const status = document.createElement("div");
  status.setAttribute("role", "status");
  const fileLabel = document.createElement("label");
  fileLabel.textContent = labels.files ?? "Attach files";
  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.multiple = true;
  fileInput.accept = ATTACHMENT_MIME_TYPES.join(",");
  fileLabel.append(fileInput);
  const list = document.createElement("ul");
  const mentionButton = document.createElement("button");
  mentionButton.type = "button";
  mentionButton.textContent = labels.mention ?? "Mention";
  const picker = document.createElement("div");
  picker.hidden = true;
  const queryLabel = document.createElement("label");
  queryLabel.textContent = labels.query ?? "Find a person";
  const query = document.createElement("input");
  query.type = "text";
  query.setAttribute("role", "combobox");
  query.setAttribute("aria-autocomplete", "list");
  query.setAttribute("aria-expanded", "false");
  const pickerId = `timeline-mentions-${++nextPickerId}`;
  query.setAttribute("aria-controls", pickerId);
  queryLabel.append(query);
  const optionsList = document.createElement("ul");
  optionsList.id = pickerId;
  optionsList.setAttribute("role", "listbox");
  picker.append(queryLabel, optionsList);
  const send = document.createElement("button");
  send.type = "button";
  send.textContent = labels.send ?? "Send";
  const check = document.createElement("button");
  check.type = "button";
  check.textContent = labels.check ?? "Check status";
  const retry = document.createElement("button");
  retry.type = "button";
  retry.textContent = labels.retry ?? "Retry";
  const resume = document.createElement("button");
  resume.type = "button";
  resume.textContent = labels.continue ?? "Continue submission";
  check.hidden = retry.hidden = resume.hidden = true;
  wrapper.append(
    surface,
    fileLabel,
    list,
    mentionButton,
    picker,
    send,
    status,
    check,
    retry,
    resume,
  );
  container.append(wrapper);
  const makeEditor = () =>
    createEditor(surface, {
      ...(options.draft
        ? { doc: draftDoc(options.draft.body, options.draft.mentions) }
        : {}),
      mentionProvider: {
        search: async (term) => {
          inlineRequest?.abort();
          const serial = ++inlineSerial,
            c = ctrl();
          inlineRequest = c;
          try {
            const result = validateMentionCandidateResponse(
              await options.transport.candidates(
                options.audience,
                term,
                c.signal,
              ),
            );
            if (!alive || locked || serial !== inlineSerial) return [];
            if (
              !result.ok ||
              !sameScope(result.value.scope, options.scope) ||
              result.value.audience !== options.audience
            )
              throw Error("Invalid candidate response");
            if (result.value.accessVersion !== options.accessVersion) {
              revoke(true);
              return [];
            }
            return result.value.candidates.map((x) => ({
              id: x.userId,
              label: x.label,
            }));
          } catch (e) {
            if (alive && serial === inlineSerial) fail(e);
            return [];
          } finally {
            release(c);
            if (inlineRequest === c) inlineRequest = null;
          }
        },
      },
    });
  let editor: ReturnType<typeof createEditor> | null = makeEditor();
  let root = editor.root;
  let editorEvents = new AbortController();
  const ctrl = () => {
    const c = new AbortController();
    aborts.add(c);
    return c;
  };
  const release = (c: AbortController) => aborts.delete(c);
  const revoke = (notify: boolean) => {
    if (!alive) return;
    alive = false;
    candidateSerial++;
    inlineSerial++;
    for (const c of aborts) c.abort();
    aborts.clear();
    for (const item of items) item.abort.abort();
    items.length = 0;
    pending = null;
    pendingRequest = null;
    options.transport.clear?.();
    editorEvents.abort();
    const old = editor;
    editor = null;
    old?.destroy();
    wrapper.remove();
    if (notify) options.onAccessLost?.();
  };
  const fail = (e: unknown) => {
    if (alive && authError(e)) revoke(true);
  };
  const lock = (value: boolean) => {
    locked = value;
    editor?.setReadonly(value);
    fileInput.disabled = value;
    mentionButton.disabled = value;
    send.disabled = value;
    for (const b of list.querySelectorAll("button")) b.disabled = value;
    if (value) {
      picker.hidden = true;
      candidateSerial++;
      inlineSerial++;
      candidateRequest?.abort();
      inlineRequest?.abort();
    }
  };
  const rows = new Map<
    Item,
    {
      li: HTMLLIElement;
      progress: HTMLProgressElement;
      status: HTMLSpanElement;
      remove: HTMLButtonElement;
      action: HTMLButtonElement;
    }
  >();
  const render = () => {
    if (!alive) return;
    for (const [item, row] of rows)
      if (!items.includes(item)) {
        row.li.remove();
        rows.delete(item);
      }
    for (const item of items) {
      let row = rows.get(item);
      if (!row) {
        const li = document.createElement("li");
        const name = document.createElement("span");
        name.textContent = item.file.name;
        const progress = document.createElement("progress");
        progress.setAttribute("aria-label", `Upload ${item.file.name}`);
        const st = document.createElement("span");
        st.setAttribute("role", "status");
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = labels.remove ?? "Remove";
        remove.onclick = () => void removeItem(item);
        const action = document.createElement("button");
        action.type = "button";
        li.append(name, progress, st, remove, action);
        list.append(li);
        row = { li, progress, status: st, remove, action };
        rows.set(item, row);
      }
      row.progress.max = item.total || 1;
      if (item.state === "uploading") row.progress.value = item.loaded;
      else if (item.state === "ready") row.progress.value = row.progress.max;
      else row.progress.removeAttribute("value");
      row.status.textContent = item.state;
      row.remove.disabled = locked;
      row.action.disabled = locked;
      row.action.hidden = !["failed", "rejected", "scan_pending"].includes(
        item.state,
      );
      row.action.textContent =
        item.state === "scan_pending"
          ? (labels.check ?? "Check status")
          : (labels.retry ?? "Retry");
      row.action.onclick =
        item.state === "scan_pending"
          ? () => void checkScan(item)
          : () => void restart(item);
    }
  };
  const checked = (value: unknown, id?: string) => {
    const r = validateUploadState(value);
    if (
      !r.ok ||
      !sameScope(r.value.scope, options.scope) ||
      r.value.audience !== options.audience ||
      (id && r.value.uploadId !== id)
    )
      throw Error("Invalid upload state");
    return r.value;
  };
  const sync = async (item: Item, value: UploadState) => {
    let current = checked(value, item.uploadId);
    item.uploadId = current.uploadId;
    let polls = 0;
    while (
      alive &&
      items.includes(item) &&
      current.status === "scanning" &&
      polls++ < 20
    ) {
      item.state = "scanning";
      render();
      await new Promise<void>((resolve, reject) => {
        const signal = item.abort.signal;
        const done = () => {
          signal.removeEventListener("abort", aborted);
          resolve();
        };
        const timer = setTimeout(done, 500);
        const aborted = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", aborted);
          reject(new DOMException("Aborted", "AbortError"));
        };
        if (signal.aborted) aborted();
        else signal.addEventListener("abort", aborted, { once: true });
      });
      current = checked(
        await options.transport.state(
          current.uploadId,
          options.audience,
          item.abort.signal,
        ),
        item.uploadId,
      );
    }
    if (!alive || !items.includes(item)) return;
    item.state =
      current.status === "scanning" ? "scan_pending" : current.status;
    if (current.status === "ready") {
      if (
        current.file.name !== item.file.name ||
        current.file.mimeType !== item.file.type ||
        current.file.size !== item.file.size
      )
        throw Error("Upload metadata mismatch");
      item.ref = { uploadId: current.uploadId, ...current.file };
    }
    render();
  };
  const checkScan = async (item: Item) => {
    if (!alive || locked || !item.uploadId) return;
    try {
      item.state = "scanning";
      render();
      await sync(
        item,
        await options.transport.state(
          item.uploadId,
          options.audience,
          item.abort.signal,
        ),
      );
    } catch (e) {
      if (alive && items.includes(item)) {
        fail(e);
        item.state = "failed";
        render();
      }
    }
  };
  const start = async (item: Item) => {
    try {
      item.state = "creating";
      render();
      const created = checked(
        await options.transport.create(
          {
            name: item.file.name,
            mimeType: item.file.type as AttachmentMime,
            size: item.file.size,
          },
          options.audience,
          item.abort.signal,
        ),
      );
      if (!alive) return;
      if (!items.includes(item)) {
        const cleanup = ctrl();
        try {
          await options.transport.cancel(
            created.uploadId,
            options.audience,
            cleanup.signal,
          );
        } catch (e) {
          fail(e);
        } finally {
          release(cleanup);
        }
        return;
      }
      item.uploadId = created.uploadId;
      if (created.status === "awaiting_upload") {
        item.state = "uploading";
        render();
        const next = await options.transport.upload(
          created.uploadId,
          item.file,
          options.audience,
          item.abort.signal,
          (loaded, total) => {
            if (alive && items.includes(item)) {
              item.loaded = loaded;
              item.total = total;
              render();
            }
          },
        );
        await sync(item, next);
      } else await sync(item, created);
    } catch (e) {
      if (alive && items.includes(item)) {
        fail(e);
        item.state = "failed";
        render();
      }
    }
  };
  const removeItem = async (item: Item) => {
    if (locked || !alive) return;
    item.abort.abort();
    items.splice(items.indexOf(item), 1);
    render();
    if (item.uploadId) {
      const c = ctrl();
      try {
        await options.transport.cancel(
          item.uploadId,
          options.audience,
          c.signal,
        );
      } catch (e) {
        fail(e);
      } finally {
        release(c);
      }
    }
  };
  const restart = async (item: Item) => {
    if (locked || !alive) return;
    await removeItem(item);
    if (!alive) return;
    const fresh: Item = {
      file: item.file,
      state: "creating",
      loaded: 0,
      total: item.file.size,
      abort: new AbortController(),
    };
    items.push(fresh);
    void start(fresh);
  };
  fileInput.onchange = () => {
    if (locked || !alive) return;
    const incoming = Array.from(fileInput.files ?? []);
    fileInput.value = "";
    const existing = options.draft?.existingFiles() ?? [];
    let bytes =
      items.reduce((n, x) => n + x.file.size, 0) +
      existing.reduce((n, x) => n + x.size, 0);
    for (const file of incoming) {
      if (
        items.length + existing.length >= ATTACHMENT_POLICY.maxFiles ||
        file.size > ATTACHMENT_POLICY.maxFileBytes ||
        bytes + file.size > ATTACHMENT_POLICY.maxTotalBytes ||
        !ATTACHMENT_MIME_TYPES.includes(file.type as AttachmentMime)
      ) {
        status.textContent = "File not allowed or limit exceeded";
        continue;
      }
      bytes += file.size;
      const item: Item = {
        file,
        state: "creating",
        loaded: 0,
        total: file.size,
        abort: new AbortController(),
      };
      items.push(item);
      void start(item);
    }
    render();
  };
  const installEvents = () => {
    allowEditorTab(root, editorEvents.signal, () => {
      if (editor && !editor.store.selection) editor.focus();
    });
    // `root` is the editor's shadow root; released when this editor is replaced or revoked.
    editorEvents.signal.addEventListener(
      "abort",
      adoptRootStyles(root, ".nb-title{display:none}"),
    );
    installRetargetedTextInput(
      root,
      editorEvents.signal,
      () => editor,
      () => locked || composing,
      ({ blockId, start, end, text, next }) => {
        if (next === "@") {
          saved = {
            blockId,
            start,
            end: start + 1,
            text: text.slice(0, start) + next + text.slice(end),
          };
          picker.hidden = false;
          query.value = "";
          query.focus();
          void search();
        }
      },
    );
    root.addEventListener(
      "paste",
      (e) => {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (!editor || locked) return;
        const id = editor.store.selection?.focus.blockId;
        if (id)
          editor.beforeInput(
            id,
            new InputEvent("beforeinput", {
              inputType: "insertText",
              data: (
                (e as ClipboardEvent).clipboardData?.getData("text/plain") ?? ""
              ).replace(/\r\n?/g, "\n"),
              cancelable: true,
            }),
          );
      },
      { capture: true, signal: editorEvents.signal },
    );
    root.addEventListener(
      "drop",
      (e) => {
        e.preventDefault();
        e.stopImmediatePropagation();
      },
      { capture: true, signal: editorEvents.signal },
    );
    root.addEventListener(
      "compositionstart",
      () => {
        composing = true;
      },
      { capture: true, signal: editorEvents.signal },
    );
    root.addEventListener(
      "compositionend",
      () => {
        composing = false;
      },
      { capture: true, signal: editorEvents.signal },
    );
  };
  installEvents();
  const showCandidates = () => {
    optionsList.replaceChildren();
    candidates.forEach((candidate, i) => {
      const li = document.createElement("li");
      li.id = `${pickerId}-${i}`;
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(i === active));
      li.textContent =
        candidates.filter((other) => other.label === candidate.label).length > 1
          ? `${candidate.label} (${candidate.userId})`
          : candidate.label;
      li.addEventListener("pointerdown", (e) => e.preventDefault());
      li.addEventListener("click", () => choose(i));
      optionsList.append(li);
    });
    query.setAttribute("aria-expanded", String(candidates.length > 0));
    if (active >= 0)
      query.setAttribute("aria-activedescendant", `${pickerId}-${active}`);
    else query.removeAttribute("aria-activedescendant");
  };
  const search = async () => {
    candidateRequest?.abort();
    const serial = ++candidateSerial,
      c = ctrl();
    candidateRequest = c;
    candidates = [];
    active = -1;
    showCandidates();
    try {
      const result = validateMentionCandidateResponse(
        await options.transport.candidates(
          options.audience,
          query.value,
          c.signal,
        ),
      );
      if (!alive || serial !== candidateSerial || picker.hidden) return;
      if (
        !result.ok ||
        !sameScope(result.value.scope, options.scope) ||
        result.value.audience !== options.audience
      )
        throw Error("Invalid candidate response");
      if (result.value.accessVersion !== options.accessVersion) {
        revoke(true);
        return;
      }
      candidates = result.value.candidates;
      active = candidates.length ? 0 : -1;
      showCandidates();
    } catch (e) {
      if (alive && serial === candidateSerial) fail(e);
      if (alive && serial === candidateSerial) {
        candidates = [];
        active = -1;
        showCandidates();
        status.textContent = "Could not load people";
      }
    } finally {
      release(c);
      if (candidateRequest === c) candidateRequest = null;
    }
  };
  mentionButton.onclick = () => {
    if (!alive || locked || !editor) return;
    const selection = editor.store.selection;
    if (!selection || selection.anchor.blockId !== selection.focus.blockId)
      return;
    const block = findBlock(editor.getDoc().blocks, selection.focus.blockId);
    if (!block) return;
    const text = block.text.map((r) => r.text).join("");
    saved = {
      blockId: block.id,
      start: Math.min(selection.anchor.offset, selection.focus.offset),
      end: Math.max(selection.anchor.offset, selection.focus.offset),
      text,
    };
    picker.hidden = false;
    query.value = "";
    query.focus();
    void search();
  };
  const choose = (index: number) => {
    if (!alive || locked || !editor || !saved) return;
    const candidate = candidates[index];
    if (!candidate) return;
    const doc = editor.getDoc(),
      block = findBlock(doc.blocks, saved.blockId);
    if (!block || block.text.map((r) => r.text).join("") !== saved.text) {
      picker.hidden = true;
      return;
    }
    const inserted = `@${candidate.label}`;
    const runs = [
      ...sliceRuns(block.text, 0, saved.start),
      {
        text: inserted,
        marks: { mention: { id: candidate.userId, label: candidate.label } },
      },
      ...sliceRuns(block.text, saved.end, saved.text.length),
    ];
    editor.setDoc(setBlockText(doc, block.id, runs), { history: true });
    picker.hidden = true;
    candidateSerial++;
    editor.focus(block.id, saved.start + inserted.length);
    saved = null;
  };
  query.oninput = () => {
    if (!composing) void search();
  };
  query.addEventListener("compositionstart", () => {
    composing = true;
  });
  query.addEventListener("compositionend", () => {
    composing = false;
    void search();
  });
  query.onkeydown = (e) => {
    if (composing || e.isComposing || e.keyCode === 229) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (candidates.length)
        active =
          (active + (e.key === "ArrowDown" ? 1 : -1) + candidates.length) %
          candidates.length;
      showCandidates();
    } else if (e.key === "Escape") {
      e.preventDefault();
      picker.hidden = true;
      candidateSerial++;
      candidateRequest?.abort();
      if (saved) editor?.focus(saved.blockId, saved.end);
    } else if (e.key === "Enter" && active >= 0) {
      e.preventDefault();
      choose(active);
    }
  };
  const run = async (lookup: boolean) => {
    if (!alive || busy || !pending || !pendingRequest) return;
    const request = pending;
    const transportRequest = pendingRequest;
    busy = true;
    state = "pending";
    status.textContent = state;
    lock(true);
    check.hidden = false;
    retry.hidden = true;
    resume.hidden = true;
    const c = ctrl();
    let rejectionCode: string | undefined;
    try {
      const value = lookup
        ? await options.transport.lookup(request.submissionId, c.signal)
        : await options.transport.submit(transportRequest, c.signal);
      if (!alive) return;
      const result = validateSubmissionStatus(value);
      if (
        !result.ok ||
        (result.value.status === "committed" &&
          (result.value.receipt.submissionId !== request.submissionId ||
            !sameScope(result.value.receipt.scope, options.scope)))
      )
        state = "expired";
      else {
        state = result.value.status;
        if (result.value.status === "rejected")
          rejectionCode = result.value.code;
      }
    } catch (e) {
      if (!alive) return;
      fail(e);
      if (!alive) return;
      state = "unknown";
    } finally {
      release(c);
      busy = false;
    }
    if (!alive) return;
    status.textContent =
      state === "rejected"
        ? rejectionCode === "MENTION_CHANGED"
          ? (labels.mentionChanged ??
            "Mention candidates changed. Select them again.")
          : (labels.rejected ?? "Submission rejected. Review your draft.")
        : state;
    check.hidden = state !== "pending" && state !== "unknown";
    retry.hidden = state !== "unknown";
    resume.hidden = state !== "pending";
    if (state === "committed") {
      for (const item of items) item.abort.abort();
      items.length = 0;
      pending = null;
      pendingRequest = null;
      const restoreFocus =
        document.activeElement !== null &&
        container.contains(document.activeElement);
      editorEvents.abort();
      editor?.destroy();
      editorEvents = new AbortController();
      surface.replaceChildren();
      editor = makeEditor();
      root = editor.root;
      installEvents();
      render();
      lock(false);
      state = "idle";
      if (restoreFocus) editor.focus(editor.getDoc().blocks[0]?.id, 0);
    } else if (state === "rejected") {
      pending = null;
      pendingRequest = null;
      lock(false);
      state = "idle";
    }
  };
  send.onclick = () => {
    if (
      !alive ||
      locked ||
      busy ||
      composing ||
      !editor ||
      items.some((i) => i.state !== "ready")
    )
      return;
    let body: AttachmentSubmission["body"];
    try {
      const rich = normalizeRichData(richDataFromDoc(editor.getDoc(), true));
      if (rich.ok) body = rich.value;
      else if (
        !plain(editor.getDoc()).trim() &&
        (items.length || options.draft?.existingFiles().length)
      )
        body = { format: "plain", text: "" };
      else throw Error("Invalid body");
    } catch {
      status.textContent = "Unsupported content";
      return;
    }
    const refs = items.map((i) => i.ref!);
    let mentions: Mention[];
    try {
      mentions = collectMentions(editor.getDoc());
    } catch {
      status.textContent = "Invalid mention";
      return;
    }
    if (options.draft) {
      if (
        options.draft.body.format === "plain" &&
        body.format === "structured"
      ) {
        const hasMarks = body.data.blocks.some((b) =>
          (b.type === "paragraph" ? [b] : b.items).some((p) =>
            p.children.some((n) => n.type === "text" && n.marks.length),
          ),
        );
        if (hasMarks) {
          status.textContent = "Formatting is not supported for this comment";
          return;
        }
        body = { format: "plain", text: body.plainText };
      }
      options.draft.save({ body, uploads: refs, mentions });
      return;
    }
    const result = validateAttachmentSubmission({
      schemaVersion: 2,
      scope: options.scope,
      audience: options.audience,
      submissionId: options.newSubmissionId(),
      body,
      attachments: refs,
      mentions,
    });
    if (!result.ok) {
      status.textContent = "Invalid content";
      return;
    }
    pending = result.value;
    const {
      submissionId,
      audience,
      body: snapshotBody,
      attachments,
      mentions: snapshotMentions,
    } = result.value;
    pendingRequest = Object.freeze({
      submissionId,
      audience,
      body: snapshotBody,
      attachments,
      mentions: snapshotMentions,
    });
    void run(false);
  };
  check.onclick = () => void run(true);
  resume.onclick = () => {
    if (state === "pending" && !busy) void run(false);
  };
  retry.onclick = () => {
    if (state !== "unknown" || busy) return;
    void (async () => {
      await run(true);
      if (alive && state === "unknown") await run(false);
    })();
  };
  return Object.freeze({
    destroy: () => revoke(false),
    updateAccessVersion: (version: string) => {
      if (version !== options.accessVersion) revoke(true);
    },
    setLocked: (value: boolean) => {
      if (alive) lock(value);
    },
    focus: () => {
      const id = editor?.getDoc().blocks[0]?.id;
      if (id) editor?.focus(id, 0);
    },
    snapshot: () => (alive ? pending : null),
  });
}

/** Download only after the host reauthorizes the attachment in its parent entry. */
export async function downloadAttachment(
  transport: AttachmentComposerTransport,
  entryId: string,
  attachment: AttachmentView,
  signal?: AbortSignal,
): Promise<void> {
  const blob = await transport.download(
    entryId,
    attachment.attachmentId,
    signal,
  );
  if (signal?.aborted) return;
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = attachment.name;
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

/** Render authorized attachment metadata and provide revocable user-initiated downloads. */
export function mountAttachmentDownloads(
  container: HTMLElement,
  options: {
    projection: unknown;
    scope: ReadonlyScope;
    accessVersion: string;
    transport: AttachmentComposerTransport;
    onAccessLost?(): void;
    downloadLabel?: string;
  },
) {
  const checked = validateAttachmentProjection(options.projection);
  if (
    !checked.ok ||
    !sameScope(checked.value.scope, options.scope) ||
    checked.value.accessVersion !== options.accessVersion
  )
    throw Error("Invalid attachment projection");
  let alive = true;
  const pending = new Set<AbortController>();
  const list = document.createElement("ul");
  container.append(list);
  const destroy = (notify: boolean) => {
    if (!alive) return;
    alive = false;
    for (const c of pending) c.abort();
    pending.clear();
    list.remove();
    if (notify) options.onAccessLost?.();
  };
  for (const attachment of checked.value.attachments) {
    const li = document.createElement("li");
    const name = document.createElement("span");
    name.textContent = attachment.name;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = options.downloadLabel ?? "Download";
    button.addEventListener("click", () => {
      if (!alive) return;
      const c = new AbortController();
      pending.add(c);
      button.disabled = true;
      void (async () => {
        try {
          const blob = await options.transport.download(
            checked.value.entryId,
            attachment.attachmentId,
            c.signal,
          );
          if (!alive || c.signal.aborted) return;
          const url = URL.createObjectURL(blob);
          try {
            const a = document.createElement("a");
            a.href = url;
            a.download = attachment.name;
            a.click();
          } finally {
            setTimeout(() => URL.revokeObjectURL(url), 0);
          }
        } catch (e) {
          if (alive && authError(e)) destroy(true);
        } finally {
          pending.delete(c);
          if (alive) button.disabled = false;
        }
      })();
    });
    li.append(name, button);
    list.append(li);
  }
  return Object.freeze({
    destroy: () => destroy(false),
    updateAccessVersion: (version: string) => {
      if (version !== options.accessVersion) destroy(true);
    },
  });
}

/** Render validated projection text and distinguish confirmed mentions without exposing IDs. */
export function renderAttachmentProjection(
  container: HTMLElement,
  input: unknown,
): boolean {
  const checked = validateAttachmentProjection(input);
  container.replaceChildren();
  if (!checked.ok) return false;
  const projection = checked.value;
  let offset = 0;
  const appendText = (
    parent: HTMLElement,
    text: string,
    marks: readonly { type: string; href?: string }[] = [],
  ) => {
    const points = [...text];
    let i = 0;
    while (i < points.length) {
      const mention = projection.mentions.find(
        (m) => m.start <= offset && offset < m.end,
      );
      let end = i + 1;
      while (end < points.length) {
        const nextOffset = offset + (end - i);
        const next = projection.mentions.find(
          (m) => m.start <= nextOffset && nextOffset < m.end,
        );
        if (next !== mention) break;
        end++;
      }
      let node: Node = document.createTextNode(points.slice(i, end).join(""));
      if (mention) {
        const span = document.createElement("span");
        span.className = "timeline-mention";
        span.style.fontWeight = "600";
        span.style.textDecoration = "underline";
        span.append(node);
        node = span;
      }
      for (const mark of marks) {
        const element = document.createElement(
          mark.type === "bold" ? "strong" : mark.type === "italic" ? "em" : "a",
        );
        if (mark.type === "link" && mark.href) {
          (element as HTMLAnchorElement).href = mark.href;
          (element as HTMLAnchorElement).rel = "noopener noreferrer";
        }
        element.append(node);
        node = element;
      }
      parent.append(node);
      offset += end - i;
      i = end;
    }
  };
  const appendInline = (parent: HTMLElement, inline: readonly RichInline[]) => {
    for (const node of inline) {
      if (node.type === "break") {
        parent.append(document.createElement("br"));
        offset++;
      } else appendText(parent, node.text, node.marks);
    }
  };
  if (projection.body.format === "plain") {
    projection.body.text.split("\n").forEach((line, i) => {
      if (i) {
        container.append(document.createElement("br"));
        offset++;
      }
      appendText(container, line);
    });
  } else {
    projection.body.data.blocks.forEach((block, blockIndex) => {
      if (blockIndex) offset++;
      if (block.type === "paragraph") {
        const p = document.createElement("p");
        appendInline(p, block.children);
        container.append(p);
      } else {
        const ul = document.createElement("ul");
        block.items.forEach((item, index) => {
          if (index) offset++;
          const li = document.createElement("li");
          appendInline(li, item.children);
          ul.append(li);
        });
        container.append(ul);
      }
    });
  }
  return true;
}

/** Mount a revocable projection view for one authorized access generation. */
export function mountAttachmentProjection(
  container: HTMLElement,
  options: {
    projection: unknown;
    scope: ReadonlyScope;
    accessVersion: string;
    transport: AttachmentComposerTransport;
    onAccessLost?(): void;
    downloadLabel?: string;
  },
) {
  const wrapper = document.createElement("div");
  const body = document.createElement("div");
  const files = document.createElement("div");
  if (!renderAttachmentProjection(body, options.projection))
    throw Error("Invalid attachment projection");
  wrapper.append(body, files);
  let alive = true;
  let downloads: ReturnType<typeof mountAttachmentDownloads>;
  const revoke = (notify: boolean) => {
    if (!alive) return;
    alive = false;
    downloads.destroy();
    body.replaceChildren();
    wrapper.remove();
    if (notify) options.onAccessLost?.();
  };
  downloads = mountAttachmentDownloads(files, {
    ...options,
    onAccessLost: () => revoke(true),
  });
  container.append(wrapper);
  return Object.freeze({
    destroy: () => revoke(false),
    updateAccessVersion: (version: string) => {
      if (version !== options.accessVersion) revoke(true);
    },
  });
}
