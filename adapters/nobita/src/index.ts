import { validateSubmissionStatus, type Audience, type ReadonlyScope } from "@timelinekit/core";
import { createEditor } from "@nobita/element";
import { richDataFromDoc } from "./rich-doc.js";
import { allowEditorTab } from "./editor-keyboard.js";
import { installRetargetedTextInput } from "./editor-input.js";
import type { Block, Doc, InlineRun } from "@nobita/core";
import { normalizeRichData, validateRichBody, type RichBody, type RichData, type RichInline } from "@timelinekit/core/v2/rich";

/** No Nobita object or mutable editor state crosses this interface. */
export interface ComposerHandle {
  snapshot(): RichBody | null;
  focus(): void;
  setReadonly(readonly: boolean): void;
  destroy(): void;
}
export interface ComposerOptions {
  /** Called only for a validated immutable snapshot, by the explicit Send button. */
  onSend(body: RichBody): void | Promise<void>;
  onInvalid?(): void;
  sendLabel?: string;
  initialBody?: RichBody;
}

function toDoc(data: RichData): Doc {
  let id = 0;
  const make = (type: "paragraph"|"bulleted", children: readonly RichInline[]): Block => ({
    id: "timeline-" + ++id, type, props: {}, children: [], text: children.map(inline => {
      if (inline.type === "break") return {text:"\n"};
      const marks: NonNullable<InlineRun["marks"]> = {};
      for (const mark of inline.marks) {
        if (mark.type === "bold") marks.bold = true;
        else if (mark.type === "italic") marks.italic = true;
        else if (mark.type === "link") marks.link = mark.href;
      }
      return {text:inline.text,marks};
    })
  });
  return {version:1,id:"timeline-draft",title:"",blocks:data.blocks.flatMap(block => block.type === "paragraph" ? [make("paragraph",block.children)] : block.items.map(item => make("bulleted",item.children)))};
}

/** Mount in the host's composer slot. Destroy and remount on scope, audience or access changes. */
export function mountNobitaComposer(container: HTMLElement, options: ComposerOptions): ComposerHandle {
  let alive = true, composing = false, sending = false, locked = false;
  const wrapper = document.createElement("div");
  const surface = document.createElement("div");
  const button = document.createElement("button");
  button.type = "button"; button.textContent = options.sendLabel ?? "Send";
  wrapper.append(surface, button); container.append(wrapper);
  const initial = options.initialBody ? validateRichBody(options.initialBody) : null;
  if (options.initialBody && !initial?.ok) { wrapper.remove(); throw Error("Unsupported rich body"); }
  let editor: ReturnType<typeof createEditor> | null = createEditor(surface, initial?.ok ? {doc:toDoc(initial.value.data)} : {});
  const root = editor.root;
  const keyboardEvents = new AbortController();
  allowEditorTab(root, keyboardEvents.signal, () => { if (editor && !editor.store.selection) editor.focus(); });
  installRetargetedTextInput(root, keyboardEvents.signal, () => editor, () => locked || composing);
  const snapshot = (): RichBody | null => {
    if (!alive || !editor) return null;
    try { const result = normalizeRichData(richDataFromDoc(editor.getDoc())); return result.ok ? result.value : null; } catch { return null; }
  };
  const paste = (raw: Event) => {
    const event = raw as ClipboardEvent;
    event.preventDefault(); event.stopImmediatePropagation();
    if (!alive || !editor) return;
    const blockId = editor.store.selection?.focus.blockId;
    if (!blockId) return;
    const text = (event.clipboardData?.getData("text/plain") ?? "").replace(/\r\n?/g, "\n");
    editor.beforeInput(blockId, new InputEvent("beforeinput", {inputType:"insertText",data:text,cancelable:true}));
  };
  const drop = (event: Event) => { event.preventDefault(); event.stopImmediatePropagation(); };
  root.addEventListener("paste", paste, true);
  root.addEventListener("drop", drop, true);
  root.addEventListener("compositionstart", () => { composing = true; }, true);
  root.addEventListener("compositionend", () => { composing = false; }, true);
  button.addEventListener("click", () => {
    if (!alive || composing || sending) return;
    const body = snapshot();
    if (!body) { options.onInvalid?.(); return; }
    sending = true; button.disabled = true;
    Promise.resolve().then(() => { if (alive) return options.onSend(body); }).finally(() => { if (alive) { sending = false; button.disabled = locked; } }).catch(() => {});
  });
  return Object.freeze({ snapshot, focus: () => { if (alive) editor?.focus(); }, setReadonly: (readonly: boolean) => { if (alive) { locked = readonly; editor?.setReadonly(readonly); button.disabled = readonly || sending; } }, destroy: () => {
    if (!alive) return; alive = false; const old = editor; editor = null;
    keyboardEvents.abort();
    root.removeEventListener("paste", paste, true); root.removeEventListener("drop", drop, true);
    old?.destroy(); wrapper.remove();
  }});
}

/** Build DOM only from a validated canonical AST; unknown versions use plain text. */
export function renderRichBody(container: HTMLElement, body: {codec:string;formatVersion:number;data:unknown;plainText:string}): void {
  const validated = body.codec === "timelinekit.richtext" && body.formatVersion === 1 ? normalizeRichData(body.data) : null;
  container.replaceChildren();
  if (!validated?.ok || validated.value.plainText !== body.plainText) { container.textContent = body.plainText; return; }
  const appendInline = (parent: HTMLElement, children: readonly RichInline[]) => {
    for (const inline of children) {
      if (inline.type === "break") { parent.append(document.createElement("br")); continue; }
      let node: Node = document.createTextNode(inline.text);
      for (const mark of inline.marks) {
        const element = document.createElement(mark.type === "bold" ? "strong" : mark.type === "italic" ? "em" : "a");
        if (mark.type === "link") { (element as HTMLAnchorElement).href = mark.href; (element as HTMLAnchorElement).rel = "noopener noreferrer"; }
        element.append(node); node = element;
      }
      parent.append(node);
    }
  };
  for (const block of validated.value.data.blocks) {
    if (block.type === "paragraph") { const p = document.createElement("p"); appendInline(p,block.children); container.append(p); }
    else { const ul = document.createElement("ul"); for (const item of block.items) { const li = document.createElement("li"); appendInline(li,item.children); ul.append(li); } container.append(ul); }
  }
}


/** The host provides authorization, capability checks, IDs, transport and current scope. */
export interface RichSubmissionRequest {
  readonly submissionId: string;
  readonly audience: Audience;
  readonly body: RichBody;
}
export type RichSubmissionState =
  | { readonly status: "idle" }
  | { readonly status: "pending" | "unknown" | "committed" | "rejected" | "expired"; readonly request: RichSubmissionRequest };
export interface RichSubmissionTransport {
  submit(request: RichSubmissionRequest): Promise<{status: "pending"|"unknown"|"committed"|"rejected"|"expired"}>;
  lookup(submissionId: string): Promise<{status: "pending"|"unknown"|"committed"|"rejected"|"expired"}>;
}
/** One instance belongs to one scope, viewer, access generation and audience. */
export function createRichSubmissionCoordinator(options: {
  audience: Audience;
  scope: ReadonlyScope;
  newSubmissionId(): string;
  transport: RichSubmissionTransport;
  onChange?(state: RichSubmissionState): void;
  onAccessLost?(): void;
}) {
  let alive = true, busy = false;
  let state: RichSubmissionState = Object.freeze({status:"idle"});
  const publish = (next: RichSubmissionState) => { if (alive) { state = Object.freeze(next); options.onChange?.(state); } };
  const run = async (request: RichSubmissionRequest, lookup: boolean) => {
    if (!alive || busy) return;
    busy = true; publish({status:"pending",request});
    if (!alive) { busy = false; return; }
    try {
      const result = lookup ? await options.transport.lookup(request.submissionId) : await options.transport.submit(request);
      const checked = validateSubmissionStatus(result);
      if (!checked.ok || (checked.value.status === "committed" && (checked.value.receipt.submissionId !== request.submissionId || checked.value.receipt.scope.tenantId !== options.scope.tenantId || checked.value.receipt.scope.subject.type !== options.scope.subject.type || checked.value.receipt.scope.subject.id !== options.scope.subject.id))) { if (alive) publish({status:"expired",request}); }
      else if (alive) publish({status:checked.value.status,request});
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      if (code === "FORBIDDEN" || code === "UNAUTHENTICATED") { alive = false; state = Object.freeze({status:"idle"}); options.onAccessLost?.(); }
      else if (alive) publish({status:"unknown",request});
    }
    finally { busy = false; }
  };
  return Object.freeze({
    state: (): RichSubmissionState | null => alive ? state : null,
    submit: async (body: RichBody) => {
      if (!alive || busy || state.status !== "idle") return;
      const validated = normalizeRichData(body.data);
      if (!validated.ok || body.codec !== validated.value.codec || body.formatVersion !== validated.value.formatVersion || body.plainText !== validated.value.plainText) throw Error("Invalid rich body");
      const request = Object.freeze({submissionId:options.newSubmissionId(),audience:options.audience,body:validated.value});
      await run(request,false);
    },
    retry: async () => {
      if (!alive || busy || state.status !== "unknown") return;
      const request = state.request;
      await run(request,true);
      if (alive && !busy && state.status === "unknown") await run(request,false);
    },
    lookup: async () => { if (alive && !busy && (state.status === "unknown" || state.status === "pending")) await run(state.request,true); },
    reset: () => { if (alive && !busy && ["committed","rejected"].includes(state.status)) publish({status:"idle"}); },
    destroy: () => { alive = false; state = Object.freeze({status:"idle"}); },
  });
}


/** A single invalidation tears down both editor and submission state. */
export function mountManagedNobitaComposer(container: HTMLElement, options: {
  scope: ReadonlyScope;
  audience: Audience;
  accessVersion: string;
  newSubmissionId(): string;
  transport: RichSubmissionTransport;
  onChange?(state: RichSubmissionState): void;
  onAccessLost?(): void;
  onInvalid?(): void;
  sendLabel?: string;
  labels?: Partial<Record<RichSubmissionState["status"] | "lookup" | "retry", string>>;
}) {
  let revoked = false;
  let composer: ComposerHandle;
  let terminalAnnouncement = false;
  const controls = document.createElement("div");
  const status = document.createElement("span"); status.setAttribute("role", "status");
  const lookup = document.createElement("button"); lookup.type = "button"; lookup.textContent = options.labels?.lookup ?? "Check status";
  const retry = document.createElement("button"); retry.type = "button"; retry.textContent = options.labels?.retry ?? "Retry";
  controls.append(status,lookup,retry); container.append(controls);
  const invalidate = (notify: boolean) => { if (revoked) return; revoked = true; coordinator.destroy(); composer.destroy(); controls.remove(); if (notify) options.onAccessLost?.(); };
  const coordinator = createRichSubmissionCoordinator({...options,
    onAccessLost: () => invalidate(true),
    onChange: state => {
      if (revoked) return;
      if (state.status !== "idle" || !terminalAnnouncement) status.textContent = options.labels?.[state.status] ?? state.status;
      lookup.hidden = state.status !== "pending" && state.status !== "unknown";
      retry.hidden = state.status !== "unknown";
      if (state.status !== "idle") terminalAnnouncement = false;
      composer.setReadonly(state.status === "pending" || state.status === "unknown" || state.status === "expired");
      options.onChange?.(state);
      if (revoked) return;
      if (state.status === "committed" || state.status === "rejected") {
        terminalAnnouncement = true;
        if (state.status === "committed") { const restoreFocus = document.activeElement !== null && container.contains(document.activeElement); composer.destroy(); composer = createComposer(); if (restoreFocus) composer.focus(); }
        queueMicrotask(() => { if (!revoked) coordinator.reset(); });
      }
    },
  });
  const createComposer = () => mountNobitaComposer(container, {
    onSend: body => coordinator.submit(body),
    ...(options.onInvalid ? {onInvalid:options.onInvalid} : {}),
    ...(options.sendLabel ? {sendLabel:options.sendLabel} : {}),
  });
  composer = createComposer();
  status.textContent = options.labels?.idle ?? "idle"; lookup.hidden = true; retry.hidden = true;
  lookup.addEventListener("click", () => { void coordinator.lookup(); });
  retry.addEventListener("click", () => { void coordinator.retry(); });
  return Object.freeze({
    snapshot: () => composer.snapshot(),
    focus: () => composer.focus(),
    state: coordinator.state,
    retry: coordinator.retry,
    lookup: coordinator.lookup,
    reset: coordinator.reset,
    updateAccessVersion: (version: string) => { if (version !== options.accessVersion) invalidate(true); },
    destroy: () => invalidate(false),
  });
}
